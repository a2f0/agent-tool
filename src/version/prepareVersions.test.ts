import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BACKEND,
  commitAll,
  commitOnMain,
  FRONTEND,
  git,
  mainOid,
  manifest,
  mergeMain,
  read,
  write,
} from "./version.testUtils";
import { versionPreparationFixture } from "./versionPreparation.testUtils";

describe("prepareVersions CLI", () => {
  test("commits only changed manifests and the matching real Bun lockfile", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const base = mainOid(rootDir);
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    const startHead = commitAll(rootDir, "feat: change frontend");

    const result = fixture.prepare(
      base,
      path.join(rootDir, "packages/windowing"),
    );
    expect(result.code).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt).toEqual({
      schemaVersion: 1,
      baseOid: base,
      startHead,
      headOid: git(rootDir, ["rev-parse", "HEAD"]),
      committed: true,
      lockfileChanged: true,
      versions: [{ manifest: FRONTEND, from: "0.7.101", to: "0.7.102" }],
    });
    expect(git(rootDir, ["log", "-1", "--format=%s"])).toBe(
      "chore: bump package versions",
    );
    expect(
      git(rootDir, ["show", "--format=", "--name-only", "HEAD"]).split("\n"),
    ).toEqual(["bun.lock", FRONTEND]);
    expect(fixture.lintPaths()).toEqual(["bun.lock", FRONTEND]);
    expect(fixture.lockVersion("packages/windowing")).toBe("0.7.102");
    expect(fixture.lockVersion("packages/agent-tool")).toBe("0.2.0");
    expect(read(rootDir, BACKEND)).toBe(manifest("backend", "0.2.0"));
    expect(git(rootDir, ["status", "--porcelain"])).toBe("");
    expect(fixture.check(base).code).toBe(0);
  }, 30_000);

  test("a repeat preserves the reviewed commit without another bump", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const base = mainOid(rootDir);
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    commitAll(rootDir, "feat: change frontend");
    expect(fixture.prepare(base).code).toBe(0);
    const reviewed = git(rootDir, ["rev-parse", "HEAD"]);
    const result = fixture.prepare(base);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      headOid: reviewed,
      committed: false,
      lockfileChanged: false,
      versions: [],
    });
    expect(fixture.lockVersion("packages/windowing")).toBe("0.7.102");
  }, 30_000);

  test("recomputes past a competing base bump after integrating main", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    commitAll(rootDir, "feat: change frontend");
    expect(fixture.prepare(mainOid(rootDir)).code).toBe(0);
    const base = commitOnMain(rootDir, {
      [FRONTEND]: manifest("frontend", "0.7.102"),
      "bun.lock": read(rootDir, "bun.lock"),
      "packages/windowing/src/other.ts": "export const b = 1;\n",
    });
    expect(mergeMain(rootDir)).toBe(0);
    const result = fixture.prepare(base);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).versions).toEqual([
      { manifest: FRONTEND, from: "0.7.102", to: "0.7.103" },
    ]);
    expect(fixture.lockVersion("packages/windowing")).toBe("0.7.103");
    expect(fixture.check(base).code).toBe(0);
  }, 30_000);

  test("prepares a version-only conflict after the merge helper resolves it", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    write(rootDir, FRONTEND, manifest("frontend", "0.7.102"));
    commitAll(rootDir, "feat: change frontend");
    const base = commitOnMain(rootDir, {
      [FRONTEND]: manifest("frontend", "0.7.103"),
    });
    expect(mergeMain(rootDir)).not.toBe(0);
    expect(fixture.prepare(base).code).not.toBe(0);
    expect(fixture.run(["versions", "resolve-conflicts"]).code).toBe(0);
    git(rootDir, ["commit", "-q", "--no-edit"]);
    expect(fixture.prepare(base).code).toBe(0);
    expect(fixture.lockVersion("packages/windowing")).toBe("0.7.104");
    expect(fixture.check(base).code).toBe(0);
  }, 30_000);

  test("refreshes a stale lockfile for a deliberate release and a new package", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const base = mainOid(rootDir);
    write(rootDir, FRONTEND, manifest("frontend", "0.8.0"));
    write(rootDir, "packages/new/package.json", manifest("new", "1.2.3"));
    commitAll(rootDir, "feat: release and add workspace");
    const result = fixture.prepare(base);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      committed: true,
      lockfileChanged: true,
      versions: [],
    });
    expect(fixture.lockVersion("packages/windowing")).toBe("0.8.0");
    expect(fixture.lockVersion("packages/new")).toBe("1.2.3");
    expect(fixture.lintPaths()).toEqual(["bun.lock"]);
  }, 30_000);

  test("refuses to resolve a third-party package added by hand", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const base = mainOid(rootDir);
    write(rootDir, "packages/new/package.json", JSON.stringify({ name: "new", version: "1.2.3", dependencies: { "left-pad": "1.3.0" } }, null, 2) + "\n");
    const head = commitAll(rootDir, "feat: add workspace with a dependency");
    const result = fixture.prepare(base);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("bun.lock does not record packages/new: left-pad@1.3.0");
    expect(git(rootDir, ["rev-parse", "HEAD"])).toBe(head);
  }, 30_000);

  test("refuses a re-sourced, peer, or catalog declaration the lockfile does not record", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const base = mainOid(rootDir);
    const root = JSON.parse(read(rootDir, "package.json"));
    root.catalog = { "left-pad": "1.3.0" };
    root.overrides = { "nested@1.0.0": { child: "2.0.0" } };
    write(rootDir, "package.json", JSON.stringify(root, null, 2) + "\n");
    const frontend = JSON.parse(read(rootDir, FRONTEND));
    frontend.peerDependencies = { react: "^19.0.0" };
    write(rootDir, FRONTEND, JSON.stringify(frontend, null, 2) + "\n");
    commitAll(rootDir, "feat: declare unrecorded packages");
    const result = fixture.prepare(base);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("catalog: left-pad@1.3.0");
    expect(result.stderr).toContain('overrides: nested@1.0.0@{"child":"2.0.0"}');
    expect(result.stderr).toMatch(/packages\/windowing: react@\^19\.0\.0/);
  }, 30_000);

  for (const committed of [false, true]) test(`refuses a ${committed ? "committed" : "prepared"} bump that would send a version-pinned workspace reference to the registry`, () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const frontend = JSON.parse(read(rootDir, FRONTEND));
    const root = JSON.parse(read(rootDir, "package.json"));
    root.dependencies = { [frontend.name]: frontend.version };
    write(rootDir, "package.json", JSON.stringify(root, null, 2) + "\n");
    const install = Bun.spawnSync([process.execPath, "install", "--lockfile-only", "--ignore-scripts"], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
    expect(install.exitCode).toBe(0);
    commitAll(rootDir, "chore: pin the frontend by version");
    const base = commitOnMain(rootDir, { "README.md": "main advanced\n" });
    mergeMain(rootDir);
    if (committed) write(rootDir, FRONTEND, JSON.stringify({ ...frontend, version: "0.8.0" }, null, 2) + "\n");
    else write(rootDir, "packages/windowing/src/app.ts", "export const changed = true;\n");
    const head = commitAll(rootDir, "feat: change frontend");
    const result = fixture.prepare(base);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`The version bump leaves .: ${frontend.name}@${frontend.version} unsatisfied by the workspace`);
    expect(git(rootDir, ["rev-parse", "HEAD"])).toBe(head);
  }, 30_000);

  test("root-only changes produce no version commit", () => {
    const fixture = versionPreparationFixture();
    write(fixture.rootDir, "README.md", "updated\n");
    const head = commitAll(fixture.rootDir, "docs: update root readme");
    const result = fixture.prepare(mainOid(fixture.rootDir));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      headOid: head,
      committed: false,
      versions: [],
    });
    expect(fixture.lintPaths()).toEqual([]);
  }, 30_000);

  test("lockfile refresh disables install lifecycle scripts", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    const root = JSON.parse(read(rootDir, "package.json"));
    root.scripts.postinstall = "bun scripts/install.ts";
    write(rootDir, "package.json", `${JSON.stringify(root)}\n`);
    write(
      rootDir,
      "scripts/install.ts",
      'import { writeFileSync } from "node:fs";\nwriteFileSync("README.md", "install script ran\\n");\n',
    );
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    commitAll(rootDir, "feat: change frontend");
    const result = fixture.prepare(mainOid(rootDir));
    expect(result.code).toBe(0);
    expect(read(rootDir, "README.md")).toBe("demo\n");
    expect(git(rootDir, ["status", "--porcelain"])).toBe("");
  }, 30_000);

  test("a null lockfile policy commits only manifests and never runs Bun", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    write(rootDir, "agent-tool.json", `${JSON.stringify({ schemaVersion: 1, versions: { lockfile: null } })}\n`);
    git(rootDir, ["rm", "-q", "bun.lock"]);
    const base = commitAll(rootDir, "chore: drop lockfile");
    git(rootDir, ["branch", "-f", "main", "HEAD"]);
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    commitAll(rootDir, "feat: change frontend");
    const tools = mkdtempSync(path.join(tmpdir(), "agent-tool-no-bun-"));
    try {
      writeFileSync(path.join(tools, "bun"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
      const result = fixture.run(["versions", "prepare", base], rootDir, {
        PATH: `${tools}${path.delimiter}${process.env.PATH}`,
      });
      expect(result.stderr).not.toContain("failed");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ committed: true, lockfileChanged: false });
      expect(git(rootDir, ["show", "--format=", "--name-only", "HEAD"])).toBe(FRONTEND);
    } finally {
      rmSync(tools, { recursive: true, force: true });
    }
  }, 30_000);

  test("rejects a commit message outside the subject policy before changing anything", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    write(rootDir, "agent-tool.json", `${JSON.stringify({ schemaVersion: 1, versions: { commitMessage: "bump versions" } })}\n`);
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    const head = commitAll(rootDir, "feat: change frontend");
    const result = fixture.prepare(mainOid(rootDir));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("conventional type");
    expect(git(rootDir, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(rootDir, ["status", "--porcelain"])).toBe("");
  }, 30_000);

  test("versions the root package, which bun.lock records without a version", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    write(
      rootDir,
      "agent-tool.json",
      `${JSON.stringify({ schemaVersion: 1, versions: { packages: ["."] } })}\n`,
    );
    const rootManifest = read(rootDir, "package.json").replace(
      '"private": true,',
      '"version": "1.0.0",\n  "private": true,',
    );
    write(rootDir, "package.json", rootManifest);
    const base = commitAll(rootDir, "chore: version the root package");
    write(rootDir, "scripts/lint.ts", "export {};\n");
    commitAll(rootDir, "feat: change the root package");

    const result = fixture.prepare(base);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      committed: true,
      versions: [{ manifest: "package.json", from: "1.0.0", to: "1.0.1" }],
    });
    expect(read(rootDir, "package.json")).toBe(
      rootManifest.replace('"version": "1.0.0"', '"version": "1.0.1"'),
    );
    expect(read(rootDir, FRONTEND)).toBe(manifest("frontend", "0.7.101"));
    expect(git(rootDir, ["status", "--porcelain"])).toBe("");
    expect(fixture.check(base).code).toBe(0);
  }, 30_000);

  test("resolves Bun from .mise.toml via mise installs before PATH and prepends it for validation scripts", () => {
    const fixture = versionPreparationFixture();
    const { rootDir } = fixture;
    write(rootDir, ".mise.toml", `[tools]\nbun = "${Bun.version}"\n`);
    write(
      rootDir,
      "scripts/lint.ts",
      `import { writeFileSync } from "node:fs";
if (process.argv.slice(2).join(" ") !== "--staged") process.exit(41);
writeFileSync(".git/lint-bun-path.log", Bun.which("bun") ?? "");
`,
    );
    write(rootDir, ".git/hooks/pre-commit", "#!/bin/sh\ncommand -v bun > .git/hook-bun-path.log\n");
    chmodSync(path.join(rootDir, ".git/hooks/pre-commit"), 0o755);
    commitAll(rootDir, "chore: pin bun in mise config");
    const base = git(rootDir, ["rev-parse", "HEAD"]);
    git(rootDir, ["branch", "-f", "main", "HEAD"]);
    write(rootDir, "packages/windowing/src/app.ts", "export const a = 1;\n");
    commitAll(rootDir, "feat: change frontend");

    const scratch = mkdtempSync(path.join(tmpdir(), "agent-tool-mise-prepare-"));
    try {
      const miseData = path.join(scratch, "mise-data");
      const miseBunBin = path.join(miseData, "installs/bun", Bun.version, "bin");
      mkdirSync(miseBunBin, { recursive: true });
      symlinkSync(process.execPath, path.join(miseBunBin, "bun"));
      // Ambient PATH puts a broken bun first; versions prepare must ignore it and use the mise pin.
      const wrongBin = path.join(scratch, "wrong-bin");
      mkdirSync(wrongBin, { recursive: true });
      writeFileSync(path.join(wrongBin, "bun"), "#!/bin/sh\nexit 97\n");
      chmodSync(path.join(wrongBin, "bun"), 0o755);

      const result = fixture.run(["versions", "prepare", base], rootDir, {
        MISE_DATA_DIR: miseData,
        PATH: `${wrongBin}${path.delimiter}${process.env.PATH}`,
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        committed: true,
        lockfileChanged: true,
        versions: [{ manifest: FRONTEND, from: "0.7.101", to: "0.7.102" }],
      });
      expect(fixture.lockVersion("packages/windowing")).toBe("0.7.102");
      expect(read(rootDir, ".git/lint-bun-path.log")).toBe(path.join(miseBunBin, "bun"));
      expect(read(rootDir, ".git/hook-bun-path.log").trim()).toBe(path.join(miseBunBin, "bun"));

      // A pin that is neither installed in mise nor matching PATH fails clearly without changing HEAD.
      write(rootDir, ".mise.toml", `[tools]\nbun = "0.0.1"\n`);
      write(rootDir, "packages/windowing/src/app.ts", "export const a = 2;\n");
      const beforeMissing = commitAll(rootDir, "chore: pin uninstalled bun");
      const missing = fixture.run(["versions", "prepare", base], rootDir, {
        MISE_DATA_DIR: miseData,
      });
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("Bun 0.0.1 from the mise config is not installed");
      expect(git(rootDir, ["rev-parse", "HEAD"])).toBe(beforeMissing);
      expect(git(rootDir, ["status", "--porcelain"])).toBe("");

      // With lockfile: null and no bun validator, an unsupported .mise.toml pin warns for commit hooks instead of aborting.
      write(rootDir, "agent-tool.json", `${JSON.stringify({ schemaVersion: 1, versions: { lockfile: null } })}\n`);
      write(rootDir, ".mise.toml", `[tools]\nbun = "latest"\n`);
      git(rootDir, ["rm", "-q", "bun.lock"]);
      write(rootDir, ".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
      const nullBase = commitAll(rootDir, "chore: drop lockfile with unsupported bun pin");
      git(rootDir, ["branch", "-f", "main", "HEAD"]);
      write(rootDir, "packages/windowing/src/app.ts", "export const a = 3;\n");
      commitAll(rootDir, "feat: change without bun lockfile");
      const warned = fixture.run(["versions", "prepare", nullBase], rootDir, { MISE_DATA_DIR: miseData });
      expect(warned.code).toBe(0);
      expect(warned.stderr).toContain("Warning: could not resolve pinned Bun for commit hooks");
      expect(JSON.parse(warned.stdout)).toMatchObject({ committed: true, lockfileChanged: false });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
