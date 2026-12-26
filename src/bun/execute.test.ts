import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cli = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

// The pinned Bun stand-in reports how it was called.
const STUB = `
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("9.9.9"); process.exit(0); }
console.log(JSON.stringify({ args, cwd: process.cwd(), firstPath: process.env.PATH.split(":")[0] }));
process.exit(Number(process.env.STUB_EXIT ?? 0));
`;

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bun-execute-")); directories.push(root);
  const data = path.join(root, "mise-data"), project = path.join(root, "project"), bin = path.join(data, "installs/bun/9.9.9/bin");
  mkdirSync(bin, { recursive: true }); mkdirSync(path.join(project, "packages/web"), { recursive: true }); mkdirSync(path.join(project, "tools/loose"), { recursive: true });
  writeFileSync(path.join(root, "stub.js"), STUB);
  writeFileSync(path.join(bin, "bun"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, "stub.js")}" "$@"\n`);
  chmodSync(path.join(bin, "bun"), 0o755);
  writeFileSync(path.join(project, ".mise.toml"), `[tools]\nbun = "9.9.9"\n`);
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"], scripts: { check: "bun test" } }));
  writeFileSync(path.join(project, "packages/web/package.json"), JSON.stringify({ name: "web", scripts: { build: "vite build" } }));
  writeFileSync(path.join(project, "tools/loose/package.json"), JSON.stringify({ name: "loose", scripts: { deploy: "wrangler deploy" } }));
  spawnSync("git", ["init", "-q"], { cwd: project });
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [cli, "bun", ...args], { cwd: project, env: { ...process.env, MISE_DATA_DIR: data, ...env }, encoding: "utf8", timeout: 15000 });
  return { project, bin, run };
}

/** An installed binary that reports its arguments and the first PATH entry it sees. */
function binary(project: string, name: string, contents = `#!/bin/sh\nprintf '{"args":"%s","firstPath":"%s"}\\n' "$*" "\${PATH%%:*}"\n`) {
  mkdirSync(path.join(project, "node_modules/.bin"), { recursive: true });
  writeFileSync(path.join(project, "node_modules/.bin", name), contents);
  chmodSync(path.join(project, "node_modules/.bin", name), 0o755);
}

test("x runs this checkout's installed binary directly, and test forwards its arguments", () => {
  const f = fixture();
  expect(f.run(["x", "biome"]).stderr).toMatch(/not installed in this checkout/);
  mkdirSync(path.join(f.project, "node_modules/.bin/dir"), { recursive: true });
  expect(f.run(["x", "dir"]).stderr).toMatch(/not an installed binary/);
  writeFileSync(path.join(f.project, "node_modules/.bin/plain"), "");
  expect(f.run(["x", "plain"]).stderr).toMatch(/not executable/);
  binary(f.project, "biome");
  expect(JSON.parse(f.run(["x", "biome", "--", "check", "src"]).stdout)).toEqual({ args: "check src", firstPath: f.bin });
  for (const name of ["left-pad@1.0.0", "@scope/tool", "../bin"]) expect(f.run(["x", name]).stderr).toMatch(/installed executable/);
  expect(JSON.parse(f.run(["test", "--", "src/a.test.ts"]).stdout).args).toEqual(["test", "src/a.test.ts"]);
}, 20_000);

test("--log captures output in a private log and prints a receipt, with the pinned Bun first on PATH", () => {
  const f = fixture();
  expect(JSON.parse(f.run(["test"]).stdout).firstPath).toBe(f.bin);
  const result = f.run(["test", "--log"]);
  expect(result.status).toBe(0);
  const receipt = JSON.parse(result.stdout);
  directories.push(path.dirname(receipt.log));
  expect(receipt).toMatchObject({ status: "passed", label: "bun test", exitCode: 0 });
  expect(f.run(["test"], { STUB_EXIT: "3" }).status).toBe(3);
});

