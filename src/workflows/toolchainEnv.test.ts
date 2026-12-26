import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  formatToolchainEnvShell,
  miseToolDirName,
  resolveMiseInstallsRoot,
  resolveToolchainEnv,
  shellQuote,
} from "./toolchainEnv";

const cli = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix = "toolchain-env-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function makeExecutable(file: string, content = "#!/bin/sh\necho ok\n"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  chmodSync(file, 0o755);
}

test("miseToolDirName converts aqua, github, cargo, pipx, and CamelCase slugs like mise", () => {
  expect(miseToolDirName("bun")).toBe("bun");
  expect(miseToolDirName("1password")).toBe("1password");
  expect(miseToolDirName("aqua:WebAssembly/binaryen")).toBe("aqua-web-assembly-binaryen");
  expect(miseToolDirName("aqua:EmbarkStudios/cargo-deny")).toBe("aqua-embark-studios-cargo-deny");
  expect(miseToolDirName("aqua:bufbuild/buf")).toBe("aqua-bufbuild-buf");
  expect(miseToolDirName("aqua:jqlang/jq")).toBe("aqua-jqlang-jq");
  expect(miseToolDirName("cargo:cargo-ndk")).toBe("cargo-cargo-ndk");
  expect(miseToolDirName("github:oasdiff/oasdiff")).toBe("github-oasdiff-oasdiff");
  expect(miseToolDirName("github:leanprover/lean4")).toBe("github-leanprover-lean4");
  expect(miseToolDirName("pipx:ansible-lint")).toBe("pipx-ansible-lint");
});

test("resolveMiseInstallsRoot follows MISE_DATA_DIR -> XDG_DATA_HOME -> HOME precedence", () => {
  expect(resolveMiseInstallsRoot({ MISE_DATA_DIR: "/m/data", XDG_DATA_HOME: "/x/data", HOME: "/h" })).toBe("/m/data/installs");
  expect(resolveMiseInstallsRoot({ XDG_DATA_HOME: "/x/data", HOME: "/h" })).toBe("/x/data/mise/installs");
  expect(resolveMiseInstallsRoot({ HOME: "/h" })).toBe("/h/.local/share/mise/installs");
});

