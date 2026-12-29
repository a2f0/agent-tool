import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTargets as cleanupTargets } from "../../space/targets";
import { gitIn, gitInit, tempDir, useCheckoutFixtures, write } from "../../system/checkouts.testUtils";
import { drainGroup, type Runner } from "./capture";
import { sharedStore } from "./clones";
import { parseOptions, screenshotsStore as main } from "./command";
import { applyLink, link, linkState } from "./link";
import { acquireLock } from "./lock";
import { claimNamespace, existingCase, githubRepo, targetFor, updateOwner } from "./namespace";
import { type CaptureRecord, type RecordEvent, type RecordFields, readRecord, relation, transition, validRecord } from "./record";
import { LINK, LOCK, storeDir, VIDEOS_STORE } from "./store";
import { artifactsRoot, resolveTargets } from "./targets";

useCheckoutFixtures();
// Fixtures name repositories that do not exist on GitHub; resolve them from their URLs.
const savedNoGh = process.env.MATRIX_ARTIFACTS_NO_GH;
beforeAll(() => {
  process.env.MATRIX_ARTIFACTS_NO_GH = "1";
});
afterAll(() => {
  if (savedNoGh === undefined) delete process.env.MATRIX_ARTIFACTS_NO_GH;
  else process.env.MATRIX_ARTIFACTS_NO_GH = savedNoGh;
});

/** A matrix workspace beside its store, with a checkout that captures and one that does not. */
function workspace(ignore = ".screenshots\n"): { home: string; root: string; app: string } {
  const home = realpathSync(tempDir("take-screenshots"));
  const root = path.join(home, "matrix");
  write(root, { "matrix.json": "{}" });
  const app = repo(path.join(root, "checkouts", "app"), ignore);
  repo(path.join(root, "checkouts", "lib"), ignore, {});
  gitInit(root);
  return { home, root, app };
}

function repo(root: string, ignore: string, scripts: Record<string, string> = { screenshots: "echo capture" }): string {
  mkdirSync(root, { recursive: true });
  gitInit(root);
  write(root, {
    ".gitignore": ignore,
    "package.json": JSON.stringify({ scripts }),
  });
  gitIn(root, "add", ".");
  gitIn(root, "commit", "-qm", "init");
  gitIn(root, "remote", "add", "origin", "git@github.com:a2f0/app.git");
  return root;
}

/** A process's group id, from ps. */
function processGroup(pid: number): number {
  const value = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
  if (!Number.isInteger(value) || value <= 0) throw new Error(`cannot read the process group of ${pid}`);
  return value;
}

const output: string[] = [];
const print = (text: string) => {
  output.push(text);
};