test("an executable that asks is refused while the generated rules predate its class, and runs once they are current", () => {
  const f = fixture();
  binary(f.project, "wrangler");
  writeFileSync(path.join(f.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "local" } } }));
  expect(spawnSync(process.execPath, [cli, "permissions", "install", "--apply"], { cwd: f.project, encoding: "utf8" }).status).toBe(0);
  for (const executables of [{ wrangler: "release" }, {}]) {
    // Reclassifying or removing a class leaves an old allow rule behind until the rules are regenerated.
    writeFileSync(path.join(f.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables } }));
    expect(f.run(["x", "wrangler"]).stderr).toMatch(/Permission rules predate the current class of 'bun x wrangler'; regenerate them with approval \(agent-tool permissions install --apply\)/);
  }
  // An earlier manifest's harnesses get an install each, after `all`, which adds the harnesses it gained.
  const fullFile = path.join(f.project, ".agent-tool-permissions.json"), { scope: _scope, ...legacy } = JSON.parse(readFileSync(fullFile, "utf8"));
  writeFileSync(fullFile, JSON.stringify(legacy));
  writeFileSync(path.join(f.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "release" } } }));
  expect(f.run(["x", "wrangler"]).stderr).toContain("(agent-tool permissions install --apply, or to keep only the recorded harnesses, agent-tool permissions install --harness claude --apply, then agent-tool permissions install --harness codex --apply)");
  expect(spawnSync(process.execPath, [cli, "permissions", "install", "--apply"], { cwd: f.project, encoding: "utf8" }).status).toBe(0);
  expect(JSON.parse(f.run(["x", "wrangler", "--", "deploy"]).stdout).args).toBe("deploy");
  // Current rules recorded by another agent-tool release, or with no usable version, allow nothing extra, so only the rules decide.
  const manifestFile = path.join(f.project, ".agent-tool-permissions.json"), manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  for (const agentToolVersion of ["0.0.1", undefined, 1, "0 1"]) {
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, agentToolVersion }));
    expect(JSON.parse(f.run(["x", "wrangler", "--", "deploy"]).stdout).args).toBe("deploy");
  }
  // Only recorded harnesses are checked, as before: a manifest that records none requires no rule files.
  for (const directory of [".claude", ".codex"]) rmSync(path.join(f.project, directory), { recursive: true });
  writeFileSync(manifestFile, JSON.stringify({ schemaVersion: 1 }));
  expect(JSON.parse(f.run(["x", "wrangler", "--", "deploy"]).stdout).args).toBe("deploy");
  // A recorded harness whose rules are gone is stale; an earlier manifest recording one harness never came from `all`,
  // and a bare install keeps that harness alone.
  writeFileSync(manifestFile, JSON.stringify({ schemaVersion: 1, codex: manifest.codex }));
  expect(f.run(["x", "wrangler"]).stderr).toContain("Permission rules predate the current class of 'bun x wrangler'; regenerate them with approval (agent-tool permissions install --apply) before");
  // A manifest link, even a dangling one, is refused rather than read as no manifest.
  rmSync(manifestFile); symlinkSync(path.join(f.project, "missing.json"), manifestFile);
  expect(f.run(["x", "wrangler"]).stderr).toMatch(/Refusing permissions destination symlink/);
}, 30_000);

