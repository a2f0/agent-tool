import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { miseInstallsRoot } from "../bun/toolchain";
import { assert } from "./core";

export interface ToolchainEnvTool {
  name: string;
  version: string | null;
  installDir: string | null;
  binDir: string | null;
  found: boolean;
  reason?: string;
}

export interface MissingToolchainTool {
  name: string;
  version: string | null;
  reason: string;
}

export interface ToolchainEnvReport {
  file: string | null;
  installsRoot: string;
  pathDirs: string[];
  pathPrefix: string;
  rustToolchain: string | null;
  tools: ToolchainEnvTool[];
  missingTools: MissingToolchainTool[];
}

const NON_TOOL_SUBDIRS = new Set([
  "conf",
  "docker",
  "doc",
  "docs",
  "etc",
  "include",
  "jmods",
  "legal",
  "lib",
  "libexec",
  "man",
  "share",
  "test",
  "tests",
]);

/** Convert a mise tool identifier (for example `aqua:WebAssembly/binaryen`) to its kebab-cased installs directory name. */
export function miseToolDirName(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function simpleToolDirName(name: string): string {
  return name
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

/** Valid rustup toolchain names for `.mise.toml` `rust` pin fallback (excludes mise aliases like `latest`). */
const RUSTUP_TOOLCHAIN_NAME = /^(?:(?:stable|beta|nightly)(?:-\d{4}-\d{2}-\d{2})?|\d+\.\d+(?:\.\d+)?)(?:-[a-z0-9_]+(?:-[a-z0-9_]+)*)?$/;

/** Resolve mise's installs root using the same precedence as mise and `src/bun/toolchain.ts`. */
export function resolveMiseInstallsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return miseInstallsRoot(env);
}

/** Quote a string safely for POSIX shells using single quotes. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isSafeVersionSegment(version: string): boolean {
  return version.length > 0
    && !version.startsWith(".")
    && !/[/\\\r\n\0]/.test(version)
    && version !== "..";
}

function isDirectory(target: string): boolean {
  try { return statSync(target).isDirectory(); } catch { return false; }
}

function isExecutableFile(target: string): boolean {
  try {
    if (!statSync(target).isFile()) return false;
    accessSync(target, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasExecutableFile(directory: string): boolean {
  let entries: string[];
  try { entries = readdirSync(directory); } catch { return false; }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    if (isExecutableFile(path.join(directory, entry))) return true;
  }
  return false;
}

function expectedExecutableNames(toolName: string): string[] {
  const leaf = toolName.split(/[:/]/).at(-1) ?? toolName;
  const lower = leaf.toLowerCase();
  return [...new Set([leaf, lower])].filter(Boolean);
}

/**
 * Locate the directory holding executables inside a mise version install directory.
 * Supports direct `bin/`, direct executable files, nested `<subdir>/bin`, and nested
 * archive directories such as `shellcheck-v0.12.0/shellcheck`. Empty or non-executable
 * directories return null so they stay off PATH and are reported as missing.
 */
function findToolBinDir(installDir: string, toolName: string): string | null {
  const directBin = path.join(installDir, "bin");
  if (isDirectory(directBin) && hasExecutableFile(directBin)) return directBin;
  if (hasExecutableFile(installDir)) return installDir;

  let entries: string[];
  try { entries = readdirSync(installDir).sort(); } catch { return null; }
  const subdirs = entries
    .filter(entry => !entry.startsWith(".") && !NON_TOOL_SUBDIRS.has(entry.toLowerCase()))
    .map(entry => path.join(installDir, entry))
    .filter(isDirectory);

  for (const subdir of subdirs) {
    const nestedBin = path.join(subdir, "bin");
    if (isDirectory(nestedBin) && hasExecutableFile(nestedBin)) return nestedBin;
  }

  const preferredNames = expectedExecutableNames(toolName);
  const matchingSubdir = subdirs.find(subdir => preferredNames.some(name => isExecutableFile(path.join(subdir, name))));
  if (matchingSubdir) return matchingSubdir;

  for (const subdir of subdirs) {
    if (hasExecutableFile(subdir)) return subdir;
  }
  return null;
}

function findVersionDir(installsRoot: string, toolName: string, version: string): string | null {
  const dirNames = [...new Set([miseToolDirName(toolName), simpleToolDirName(toolName)])].filter(Boolean);
  for (const dirName of dirNames) {
    const toolRoot = path.join(installsRoot, dirName);
    if (!isDirectory(toolRoot)) continue;
    const exact = path.join(toolRoot, version);
    if (isDirectory(exact)) return exact;
    // mise pipx/uv installs can carry a `~uv~<hash>` suffix beside the version prefix.
    let entries: string[];
    try { entries = readdirSync(toolRoot).sort(); } catch { continue; }
    const suffixed = entries.find(entry => entry.startsWith(`${version}~`) && isDirectory(path.join(toolRoot, entry)));
    if (suffixed) return path.join(toolRoot, suffixed);
  }
  return null;
}

function extractPinVersions(pin: unknown): (string | null)[] {
  if (typeof pin === "string") return [pin];
  if (Array.isArray(pin)) {
    return pin.length ? pin.map(item => extractSinglePin(item)) : [null];
  }
  return [extractSinglePin(pin)];
}

function extractSinglePin(pin: unknown): string | null {
  if (typeof pin === "string") return pin;
  if (pin !== null && typeof pin === "object" && !Array.isArray(pin)) {
    const version = (pin as { version?: unknown }).version;
    if (typeof version === "string") return version;
  }
  return null;
}

function readRustToolchainChannel(cwd: string): string | null {
  const file = path.join(cwd, "rust-toolchain.toml");
  if (!existsSync(file)) return null;
  const parsed = Bun.TOML.parse(readFileSync(file, "utf8")) as { toolchain?: { channel?: unknown } };
  const channel = parsed.toolchain?.channel;
  if (channel === undefined) return null;
  assert(typeof channel === "string" && channel.trim().length > 0 && !/[\r\n\0]/.test(channel), `Invalid [toolchain].channel in ${file}.`);
  return channel.trim();
}

/**
 * Resolve pinned mise tool binary directories and rustup toolchain without
 * running `mise trust` or executing any repository code.
 */
export function resolveToolchainEnv(cwd: string, env: NodeJS.ProcessEnv = process.env): ToolchainEnvReport {
  const installsRoot = resolveMiseInstallsRoot(env);
  const dotMise = path.join(cwd, ".mise.toml");
  const plainMise = path.join(cwd, "mise.toml");
  const file = existsSync(dotMise) ? dotMise : existsSync(plainMise) ? plainMise : null;
  let rustToolchain = readRustToolchainChannel(cwd);

  const tools: ToolchainEnvTool[] = [];
  const pathDirs: string[] = [];

  if (file) {
    const parsed = Bun.TOML.parse(readFileSync(file, "utf8")) as { tools?: Record<string, unknown> };
    const entries = parsed.tools && typeof parsed.tools === "object" && !Array.isArray(parsed.tools)
      ? Object.entries(parsed.tools)
      : [];
    for (const [name, rawPin] of entries) {
      for (const rawVersion of extractPinVersions(rawPin)) {
        const version = rawVersion?.trim() ?? null;
        if (name === "rust" && rustToolchain === null && version && RUSTUP_TOOLCHAIN_NAME.test(version)) {
          rustToolchain = version;
        }
        if (version === null || !isSafeVersionSegment(version)) {
          tools.push({ name, version, installDir: null, binDir: null, found: false, reason: "Unsupported pin syntax." });
          continue;
        }
        const installDir = findVersionDir(installsRoot, name, version);
        if (!installDir) {
          tools.push({ name, version, installDir: null, binDir: null, found: false, reason: "Not installed under mise installs root." });
          continue;
        }
        const binDir = findToolBinDir(installDir, name);
        if (!binDir) {
          tools.push({ name, version, installDir, binDir: null, found: false, reason: "Install directory contains no executables." });
          continue;
        }
        tools.push({ name, version, installDir, binDir, found: true });
        if (!pathDirs.includes(binDir)) pathDirs.push(binDir);
      }
    }
  }

  const missingTools: MissingToolchainTool[] = tools
    .filter(tool => !tool.found)
    .map(tool => ({ name: tool.name, version: tool.version, reason: tool.reason ?? "Not installed." }));

  return {
    file,
    installsRoot,
    pathDirs,
    pathPrefix: pathDirs.join(path.delimiter),
    rustToolchain,
    tools,
    missingTools,
  };
}

/** Render shell-safe single-quoted export lines for `eval` or inspection. */
export function formatToolchainEnvShell(report: ToolchainEnvReport): string {
  const lines: string[] = [];
  if (report.pathDirs.length > 0) lines.push(`export PATH=${shellQuote(report.pathPrefix)}:"$PATH"`);
  if (report.rustToolchain) lines.push(`export RUSTUP_TOOLCHAIN=${shellQuote(report.rustToolchain)}`);
  return lines.length ? `${lines.join("\n")}\n` : "";
}