describe("agent-tool screenshots store", () => {
  test("names projects by GitHub repository and stores them beside the workspace", async () => {
    expect(githubRepo("git@github.com:a2f0/a2f0.net.git")).toBe("a2f0/a2f0.net");
    expect(githubRepo("https://github.com/a2f0/nc")).toBe("a2f0/nc");
    expect(githubRepo("/srv/git/app.git")).toBeUndefined();
    expect(githubRepo("ssh://git@github.com/a2f0/app.git")).toBe("a2f0/app");
    expect(githubRepo("https://token@github.com/a2f0/app.git")).toBe("a2f0/app");
    for (const url of [
      "https://evilgithub.com/a2f0/app.git",
      "git@github.com.evil.io:a2f0/app.git",
      "https://github.com.evil.io/a2f0/app",
      "https://evil.io/github.com/a2f0/app",
    ]) {
      expect(githubRepo(url)).toBeUndefined();
    }
    const { home, root, app } = workspace();
    expect(artifactsRoot(root, {})).toBe(path.join(home, "matrix-artifacts"));
    expect(artifactsRoot(app, {})).toBe(path.join(home, "matrix-artifacts"));
    expect(artifactsRoot(app, { MATRIX_ARTIFACTS_DIR: "/elsewhere" })).toBe("/elsewhere");
    // A clone outside any workspace keeps the store beside itself.
    expect(artifactsRoot(path.join(home, "app2"), {})).toBe(path.join(home, "matrix-artifacts"));
    expect(targetFor(app)).toMatchObject({ project: "app", repo: "a2f0/app" });
    // Only checkouts that capture are selected by default.
    expect(resolveTargets(root, []).targets.map(target => target.name)).toEqual(["app"]);
  }, 30_000);

  test("resolves named repositories exactly as space does", () => {
    const { home, root, app } = workspace();
    const lib = path.join(root, "checkouts", "lib");
    const outside = repo(path.join(home, "outside"), ".screenshots\n");
    symlinkSync(outside, path.join(home, "outside-link"));
    const rows: Array<{ cwd: string; names: string[]; roots?: string[]; error?: string }> = [
      { cwd: root, names: ["app"], roots: [app] },
      { cwd: root, names: ["a2f0/app"], roots: [app] },
      { cwd: root, names: ["lib", "app", "lib"], roots: [lib, app] },
      { cwd: root, names: ["checkouts/app"], roots: [app] },
      { cwd: root, names: [outside], roots: [outside] },
      { cwd: home, names: ["outside-link"], roots: [outside] },
      { cwd: outside, names: [], roots: [outside] },
      { cwd: outside, names: ["app"], error: "app is neither a checkout name nor a path inside a git repository" },
      { cwd: root, names: ["missing"], error: "missing is neither a checkout name nor a path inside a git repository" },
      { cwd: home, names: [], error: "is not inside a git repository; name one" },
    ];
    for (const { cwd, names, roots, error } of rows) {
      for (const resolve of [resolveTargets, cleanupTargets]) {
        if (error) expect(() => resolve(cwd, names)).toThrow(error);
        else expect(resolve(cwd, names).targets.map(target => target.root)).toEqual(roots!);
      }
    }
  }, 30_000);

  test("links a clone with a relative, ignored symlink, and only when a plain pattern ignores it", async () => {
    const { home, app } = workspace();
    const target = targetFor(app);
    const artifacts = path.join(home, "matrix-artifacts");
    expect(link(target, artifacts, false)).toMatchObject({ before: "missing", action: "link" });
    expect(lstatSync(path.join(app, LINK), { throwIfNoEntry: false })).toBeUndefined();
    expect(link(target, artifacts, true)).toMatchObject({ action: "link", applied: true });
    expect(readlinkSync(path.join(app, LINK))).toBe("../../../matrix-artifacts/app/screenshots");
    expect(linkState(target, artifacts)).toEqual({ state: "linked" });
    expect(gitIn(app, "status", "--porcelain")).toBe("");
    expect(link(target, artifacts, true)).toMatchObject({ before: "linked" });

    const slashed = workspace(".screenshots/\n");
    expect(link(targetFor(slashed.app), path.join(slashed.home, "matrix-artifacts"), true).blocked).toContain("without a trailing slash");
  }, 30_000);

  test("moves an existing capture into an empty store, and refuses to merge two captures", async () => {
    const { home, app } = workspace();
    const artifacts = path.join(home, "matrix-artifacts");
    write(app, { ".screenshots/web/home.png": "old" });
    expect(link(targetFor(app), artifacts, true)).toMatchObject({ before: "directory", action: "move-and-link", applied: true });
    expect(readFileSync(path.join(artifacts, "app/screenshots/web/home.png"), "utf8")).toBe("old");

    const second = repo(path.join(home, "app2"), ".screenshots\n");
    write(second, { ".screenshots/web/home.png": "other" });
    expect(link(targetFor(second), artifacts, true).blocked).toContain("store already holds another");
    expect(readFileSync(path.join(second, ".screenshots/web/home.png"), "utf8")).toBe("other");
    // --supersede keeps the clone's capture beside the store, never deleting it.
    const moved = link(targetFor(second), artifacts, true, true, new Date("2026-10-30T12:00:00.000Z"));
    expect(moved).toMatchObject({
      action: "supersede-and-link",
      applied: true,
      superseded: path.join(artifacts, "app/superseded/app2-2026-10-30T12-00-00-000Z"),
    });
    expect(readFileSync(path.join(moved.superseded!, "web/home.png"), "utf8")).toBe("other");
    expect(readFileSync(path.join(second, ".screenshots/web/home.png"), "utf8")).toBe("old");

    const stray = repo(path.join(home, "app3"), ".screenshots\n");
    symlinkSync("/tmp", path.join(stray, LINK));
    expect(link(targetFor(stray), artifacts, true).blocked).toContain("already links to");

    // An empty directory is replaced; a file is refused; a superseded path that exists already is never overwritten.
    const empty = repo(path.join(home, "app4"), ".screenshots\n");
    mkdirSync(path.join(empty, LINK));
    expect(link(targetFor(empty), artifacts, false)).toMatchObject({ before: "directory", action: "replace-empty-directory" });
    expect(link(targetFor(empty), artifacts, true)).toMatchObject({ action: "replace-empty-directory", applied: true });
    expect(linkState(targetFor(empty), artifacts)).toEqual({ state: "linked" });
    const plain = repo(path.join(home, "app5"), ".screenshots\n");
    writeFileSync(path.join(plain, LINK), "x");
    expect(link(targetFor(plain), artifacts, true)).toEqual({
      name: "app5",
      project: "app",
      store: path.join(artifacts, "app/screenshots"),
      before: "other",
      blocked: ".screenshots is neither a directory nor a link",
    });
    const again = repo(path.join(home, "app6"), ".screenshots\n");
    write(again, { ".screenshots/web/home.png": "again" });
    const when = new Date("2026-10-30T12:00:00.000Z");
    mkdirSync(path.join(artifacts, "app/superseded/app6-2026-10-30T12-00-00-000Z"), { recursive: true });
    expect(link(targetFor(again), artifacts, true, true, when).blocked).toBe(
      `${path.join(artifacts, "app/superseded/app6-2026-10-30T12-00-00-000Z")} already exists; run link again`,
    );
    expect(readFileSync(path.join(again, ".screenshots/web/home.png"), "utf8")).toBe("again");
    expect(link(targetFor(again), path.join(again, "store"), false).blocked).toBe(`the store ${path.join(again, "store")} is inside the repository`);
  }, 30_000);

  test("captures under a lock, records provenance, and every linked clone sees it", async () => {
    const { home, root, app } = workspace();
    const artifacts = path.join(home, "matrix-artifacts");
    expect(await main(["link", "--apply"], root, undefined, print)).toBe(0);
    const clone = repo(path.join(home, "app-day-to-day"), ".screenshots\n");
    gitIn(clone, "fetch", "-q", app, "main");
    gitIn(clone, "reset", "-q", "--hard", "FETCH_HEAD");
    expect(await main(["link", "--apply"], clone, undefined, print)).toBe(0);

    const runs: string[][] = [];
    const runner: Runner = {
      async capture(cwd, args, env) {
        runs.push(args);
        expect(env.SCREENSHOT_OUTPUT_DIR).toBe(path.join(cwd, LINK));
        expect(existsSync(path.join(artifacts, "app", LOCK))).toBe(true);
        expect(readRecord(storeDir(targetFor(cwd), artifacts))?.status).toBe("running");
        write(cwd, { ".screenshots/web/light/home.png": "png" });
        return { code: 0 };
      },
    };
    expect(await main(["capture", "app"], root, runner, print)).toBe(0);
    expect(runs).toEqual([]);
    expect(await main(["capture", "app", "--apply"], root, runner, print)).toBe(0);
    expect(await main(["capture", "app", "--apply", "--", "--project=web"], root, runner, print)).toBe(0);
    expect(runs).toEqual([[], ["--project=web"]]);
    expect(existsSync(path.join(artifacts, "app", LOCK))).toBe(false);
    const record = readRecord(path.join(artifacts, "app/screenshots"))!;
    expect(record).toMatchObject({
      status: "complete",
      project: "app",
      repo: "a2f0/app",
      commit: gitIn(app, "rev-parse", "HEAD"),
      branch: "main",
      dirty: false,
      args: ["--project=web"],
      exitCode: 0,
    });
    expect(readFileSync(path.join(clone, ".screenshots/web/light/home.png"), "utf8")).toBe("png");
    write(clone, { "src/next.ts": "x" });
    gitIn(clone, "add", ".");
    gitIn(clone, "commit", "-qm", "next");
    expect(relation(clone, record.commit)).toEqual({ relation: "behind", commits: 1 });
    expect(relation(app, record.commit)).toEqual({ relation: "current" });

    // Another owner's repository of the same name cannot write into this namespace.
    const fork = repo(path.join(home, "fork", "app"), ".screenshots\n");
    gitIn(fork, "remote", "set-url", "origin", "git@github.com:someone/app.git");
    expect(link(targetFor(fork), artifacts, true).blocked).toContain("holds captures of a2f0/app");
    // A linked clone whose origin moves to a same-named fork stops matching, in link and status alike.
    gitIn(clone, "remote", "set-url", "origin", "git@github.com:someone/app.git");
    expect(link(targetFor(clone), artifacts, false).blocked).toContain("not someone/app");
    expect(await main(["status", "--json"], clone, undefined, print)).toBe(1);
    expect(JSON.parse(output.at(-1)!).entries[0].foreign).toContain("not someone/app");
    await expect(main(["capture", "--apply"], clone, undefined, print)).rejects.toThrow("not someone/app");
    gitIn(clone, "remote", "set-url", "origin", "git@github.com:a2f0/app.git");
    // An empty namespace is reserved by the first repository that links it.
    const other = path.join(home, "other-artifacts");
    rmSync(path.join(app, LINK));
    expect(link(targetFor(app), other, true)).toMatchObject({ applied: true });
    rmSync(path.join(app, LINK));
    expect(link(targetFor(fork), other, true).blocked).toContain("holds captures of a2f0/app, not someone/app");
    // Without a GitHub origin the namespace must be named.
    gitIn(fork, "remote", "set-url", "origin", "/srv/git/app.git");
    expect(() => targetFor(fork, undefined, () => undefined)).toThrow("pass --project");
    expect(targetFor(fork, "app-local", () => undefined)).toMatchObject({ project: "app-local" });
    // GitHub's current name wins over a pre-rename or differently cased remote.
    gitIn(fork, "remote", "set-url", "origin", "git@github.com:a2f0/Stealth.git");
    expect(targetFor(fork, undefined, (_root, parsed) => (parsed === "a2f0/Stealth" ? "a2f0/balebase" : undefined))).toMatchObject({
      project: "balebase",
      repo: "a2f0/balebase",
    });
    gitIn(fork, "remote", "set-url", "origin", "git@github.com:A2F0/App.git");
    expect(link(targetFor(fork), artifacts, false).blocked).toBeUndefined();
  }, 30_000);

  test("partial captures keep the merge state of the images they keep", async () => {
    const { app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const ok: Runner = { capture: async () => ({ code: 0 }) };
    // No origin/HEAD here, so merged is unknown (null); a full capture records that.
    expect(await main(["capture", "--apply"], app, ok, print)).toBe(0);
    const store = storeDir(targetFor(app), artifactsRoot(app));
    expect(readRecord(store)?.merged).toBeNull();
    gitIn(app, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
    expect(await main(["capture", "--apply", "--", "--project=web"], app, ok, print)).toBe(0);
    expect(readRecord(store)).toMatchObject({ merged: null, over: { status: "complete" } });
    expect(await main(["capture", "--apply"], app, ok, print)).toBe(0);
    expect(readRecord(store)?.merged).toBe(true);
  }, 30_000);

  test("refuses dirty trees and unlinked clones, and records failed captures", async () => {
    const { home, app } = workspace();
    // A clone holding its own capture is not linked automatically, even into an empty store: a person decides.
    write(app, { ".screenshots/web/home.png": "own" });
    await expect(main(["capture", "--apply"], app, undefined, print)).rejects.toThrow("not linked");
    rmSync(path.join(app, LINK), { recursive: true });
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    write(app, { "src/wip.ts": "x" });
    await expect(main(["capture", "--apply"], app, undefined, print)).rejects.toThrow("local changes");
    rmSync(path.join(app, "src"), { recursive: true });
    // A git check that fails is not evidence of a clean tree.
    const index = readFileSync(path.join(app, ".git/index"));
    writeFileSync(path.join(app, ".git/index"), "corrupt");
    await expect(main(["capture", "--apply"], app, undefined, print)).rejects.toThrow("cannot tell whether it has local changes");
    writeFileSync(path.join(app, ".git/index"), index);
    // Edits hidden behind assume-unchanged or skip-worktree still count.
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      gitIn(app, "update-index", flag, "package.json");
      await expect(main(["capture", "--apply"], app, undefined, print)).rejects.toThrow("local changes");
      gitIn(app, "update-index", flag.replace("--", "--no-"), "package.json");
    }
    // A submodule whose changes configuration hides still counts.
    const inner = repo(path.join(home, "inner"), "");
    gitIn(app, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "inner");
    gitIn(app, "commit", "-qm", "submodule");
    gitIn(app, "config", "diff.ignoreSubmodules", "all");
    write(path.join(app, "inner"), { "change.txt": "x" });
    await expect(main(["capture", "--apply"], app, undefined, print)).rejects.toThrow("local changes");
    rmSync(path.join(app, "inner/change.txt"));
    // A partial capture into a store with no record keeps images of unknown provenance.
    expect(await main(["capture", "--apply", "--", "--project=web"], app, { capture: async () => ({ code: 0 }) }, print)).toBe(1);
    expect(readRecord(path.join(home, "matrix-artifacts/app/screenshots"))?.status).toBe("incomplete");

    expect(await main(["capture", "--apply"], app, { capture: async () => ({ code: 1 }) }, print)).toBe(1);
    const store = path.join(home, "matrix-artifacts/app/screenshots");
    expect(readRecord(store)).toMatchObject({ status: "failed", exitCode: 1 });

    // A capture that deletes the link and writes a real directory never reaches the store.
    const replacing: Runner = {
      async capture(cwd) {
        rmSync(path.join(cwd, LINK));
        write(cwd, { ".screenshots/web/a.png": "x" });
        return { code: 0 };
      },
    };
    expect(await main(["capture", "--apply"], app, replacing, print)).toBe(1);
    // A branch switch during the capture means the record would name the wrong commit.
    const switching: Runner = {
      async capture(cwd) {
        gitIn(cwd, "commit", "-q", "--allow-empty", "-m", "moved");
        return { code: 0 };
      },
    };
    rmSync(path.join(app, LINK), { recursive: true });
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    expect(await main(["capture", "--apply"], app, switching, print)).toBe(1);
    expect(readRecord(store)?.status).toBe("failed");
    expect(readRecord(store)?.status).toBe("failed");

    // A partial capture keeps the failed capture's other images, so it cannot mark the store complete.
    const ok: Runner = { capture: async () => ({ code: 0 }) };
    rmSync(path.join(app, LINK), { recursive: true });
    expect(await main(["link", "--apply", "--supersede"], app, undefined, print)).toBe(0);
    expect(await main(["capture", "--apply", "--", "--project=web"], app, ok, print)).toBe(1);
    expect(readRecord(store)).toMatchObject({ status: "incomplete", over: { status: "failed" } });
    expect(await main(["capture", "--apply"], app, ok, print)).toBe(0);
    expect(readRecord(store)).toMatchObject({ status: "complete", dirty: false });
    expect(readRecord(store)?.over).toBeUndefined();

    // A partial clean capture over a dirty one stays dirty until a full clean capture.
    write(app, { "src/wip.ts": "x" });
    expect(await main(["capture", "--apply", "--allow-dirty"], app, ok, print)).toBe(0);
    rmSync(path.join(app, "src"), { recursive: true });
    expect(await main(["capture", "--apply", "--", "--project=web"], app, ok, print)).toBe(0);
    expect(readRecord(store)).toMatchObject({ status: "complete", dirty: true, over: { dirty: true } });
  }, 30_000);

  test("a git failure while settling a capture records it failed, never leaving it running", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const store = path.join(home, "matrix-artifacts/app/screenshots");
    const index = path.join(app, ".git/index");
    const saved = readFileSync(index);
    // HEAD still resolves, but the dirty check cannot read the index.
    const corrupting: Runner = {
      async capture() {
        writeFileSync(index, "corrupt");
        return { code: 0 };
      },
    };
    expect(await main(["capture", "--apply"], app, corrupting, print)).toBe(1);
    expect(readRecord(store)).toMatchObject({ status: "failed", exitCode: 0 });
    expect(readRecord(store)?.finishedAt).toEqual(expect.any(String));
    expect(existsSync(path.join(home, "matrix-artifacts/app", LOCK))).toBe(false);
    writeFileSync(index, saved);
    expect(await main(["capture", "--apply"], app, { capture: async () => ({ code: 0 }) }, print)).toBe(0);
    expect(readRecord(store)?.status).toBe("complete");
  }, 30_000);

  test("ignores inherited variables that bind git to other configuration or repositories", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    write(app, { "src/wip.ts": "x" });
    // A hook's environment could hide the untracked file behind an exclude-everything rule.
    write(home, { "exclude-all": "*\n" });
    const inherited = {
      GIT_CONFIG_PARAMETERS: `'core.excludesFile'='${path.join(home, "exclude-all")}'`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.excludesFile",
      GIT_CONFIG_VALUE_0: path.join(home, "exclude-all"),
    };
    const saved = Object.fromEntries(Object.keys(inherited).map(name => [name, process.env[name]]));
    Object.assign(process.env, inherited);
    try {
      await expect(main(["capture"], app, undefined, print)).rejects.toThrow("local changes");
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  }, 30_000);

  test("a live lock blocks a second capture; a dead holder's lock waits for a person", async () => {
    const dir = realpathSync(tempDir("take-screenshots-lock"));
    const file = path.join(dir, LOCK);
    const info = { pid: process.pid, host: os.hostname(), checkout: dir, startedAt: "now" };
    const release = acquireLock(file, info);
    expect(() => acquireLock(file, { ...info, pid: process.pid + 1 })).toThrow("another capture");
    release();
    // A dead holder's lock is reported, never removed: recovery could race another process.
    writeFileSync(file, JSON.stringify({ ...info, pid: 2 ** 22 + 12345 }));
    expect(() => acquireLock(file, info)).toThrow("is no longer running");
    expect(existsSync(file)).toBe(true);
    writeFileSync(file, JSON.stringify({ ...info, pid: 2 ** 22 + 12345, host: "another-host" }));
    expect(() => acquireLock(file, info)).toThrow("another-host");
    writeFileSync(file, "{");
    expect(() => acquireLock(file, info)).toThrow("unreadable");
    // A dead holder whose process group still runs (orphaned capture children) is not recoverable yet.
    writeFileSync(file, JSON.stringify({ ...info, pid: 2 ** 22 + 12345, pgid: processGroup(process.pid) }));
    expect(() => acquireLock(file, info)).toThrow("still has processes that may be writing");
  });

  test("exactly one of several concurrent processes takes the lock", async () => {
    const dir = realpathSync(tempDir("take-screenshots-race"));
    const file = path.join(dir, LOCK);
    const script = path.join(dir, "race.ts");
    const module = path.resolve(import.meta.dir, "lock.ts");
    writeFileSync(
      script,
      `import { acquireLock } from ${JSON.stringify(module)};
try {
  acquireLock(${JSON.stringify(file)}, { pid: process.pid, host: "${os.hostname()}", checkout: "x", startedAt: "now" });
  console.log("won");
  await Bun.sleep(1500);
} catch { console.log("lost"); }
`,
    );
    const children = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, script], { stdout: "pipe" }));
    const results = await Promise.all(children.map(child => new Response(child.stdout).text()));
    expect(results.map(result => result.trim()).filter(result => result === "won")).toHaveLength(1);
  }, 30_000);

  test("malformed records read as no record, so partial captures over them stay incomplete", async () => {
    const good = {
      schemaVersion: 1,
      project: "app",
      status: "complete",
      commit: "a".repeat(40),
      branch: "main",
      dirty: false,
      merged: true,
      args: [],
      checkout: "/clone",
      host: "host",
      startedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(validRecord(good)).toBe(true);
    expect(validRecord({ status: "complete" })).toBe(false);
    expect(validRecord({ ...good, commit: "abc" })).toBe(false);
    expect(validRecord({ ...good, dirty: "no" })).toBe(false);
    expect(validRecord({ ...good, status: "done" })).toBe(false);
    expect(validRecord({ ...good, over: { commit: "x", status: "complete" } })).toBe(false);
    // Fields that reports print are checked too.
    for (const field of ["checkout", "host", "startedAt"]) expect(validRecord({ ...good, [field]: 1 }), field).toBe(false);
    expect(validRecord({ ...good, branch: null })).toBe(true);
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const store = path.join(home, "matrix-artifacts/app/screenshots");
    writeFileSync(path.join(store, "capture.json"), JSON.stringify({ status: "complete" }));
    expect(await main(["capture", "--apply", "--", "--project=web"], app, { capture: async () => ({ code: 0 }) }, print)).toBe(1);
    expect(readRecord(store)).toMatchObject({ status: "incomplete" });
  }, 30_000);

  test("holds the lock until the capture's whole process group has exited", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const lock = path.join(home, "matrix-artifacts/app", LOCK);
    // The direct child exits at once, leaving a descendant in its group that writes later.
    const orphaning: Runner = {
      capture(cwd, _args, env, started) {
        return new Promise(resolve => {
          const child = spawn("sh", ["-c", "(sleep 1; echo late > .screenshots/late.txt) & exit 0"], { cwd, env, detached: true, stdio: "ignore" });
          child.once("spawn", () => started(child.pid!));
          child.once("exit", code => {
            expect(JSON.parse(readFileSync(lock, "utf8")).pgid).toBe(child.pid);
            resolve({ code, pgid: child.pid! });
          });
        });
      },
    };
    expect(await main(["capture", "--apply"], app, orphaning, print)).toBe(0);
    expect(readFileSync(path.join(app, ".screenshots/late.txt"), "utf8").trim()).toBe("late");
    expect(existsSync(lock)).toBe(false);
    // A group that ignores the grace period is stopped.
    const stubborn = spawn("sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
    await new Promise(done => stubborn.once("spawn", done));
    expect(await drainGroup(stubborn.pid!, 200, 2_000)).toBe("stopped");

    // A capture whose leftover workers had to be stopped is incomplete, so it fails.
    const lingering: Runner = {
      capture(cwd, _args, env, started) {
        return new Promise(resolve => {
          const child = spawn("sh", ["-c", "sleep 30 & exit 0"], { cwd, env, detached: true, stdio: "ignore" });
          child.once("spawn", () => started(child.pid!));
          child.once("exit", code => resolve({ code, pgid: child.pid! }));
        });
      },
    };
    expect(await main(["capture", "--apply"], app, lingering, print, { graceMs: 200, killMs: 2_000 })).toBe(1);
    expect(readRecord(path.join(home, "matrix-artifacts/app/screenshots"))?.status).toBe("failed");
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  test("asks GitHub about origin by name, and falls back to its URL", async () => {
    const { home, app } = workspace();
    const bin = path.join(home, "bin");
    // A stub gh: names origin's renamed repository, and a fork's parent when asked without a name.
    write(bin, {
      gh: `#!/bin/sh
case "$*" in
  *"repo view github.com/a2f0/app "*) echo a2f0/App R_app ;;
  *"repo view github.com/a2f0/down "*) exit 1 ;;
  *"repo view --json"*) echo parent/app R_parent ;;
  *) exit 1 ;;
esac
`,
    });
    spawnSync("chmod", ["+x", path.join(bin, "gh")]);
    const saved = { path: process.env.PATH, noGh: process.env.MATRIX_ARTIFACTS_NO_GH };
    process.env.PATH = `${bin}:${saved.path}`;
    delete process.env.MATRIX_ARTIFACTS_NO_GH;
    try {
      gitIn(app, "remote", "add", "upstream", "git@github.com:parent/app.git");
      expect(targetFor(app)).toMatchObject({ repo: "a2f0/App", project: "App", id: "R_app" });
      gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/down.git");
      expect(targetFor(app)).toMatchObject({ repo: "a2f0/down", project: "down" });
      // An origin that is no github.com URL is never resolved by bare `gh repo view`, which names a fork's parent.
      gitIn(app, "remote", "set-url", "origin", "git@github-work:a2f0/app.git");
      expect(() => targetFor(app)).toThrow("has no GitHub origin; pass --project");
    } finally {
      process.env.PATH = saved.path;
      process.env.MATRIX_ARTIFACTS_NO_GH = saved.noGh;
    }
    // Linked online under GitHub's new name, a clone keeps that namespace offline.
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/stealth.git");
    write(bin, { gh: "#!/bin/sh\necho a2f0/renamed R_renamed\n" });
    process.env.PATH = `${bin}:${saved.path}`;
    delete process.env.MATRIX_ARTIFACTS_NO_GH;
    try {
      expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    } finally {
      process.env.PATH = saved.path;
      process.env.MATRIX_ARTIFACTS_NO_GH = saved.noGh;
    }
    expect(readlinkSync(path.join(app, LINK))).toContain("matrix-artifacts/renamed/screenshots");
    expect(await main(["status", "--json"], app, undefined, print)).toBe(0);
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "renamed", link: { state: "linked" } });
    expect(JSON.parse(readFileSync(path.join(home, "matrix-artifacts/renamed/repository.json"), "utf8"))).toEqual({
      repo: "a2f0/renamed",
      aliases: ["a2f0/stealth"],
      id: "R_renamed",
    });
    // --project keeps its own namespace, even offline in a linked clone.
    expect(await main(["status", "--json", "--project", "isolated"], app, undefined, print)).toBe(1);
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "isolated" });
    // An origin GitHub never confirmed as this namespace's name does not adopt it offline.
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/other.git");
    expect(await main(["status", "--json"], app, undefined, print)).toBe(1);
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "other" });
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/Stealth.git");
    expect(await main(["status", "--json"], app, undefined, print)).toBe(0);
    rmSync(path.join(app, LINK));

    // A store made before a rename keeps serving the repository once GitHub confirms the old name.
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/oldname.git");
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    expect(readlinkSync(path.join(app, LINK))).toContain("matrix-artifacts/oldname/screenshots");
    write(bin, { gh: "#!/bin/sh\necho a2f0/newname R_old\n" });
    process.env.PATH = `${bin}:${saved.path}`;
    delete process.env.MATRIX_ARTIFACTS_NO_GH;
    try {
      expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
      expect(await main(["status", "--json"], app, undefined, print)).toBe(0);
    } finally {
      process.env.PATH = saved.path;
      process.env.MATRIX_ARTIFACTS_NO_GH = saved.noGh;
    }
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "oldname", link: { state: "linked" } });
    expect(JSON.parse(readFileSync(path.join(home, "matrix-artifacts/oldname/repository.json"), "utf8"))).toEqual({
      repo: "a2f0/newname",
      aliases: ["a2f0/oldname"],
      id: "R_old",
    });
    rmSync(path.join(app, LINK));
    // Clones whose remote already uses the new name share the same store.
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/newname.git");
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    expect(readlinkSync(path.join(app, LINK))).toContain("matrix-artifacts/oldname/screenshots");
    rmSync(path.join(app, LINK));

    // A second rename (oldname -> newname -> third): a clone still on the first name keeps the store.
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/oldname.git");
    write(bin, { gh: "#!/bin/sh\necho a2f0/third R_old\n" });
    process.env.PATH = `${bin}:${saved.path}`;
    delete process.env.MATRIX_ARTIFACTS_NO_GH;
    try {
      expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    } finally {
      process.env.PATH = saved.path;
      process.env.MATRIX_ARTIFACTS_NO_GH = saved.noGh;
    }
    expect(readlinkSync(path.join(app, LINK))).toContain("matrix-artifacts/oldname/screenshots");
    expect(JSON.parse(readFileSync(path.join(home, "matrix-artifacts/oldname/repository.json"), "utf8"))).toEqual({
      repo: "a2f0/third",
      aliases: ["a2f0/oldname", "a2f0/newname"],
      id: "R_old",
    });
    // Renamed back to an earlier name, the same repository (same id) keeps its store.
    write(bin, { gh: "#!/bin/sh\necho a2f0/oldname R_old\n" });
    process.env.PATH = `${bin}:${saved.path}`;
    delete process.env.MATRIX_ARTIFACTS_NO_GH;
    try {
      expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    } finally {
      process.env.PATH = saved.path;
      process.env.MATRIX_ARTIFACTS_NO_GH = saved.noGh;
    }
    expect(JSON.parse(readFileSync(path.join(home, "matrix-artifacts/oldname/repository.json"), "utf8"))).toMatchObject({ repo: "a2f0/oldname", id: "R_old" });
    // A different repository that reused the old name (new id) cannot claim the store through the alias.
    write(bin, { gh: "#!/bin/sh\necho a2f0/fourth R_other\n" });
    process.env.PATH = `${bin}:${saved.path}`;
    delete process.env.MATRIX_ARTIFACTS_NO_GH;
    try {
      expect(await main(["link", "--json"], app, undefined, print)).toBe(1);
      expect(output.at(-1)).toContain("another GitHub repository, R_old");
    } finally {
      process.env.PATH = saved.path;
      process.env.MATRIX_ARTIFACTS_NO_GH = saved.noGh;
    }
    // An extra namespace made with --project never replaces the one a clone already uses,
    // and an unlinked clone picks the repository's own namespace, not the extra.
    rmSync(path.join(app, LINK));
    expect(await main(["link", "--project", "aaa", "--apply"], app, undefined, print)).toBe(0);
    expect(JSON.parse(readFileSync(path.join(home, "matrix-artifacts/aaa/repository.json"), "utf8"))).toMatchObject({ repo: "a2f0/oldname", explicit: true });
    rmSync(path.join(app, LINK));
    writeFileSync(path.join(home, "matrix-artifacts/aaa/repository.json"), JSON.stringify({ repo: "a2f0/third", explicit: true }));
    expect(await main(["status", "--json"], app, undefined, print)).toBe(1);
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "oldname" });
    // With only an explicit namespace matching, an unlinked clone gets its own, never the extra.
    const lone = repo(path.join(home, "lone"), ".screenshots\n");
    gitIn(lone, "remote", "set-url", "origin", "git@github.com:a2f0/lone.git");
    mkdirSync(path.join(home, "matrix-artifacts/isolated"), { recursive: true });
    writeFileSync(path.join(home, "matrix-artifacts/isolated/repository.json"), JSON.stringify({ repo: "a2f0/lone", explicit: true }));
    expect(await main(["status", "--json"], lone, undefined, print)).toBe(1);
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "lone" });
    // Offline, --project accepts a confirmed old name of that namespace's owner.
    writeFileSync(
      path.join(home, "matrix-artifacts/isolated/repository.json"),
      JSON.stringify({ repo: "a2f0/lone-renamed", aliases: ["a2f0/lone"], explicit: true }),
    );
    expect(await main(["link", "--project", "isolated", "--apply"], lone, undefined, print)).toBe(0);
    expect(readlinkSync(path.join(lone, LINK))).toContain("matrix-artifacts/isolated/screenshots");

    // An owner-only transfer keeps working offline through the confirmed alias, even with the same project name.
    const transferred = path.join(home, "matrix-artifacts", "moved");
    mkdirSync(path.join(transferred, "screenshots"), { recursive: true });
    writeFileSync(path.join(transferred, "repository.json"), JSON.stringify({ repo: "neworg/moved", aliases: ["a2f0/moved"] }));
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/moved.git");
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    expect(await main(["status", "--json"], app, undefined, print)).toBe(0);
    expect(JSON.parse(output.at(-1)!).entries[0]).toMatchObject({ project: "moved", link: { state: "linked" } });
    expect(output.at(-1)).not.toContain("foreign");
    rmSync(path.join(app, LINK));

    // A namespace that differs only in case keeps its existing spelling.
    const artifacts = path.join(home, "matrix-artifacts");
    mkdirSync(path.join(artifacts, "app"), { recursive: true });
    expect(existingCase({ name: "app", root: app, project: "App", repo: "a2f0/App" }, artifacts).project).toBe("app");
    // A damaged owner file holds the namespace instead of crashing or freeing it.
    writeFileSync(path.join(artifacts, "app", "repository.json"), JSON.stringify({ repo: null }));
    expect(claimNamespace({ name: "app", root: app, project: "app", repo: "a2f0/app" }, artifacts, true)).toContain("unreadable repository.json");
  }, 30_000);

  test("owner updates from concurrent processes are all kept", async () => {
    const dir = realpathSync(tempDir("take-screenshots-owner"));
    const file = path.join(dir, "repository.json");
    writeFileSync(file, JSON.stringify({ repo: "a2f0/app" }));
    const module = path.resolve(import.meta.dir, "namespace.ts");
    const script = path.join(dir, "alias.ts");
    writeFileSync(
      script,
      `import { updateOwner } from ${JSON.stringify(module)};
const alias = process.argv[2]!;
updateOwner(${JSON.stringify(file)}, owner => owner && { ...owner, aliases: [...owner.aliases, alias] });
`,
    );
    const children = Array.from({ length: 8 }, (_, index) => Bun.spawn([process.execPath, script, `a2f0/old${index}`]));
    await Promise.all(children.map(child => child.exited));
    expect(JSON.parse(readFileSync(file, "utf8")).aliases.toSorted()).toEqual(Array.from({ length: 8 }, (_, index) => `a2f0/old${index}`));
  }, 30_000);

  test("concurrent claims with conflicting GitHub ids: exactly one wins", async () => {
    const dir = realpathSync(tempDir("take-screenshots-claim"));
    mkdirSync(path.join(dir, "app"));
    // A legacy owner file, written before ids were recorded.
    writeFileSync(path.join(dir, "app", "repository.json"), JSON.stringify({ repo: "a2f0/app" }));
    const module = path.resolve(import.meta.dir, "namespace.ts");
    const script = path.join(dir, "claim.ts");
    writeFileSync(
      script,
      `import { claimNamespace } from ${JSON.stringify(module)};
const id = process.argv[2]!;
const error = claimNamespace({ name: "app", root: "/nowhere", project: "app", repo: "a2f0/app", verified: true, id }, ${JSON.stringify(dir)}, true);
console.log(error ? "lost" : "won");
`,
    );
    const children = Array.from({ length: 6 }, (_, index) => Bun.spawn([process.execPath, script, `R_${index}`], { stdout: "pipe" }));
    const results = await Promise.all(children.map(child => new Response(child.stdout).text()));
    expect(results.map(result => result.trim()).filter(result => result === "won")).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, "app", "repository.json"), "utf8")).id).toMatch(/^R_\d$/);
  }, 30_000);

  test("a held owner lock is never broken automatically", () => {
    const dir = realpathSync(tempDir("take-screenshots-owner-lock"));
    const file = path.join(dir, "repository.json");
    writeFileSync(file, JSON.stringify({ repo: "a2f0/app" }));
    writeFileSync(`${file}.lock`, "1\n");
    utimesSync(`${file}.lock`, new Date(0), new Date(0));
    const started = Date.now();
    expect(() => updateOwner(file, owner => owner, 200)).toThrow("left by a killed process");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(`${file}.lock`)).toBe(true);
  });

  test("reads a finished record an older version wrote without finishedAt or exitCode", async () => {
    const { home, app } = workspace();
    const store = path.join(home, "matrix-artifacts/app/screenshots");
    const ok: Runner = { capture: async () => ({ code: 0 }) };
    expect(await main(["link", "--apply"], app, undefined, () => {})).toBe(0);
    expect(await main(["capture", "--apply"], app, ok, () => {})).toBe(0);
    const { finishedAt: _finishedAt, exitCode: _exitCode, ...legacy } = JSON.parse(readFileSync(path.join(store, "capture.json"), "utf8"));
    writeFileSync(path.join(store, "capture.json"), `${JSON.stringify(legacy, null, 2)}\n`);
    const record = readRecord(store);
    expect(record).toMatchObject({ status: "complete", startedAt: legacy.startedAt });
    expect(record?.finishedAt).toBeUndefined();
    expect(record?.exitCode).toBeUndefined();
    const lines: string[] = [];
    expect(await main(["status"], app, undefined, text => lines.push(text))).toBe(0);
    expect(lines.join("\n")).toContain(`complete ${legacy.startedAt} at `);
  }, 30_000);

  test("prints status, link and capture reports as text", async () => {
    const { home, root, app } = workspace();
    const artifacts = path.join(home, "matrix-artifacts");
    const lines: string[] = [];
    const say = (text: string) => {
      lines.push(text);
    };
    /** The lines one command prints, with commits, times and the fixture's home replaced by placeholders. */
    const run = async (argv: string[], cwd: string, runner?: Runner) => {
      lines.length = 0;
      const code = await main(argv, cwd, runner, say);
      const text = lines
        .join("\n")
        .replaceAll(home, "<home>")
        .replace(/\b[0-9a-f]{40}\b/g, "<commit>")
        .replace(/\b[0-9a-f]{10}\b/g, "<short>")
        .replace(/\d{4}-\d\d-\d\dT[\d:.-]+Z/g, "<time>");
      return { code, text };
    };
    const ok: Runner = { capture: async () => ({ code: 0 }) };
    expect(await run(["status"], app)).toEqual({ code: 1, text: "app [app] missing: no capture recorded" });
    expect(await run(["link"], app)).toEqual({
      code: 0,
      text: "app [app] would link -> <home>/matrix-artifacts/app/screenshots\nDry run; rerun with --apply.",
    });
    expect(await run(["link", "--apply"], app)).toEqual({ code: 0, text: "app [app] done link -> <home>/matrix-artifacts/app/screenshots" });
    expect(await run(["link", "--apply"], root)).toEqual({ code: 0, text: "app [app] already linked" });
    expect(await run(["capture"], app)).toEqual({
      code: 0,
      text: "Would run `bun run screenshots` in <home>/matrix/checkouts/app at <short>, writing <home>/matrix-artifacts/app/screenshots.\nDry run; rerun with --apply.",
    });
    expect(await run(["capture", "--apply"], app, ok)).toEqual({
      code: 0,
      text: "Capture complete (exit 0); recorded in <home>/matrix-artifacts/app/screenshots/capture.json.",
    });
    expect(await run(["status"], app)).toEqual({ code: 0, text: "app [app] linked: complete <time> at <short> (main), at HEAD" });
    // A later commit that origin's default branch does not hold: the next capture is unmerged.
    gitIn(app, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
    write(app, { "src/next.ts": "x" });
    gitIn(app, "add", ".");
    gitIn(app, "commit", "-qm", "next");
    expect(await run(["status"], app)).toEqual({ code: 0, text: "app [app] linked: complete <time> at <short> (main), 1 commit(s) behind HEAD" });
    expect(await run(["capture"], app)).toEqual({
      code: 0,
      text: [
        "Would run `bun run screenshots` in <home>/matrix/checkouts/app at <short> (not on origin's default branch), writing <home>/matrix-artifacts/app/screenshots.",
        "Replaces the complete capture of <short> from <home>/matrix/checkouts/app.",
        "Dry run; rerun with --apply.",
      ].join("\n"),
    });
    expect(await run(["capture", "--apply", "--", "--project=web"], app, ok)).toEqual({
      code: 0,
      text: "Capture complete (exit 0); recorded in <home>/matrix-artifacts/app/screenshots/capture.json.",
    });
    write(app, { "src/dirty.ts": "x" });
    expect(await run(["capture", "--apply", "--allow-dirty"], app, { capture: async () => ({ code: 3 }) })).toEqual({
      code: 1,
      text: "Capture failed (exit 3); recorded in <home>/matrix-artifacts/app/screenshots/capture.json.",
    });
    rmSync(path.join(app, "src/dirty.ts"));
    writeFileSync(path.join(artifacts, "app", LOCK), JSON.stringify({ pid: 4242, host: "h", checkout: "/elsewhere/app", startedAt: "now" }));
    expect(await run(["status"], app)).toEqual({
      code: 0,
      text: "app [app] linked: failed <time> at <short> (main), at HEAD; dirty, unmerged; capture running in /elsewhere/app (pid 4242)",
    });
    rmSync(path.join(artifacts, "app", LOCK));
    // Another owner's clone of the same name: blocked links, a foreign status, and a superseded capture.
    const fork = repo(path.join(home, "app-fork"), ".screenshots\n");
    gitIn(fork, "remote", "set-url", "origin", "git@github.com:someone/app.git");
    const notOurs = "the store holds captures of a2f0/app, not someone/app; pass --project to use another namespace";
    expect(await run(["link", "--apply"], fork)).toEqual({ code: 1, text: `app-fork [app] blocked: ${notOurs}` });
    expect(await run(["status"], fork)).toEqual({ code: 1, text: `app-fork [app] missing: NOT THIS REPOSITORY'S: ${notOurs}` });
    const second = repo(path.join(home, "app2"), ".screenshots\n");
    write(second, { ".screenshots/web/home.png": "other" });
    expect(await run(["link", "--supersede"], second)).toEqual({
      code: 0,
      text: "app2 [app] would supersede-and-link -> <home>/matrix-artifacts/app/screenshots; its own capture to <home>/matrix-artifacts/app/superseded/app2-<time>\nDry run; rerun with --apply.",
    });
    expect(await run(["link", "--apply", "--supersede"], second)).toEqual({
      code: 0,
      text: "app2 [app] done supersede-and-link -> <home>/matrix-artifacts/app/screenshots; its own capture to <home>/matrix-artifacts/app/superseded/app2-<time>",
    });
    // JSON, and a selection with nothing that captures.
    const json = await run(["link", "--json"], second);
    expect(JSON.parse(json.text)).toMatchObject({ artifacts: "<home>/matrix-artifacts", apply: false, results: [{ name: "app2", before: "linked" }] });
    rmSync(path.join(app, LINK));
    rmSync(path.join(app, "package.json"));
    gitIn(app, "rm", "-q", "--cached", "package.json");
    expect(await run(["status"], root)).toEqual({ code: 0, text: "No repository here captures screenshots." });
    expect(await run(["status", "--json"], root)).toEqual({ code: 0, text: "[]" });
    await expect(main(["capture", "app", "lib"], root, ok, say)).rejects.toThrow("capture runs one repository at a time; name it");
  }, 30_000);

  test("--all finds every clone of the store's projects beside it and links the ones that need no decision", async () => {
    const { home, root, app } = workspace();
    const artifacts = path.join(home, "matrix-artifacts");
    const lines: string[] = [];
    const say = (text: string) => {
      lines.push(text);
    };
    // Nothing joins the store until one clone links or captures.
    expect(await main(["status", "--all"], app, undefined, say)).toBe(0);
    expect(lines.at(-1)).toBe(`No clone on this machine captures into ${artifacts}.`);
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    write(app, { ".screenshots/web/home.png": "shared" });

    const day = repo(path.join(home, "app-day"), ".screenshots\n");
    gitIn(day, "worktree", "add", "-q", "-b", "wt", path.join(home, "app-wt"));
    const second = path.join(home, "matrix2");
    write(second, { "matrix.json": "{}" });
    gitInit(second);
    repo(path.join(second, "checkouts", "app"), ".screenshots\n");
    const own = repo(path.join(home, "app-own"), ".screenshots\n");
    write(own, { ".screenshots/web/home.png": "own" });
    const empty = repo(path.join(home, "app-empty"), ".screenshots\n");
    mkdirSync(path.join(empty, LINK));
    repo(path.join(home, "app-slashed"), ".screenshots/\n");
    // A pre-rename remote joins through the alias GitHub confirmed earlier, offline.
    gitIn(repo(path.join(home, "app-old-name"), ".screenshots\n"), "remote", "set-url", "origin", "git@github.com:a2f0/OldApp.git");
    writeFileSync(path.join(artifacts, "app", "repository.json"), `${JSON.stringify({ repo: "a2f0/app", aliases: ["a2f0/oldapp"] })}\n`);
    // Left out: another project, another owner's repository of the same name, no GitHub origin, a symlinked name.
    gitIn(repo(path.join(home, "other"), ".screenshots\n"), "remote", "set-url", "origin", "git@github.com:a2f0/other.git");
    gitIn(repo(path.join(home, "fork-app"), ".screenshots\n"), "remote", "set-url", "origin", "git@github.com:someone/app.git");
    gitIn(repo(path.join(home, "local-app"), ".screenshots\n"), "remote", "set-url", "origin", "/srv/git/app.git");
    symlinkSync(day, path.join(home, "day-link"));

    const names = ["app-day", "app-empty", "app-old-name", "app-own", "app-slashed", "app-wt", "matrix/checkouts/app", "matrix2/checkouts/app"];
    lines.length = 0;
    expect(await main(["status", "--all", "--json"], root, undefined, say)).toBe(1);
    const report = JSON.parse(lines.join("\n"));
    expect(report.artifacts).toBe(artifacts);
    expect(report.entries.map((entry: { name: string }) => entry.name)).toEqual(names);
    expect(report.entries.find((entry: { name: string }) => entry.name === "matrix/checkouts/app").link).toEqual({ state: "linked" });

    lines.length = 0;
    expect(await main(["link", "--all", "--apply"], day, undefined, say)).toBe(1);
    expect(lines.map(line => line.replaceAll(home, "<home>"))).toEqual([
      "app-day [app] done link -> <home>/matrix-artifacts/app/screenshots",
      "app-empty [app] done replace-empty-directory -> <home>/matrix-artifacts/app/screenshots",
      "app-old-name [app] done link -> <home>/matrix-artifacts/app/screenshots",
      "app-own [app] blocked: .screenshots holds a capture and the store already holds another; compare them, then rerun with --supersede to move this clone's aside",
      "app-slashed [app] blocked: the root .gitignore must list .screenshots without a trailing slash, so the link is ignored",
      "app-wt [app] done link -> <home>/matrix-artifacts/app/screenshots",
      "matrix/checkouts/app [app] already linked",
      "matrix2/checkouts/app [app] done link -> <home>/matrix-artifacts/app/screenshots",
    ]);
    for (const clone of [day, path.join(home, "app-wt"), empty, path.join(second, "checkouts", "app")]) {
      expect(readFileSync(path.join(clone, ".screenshots/web/home.png"), "utf8")).toBe("shared");
      expect(gitIn(clone, "status", "--porcelain")).toBe("");
    }
    expect(readFileSync(path.join(own, ".screenshots/web/home.png"), "utf8")).toBe("own");
    // Outside a repository, --all needs the store named.
    expect(() => sharedStore(home, {})).toThrow("is not inside a git repository");
    expect(sharedStore(home, { MATRIX_ARTIFACTS_DIR: artifacts })).toBe(artifacts);
  }, 30_000);

  test("capture links every clone that has no .screenshots, itself first, and reports the rest", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const day = repo(path.join(home, "app-day"), ".screenshots\n");
    const fresh = repo(path.join(home, "app-fresh"), ".screenshots\n");
    const own = repo(path.join(home, "app-own"), ".screenshots\n");
    write(own, { ".screenshots/web/home.png": "own" });
    const lines: string[] = [];
    const run = async (argv: string[], runner?: Runner) => {
      lines.length = 0;
      const code = await main(argv, fresh, runner, text => {
        lines.push(text);
      });
      return { code, lines: lines.map(line => line.replaceAll(home, "<home>").replace(/\b[0-9a-f]{10}\b/g, "<short>")) };
    };
    const blocked = "app-own [app] blocked: .screenshots holds this clone's own capture; run `link` there to decide";
    // A capture that is refused links nothing, here or in any other clone.
    write(fresh, { "src/wip.ts": "x" });
    await expect(run(["capture", "--apply"])).rejects.toThrow("local changes");
    for (const clone of [day, fresh]) expect(lstatSync(path.join(clone, LINK), { throwIfNoEntry: false })).toBeUndefined();
    rmSync(path.join(fresh, "src"), { recursive: true });
    expect(await run(["capture"])).toEqual({
      code: 0,
      lines: [
        "app-fresh [app] would link -> <home>/matrix-artifacts/app/screenshots",
        "app-day [app] would link -> <home>/matrix-artifacts/app/screenshots",
        blocked,
        "Would run `bun run screenshots` in <home>/app-fresh at <short>, writing <home>/matrix-artifacts/app/screenshots.",
        "Dry run; rerun with --apply.",
      ],
    });
    expect(lstatSync(path.join(fresh, LINK), { throwIfNoEntry: false })).toBeUndefined();
    const ok: Runner = {
      async capture(cwd) {
        write(cwd, { ".screenshots/web/light/home.png": "png" });
        return { code: 0 };
      },
    };
    expect(await run(["capture", "--apply"], ok)).toEqual({
      code: 0,
      lines: [
        "app-fresh [app] done link -> <home>/matrix-artifacts/app/screenshots",
        "app-day [app] done link -> <home>/matrix-artifacts/app/screenshots",
        blocked,
        "Capture complete (exit 0); recorded in <home>/matrix-artifacts/app/screenshots/capture.json.",
      ],
    });
    for (const clone of [app, day, fresh]) expect(readFileSync(path.join(clone, ".screenshots/web/light/home.png"), "utf8")).toBe("png");
    // Once every clone that can be linked is, only the ones waiting on a decision are reported, now against the
    // store's capture; JSON carries them as links.
    const json = await run(["capture", "--json"]);
    expect(JSON.parse(json.lines.join("\n")).links).toEqual([
      {
        name: "app-own",
        project: "app",
        store: "<home>/matrix-artifacts/app/screenshots",
        before: "directory",
        blocked: ".screenshots holds a capture and the store already holds another; compare them, then rerun with --supersede to move this clone's aside",
      },
    ]);
    rmSync(path.join(own, LINK), { recursive: true });
    expect(await main(["link", "--apply"], own, undefined, print)).toBe(0);
    expect(Object.keys(JSON.parse((await run(["capture", "--json"])).lines.join("\n")))).not.toContain("links");
  }, 30_000);

  test("leaves a clone's capture where it was when linking fails at any step", () => {
    const { home, app } = workspace();
    const artifacts = path.join(home, "matrix-artifacts");
    const target = targetFor(app);
    const store = storeDir(target, artifacts);
    // The tree changed after the plan.
    write(app, { ".screenshots/web/home.png": "own" });
    expect(applyLink(target, artifacts, store, { state: "missing" }, "link", undefined)).toBe(".screenshots changed while planning; run link again");
    // The link cannot be made after the capture moved into the store: it moves back.
    expect(() =>
      applyLink(target, artifacts, store, { state: "directory", entries: 1 }, "move-and-link", undefined, () => {
        throw new Error("EACCES");
      }),
    ).toThrow("EACCES");
    expect(readFileSync(path.join(app, ".screenshots/web/home.png"), "utf8")).toBe("own");
    expect(existsSync(store)).toBe(false);
    const superseded = path.join(artifacts, "app/superseded/app-now");
    mkdirSync(store, { recursive: true });
    writeFileSync(path.join(store, "capture.json"), "{}");
    expect(() =>
      applyLink(target, artifacts, store, { state: "directory", entries: 1 }, "supersede-and-link", superseded, () => {
        throw new Error("EACCES");
      }),
    ).toThrow("EACCES");
    expect(readFileSync(path.join(app, ".screenshots/web/home.png"), "utf8")).toBe("own");
    expect(existsSync(superseded)).toBe(false);
    // The capture cannot leave the clone: it stays, and the reason names the error.
    rmSync(store, { recursive: true });
    chmodSync(app, 0o555);
    try {
      expect(link(target, artifacts, true).blocked).toBe("could not move .screenshots into the store (EACCES); move it by hand");
    } finally {
      chmodSync(app, 0o755);
    }
    expect(readFileSync(path.join(app, ".screenshots/web/home.png"), "utf8")).toBe("own");
  }, 30_000);

  test("reports a clone whose link fails as blocked and still links the others", async () => {
    const home = realpathSync(tempDir("take-screenshots-partial"));
    const first = repo(path.join(home, "first"), ".screenshots\n");
    const second = repo(path.join(home, "second"), ".screenshots\n");
    gitIn(second, "remote", "set-url", "origin", "git@github.com:a2f0/second.git");
    // The first clone's namespace cannot be written, so recording its owner fails.
    mkdirSync(path.join(home, "matrix-artifacts/app"), { recursive: true });
    chmodSync(path.join(home, "matrix-artifacts/app"), 0o555);
    const lines: string[] = [];
    try {
      expect(await main(["link", "--apply", "--json", first, second], home, undefined, text => lines.push(text))).toBe(1);
    } finally {
      chmodSync(path.join(home, "matrix-artifacts/app"), 0o755);
    }
    const { results } = JSON.parse(lines.join("\n"));
    expect(results[0]).toMatchObject({ name: "first", before: "missing", blocked: expect.stringContaining("EACCES") });
    expect(results[1]).toMatchObject({ name: "second", action: "link", applied: true });
    expect(linkState(targetFor(second), path.join(home, "matrix-artifacts"))).toEqual({ state: "linked" });
  }, 30_000);

  test("keeps the lock and records failure when the capture's group would not stop", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const lock = path.join(home, "matrix-artifacts/app", LOCK);
    // A group that is still alive, as one that would not stop is: this test's own.
    const runner: Runner = {
      capture: async (_root, _args, _env, started) => {
        const pgid = processGroup(process.pid);
        started(pgid);
        return { code: 0, pgid };
      },
    };
    await expect(main(["capture", "--apply"], app, runner, print, { drain: async () => "stuck" })).rejects.toThrow("would not stop; the lock");
    expect(readRecord(path.join(home, "matrix-artifacts/app/screenshots"))?.status).toBe("failed");
    expect(JSON.parse(readFileSync(lock, "utf8")).pgid).toBe(processGroup(process.pid));
    expect(() => parseOptions(["link", "--project", "--apply"])).toThrow("--project needs a name");
  }, 30_000);

  test("refuses a capture into another repository's namespace before linking any clone", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const sibling = repo(path.join(home, "app-sibling"), ".screenshots\n");
    gitIn(app, "remote", "set-url", "origin", "git@github.com:someone/app.git");
    await expect(main(["capture", "--apply"], app, { capture: async () => ({ code: 0 }) }, print)).rejects.toThrow("not someone/app");
    expect(lstatSync(path.join(sibling, LINK), { throwIfNoEntry: false })).toBeUndefined();
    expect(githubRepo("git@github.com:-b/x.git")).toBeUndefined();
  }, 30_000);

  test("refuses a held lock before linking any clone, and forwards --help after --", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const fresh = repo(path.join(home, "app-fresh"), ".screenshots\n");
    writeFileSync(path.join(home, "matrix-artifacts/app", LOCK), JSON.stringify({ pid: process.pid, host: os.hostname(), checkout: "/elsewhere", startedAt: "now" }));
    await expect(main(["capture", "--apply"], fresh, { capture: async () => ({ code: 0 }) }, print)).rejects.toThrow("another capture of this project is running");
    expect(lstatSync(path.join(fresh, LINK), { throwIfNoEntry: false })).toBeUndefined();
    rmSync(path.join(home, "matrix-artifacts/app", LOCK));
    const lines: string[] = [];
    expect(await main(["capture", "--", "--help"], app, undefined, text => lines.push(text))).toBe(0);
    expect(lines.join("\n")).toContain("Would run `bun run screenshots --help`");
  }, 30_000);

  test("resolves MATRIX_ARTIFACTS_DIR through symlinks as far as it exists", () => {
    const home = realpathSync(tempDir("take-screenshots-real"));
    mkdirSync(path.join(home, "store"));
    symlinkSync(path.join(home, "store"), path.join(home, "linked"));
    expect(artifactsRoot("/x", { MATRIX_ARTIFACTS_DIR: path.join(home, "linked") })).toBe(path.join(home, "store"));
    expect(artifactsRoot("/x", { MATRIX_ARTIFACTS_DIR: path.join(home, "linked", "new") })).toBe(path.join(home, "store", "new"));
  });

  test("parses commands and rejects options that do not apply", async () => {
    expect(parseOptions(["capture", "app", "--apply", "--", "--project", "x"])).toMatchObject({ names: ["app"], apply: true, captureArgs: ["--project", "x"] });
    expect(() => parseOptions(["status", "--apply"])).toThrow("changes nothing");
    expect(() => parseOptions(["link", "--", "x"])).toThrow("only capture");
    expect(() => parseOptions(["link", "--allow-dirty"])).toThrow("only to capture");
    expect(() => parseOptions(["capture", "--supersede"])).toThrow("only to link");
    expect(() => parseOptions(["delete"])).toThrow("unknown command");
    expect(parseOptions(["link", "a", "--project", "p", "--json", "--supersede", "b"])).toEqual({
      command: "link",
      names: ["a", "b"],
      all: false,
      apply: false,
      json: true,
      allowDirty: false,
      supersede: true,
      captureArgs: [],
      project: "p",
    });
    expect(parseOptions(["status"])).toEqual({
      command: "status",
      names: [],
      all: false,
      apply: false,
      json: false,
      allowDirty: false,
      supersede: false,
      captureArgs: [],
    });
    expect(parseOptions(["link", "--all", "--apply"])).toMatchObject({ command: "link", names: [], all: true, apply: true });
    expect(() => parseOptions(["capture", "--all"])).toThrow("links the other clones itself");
    expect(() => parseOptions(["link", "--all", "--supersede"])).toThrow("--supersede needs the clone named");
    expect(() => parseOptions(["status", "--all", "app"])).toThrow("name no repository");
    expect(() => parseOptions(["link", "--all", "--project", "p"])).toThrow("name no repository");
    expect(parseOptions(["capture", "--allow-dirty", "--"])).toMatchObject({ allowDirty: true, captureArgs: [] });
    expect(() => parseOptions(["link", "--project"])).toThrow("--project needs a name");
    expect(() => parseOptions(["status", "--force"])).toThrow("unknown option --force\n\nUsage: agent-tool screenshots");
    expect(() => parseOptions([])).toThrow("unknown command ''");
  });
});