test("the refusal advises regenerating only the recorded scope", () => {
  // A single-harness scope is checked on its own: its old allow rule refuses the reclassified executable.
  const codex = fixture();
  binary(codex.project, "wrangler");
  writeFileSync(path.join(codex.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "local" } } }));
  expect(spawnSync(process.execPath, [cli, "permissions", "install", "--harness", "codex", "--apply"], { cwd: codex.project, encoding: "utf8" }).status).toBe(0);
  // A bare check covers the recorded scope alone, as the push gate does; `--harness all` still covers every harness.
  const check = (...args: string[]) => spawnSync(process.execPath, [cli, "permissions", "check", ...args], { cwd: codex.project, encoding: "utf8" });
  const bare = check();
  expect(bare.status).toBe(0);
  expect(JSON.parse(bare.stdout)).toMatchObject({ ok: true, harnesses: ["codex"] });
  expect(check("--harness", "all").status).toBe(1);
  writeFileSync(path.join(codex.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "release" } } }));
  // The advice regenerates only the recorded scope, which a bare install keeps, never widening it to `all`.
  expect(codex.run(["x", "wrangler"]).stderr).toMatch(/Permission rules predate the current class of 'bun x wrangler'; regenerate them with approval \(agent-tool permissions install --apply\)/);
  const regenerated = spawnSync(process.execPath, [cli, "permissions", "install", "--apply"], { cwd: codex.project, encoding: "utf8" });
  expect(JSON.parse(regenerated.stdout).changes.map((change: { path: string }) => change.path)).toEqual([".codex/rules/agent-tool.rules", ".agent-tool-permissions.json"]);
  expect(JSON.parse(readFileSync(path.join(codex.project, ".agent-tool-permissions.json"), "utf8")).scope).toEqual(["codex"]);
  // A scope of several harnesses gets the same advice.
  const pair = fixture();
  binary(pair.project, "wrangler");
  writeFileSync(path.join(pair.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "local" } } }));
  for (const harness of ["claude", "codex"]) expect(spawnSync(process.execPath, [cli, "permissions", "install", "--harness", harness, "--apply"], { cwd: pair.project, encoding: "utf8" }).status).toBe(0);
  writeFileSync(path.join(pair.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "release" } } }));
  expect(pair.run(["x", "wrangler"]).stderr).toContain("(agent-tool permissions install --apply)");
  // A generated file left outside the recorded harnesses still loads in its harness, so its old allow rule refuses too.
  const narrowed = fixture();
  binary(narrowed.project, "wrangler");
  writeFileSync(path.join(narrowed.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "local" } } }));
  for (const harness of ["claude", "codex"]) expect(spawnSync(process.execPath, [cli, "permissions", "install", "--harness", harness, "--apply"], { cwd: narrowed.project, encoding: "utf8" }).status).toBe(0);
  const narrowedFile = path.join(narrowed.project, ".agent-tool-permissions.json"), { codex: _codex, ...withoutCodex } = JSON.parse(readFileSync(narrowedFile, "utf8"));
  writeFileSync(narrowedFile, JSON.stringify({ ...withoutCodex, scope: ["claude"] }));
  writeFileSync(path.join(narrowed.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "release" } } }));
  expect(spawnSync(process.execPath, [cli, "permissions", "install", "--apply"], { cwd: narrowed.project, encoding: "utf8" }).status).toBe(0);
  expect(narrowed.run(["x", "wrangler"]).stderr).toContain("(agent-tool permissions install --apply) before running it. .codex/rules/agent-tool.rules is not recorded in the manifest, though codex loads it; delete it, then run agent-tool permissions install --harness codex --apply if codex should keep rules.");
  rmSync(path.join(narrowed.project, ".codex"), { recursive: true });
  expect(JSON.parse(narrowed.run(["x", "wrangler", "--", "deploy"]).stdout).args).toBe("deploy");
  // A stray retired Gemini policy file on disk also blocks a reclassified executable until removed.
  mkdirSync(path.join(narrowed.project, ".gemini/policies"), { recursive: true });
  writeFileSync(path.join(narrowed.project, ".gemini/policies/agent-tool.toml"), "stale\n");
  expect(narrowed.run(["x", "wrangler"]).stderr).toContain(".gemini/policies/agent-tool.toml is a retired Gemini CLI policy not recorded in the manifest; delete it.");
  rmSync(path.join(narrowed.project, ".gemini"), { recursive: true });
  expect(JSON.parse(narrowed.run(["x", "wrangler", "--", "deploy"]).stdout).args).toBe("deploy");
  // A Gemini-only legacy manifest blocks a reclassified executable and names manual removal or explicit --harness install.
  const geminiOnly = fixture();
  binary(geminiOnly.project, "wrangler");
  mkdirSync(path.join(geminiOnly.project, ".gemini/policies"), { recursive: true });
  writeFileSync(path.join(geminiOnly.project, ".gemini/policies/agent-tool.toml"), "# old\n");
  writeFileSync(
    path.join(geminiOnly.project, ".agent-tool-permissions.json"),
    JSON.stringify({
      schemaVersion: 1,
      agentToolVersion: "0.1.81",
      scope: ["gemini"],
      gemini: { file: ".gemini/policies/agent-tool.toml", sha256: createHash("sha256").update("# old\n").digest("hex") },
    }),
  );
  writeFileSync(path.join(geminiOnly.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { wrangler: "release" } } }));
  expect(geminiOnly.run(["x", "wrangler"]).stderr).toContain("delete .gemini/policies/agent-tool.toml and .agent-tool-permissions.json, or run agent-tool permissions install --harness <all|claude|codex> --apply");
}, 30_000);