test("resolveToolchainEnv resolves all real mise layouts and keeps empty/uninstalled dirs off PATH", () => {
  const root = tempDir();
  const project = path.join(root, "project");
  const miseData = path.join(root, "mise-data");
  const installs = path.join(miseData, "installs");
  mkdirSync(project, { recursive: true });

  // 1. Direct bin/ layout (bun)
  makeExecutable(path.join(installs, "bun/1.5.0/bin/bun"));
  // 2. Direct executable dir (aqua:jqlang/jq)
  makeExecutable(path.join(installs, "aqua-jqlang-jq/1.8.2/jq"));
  // 3. Nested <subdir>/bin with CamelCase aqua slug (aqua:WebAssembly/binaryen)
  makeExecutable(path.join(installs, "aqua-web-assembly-binaryen/134.a/binaryen-version_134.a/bin/wasm-opt"));
  // 4. Nested <subdir>/<executable> (shellcheck-v0.12.0/shellcheck)
  makeExecutable(path.join(installs, "shellcheck/0.12.0/shellcheck-v0.12.0/shellcheck"));
  writeFileSync(path.join(installs, "shellcheck/0.12.0/shellcheck-v0.12.0/README.txt"), "readme\n");
  // 5. Object pin syntax ({ version = "..." })
  makeExecutable(path.join(installs, "github-tlaplus-tlaplus/1.7.4/tla2tools.jar"));
  // 6. pipx ~uv~ suffixed version directory
  makeExecutable(path.join(installs, "pipx-ansible-lint/26.10.1~uv~abc123/bin/ansible-lint"));
  // 7. Empty install directory (like 1password/2.32.1) -> must be reported missing, NOT on PATH
  mkdirSync(path.join(installs, "1password/2.32.1"), { recursive: true });
  // 8. Directory with only non-executable docs -> must be reported missing, NOT on PATH
  mkdirSync(path.join(installs, "docs-only/1.0.0"), { recursive: true });
  writeFileSync(path.join(installs, "docs-only/1.0.0/README.md"), "no binaries\n");
  // 9. Symlinked rust version dir pointing at external cargo bin
  const fakeCargoBin = path.join(root, "fake-cargo/bin");
  makeExecutable(path.join(fakeCargoBin, "cargo"));
  mkdirSync(path.join(installs, "rust"), { recursive: true });
  symlinkSync(fakeCargoBin, path.join(installs, "rust/1.99.1"));

  writeFileSync(
    path.join(project, ".mise.toml"),
    [
      "[tools]",
      'bun = "1.5.0"',
      '"aqua:jqlang/jq" = "1.8.2"',
      '"aqua:WebAssembly/binaryen" = "134.a"',
      'shellcheck = "0.12.0"',
      '"github:tlaplus/tlaplus" = { version = "1.7.4", asset_pattern = "tla2tools.jar" }',
      '"pipx:ansible-lint" = "26.10.1"',
      'rust = "1.99.1"',
      '"1password" = "2.32.1"',
      '"docs-only" = "1.0.0"',
      'ruby = "4.0.10"',
      'bad = "../escape"',
    ].join("\n") + "\n",
  );

  const report = resolveToolchainEnv(project, { MISE_DATA_DIR: miseData });
  expect(report.file).toBe(path.join(project, ".mise.toml"));
  expect(report.installsRoot).toBe(installs);
  expect(report.rustToolchain).toBe("1.99.1");
  expect(report.pathDirs).toEqual([
    path.join(installs, "bun/1.5.0/bin"),
    path.join(installs, "aqua-jqlang-jq/1.8.2"),
    path.join(installs, "aqua-web-assembly-binaryen/134.a/binaryen-version_134.a/bin"),
    path.join(installs, "shellcheck/0.12.0/shellcheck-v0.12.0"),
    path.join(installs, "github-tlaplus-tlaplus/1.7.4"),
    path.join(installs, "pipx-ansible-lint/26.10.1~uv~abc123/bin"),
    path.join(installs, "rust/1.99.1"),
  ]);
  expect(report.pathPrefix).toBe(report.pathDirs.join(path.delimiter));
  expect(report.missingTools).toEqual([
    { name: "1password", version: "2.32.1", reason: "Install directory contains no executables." },
    { name: "docs-only", version: "1.0.0", reason: "Install directory contains no executables." },
    { name: "ruby", version: "4.0.10", reason: "Not installed under mise installs root." },
    { name: "bad", version: "../escape", reason: "Unsupported pin syntax." },
  ]);
  expect(report.pathDirs.some(dir => dir.includes("1password") || dir.includes("docs-only") || dir.includes("ruby"))).toBe(false);
});

test("resolveToolchainEnv falls back to mise.toml and prioritizes rust-toolchain.toml over .mise.toml rust pin", () => {
  const root = tempDir();
  const project = path.join(root, "project");
  const xdg = path.join(root, "xdg");
  makeExecutable(path.join(xdg, "mise/installs/bun/1.5.0/bin/bun"));
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, "mise.toml"), '[tools]\nbun = "1.5.0"\nrust = "1.99.1"\n');
  writeFileSync(path.join(project, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.101.0"\ntargets = ["wasm32-unknown-unknown"]\n');

  const report = resolveToolchainEnv(project, { XDG_DATA_HOME: xdg });
  expect(report.file).toBe(path.join(project, "mise.toml"));
  expect(report.installsRoot).toBe(path.join(xdg, "mise/installs"));
  expect(report.rustToolchain).toBe("1.101.0");
  expect(report.pathDirs).toEqual([path.join(xdg, "mise/installs/bun/1.5.0/bin")]);

  // Without any .mise.toml / mise.toml, rust-toolchain.toml alone still populates rustToolchain.
  const rustOnly = tempDir();
  writeFileSync(path.join(rustOnly, "rust-toolchain.toml"), '[toolchain]\nchannel = "nightly-2026-12-01"\n');
  const rustReport = resolveToolchainEnv(rustOnly, { XDG_DATA_HOME: xdg });
  expect(rustReport.file).toBeNull();
  expect(rustReport.pathDirs).toEqual([]);
  expect(rustReport.pathPrefix).toBe("");
  expect(rustReport.rustToolchain).toBe("nightly-2026-12-01");
  expect(formatToolchainEnvShell(rustReport)).toBe("export RUSTUP_TOOLCHAIN='nightly-2026-12-01'\n");
  // Non-rustup mise aliases like `rust = "latest"` must not be exported as RUSTUP_TOOLCHAIN.
  const latestRust = tempDir();
  writeFileSync(path.join(latestRust, ".mise.toml"), '[tools]\nrust = "latest"\n');
  expect(resolveToolchainEnv(latestRust, { XDG_DATA_HOME: xdg }).rustToolchain).toBeNull();
  for (const valid of ["stable", "beta", "nightly", "nightly-2026-12-01", "1.99", "1.99.1"]) {
    const dir = tempDir();
    writeFileSync(path.join(dir, ".mise.toml"), `[tools]\nrust = "${valid}"\n`);
    expect(resolveToolchainEnv(dir, { XDG_DATA_HOME: xdg }).rustToolchain).toBe(valid);
  }
});

