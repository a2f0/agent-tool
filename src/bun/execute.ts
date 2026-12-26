import { spawnSync } from "node:child_process";
import { accessSync, constants as files, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { runCommand } from "../commands/run";
import { assert, flag, option } from "../workflows/core";
import { CLASSES } from "../permissions/catalog";
import { checkRecordedPermissions, PERMISSIONS_MANIFEST } from "../permissions/install";
import { projectCommands } from "../permissions/project";
import { pinnedBun, pinnedBunEnv } from "./toolchain";
import { workspacePackage } from "../system/workspace";

const USAGE = `Usage:
  agent-tool bun test [--cwd <dir>] [--log] [-- args...]
  agent-tool bun x <executable> [--bun] [--cwd <dir>] [--log] [-- args...]`;
const EXECUTABLE = /^[\w.+-][\w.+-]*$/;

/**
 * An executable whose class asks must have no generated allow rule. If the recorded rules
 * predate its classification, an older allowance could preauthorize it, so refuse until
 * they are regenerated.
 */
function assertCurrentRules(root: string, command: string): void {
  // Only a missing manifest means no rules; a link, even a dangling one, is refused by the check below.
  try { lstatSync(path.join(root, PERMISSIONS_MANIFEST)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  // Only a current allow class matches whatever rules exist; a removed or asking class relies on fresh ones.
  const entry = projectCommands(root).find(item => item.command === command);
  if (entry && CLASSES[entry.class].decision === "allow") return;
  // Check the harnesses the manifest records. Rule content decides: a manifest from another
  // agent-tool release, or with no usable version, over current rules allows nothing extra.
  const recorded = checkRecordedPermissions(root);
  // The manifest was there a moment ago; fail closed rather than treat its absence as current rules.
  assert(recorded, `${PERMISSIONS_MANIFEST} disappeared while checking the rules for '${command}'; rerun the command.`);
  const stale = recorded.changes.filter(item => item.status !== "unchanged" && item.path !== PERMISSIONS_MANIFEST);
  // A generated file outside the recorded harnesses names its own fix, which no install performs alone.
  const fixes = stale.filter(item => item.detail).map(item => ` ${item.path} is ${item.detail}.`).join("");
  assert(!stale.length, `Permission rules predate the current class of '${command}'; regenerate them with approval (${recorded.install}) before running it.${fixes}`);
}

/** The package directory's or root's `node_modules/.bin/<name>`: an executable regular file inside the checkout. */
function installedBinary(root: string, directory: string, name: string): string {
  for (const base of [directory, root]) {
    const link = path.join(base, "node_modules/.bin", name);
    if (!existsSync(link)) continue;
    const file = realpathSync(link), relative = path.relative(root, file);
    assert(statSync(file).isFile() && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), `${link} is not an installed binary inside this checkout.`);
    try { accessSync(file, files.X_OK); } catch { throw new Error(`${link} is not executable.`); }
    return link;
  }
  throw new Error(`${name} is not installed in this checkout's node_modules/.bin.`);
}

/**
 * Run the test runner or an installed executable with the pinned Bun. The executable name comes
 * first and options precede `--`, so a harness rule can classify the command by its prefix.
 */
export function bunExecute(action: "test" | "x", args: string[]): number | Promise<number> {
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  const forwarded = separator === -1 ? [] : args.slice(separator + 1);
  const name = action === "x" ? options.shift() : undefined;
  assert(action === "test" || (name && !name.startsWith("-")), `Name the executable first.\n${USAGE}`);
  const target = path.resolve(option(options, "--cwd") ?? ".");
  const log = flag(options, "--log");
  const runWithBun = flag(options, "--bun");
  assert(!runWithBun || action === "x", `--bun applies only to bun x.\n${USAGE}`);
  assert(!options.length, `Unexpected bun ${action} argument '${options[0]}'; pass the command's own arguments after --.\n${USAGE}`);
  const { root, directory } = workspacePackage(target);
  const bun = pinnedBun(directory, root);
  let executable = bun.path, command: string[];
  if (action === "x") {
    assert(EXECUTABLE.test(name!), `Name an installed executable, not a package or version: '${name}'.`);
    // Run this checkout's own installed binary directly (or via pinned Bun with --bun),
    // so neither PATH nor Bun's cache can stand in.
    const binary = installedBinary(root, directory, name!);
    assertCurrentRules(root, `bun x ${name}`);
    if (runWithBun) {
      executable = bun.path;
      command = ["--bun", binary, ...forwarded];
    } else {
      executable = binary;
      command = forwarded;
    }
  } else command = ["test", ...forwarded];
  // Tests and executables that call bun themselves get the pinned version too.
  const env = pinnedBunEnv(bun);
  if (log) {
    process.chdir(directory);
    process.env.PATH = env.PATH;
    return runCommand(["--label", ["bun", action, name].filter(Boolean).join(" "), "--", executable, ...command]);
  }
  const result = spawnSync(executable, command, { cwd: directory, env, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.signal ? 128 + (constants.signals[result.signal] ?? 0) : result.status ?? 1;
}