test("x --bun invokes the pinned Bun with --bun on the resolved binary, executes node-shebang scripts under Bun, and is rejected on test", () => {
  const f = fixture();
  binary(f.project, "linter");
  const realProjectDir = realpathSync(f.project);
  const expectedBin = path.join(realProjectDir, "node_modules/.bin/linter");
  // Stub Bun records exact argv passed to the pinned Bun executable.
  const direct = f.run(["x", "linter", "--bun", "--", "--check", "src"]);
  expect(direct.status).toBe(0);
  expect(JSON.parse(direct.stdout)).toEqual({
    args: ["--bun", expectedBin, "--check", "src"],
    cwd: realProjectDir,
    firstPath: f.bin,
  });
  // Works identically with --log through runCommand.
  const logged = f.run(["x", "linter", "--bun", "--log", "--", "--check"]);
  expect(logged.status).toBe(0);
  const receipt = JSON.parse(logged.stdout);
  directories.push(path.dirname(receipt.log));
  expect(receipt).toMatchObject({ status: "passed", label: "bun x linter", exitCode: 0 });
  expect(JSON.parse(readFileSync(receipt.log, "utf8"))).toEqual({
    args: ["--bun", expectedBin, "--check"],
    cwd: realProjectDir,
    firstPath: f.bin,
  });
  // Rejects --bun on bun test, and still requires the executable before --bun on bun x.
  expect(f.run(["test", "--bun"]).stderr).toMatch(/--bun applies only to bun x/);
  expect(f.run(["x", "--bun", "linter"]).stderr).toMatch(/Name the executable first/);
  expect(f.run(["x", "missing-tool", "--bun"]).stderr).toMatch(/not installed in this checkout/);
  // Still enforces permission rules for reclassified executables under --bun.
  writeFileSync(path.join(f.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { linter: "local" } } }));
  expect(spawnSync(process.execPath, [cli, "permissions", "install", "--apply"], { cwd: f.project, encoding: "utf8" }).status).toBe(0);
  writeFileSync(path.join(f.project, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, permissions: { executables: { linter: "release" } } }));
  expect(f.run(["x", "linter", "--bun"]).stderr).toMatch(/Permission rules predate the current class of 'bun x linter'/);

  // Real pinned Bun executes a #!/usr/bin/env node script under the Bun runtime when --bun is passed.
  const realRoot = mkdtempSync(path.join(tmpdir(), "bun-execute-real-")); directories.push(realRoot);
  const realData = path.join(realRoot, "mise-data"), realProject = path.join(realRoot, "project");
  const realBin = path.join(realData, "installs/bun", Bun.version, "bin");
  mkdirSync(realBin, { recursive: true }); mkdirSync(realProject, { recursive: true });
  symlinkSync(process.execPath, path.join(realBin, "bun"));
  writeFileSync(path.join(realProject, ".mise.toml"), `[tools]\nbun = "${Bun.version}"\n`);
  writeFileSync(path.join(realProject, "package.json"), JSON.stringify({ name: "real-bun-x" }));
  spawnSync("git", ["init", "-q"], { cwd: realProject });
  binary(
    realProject,
    "node-tool",
    '#!/usr/bin/env node\nconsole.log(JSON.stringify({ runtime: typeof Bun === "undefined" ? "node" : "bun", version: typeof Bun === "undefined" ? process.version : Bun.version, args: process.argv.slice(2) }));\n',
  );
  const executed = spawnSync(process.execPath, [cli, "bun", "x", "node-tool", "--bun", "--", "--version", "src"], {
    cwd: realProject,
    env: { ...process.env, MISE_DATA_DIR: realData },
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(executed.status).toBe(0);
  expect(JSON.parse(executed.stdout)).toEqual({ runtime: "bun", version: Bun.version, args: ["--version", "src"] });
}, 30_000);

test("--cwd cannot reach another checkout, and options must precede --", () => {
  const f = fixture(), other = fixture();
  expect(f.run(["test", "--cwd", other.project]).stderr).toMatch(/--cwd must name a package in this checkout/);
  expect(f.run(["test", "src"]).stderr).toMatch(/after --/);
  expect(f.run(["x", "--log", "biome"]).stderr).toMatch(/Name the executable first/);
  const outside = fixture();
  binary(outside.project, "elsewhere");
  binary(f.project, "linked", "");
  rmSync(path.join(f.project, "node_modules/.bin/linked"));
  symlinkSync(path.join(outside.project, "node_modules/.bin/elsewhere"), path.join(f.project, "node_modules/.bin/linked"));
  expect(f.run(["x", "linked"]).stderr).toMatch(/not an installed binary inside this checkout/);
});