test("shell formatting safely escapes single quotes and special shell characters", () => {
  expect(shellQuote("plain/path")).toBe("'plain/path'");
  expect(shellQuote("/tmp/o'brien/$HOME/bin")).toBe("'/tmp/o'\\''brien/$HOME/bin'");

  const root = tempDir();
  const trickyData = path.join(root, "mise's $data");
  const project = path.join(root, "project");
  mkdirSync(project, { recursive: true });
  const binDir = path.join(trickyData, "installs/bun/1.5.0/bin");
  makeExecutable(path.join(binDir, "bun"));
  writeFileSync(path.join(project, ".mise.toml"), '[tools]\nbun = "1.5.0"\n');
  writeFileSync(path.join(project, "rust-toolchain.toml"), "[toolchain]\nchannel = \"1.101.0\"\n");

  const report = resolveToolchainEnv(project, { MISE_DATA_DIR: trickyData });
  const script = formatToolchainEnvShell(report);
  expect(script).toBe(
    `export PATH=${shellQuote(binDir)}:"$PATH"\nexport RUSTUP_TOOLCHAIN='1.101.0'\n`,
  );

  // Evaluate the emitted script in a real POSIX shell to verify quoting survives spaces, quotes, and $.
  const evaluated = spawnSync("/bin/sh", ["-c", `${script}printf '%s\\n%s\\n' "$PATH" "$RUSTUP_TOOLCHAIN"`], {
    env: { PATH: "/usr/bin:/bin" },
    encoding: "utf8",
  });
  expect(evaluated.status).toBe(0);
  expect(evaluated.stdout).toBe(`${binDir}:/usr/bin:/bin\n1.101.0\n`);
});

test("CLI toolchain env outputs shell exports by default, JSON with --json, and rejects unknown flags", () => {
  const root = tempDir();
  const project = path.join(root, "repo");
  const miseData = path.join(root, "mise");
  mkdirSync(project, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project });
  makeExecutable(path.join(miseData, "installs/bun/1.5.0/bin/bun"));
  writeFileSync(path.join(project, ".mise.toml"), '[tools]\nbun = "1.5.0"\nruby = "4.0.10"\n');
  writeFileSync(path.join(project, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.101.0"\n');

  const env = { ...process.env, MISE_DATA_DIR: miseData, AGENT_TOOL_CONFIG: "" };
  const shellResult = spawnSync(process.execPath, [cli, "toolchain", "env"], { cwd: project, env, encoding: "utf8", timeout: 15_000 });
  expect(shellResult.status).toBe(0);
  const expectedBin = path.join(miseData, "installs/bun/1.5.0/bin");
  expect(shellResult.stdout).toBe(`export PATH='${expectedBin}':"$PATH"\nexport RUSTUP_TOOLCHAIN='1.101.0'\n`);
  // Missing tools warn on stderr while keeping stdout safe for shell eval.
  expect(shellResult.stderr).toContain("toolchain env: missing ruby@4.0.10 (Not installed under mise installs root.)");

  const jsonResult = spawnSync(process.execPath, [cli, "toolchain", "env", "--json"], { cwd: project, env, encoding: "utf8", timeout: 15_000 });
  expect(jsonResult.status).toBe(0);
  const parsed = JSON.parse(jsonResult.stdout);
  expect(parsed).toMatchObject({
    installsRoot: path.join(miseData, "installs"),
    pathDirs: [expectedBin],
    pathPrefix: expectedBin,
    rustToolchain: "1.101.0",
    missingTools: [{ name: "ruby", version: "4.0.10", reason: "Not installed under mise installs root." }],
  });

  const badFlag = spawnSync(process.execPath, [cli, "toolchain", "env", "--unknown"], { cwd: project, env, encoding: "utf8", timeout: 15_000 });
  expect(badFlag.status).toBe(1);
  expect(badFlag.stderr).toContain("Usage: toolchain env [--json]");
}, 30_000);