describe("capture record transitions", () => {
  const fields: RecordFields = {
    schemaVersion: 1,
    project: "app",
    commit: "a".repeat(40),
    branch: "main",
    dirty: false,
    merged: true,
    args: [],
    checkout: "/clone",
    host: "host",
    startedAt: "2026-01-01T00:00:00.000Z",
  };
  const running: CaptureRecord = { ...fields, status: "running" };
  const failed: CaptureRecord = { ...fields, status: "failed", finishedAt: "2026-01-01T00:01:00.000Z", exitCode: 1 };
  const start: RecordEvent = { type: "start", fields: { ...fields, commit: "b".repeat(40) } };
  const finish = (status: "complete" | "failed" | "incomplete"): RecordEvent => ({
    type: "finish",
    status,
    finishedAt: "2026-01-01T00:02:00.000Z",
    exitCode: 0,
  });

  test.each([
    ["no record + start", undefined, start, { ...start.fields, status: "running" }],
    ["a killed running record + start", running, start, { ...start.fields, status: "running" }],
    ["a finished record + start", failed, start, { ...start.fields, status: "running" }],
    ["running + finish complete", running, finish("complete"), { ...fields, status: "complete", finishedAt: "2026-01-01T00:02:00.000Z", exitCode: 0 }],
    ["running + finish incomplete", running, finish("incomplete"), { ...fields, status: "incomplete", finishedAt: "2026-01-01T00:02:00.000Z", exitCode: 0 }],
    ["running + finish failed", running, finish("failed"), { ...fields, status: "failed", finishedAt: "2026-01-01T00:02:00.000Z", exitCode: 0 }],
    // finish settles only a running record.
    ["no record + finish (ignored)", undefined, finish("complete"), undefined],
    ["a finished record + finish (ignored)", failed, finish("complete"), failed],
  ] as const)("%s", (_name, record, event, next) => {
    expect(transition(record, event)).toEqual(next);
  });

  test("a finished record keeps the running record's key order, with its outcome last", () => {
    const finished = transition(transition(undefined, { type: "start", fields }), finish("complete"));
    expect(Object.keys(finished)).toEqual([...Object.keys(fields), "status", "finishedAt", "exitCode"]);
  });

  test("capture.json keeps its key order while running and once finished", async () => {
    const { home, app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const store = path.join(home, "matrix-artifacts/app/screenshots");
    const keys = () => Object.keys(JSON.parse(readFileSync(path.join(store, "capture.json"), "utf8")));
    const base = ["schemaVersion", "project", "repo", "commit", "branch", "dirty", "args", "merged", "checkout", "host", "startedAt", "status"];
    let whileRunning: string[] = [];
    const watching: Runner = {
      async capture() {
        whileRunning = keys();
        return { code: 0 };
      },
    };
    expect(await main(["capture", "--apply"], app, watching, print)).toBe(0);
    expect(whileRunning).toEqual(base);
    expect(keys()).toEqual([...base, "finishedAt", "exitCode"]);
  }, 30_000);

  test("capture --json prints a plan, and once applied adds applied then record", async () => {
    const { app } = workspace();
    expect(await main(["link", "--apply"], app, undefined, print)).toBe(0);
    const plan = ["name", "project", "store", "command", "commit", "branch", "dirty", "merged"];
    const json = async (argv: string[]) => {
      const lines: string[] = [];
      expect(await main(argv, app, { capture: async () => ({ code: 0 }) }, text => lines.push(text))).toBe(0);
      return JSON.parse(lines.join("\n"));
    };
    expect(Object.keys(await json(["capture", "--json"]))).toEqual(plan);
    const applied = await json(["capture", "--apply", "--json"]);
    expect(Object.keys(applied)).toEqual([...plan, "applied", "record"]);
    expect(applied).toMatchObject({ applied: true, record: { status: "complete", exitCode: 0 } });
    expect(Object.keys(await json(["capture", "--json"]))).toEqual([...plan, "previous"]);
  }, 30_000);
});

describe("namespace targets", () => {
  test("builds a target from origin, GitHub's answer, and --project", () => {
    const { app } = workspace();
    gitIn(app, "remote", "set-url", "origin", "git@github.com:a2f0/Old.git");
    const base = { name: "app", root: app };
    expect(targetFor(app, undefined, () => undefined)).toEqual({ ...base, project: "Old", repo: "a2f0/Old", verified: false });
    expect(targetFor(app, undefined, () => "a2f0/new")).toEqual({ ...base, project: "new", repo: "a2f0/new", verified: true, alias: "a2f0/Old" });
    expect(targetFor(app, undefined, () => ({ repo: "a2f0/Old", id: "R_1" }))).toEqual({
      ...base,
      project: "Old",
      repo: "a2f0/Old",
      verified: true,
      id: "R_1",
    });
    expect(targetFor(app, "named", (_root, parsed) => (parsed === "a2f0/Old" ? { repo: "a2f0/new" } : undefined))).toEqual({
      ...base,
      project: "named",
      repo: "a2f0/new",
      verified: true,
      alias: "a2f0/Old",
      explicit: true,
    });
    expect(Object.keys(targetFor(app, "named", () => ({ repo: "a2f0/new", id: "R_2" })))).toEqual([
      "name",
      "root",
      "project",
      "repo",
      "verified",
      "alias",
      "explicit",
      "id",
    ]);
    expect(() => targetFor(app, "..", () => undefined)).toThrow("'..' is not a usable project name");
    expect(() => targetFor(app, "a b", () => undefined)).toThrow("'a b' is not a usable project name");
    gitIn(app, "remote", "set-url", "origin", "https://gitlab.com/a2f0/app.git");
    expect(targetFor(app, "local", () => undefined)).toEqual({ ...base, project: "local", verified: false, explicit: true });
  }, 30_000);
});

describe("agent-tool screenshots status|link|capture", () => {
  const cli = path.resolve(import.meta.dir, "../../index.ts");
  const run = (args: string[], cwd: string) => {
    const result = Bun.spawnSync([process.execPath, cli, "screenshots", ...args], { cwd, env: { ...process.env, MATRIX_ARTIFACTS_NO_GH: "1" }, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  const cliEnv = () => ({ ...process.env, MATRIX_ARTIFACTS_NO_GH: "1", PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` });

  test("runs the repository's script with its output on stderr, so --json stays parseable", async () => {
    const { home, app } = workspace();
    const child = Bun.spawn([process.execPath, cli, "screenshots", "capture", "--apply", "--json"], { cwd: app, env: cliEnv(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    expect(stderr).toContain("capture");
    expect(JSON.parse(stdout)).toMatchObject({ applied: true, record: { status: "complete", exitCode: 0 } });
    expect(readRecord(path.join(home, "matrix-artifacts/app/screenshots"))?.status).toBe("complete");
  }, 30_000);

  test("forwards SIGTERM to the capture's group and records it failed, releasing the lock", async () => {
    const { home, app } = workspace();
    write(app, { "package.json": JSON.stringify({ scripts: { screenshots: "sleep 30" } }) });
    gitIn(app, "commit", "-qam", "slow capture");
    const lock = path.join(home, "matrix-artifacts/app", LOCK);
    const child = Bun.spawn([process.execPath, cli, "screenshots", "capture", "--apply"], { cwd: app, env: cliEnv(), stdout: "pipe", stderr: "pipe" });
    for (let attempt = 0; attempt < 100 && !(existsSync(lock) && JSON.parse(readFileSync(lock, "utf8")).pgid); attempt++) await Bun.sleep(100);
    expect(JSON.parse(readFileSync(lock, "utf8")).pgid).toBeNumber();
    child.kill("SIGTERM");
    expect(await child.exited).toBe(1);
    expect(readRecord(path.join(home, "matrix-artifacts/app/screenshots"))?.status).toBe("failed");
    expect(existsSync(lock)).toBe(false);
  }, 30_000);

  test("keeps each command's JSON and exit status, and exits 2 when it cannot run", () => {
    const { home, root, app } = workspace();
    const artifacts = path.join(home, "matrix-artifacts");
    expect(run(["status", "--json"], root)).toMatchObject({ code: 1 });
    expect(JSON.parse(run(["status", "--json"], root).stdout).entries.map((entry: { name: string }) => entry.name)).toEqual(["app"]);
    const plan = run(["link", "--json"], app);
    expect(plan.code).toBe(0);
    expect(JSON.parse(plan.stdout)).toEqual({ artifacts, apply: false, results: [{ name: "app", project: "app", store: path.join(artifacts, "app/screenshots"), before: "missing", action: "link" }] });
    expect(lstatSync(path.join(app, LINK), { throwIfNoEntry: false })).toBeUndefined();
    expect(run(["link", "--apply"], root)).toEqual({ code: 0, stdout: `app [app] done link -> ${path.join(artifacts, "app/screenshots")}\n`, stderr: "" });
    expect(run(["status"], app)).toMatchObject({ code: 0, stdout: "app [app] linked: no capture recorded\n" });
    // The health check's dry run: every clone of the store's projects, and which wait on a decision.
    expect(JSON.parse(run(["link", "--all", "--json"], root).stdout)).toEqual({ artifacts, apply: false, results: [{ name: "matrix/checkouts/app", project: "app", store: path.join(artifacts, "app/screenshots"), before: "linked" }] });
    expect(run(["capture", "--allow-dirty", "--apply", "--json"], path.join(root, "checkouts", "lib"))).toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("has no `screenshots` package script") });
    expect(run(["status", "--bogus"], app)).toMatchObject({ code: 2, stderr: expect.stringContaining("unknown option --bogus\n\nUsage: agent-tool screenshots") });
    expect(run(["status", "--help"], app)).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Usage: agent-tool screenshots <status\|link\|capture>/) });
    expect(run([], app)).toMatchObject({ code: 1, stderr: expect.stringContaining("Usage: agent-tool screenshots build") });
  }, 30_000);
});

describe("agent-tool videos status|link|capture", () => {
  const cli = path.resolve(import.meta.dir, "../../index.ts");
  const cliEnv = () => ({ ...process.env, MATRIX_ARTIFACTS_NO_GH: "1", PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` });
  const run = (command: "screenshots" | "videos", args: string[], cwd: string) => {
    const result = Bun.spawnSync([process.execPath, cli, command, ...args], { cwd, env: cliEnv(), stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  test("shares repository.json with screenshots, uses a separate store and lock, and skips screenshot-only repos", async () => {
    const home = realpathSync(tempDir("take-videos"));
    const root = path.join(home, "matrix");
    const artifacts = path.join(home, "matrix-artifacts");
    write(root, { "matrix.json": "{}" });
    const app = repo(path.join(root, "checkouts", "app"), ".screenshots\n.videos\n", {
      screenshots: 'mkdir -p "$SCREENSHOT_OUTPUT_DIR" && echo shot > "$SCREENSHOT_OUTPUT_DIR/s.txt"',
      videos: 'mkdir -p "$VIDEO_OUTPUT_DIR/hero" && echo video > "$VIDEO_OUTPUT_DIR/hero/out.txt"',
    });
    const shotsOnly = repo(path.join(root, "checkouts", "shots-only"), ".screenshots\n", {
      screenshots: "echo shot",
    });
    gitIn(shotsOnly, "remote", "set-url", "origin", "git@github.com:a2f0/shots-only.git");
    gitInit(root);

    // Screenshot capture reserves the namespace in repository.json for both repos.
    expect(run("screenshots", ["link", "--apply"], root).code).toBe(0);
    // Videos selects only checkouts that declare a videos script or have .videos.
    const statusBefore = run("videos", ["status", "--json"], root);
    expect(statusBefore.code).toBe(1);
    expect(JSON.parse(statusBefore.stdout).entries.map((entry: { name: string }) => entry.name)).toEqual(["app"]);

    // Video capture auto-links .videos, honors VIDEO_OUTPUT_DIR, and records capture.json under videos/.
    const child = Bun.spawn([process.execPath, cli, "videos", "capture", "--apply", "--json"], { cwd: app, env: cliEnv(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ applied: true, store: path.join(artifacts, "app/videos"), record: { status: "complete", exitCode: 0 } });
    expect(lstatSync(path.join(app, VIDEOS_STORE.link)).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(artifacts, "app/videos/hero/out.txt"), "utf8")).toBe("video\n");
    expect(readRecord(path.join(artifacts, "app/videos"))?.status).toBe("complete");
    expect(readRecord(path.join(artifacts, "app/screenshots"))).toBeUndefined();

    // --all finds video-capturing clones and omits screenshot-only repositories whose namespace already exists.
    const allStatus = run("videos", ["status", "--all", "--json"], root);
    expect(allStatus.code).toBe(0);
    expect(JSON.parse(allStatus.stdout).entries.map((entry: { name: string; project: string }) => [entry.name, entry.project])).toEqual([
      ["matrix/checkouts/app", "app"],
    ]);

    // A held screenshot lock does not block a video capture (separate lock files).
    const releaseShotsLock = acquireLock(path.join(artifacts, "app", LOCK), {
      pid: process.pid,
      host: os.hostname(),
      checkout: app,
      startedAt: new Date().toISOString(),
    });
    try {
      const concurrent = run("videos", ["capture", "--apply", "--json"], app);
      expect(concurrent.code, concurrent.stderr).toBe(0);
      expect(JSON.parse(concurrent.stdout)).toMatchObject({ applied: true, record: { status: "complete", exitCode: 0 } });
    } finally {
      releaseShotsLock();
    }

    // A clone with a local .videos directory and trailing slash in .gitignore is refused until fixed; with plain .videos, --supersede moves it aside under videos-.
    const sibling = repo(path.join(home, "app2"), ".videos/\n", { videos: "echo ok" });
    write(sibling, { ".videos/old.mp4": "old" });
    const slashed = run("videos", ["link", "--json"], sibling);
    expect(slashed.code).toBe(1);
    expect(JSON.parse(slashed.stdout).results[0].blocked).toContain("without a trailing slash");

    write(sibling, { ".gitignore": ".videos\n" });
    const blocked = run("videos", ["link", "--json"], sibling);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stdout).results[0].blocked).toContain("--supersede");

    const superseded = run("videos", ["link", "--supersede", "--apply", "--json"], sibling);
    expect(superseded.code, superseded.stderr).toBe(0);
    const result = JSON.parse(superseded.stdout).results[0];
    expect(result.action).toBe("supersede-and-link");
    expect(path.basename(result.superseded)).toStartWith("videos-app2-");
    expect(readFileSync(path.join(result.superseded, "old.mp4"), "utf8")).toBe("old");
    expect(readFileSync(path.join(sibling, ".videos/hero/out.txt"), "utf8")).toBe("video\n");

    // Help, empty args, and missing script exit codes match the CLI contract.
    expect(run("videos", ["--help"], app)).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Usage: agent-tool videos <status\|link\|capture>/) });
    expect(run("videos", [], app)).toMatchObject({ code: 2, stdout: expect.stringMatching(/^Usage: agent-tool videos <status\|link\|capture>/) });
    expect(run("videos", ["capture", "--apply"], shotsOnly)).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("has no `videos` package script; see the capture-artifacts skill's repository contract"),
    });

    // A clone whose .screenshots already links to a --project namespace shares that same namespace for .videos.
    const isolated = repo(path.join(home, "isolated"), ".screenshots\n.videos\n", { screenshots: "echo shot", videos: "echo video" });
    expect(run("screenshots", ["link", "--project", "custom-ns", "--apply"], isolated).code).toBe(0);
    const linkedVideo = run("videos", ["link", "--apply", "--json"], isolated);
    expect(linkedVideo.code, linkedVideo.stderr).toBe(0);
    expect(JSON.parse(linkedVideo.stdout).results[0]).toMatchObject({
      project: "custom-ns",
      store: path.join(artifacts, "custom-ns/videos"),
      action: "link",
      applied: true,
    });
  }, 30_000);
});
