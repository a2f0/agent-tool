import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { saveRecord } from "../processes/ledger";
import type { ProcessRow } from "../processes/table";
import { isolatedGitEnvironment as gitEnvironment } from "../system/checkouts";
import { gitIn, gitInit, tempDir, useCheckoutFixtures, write } from "../system/checkouts.testUtils";
import { formatAge, gitDirs, gitLockReason, parseDuration, recentActivity, recordedBusyProcesses } from "./activity";
import { findCandidates, parseIgnored, parsePorcelain, protectedName, selected, unsafeReason } from "./candidates";
import { parseOptions, repoTransition, space } from "./command";
import { applyMachine, cargoCacheRemovals, derivedDataRemovals, type Host, INSTALLING, isInstallingProcess, type MachineItem, machineItems } from "./machine";
import { busyRoots, classifyPsStat, isExitingStat, isHarness, isLiveProcess, isMcpServer, type Proc, parseEtime, parseProcesses, processes } from "./processes";
import { resolveTargets } from "./targets";

useCheckoutFixtures();

/** A cleanup run whose report is discarded, or collected by `print`. */
function main(
  argv: string[],
  cwd = process.cwd(),
  discover: () => Proc[] = processes,
  print: (text: string) => void = () => {},
  now: () => number = Date.now,
  loadProcessTable?: () => Map<number, ProcessRow>,
): number {
  return space(argv, cwd, discover, print, now, loadProcessTable);
}

/** A repository with every kind of ignored path the cleanup must tell apart. */
function fixture(root = tempDir("space-cleanup")): string {
  mkdirSync(root, { recursive: true });
  gitInit(root);
  write(root, {
    ".gitignore": ["node_modules/", ".turbo/", "dist/", "build/", "out/", ".wrangler/", ".secrets", ".env", "packages/*/node_modules/", "scratch/"].join("\n"),
    "src/index.ts": "x",
    ".turbo/cache/a": "x",
    "dist/index.js": "x",
    // Build-named trees holding credentials or a local database.
    "packages/app/dist/.env": "SECRET=1",
    "packages/app/out/data.sqlite": "x",
    "packages/app/.turbo/.env.example": "x",
  });
  // A clone nested deep inside a cache directory.
  mkdirSync(path.join(root, "test-results/vendor/clone/.git"), { recursive: true });
  write(root, {
    "test-results/vendor/clone/notes.md": "x",
    "node_modules/pkg/index.js": "x",
    "node_modules/.cache/babel/a": "x",
    "packages/app/package.json": "{}",
    "packages/app/node_modules/pkg/index.js": "x",
    ".wrangler/state/d1/db.sqlite": "x",
    ".wrangler/tmp/bundle.js": "x",
    ".env": "SECRET=1",
    "scratch/notes.md": "x",
    // Untracked but not ignored: only a person decides about these.
    "coverage/lcov.info": "x",
    // Ignored but tracked: never removed.
    "build/keep.txt": "x",
  });
  gitIn(root, "add", "-f", "build/keep.txt");
  // An ignored nested repository named like build output.
  mkdirSync(path.join(root, "out", ".git"), { recursive: true });
  write(root, { "out/file": "x" });
  // A symlink to credentials outside the repository.
  const secrets = tempDir("space-cleanup-secrets");
  write(secrets, { "prod/key": "secret" });
  symlinkSync(secrets, path.join(root, ".secrets"));
  gitIn(root, "add", ".gitignore", "src/index.ts", "packages/app/package.json");
  gitIn(root, "commit", "-qm", "init");
  return root;
}

describe("space cleanup", () => {
  test("parses ignored entries from porcelain status", () => {
    expect(parseIgnored("?? new.txt\0!! dist/\0!! .env\0 M src/a.ts\0")).toEqual(["dist", ".env"]);
  });

  test("finds only ignored, untracked, regenerable paths", () => {
    const root = fixture();
    const found = Object.fromEntries(findCandidates(root).map(candidate => [candidate.path, candidate.tier]));
    expect(found).toEqual({
      ".turbo": "caches",
      dist: "builds",
      node_modules: "deps",
      "node_modules/.cache": "caches",
      "packages/app/node_modules": "deps",
      ".wrangler/tmp": "caches",
      "packages/app/.turbo": "caches",
    });
  }, 30_000);

  test("selects tiers without double-counting nested paths", () => {
    const candidates = [
      { path: "node_modules", tier: "deps" as const, bytes: 10 },
      { path: "node_modules/.cache", tier: "caches" as const, bytes: 4 },
      { path: ".turbo", tier: "caches" as const, bytes: 1 },
    ];
    expect(selected(candidates, new Set(["caches"])).map(candidate => candidate.path)).toEqual([".turbo", "node_modules/.cache"]);
    expect(selected(candidates, new Set(["caches", "deps"])).map(candidate => candidate.path)).toEqual([".turbo", "node_modules"]);
  });

  test("a dry run changes nothing and --apply removes only the chosen tiers", () => {
    const root = fixture();
    expect(main([root], process.cwd(), () => [])).toBe(0);
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);
    expect(main([root, "--apply", "--include-busy"], process.cwd(), () => [])).toBe(0);
    for (const gone of ["packages/app/.turbo", ".turbo", "node_modules/.cache", ".wrangler/tmp"]) expect(existsSync(path.join(root, gone))).toBe(false);
    for (const kept of [
      "packages/app/dist/.env",
      "packages/app/out/data.sqlite",
      "test-results/vendor/clone/notes.md",
      "dist",
      "node_modules/pkg",
      ".wrangler/state/d1/db.sqlite",
      ".env",
      "scratch/notes.md",
      "coverage/lcov.info",
      "build/keep.txt",
      "out/file",
      ".secrets/prod/key",
      "src/index.ts",
    ]) {
      expect(existsSync(path.join(root, kept))).toBe(true);
    }
  }, 30_000);

  test("resolves a matrix workspace to itself and its checkouts, and a checkout to itself", () => {
    const workspace = fixture();
    write(workspace, { "matrix.json": "{}" });
    const checkout = realpathSync(fixture(path.join(workspace, "checkouts", "app")));
    write(workspace, { ".gitignore": "checkouts/\n" });
    expect(resolveTargets(workspace, []).targets.map(target => target.name)).toEqual([path.basename(workspace), "app"]);
    expect(resolveTargets(workspace, ["a2f0/app"]).targets.map(target => target.root)).toEqual([checkout]);
    const inside = resolveTargets(path.join(checkout, "src"), []);
    expect(inside.workspace).toBeUndefined();
    expect(inside.targets.map(target => target.root)).toEqual([checkout]);
  }, 30_000);

  test("counts other processes as busy, but not this one, its ancestors, pipeline filters, or idle shells", () => {
    const procs: Proc[] = [
      { pid: 1, ppid: 0, name: "launchd", args: "", cwd: "/" },
      { pid: 10, ppid: 1, name: "claude", args: "claude", cwd: "/w" },
      { pid: 11, ppid: 10, pgid: 11, name: "bun", args: "bun space", cwd: "/w/checkouts/a" },
      { pid: 12, ppid: 10, pgid: 11, name: "head", args: "head", cwd: "/w/checkouts/a" },
      { pid: 13, ppid: 10, pgid: 11, name: "node", args: "vite build --watch", cwd: "/w/checkouts/a" },
      { pid: 20, ppid: 1, name: "zsh", args: "-zsh", cwd: "/w/checkouts/b" },
      { pid: 21, ppid: 1, name: "node", args: "vite", cwd: "/w/checkouts/b/web" },
      { pid: 22, ppid: 1, name: "bun", args: "bun test", cwd: "/w/checkouts/a" },
      { pid: 23, ppid: 1, name: "codex", args: "codex", cwd: "/w" },
      { pid: 24, ppid: 1, name: "bash", args: "bash build.sh", cwd: "/w/checkouts/b" },
      { pid: 25, ppid: 1, name: "zsh", args: "/bin/zsh -il", cwd: "/w/checkouts/b" },
      { pid: 26, ppid: 1, name: "cargo", args: "cargo build --manifest-path checkouts/c/Cargo.toml", cwd: "/w" },
      { pid: 27, ppid: 1, name: "bun", args: "bun --cwd=checkouts/d run build", cwd: "/w" },
    ];
    const busy = busyRoots(procs, ["/w", "/w/checkouts/a", "/w/checkouts/b", "/w/checkouts/c", "/w/checkouts/d"], 11);
    expect(Object.fromEntries([...busy].map(([root, list]) => [root, list.map(proc => proc.pid)]))).toEqual({
      "/w/checkouts/a": [13, 22],
      "/w/checkouts/b": [21, 24],
      "/w": [23, 26, 27],
      "/w/checkouts/c": [26],
      "/w/checkouts/d": [27],
    });
  });

  test("rechecks tracked files at removal time", () => {
    const root = fixture();
    expect(unsafeReason(root, ".turbo")).toBeUndefined();
    gitIn(root, "add", "-f", ".turbo/cache/a");
    expect(unsafeReason(root, ".turbo")).toBe("tracked");
  }, 30_000);

  test("--deps alone adds only dependencies", () => {
    expect(parseOptions(["--deps"]).tiers).toEqual(new Set(["caches", "deps"]));
  });

  test("fails closed when processes cannot be listed", () => {
    const root = fixture();
    expect(() =>
      main([root, "--apply"], root, () => {
        throw new Error("cannot list processes with lsof");
      }),
    ).toThrow("cannot list processes");
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);
  }, 30_000);

  test("ignores inherited variables that bind git to another repository", () => {
    const root = fixture();
    const other = fixture();
    write(other, { ".turbo/tracked": "x" });
    gitIn(other, "add", "-f", ".turbo/tracked");
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try {
      expect(gitEnvironment().GIT_DIR).toBeUndefined();
      expect(unsafeReason(root, ".turbo")).toBeUndefined();
      expect(findCandidates(root).map(candidate => candidate.path)).toContain(".turbo");
      expect(unsafeReason(other, ".turbo")).toBe("tracked");
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  }, 30_000);

  describe("--machine", () => {
    function host(commands: string[]) {
      const home = tempDir("space-cleanup-home");
      write(home, {
        "Library/Developer/Xcode/DerivedData/App-abc/Build/x": "x",
        "Library/Developer/Xcode/DerivedData/App-abc/SourcePackages/checkouts/Lib/.git/HEAD": "x",
        "Library/Developer/Xcode/DerivedData/SourcePackages/checkouts/Shared/.git/HEAD": "x",
        "Library/Developer/Xcode/DerivedData/App-abc/Packages/checkouts/Custom/.git/HEAD": "x",
        "Library/Developer/Xcode/DerivedData/clone/.git/HEAD": "x",
        "Library/Developer/Xcode/DerivedData/clone/src/main.swift": "x",
        "Library/Developer/Xcode/DerivedData/App-abc/Tools/.env": "TOKEN=1",
        "Library/Developer/Xcode/DerivedData/.env": "TOKEN=1",
        "Library/Developer/Xcode/DerivedData/notes.sqlite": "x",
        "Library/Developer/Xcode/DerivedData/.secrets/Build/key": "x",
        "Library/Developer/Xcode/DerivedData/info.plist": "x",
        ".bun/install/cache/pkg/x": "x",
        ".gradle/caches/x": "x",
      });
      const ran: string[] = [];
      const outputs = new Map([
        ["bun", path.join(home, ".bun/install/cache")],
        ["xcrun", "    iPhone 8 (ABC) (Shutdown) (unavailable, runtime profile not found)\n"],
        ["brew", "==> This operation would free approximately 1.5GB of disk space."],
      ]);
      const fake: Host = {
        home,
        has: command => commands.includes(command),
        output: command => outputs.get(command) ?? "",
        run: (command, args) => {
          ran.push(`${command} ${args.join(" ")}`);
          return "";
        },
      };
      return { home, ran, fake };
    }

    test("empties DerivedData, runs cache commands, and leaves report-only items alone", () => {
      const { home, ran, fake } = host(["bun", "xcrun", "brew"]);
      const items = machineItems([], fake);
      expect(
        items
          .filter(item => item.reportOnly)
          .map(item => item.id)
          .toSorted(),
      ).toEqual(["gradle-caches", "unavailable-simulators"]);
      expect(applyMachine(items, () => [])).toBe(0);
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/App-abc/Build"))).toBe(false);
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/App-abc/SourcePackages/checkouts/Lib/.git/HEAD"))).toBe(true);
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/SourcePackages/checkouts/Shared/.git/HEAD"))).toBe(true);
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/App-abc/Packages/checkouts/Custom/.git/HEAD"))).toBe(true);
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/clone/src/main.swift"))).toBe(true);
      for (const kept of ["App-abc/Tools/.env", ".env", "notes.sqlite", ".secrets/Build/key"]) {
        expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData", kept))).toBe(true);
      }
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/info.plist"))).toBe(false);
      expect(ran.toSorted()).toEqual(["brew cleanup", "bun pm cache rm"]);
      expect(existsSync(path.join(home, ".gradle/caches/x"))).toBe(true);
    }, 30_000);

    test("lists every machine item in a fixed order, with its kind and guard", () => {
      const { home, fake } = host(["bun", "xcrun", "brew", "npm", "pnpm", "tmutil", "docker"]);
      write(home, {
        ".npm/_cacache/x": "x",
        "Library/Caches/ms-playwright/x": "x",
        "Library/Developer/Xcode/iOS DeviceSupport/x": "x",
        "Library/Developer/CoreSimulator/Devices/x": "x",
      });
      const output = fake.output;
      fake.output = (command, args) => (command === "tmutil" ? "com.apple.TimeMachine.1.local\ncom.apple.TimeMachine.2.local\n" : output(command, args));
      const procs: Proc[] = [{ pid: 5, ppid: 1, name: "bun", args: "bun install", cwd: "/x" }];
      const items = machineItems(procs, fake).map(({ id, description, reportOnly, bytes, skipped, apply, guard }) => ({
        id,
        description,
        reportOnly,
        bytes: String(typeof bytes),
        skipped,
        apply: String(typeof apply),
        guard: String(typeof guard),
      }));
      const item = (id: string, description: string, reportOnly: boolean, bytes: string, apply: boolean, skipped?: string) => ({
        id,
        description,
        reportOnly,
        bytes,
        skipped,
        apply: apply ? "function" : "undefined",
        guard: skipped !== undefined || id === "xcode-derived-data" ? "function" : "undefined",
      });
      const installing = "an install is running (pid 5)";
      expect(items).toEqual([
        item(
          "xcode-derived-data",
          "Xcode DerivedData builds and indexes, keeping SourcePackages, repositories, and data files (~/Library/Developer/Xcode/DerivedData)",
          false,
          "number",
          true,
        ),
        item(
          "unavailable-simulators",
          "1 simulators whose runtime is no longer installed; `xcrun simctl delete unavailable` removes them and their app data",
          true,
          "undefined",
          false,
        ),
        item("homebrew-cleanup", "Old Homebrew versions and downloads (`brew cleanup`)", false, "number", true, installing),
        item("bun-cache", "Bun install cache (~/.bun/install/cache)", false, "number", true, installing),
        item("npm-cache", "npm cache (~/.npm/_cacache)", false, "number", true, installing),
        item("pnpm-store", "Packages no project references in the pnpm store (`pnpm store prune`)", false, "undefined", true, installing),
        item(
          "gradle-caches",
          "Gradle caches; delete with Gradle stopped if Android builds can wait for a re-download (~/.gradle/caches)",
          true,
          "number",
          false,
        ),
        item("playwright-browsers", "Playwright browsers; old versions no project pins can go (~/Library/Caches/ms-playwright)", true, "number", false),
        item(
          "ios-device-support",
          "iOS DeviceSupport; versions for devices no longer used can go (~/Library/Developer/Xcode/iOS DeviceSupport)",
          true,
          "number",
          false,
        ),
        item(
          "simulator-devices",
          "Simulator devices; `xcrun simctl erase` or delete ones no project uses (~/Library/Developer/CoreSimulator/Devices)",
          true,
          "number",
          false,
        ),
        item("local-snapshots", "2 Time Machine local snapshots hold deleted files' space until macOS thins them", true, "undefined", false),
        item("docker", "Docker images, containers, and volumes; `docker system df` sizes them, and pruning is the owner's call", true, "undefined", false),
      ]);
    }, 30_000);

    test("waits for running installs and Xcode builds", () => {
      const { home, ran, fake } = host(["bun", "brew"]);
      const procs: Proc[] = [
        { pid: 5, ppid: 1, name: "bun", args: "bun install --frozen-lockfile", cwd: "/x" },
        { pid: 6, ppid: 1, name: "xcodebuild", args: "xcodebuild -workspace App", cwd: "/x" },
      ];
      const items = machineItems(procs, fake);
      expect(Object.fromEntries(items.map(item => [item.id, item.skipped]))).toMatchObject({
        "xcode-derived-data": "xcodebuild is running (pid 6)",
        "bun-cache": "an install is running (pid 5)",
        "homebrew-cleanup": "an install is running (pid 5)",
      });
      expect(applyMachine(items, () => procs)).toBe(0);
      expect(ran).toEqual([]);
      expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/App-abc/Build/x"))).toBe(true);
    }, 30_000);

    test("skips report-only probes and directory measurements when includeReportOnly is false", () => {
      const { home, fake } = host(["bun", "xcrun", "brew", "npm", "pnpm", "tmutil", "docker"]);
      write(home, {
        ".npm/_cacache/x": "x",
        ".cargo/registry/cache/index.crates.io/a.crate": "x",
        "Library/Caches/ms-playwright/x": "x",
        "Library/Developer/Xcode/iOS DeviceSupport/x": "x",
        "Library/Developer/CoreSimulator/Devices/x": "x",
      });
      const baseHas = fake.has;
      const baseOutput = fake.output;
      const hasCalls: string[] = [];
      const outputCalls: string[] = [];
      const measuredPaths: string[] = [];
      const spied: Host = {
        ...fake,
        has: command => {
          hasCalls.push(command);
          return baseHas(command);
        },
        output: (command, args) => {
          outputCalls.push(command);
          return command === "tmutil" ? "com.apple.TimeMachine.1.local\n" : baseOutput(command, args);
        },
        measure: paths => {
          measuredPaths.push(...paths);
          return new Map(paths.map(entry => [entry, 1024]));
        },
      };

      const reclaimable = machineItems([], spied, { includeReportOnly: false });
      expect(reclaimable.map(item => item.id)).toEqual([
        "xcode-derived-data",
        "homebrew-cleanup",
        "bun-cache",
        "npm-cache",
        "pnpm-store",
        "cargo-registry-cache",
      ]);
      expect(reclaimable.every(item => !item.reportOnly)).toBe(true);
      for (const skippedCmd of ["xcrun", "tmutil", "docker"]) {
        expect(hasCalls).not.toContain(skippedCmd);
        expect(outputCalls).not.toContain(skippedCmd);
      }
      for (const skippedDir of [
        path.join(home, ".gradle/caches"),
        path.join(home, "Library/Caches/ms-playwright"),
        path.join(home, "Library/Developer/Xcode/iOS DeviceSupport"),
        path.join(home, "Library/Developer/CoreSimulator/Devices"),
      ]) {
        expect(measuredPaths).not.toContain(skippedDir);
      }

      hasCalls.length = 0;
      outputCalls.length = 0;
      measuredPaths.length = 0;
      const full = machineItems([], spied);
      expect(full.filter(item => item.reportOnly).map(item => item.id)).toEqual([
        "unavailable-simulators",
        "gradle-caches",
        "playwright-browsers",
        "ios-device-support",
        "simulator-devices",
        "local-snapshots",
        "docker",
      ]);
      expect(hasCalls).toContain("xcrun");
      expect(hasCalls).toContain("tmutil");
      expect(hasCalls).toContain("docker");
      expect(outputCalls).toContain("xcrun");
      expect(outputCalls).toContain("tmutil");
      expect(measuredPaths).toContain(path.join(home, ".gradle/caches"));
      expect(measuredPaths).toContain(path.join(home, "Library/Caches/ms-playwright"));
    }, 30_000);
  });

  test("rechecks machine guards against processes started after the scan", () => {
    const home = tempDir("space-cleanup-home");
    write(home, { "Library/Developer/Xcode/DerivedData/App-abc/Build/x": "x" });
    const fake: Host = { home, has: () => false, output: () => "", run: () => "" };
    const items = machineItems([], fake);
    expect(items[0]?.skipped).toBeUndefined();
    applyMachine(items, () => [{ pid: 7, ppid: 1, name: "xcodebuild", args: "xcodebuild", cwd: "/x" }]);
    expect(items[0]?.skipped).toBe("xcodebuild is running (pid 7)");
    expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/App-abc/Build/x"))).toBe(true);
  }, 30_000);

  test("skips repositories that became busy after the scan", () => {
    const root = realpathSync(fixture());
    let calls = 0;
    const discover = (): Proc[] => (calls++ === 0 ? [] : [{ pid: 999999, ppid: 1, name: "node", args: "vite build", cwd: path.join(root, "src") }]);
    expect(main([root, "--apply"], root, discover)).toBe(0);
    expect(calls).toBe(2);
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);
  }, 30_000);

  test("canonicalizes symlinked targets so busy detection sees them", () => {
    const root = realpathSync(fixture());
    const linkDir = tempDir("space-cleanup-link");
    symlinkSync(root, path.join(linkDir, "repo"));
    expect(resolveTargets(linkDir, ["repo"]).targets.map(target => target.root)).toEqual([root]);
  }, 30_000);

  test("canonicalizes checkouts reached through a symlinked checkouts directory", () => {
    const workspace = realpathSync(fixture());
    write(workspace, {
      "matrix.json": "{}",
      ".gitignore": "checkouts\n",
    });
    const elsewhere = realpathSync(tempDir("space-cleanup-checkouts"));
    const checkout = fixture(path.join(elsewhere, "app"));
    symlinkSync(elsewhere, path.join(workspace, "checkouts"));
    expect(resolveTargets(workspace, []).targets.map(target => target.root)).toEqual([workspace, realpathSync(checkout)]);
  }, 30_000);

  test("recognizes installs however they are launched", () => {
    for (const args of [
      "bun install --frozen-lockfile",
      "bun run agent-tool bun install",
      "/opt/homebrew/Library/Homebrew/brew.rb install ffmpeg",
      "/opt/homebrew/Library/Homebrew/brew.rb upgrade",
      "node /usr/local/lib/node_modules/pnpm/bin/pnpm.cjs install",
      "node /usr/local/lib/node_modules/npm/bin/npm-cli.js ci",
      "node .yarn/releases/yarn.js add left-pad",
      "bun --cwd /repo install",
      "npm --prefix packages/api ci",
      "pnpm -C web install --frozen-lockfile",
      "bun --verbose install",
      "bun run agent-tool bun install --cwd packages/api",
      "bun update",
      "npm update react",
      "pnpm up --latest",
      "bun run agent-tool bun update typescript",
      "bun run agent-tool bun remove left-pad",
      "bunx prettier --check .",
      "npx tsc",
      "pnpm dlx create-vite",
      "bun x eslint",
    ])
      expect(INSTALLING.test(args)).toBe(true);
    for (const args of ["bun test", "npm run build", "brew list", "node install.js", "bun --cwd /repo test"]) expect(INSTALLING.test(args)).toBe(false);
  });

  test("a launcher that ran this command, such as bunx, is not a running install", () => {
    const home = tempDir("space-cleanup-home");
    write(home, { ".npm/_cacache/x": "x" });
    const fake: Host = { home, has: command => command === "npm", output: () => "", run: () => "" };
    const launched: Proc[] = [
      { pid: process.pid, ppid: 4_000_001, name: "bun", args: "bun /x/agent-tool/src/index.ts space --machine", cwd: "/x" },
      { pid: 4_000_001, ppid: 1, name: "bunx", args: "bunx --bun @a2f0/agent-tool@latest space --machine", cwd: "/x" },
    ];
    expect(machineItems(launched, fake).find(item => item.id === "npm-cache")?.skipped).toBeUndefined();
    const items = machineItems([...launched, { pid: 4_000_002, ppid: 1, name: "npx", args: "npx tsc", cwd: "/y" }], fake);
    expect(items.find(item => item.id === "npm-cache")?.skipped).toBe("an install is running (pid 4000002)");
    expect(applyMachine(machineItems([], fake), () => launched)).toBe(0);
  }, 30_000);

  test("leaves out a checkout whose .git Git cannot read, which would answer for the workspace", () => {
    const workspace = realpathSync(fixture());
    write(workspace, { "matrix.json": "{}", ".gitignore": "checkouts/\n" });
    const checkout = realpathSync(fixture(path.join(workspace, "checkouts", "app")));
    mkdirSync(path.join(workspace, "checkouts", "broken", ".git"), { recursive: true });
    expect(resolveTargets(workspace, []).targets.map(target => target.root)).toEqual([workspace, checkout]);
  }, 30_000);

  test("removes build output that holds a build system's own database, and Bundler's vendor/bundle", () => {
    const home = tempDir("space-cleanup-home");
    const derived = path.join(home, "Library/Developer/Xcode/DerivedData");
    write(derived, {
      "App-abc/Build/Intermediates.noindex/XCBuildData/build.db": "x",
      "App-abc/Build/Products/Debug/App.app/App": "x",
      "App-abc/Index.noindex/DataStore/v5/units/x": "x",
      "App-abc/Logs/data.db": "x",
    });
    expect(derivedDataRemovals(derived).toSorted()).toEqual([path.join(derived, "App-abc/Build"), path.join(derived, "App-abc/Index.noindex")]);
    const root = realpathSync(tempDir("space-cleanup-build-db"));
    gitInit(root);
    write(root, {
      ".gitignore": ".build/\nbuild/\nvendor/bundle/\ndist/\n",
      "Package.swift": "x",
      ".build/build.db": "x",
      ".build/debug/App": "x",
      "build/XCBuildData/build.db": "x",
      "vendor/keep.txt": "x",
      "vendor/bundle/ruby/3.3.0/gems/rake/x": "x",
      "dist/cache.db": "x",
    });
    gitIn(root, "add", ".gitignore", "Package.swift", "vendor/keep.txt");
    gitIn(root, "commit", "-qm", "init");
    expect(Object.fromEntries(findCandidates(root).map(candidate => [candidate.path, candidate.tier]))).toEqual({ ".build": "builds", build: "builds", "vendor/bundle": "deps" });
    expect(unsafeReason(root, "dist")).toBe("contains dist/cache.db");
  }, 30_000);

  test("reports a repository it could not scan by its error alone, busy or not", () => {
    const root = realpathSync(fixture());
    writeFileSync(path.join(root, ".git", "index"), "not an index");
    let output = "";
    expect(main([root, "--json"], root, () => [{ pid: 900009, ppid: 1, name: "node", args: "vite", cwd: root }], text => {
      output += text;
    })).toBe(1);
    const [repo] = JSON.parse(output).repos;
    expect(repo.error).toBeString();
    expect(repo.skipped).toBeUndefined();
  }, 30_000);

  test("reports a repository it could not judge mid-apply as not cleaned, with what it removed before", () => {
    const first = realpathSync(fixture());
    const second = realpathSync(fixture());
    let calls = 0;
    const discover = (): Proc[] => {
      if (++calls > 2) throw new Error("cannot list processes with lsof");
      return [];
    };
    let output = "";
    expect(main([first, second, "--apply", "--json"], first, discover, text => {
      output += text;
    })).toBe(1);
    const report = JSON.parse(output);
    expect(report.repos[0].removed).toContain(".turbo");
    expect(report.repos[1]).toMatchObject({ error: "not cleaned: cannot list processes with lsof" });
    expect(existsSync(path.join(second, ".turbo"))).toBe(true);
  }, 30_000);

  test("lists processes again before each guarded machine item", () => {
    const home = tempDir("space-cleanup-home");
    write(home, {
      "Library/Developer/Xcode/DerivedData/App-abc/Build/x": "x",
      ".npm/_cacache/x": "x",
    });
    const ran: string[] = [];
    const fake: Host = {
      home,
      has: command => command === "npm",
      output: () => "",
      run: (command, args) => {
        ran.push(`${command} ${args.join(" ")}`);
        return "";
      },
    };
    const items = machineItems([], fake);
    let calls = 0;
    // An install starts after DerivedData is cleaned and before the npm cache is.
    applyMachine(items, () => (calls++ === 0 ? [] : [{ pid: 8, ppid: 1, name: "node", args: "node /x/npm-cli.js install", cwd: "/x" }]));
    expect(calls).toBe(2);
    expect(ran).toEqual([]);
    expect(items.find(item => item.id === "npm-cache")?.skipped).toBe("an install is running (pid 8)");
  }, 30_000);

  test("refuses paths inside protected directories", () => {
    const root = fixture();
    write(root, {
      ".gitignore": ".secrets-dir/\n.env.local/\n",
      ".env.local/build/x": "x",
    });
    gitIn(root, "add", ".gitignore");
    expect(unsafeReason(root, ".env.local/build")).toBe("inside .env.local");
    expect(protectedName(".secrets")).toBe(true);
    expect(protectedName("app.sqlite3")).toBe(true);
    expect(protectedName(".env.example")).toBe(false);
    expect(protectedName(".envrc")).toBe(true);
    expect(protectedName(".env-production")).toBe(true);
    expect(protectedName("dist")).toBe(false);
  }, 30_000);

  test("fails closed when a live process of this user has no visible working directory", () => {
    const table = [
      "  1   0   1   0 Ss   launchd",
      " 10   1  10 501 S    node",
      " 11   1  11 501 Z    <defunct>",
      " 12   1  12 501 S    gone",
      " 13   1  13 501 SE   exiting",
      " 14   1  14 501 X    dead",
    ].join("\n");
    const args = " 1 launchd\n 10 node build\n 11 \n 12 gone\n 13 exiting\n 14 dead";
    const alive = (pid: number) => pid !== 12;
    expect(() => parseProcesses(table, args, "", 501, alive)).toThrow("cannot read the working directory of node 10");
    const procs = parseProcesses(table, args, "p10\nfcwd\nn/repo\n", 501, alive);
    expect(procs.map(proc => [proc.pid, proc.cwd])).toEqual([
      [1, undefined],
      [10, "/repo"],
      [12, undefined],
    ]);
  });

  test("treats zombies and exiting processes as no longer live even when kill(0) succeeds", () => {
    for (const stat of ["Z", "Z+", "Zs", "X", "SE", "UE", "RE"]) {
      expect(isExitingStat(stat)).toBe(true);
      expect(isLiveProcess(42, () => true, () => stat)).toBe(false);
    }
    for (const stat of ["S", "R", "S+", "SNs", "U", "I"]) {
      expect(isExitingStat(stat)).toBe(false);
      expect(isLiveProcess(42, () => true, () => stat)).toBe(true);
    }
    // Missing from ps means it exited between kill(0) and ps; unreadable ps fails closed.
    expect(isLiveProcess(42, () => true, () => "")).toBe(false);
    expect(isLiveProcess(42, () => true, () => null)).toBe(true);
    expect(isLiveProcess(42, () => false, () => "S")).toBe(false);
    expect(isLiveProcess(process.pid)).toBe(true);
    // ps classification fails closed on signals, errors, or stderr, and reports gone only on clean exit 1.
    expect(classifyPsStat({ status: 0, stdout: " S+\n", stderr: "" })).toBe("S+");
    expect(classifyPsStat({ status: 1, stdout: "", stderr: "" })).toBe("");
    expect(classifyPsStat({ status: null, stdout: "", stderr: "" })).toBeNull();
    expect(classifyPsStat({ status: 1, stdout: "", stderr: "ps: illegal option" })).toBeNull();
    expect(classifyPsStat({ status: 2, stdout: "", stderr: "" })).toBeNull();
    expect(classifyPsStat({ status: 0, stdout: "S", stderr: "", error: new Error("ENOENT") })).toBeNull();
  });

  test("exits nonzero when a repository cannot be scanned", () => {
    const root = realpathSync(fixture());
    // A corrupt index keeps the repository resolvable but makes `git status` fail.
    writeFileSync(path.join(root, ".git", "index"), "not an index");
    expect(main([root], root, () => [])).toBe(1);
  }, 30_000);

  test("refuses trees holding credentials or bare repositories", () => {
    const root = fixture();
    write(root, { "dist/.envrc": "export TOKEN=1" });
    expect(unsafeReason(root, "dist")).toBe("contains dist/.envrc");
    rmSync(path.join(root, "dist/.envrc"));
    for (const part of ["HEAD", "objects/x", "refs/heads/main"]) write(root, { [`dist/mirror.git/${part}`]: "x" });
    expect(unsafeReason(root, "dist")).toBe("contains repository dist/mirror.git");
  }, 30_000);

  test("sizes a nested cache even when its parent is measured too", () => {
    const root = fixture();
    writeFileSync(path.join(root, "node_modules/.cache/babel/a"), "x".repeat(64 * 1024));
    let output = "";
    main([root, "--json", "--include-busy"], root, () => [], text => {
      output += text;
    });
    const report = JSON.parse(output) as { repos: Array<{ candidates: Array<{ path: string; bytes: number }> }> };
    const cache = report.repos[0]!.candidates.find(candidate => candidate.path === "node_modules/.cache");
    expect(cache!.bytes).toBeGreaterThanOrEqual(64 * 1024);
  }, 30_000);

  test("keeps machine guards when --include-busy is given and processes cannot be listed", () => {
    const home = tempDir("space-cleanup-home");
    write(home, { "Library/Developer/Xcode/DerivedData/App-abc/Build/x": "x" });
    const items = machineItems([], { home, has: () => false, output: () => "", run: () => "" });
    applyMachine(items, () => {
      throw new Error("cannot list processes with lsof");
    });
    expect(items[0]?.skipped).toContain("cannot list processes");
    expect(existsSync(path.join(home, "Library/Developer/Xcode/DerivedData/App-abc/Build/x"))).toBe(true);
  }, 30_000);

  test("leaves a DerivedData that is a repository or a symlink alone", () => {
    for (const kind of ["repository", "symlink"]) {
      const home = tempDir("space-cleanup-home");
      const target = kind === "repository" ? path.join(home, "Library/Developer/Xcode/DerivedData") : path.join(home, "elsewhere");
      write(target, {
        ".git/HEAD": "x",
        "Project/src/main.swift": "x",
      });
      if (kind === "symlink") {
        mkdirSync(path.join(home, "Library/Developer/Xcode"), { recursive: true });
        symlinkSync(target, path.join(home, "Library/Developer/Xcode/DerivedData"));
      }
      const items = machineItems([], { home, has: () => false, output: () => "", run: () => "" });
      expect(applyMachine(items, () => [])).toBe(1);
      expect(existsSync(path.join(target, "Project/src/main.swift"))).toBe(true);
    }
  }, 30_000);

  test("rechecks activity before each repository", () => {
    const first = realpathSync(fixture());
    const second = realpathSync(fixture());
    let calls = 0;
    // The second repository becomes busy while the first is being cleaned.
    const discover = (): Proc[] => (++calls <= 2 ? [] : [{ pid: 999998, ppid: 1, name: "node", args: "vite", cwd: second }]);
    main([first, second, "--apply"], first, discover);
    expect(existsSync(path.join(first, ".turbo"))).toBe(false);
    expect(existsSync(path.join(second, ".turbo"))).toBe(true);
  }, 30_000);

  test("refuses candidates inside a nested repository", () => {
    const root = fixture();
    write(root, { "node_modules/.git/HEAD": "x" });
    expect(unsafeReason(root, "node_modules/.cache")).toBe("inside repository node_modules");
    expect(findCandidates(root).map(candidate => candidate.path)).not.toContain("node_modules/.cache");
  }, 30_000);

  test("sizes DerivedData by what it would remove", () => {
    const home = tempDir("space-cleanup-home");
    const derived = path.join(home, "Library/Developer/Xcode/DerivedData");
    write(derived, {
      "App-abc/Build/x": "x".repeat(8 * 1024),
      "App-abc/SourcePackages/checkouts/Lib/big": "x".repeat(512 * 1024),
    });
    expect(derivedDataRemovals(derived)).toEqual([path.join(derived, "App-abc/Build")]);
    const item = machineItems([], { home, has: () => false, output: () => "", run: () => "" })[0]!;
    expect(item.bytes!).toBeLessThan(512 * 1024);
  }, 30_000);

  describe("report", () => {
    const CACHES = [
      ".turbo",
      ".parcel-cache",
      "coverage",
      ".nyc_output",
      "test-results",
      "playwright-report",
      "blob-report",
      "__pycache__",
      ".pytest_cache",
      ".mypy_cache",
    ];

    /** A repository whose ten caches sort by size in list order: `.turbo` largest. */
    function cachesFixture(): string {
      const root = realpathSync(tempDir("space-cleanup-report"));
      gitInit(root);
      write(root, { ".gitignore": `${CACHES.join("\n")}\n`, "src/index.ts": "x" });
      for (const [index, name] of CACHES.entries()) write(root, { [`${name}/data`]: "x".repeat((CACHES.length - index) * 16 * 1024) });
      gitIn(root, "add", ".gitignore", "src/index.ts");
      gitIn(root, "commit", "-qm", "init");
      return root;
    }

    /** What `main` prints and returns, with sizes and the fixture root replaced by placeholders. */
    function run(argv: string[], cwd: string, discover: () => Proc[]): { code: number; output: string } {
      let output = "";
      const code = main(argv, cwd, discover, text => {
        output += `${text}\n`;
      });
      return { code, output: output.replaceAll(cwd, "<root>").replace(/ +\d+(?:\.\d)? (?:B|KiB|MiB|GiB|TiB)/g, " <size>") };
    }

    test("prints a dry run with its busy repositories, longest lists cut short", () => {
      const root = cachesFixture();
      const procs = [900001, 900002, 900003, 900004].map(pid => ({ pid, ppid: 0, name: "node", args: "vite", cwd: root }));
      const { code, output } = run([root], root, () => procs);
      expect(code).toBe(0);
      expect(output).toBe(
        [
          "Space cleanup (dry run): <size> free",
          "",
          `${path.basename(root)} skipped, busy: node 900001, node 900002, node 900003, ...`,
          "  caches <size>, builds <size>, deps <size>",
          ...CACHES.slice(0, 8).map(name => `  caches <size>  ${name}`),
          "  ... and 2 more",
          "",
          "Totals: caches <size>, builds <size> (--builds), deps <size> (--deps)",
          "Nothing changed; rerun with --apply to remove the listed tiers.",
          "",
        ].join("\n"),
      );
    }, 30_000);

    test("prints what --apply removed and what it refused, and fails on a refusal", () => {
      const root = cachesFixture();
      let calls = 0;
      // The tree changes between the scan and the removal: `.turbo` now holds credentials.
      const discover = (): Proc[] => {
        if (calls++ === 1) write(root, { ".turbo/.env": "SECRET=1" });
        return [];
      };
      const { code, output } = run([root, "--apply", "--builds"], root, discover);
      expect(code).toBe(1);
      expect(calls).toBe(2);
      expect(output).toBe(
        [
          "Space cleanup (applied): <size> free",
          "",
          path.basename(root),
          "  caches <size>, builds <size>, deps <size>",
          "  caches <size>  .turbo",
          ...CACHES.slice(1, 8).map(name => `  removed <size>  ${name}`),
          "  ... and 2 more",
          "  FAILED .turbo: contains .turbo/.env",
          "",
          "Totals: caches <size>, builds <size>, deps <size> (--deps)",
          "Free: <size> -> <size>",
          "",
        ].join("\n"),
      );
      expect(existsSync(path.join(root, ".turbo/data"))).toBe(true);
      for (const name of CACHES.slice(1)) expect(existsSync(path.join(root, name))).toBe(false);
    }, 30_000);

    test("prints a repository that cannot be scanned, and JSON with every field", () => {
      const root = cachesFixture();
      writeFileSync(path.join(root, ".git", "index"), "not an index");
      const text = run([root], root, () => []);
      expect(text.code).toBe(1);
      expect(text.output).toMatch(
        new RegExp(`^Space cleanup \\(dry run\\): <size> free\n\n${path.basename(root)} error: .+\n  caches <size>, builds <size>, deps <size>\n\nTotals: `),
      );
      const busy = cachesFixture();
      const json = run([busy, "--json", "--deps"], busy, () => [{ pid: 900007, ppid: 0, name: "bun", args: "bun test", cwd: busy }]);
      expect(json.code).toBe(0);
      const report = JSON.parse(json.output);
      expect(Object.keys(report)).toEqual(["applied", "workspace", "tiers", "free", "totals", "repos"]);
      expect(report).toMatchObject({ applied: false, workspace: null, tiers: ["caches", "deps"], totals: { builds: 0, deps: 0 } });
      expect(Object.keys(report.free)).toEqual(["before"]);
      expect(report.repos).toHaveLength(1);
      expect(report.repos[0]).toMatchObject({
        name: path.basename(busy),
        root: "<root>",
        busy: [{ pid: 900007, name: "bun", cwd: "<root>" }],
        skipped: "busy",
      });
      expect(report.repos[0].candidates.map((candidate: { path: string }) => candidate.path).sort()).toEqual([...CACHES].sort());
    }, 30_000);
  });

  describe("--ensure", () => {
    const GIB = 1024 ** 3;

    /** A clone with a linked worktree and a sibling clone, each holding one `target` build and a free-space reading that grows as they go. */
    function clones() {
      const parent = realpathSync(tempDir("space-ensure"));
      const make = (name: string) => {
        const root = path.join(parent, name);
        mkdirSync(root);
        gitInit(root);
        write(root, { ".gitignore": "target/\nnode_modules/\n", "Cargo.toml": "[package]" });
        gitIn(root, "add", ".");
        gitIn(root, "commit", "-qm", "init");
        gitIn(root, "remote", "add", "origin", "git@github.com:a2f0/app.git");
        return root;
      };
      const app = make("app");
      const sibling = make("app2");
      const worktree = path.join(parent, "app-wt");
      gitIn(app, "worktree", "add", "-q", "-b", "feat/slice", worktree);
      const roots = { app, sibling, worktree };
      for (const root of Object.values(roots)) write(root, { "target/debug/app": "x", "node_modules/pkg/index.js": "x" });
      const built = (root: string) => existsSync(path.join(root, "target"));
      const freeBytes = () => (1 + 10 * Object.values(roots).filter(root => !built(root)).length) * GIB;
      // Stands in for this machine's own caches, which a test must never clean.
      let cacheCleaned = false;
      const caches = (): MachineItem[] => [
        { id: "bun", description: "Bun cache", reportOnly: false, bytes: 5 * GIB, apply: () => ((cacheCleaned = true), "cleaned") },
        { id: "docker", description: "Docker", reportOnly: true, bytes: 9 * GIB },
      ];
      const total = () => freeBytes() + (cacheCleaned ? 5 * GIB : 0);
      const run = (argv: string[], options: { procs?: Proc[]; discover?: () => Proc[]; now?: () => number; cwd?: string } = {}) => {
        let output = "";
        const print = (text: string) => {
          output += text;
        };
        const code = space(argv, options.cwd ?? app, options.discover ?? (() => options.procs ?? []), print, options.now ?? (() => Date.now() + 24 * 60 * 60 * 1000), undefined, total, caches);
        return { code, output };
      };
      return { ...roots, built, run };
    }

    test("only checks without --apply, and does nothing when enough is free", () => {
      const { app, worktree, built, run } = clones();
      expect(run(["--ensure", "20"])).toEqual({ code: 1, output: "Space: LOW (1.0 GiB free, 20.0 GiB wanted); rerun with --apply to clean until it is free." });
      const unlisted = () => space(["--ensure", "1GiB", "--apply"], app, () => { throw new Error("listed processes"); }, () => {}, Date.now, undefined, () => GIB);
      expect(unlisted()).toBe(0);
      expect(built(app) && built(worktree)).toBe(true);
    }, 30_000);

    test("cleans the repository's worktrees first and stops once enough is free", () => {
      const { app, sibling, worktree, built, run } = clones();
      const { code, output } = run(["--ensure", "11", "--apply"]);
      expect(code).toBe(0);
      expect(built(worktree)).toBe(false);
      expect(built(app) && built(sibling)).toBe(true);
      expect(output).toMatch(/^Space cleanup until 11\.0 GiB is free: 1\.0 GiB free\n.*  app-wt cleaned\nFree: 1\.0 GiB -> 11\.0 GiB, enough$/);
      // Installed dependencies are never part of it.
      expect(existsSync(path.join(worktree, "node_modules/pkg/index.js"))).toBe(true);
    }, 30_000);

    test("reaches the current repository, then siblings only when they have been idle", () => {
      const { app, sibling, worktree, built, run } = clones();
      expect(run(["--ensure=21", "--apply"], { cwd: worktree }).code).toBe(0);
      expect(built(app) || built(worktree)).toBe(false);
      expect(built(sibling)).toBe(true);
      const idle = run(["--ensure", "31", "--apply", "--json"]);
      expect(idle.code).toBe(0);
      expect(built(sibling)).toBe(false);
      expect(JSON.parse(idle.output)).toMatchObject({ applied: true, ensure: { wanted: 31 * GIB, reached: true }, free: { before: 21 * GIB, after: 31 * GIB }, machine: [] });
    }, 30_000);

    test("keeps a sibling active in the last 8 hours, cleans developer caches instead, and exits 1 when still short", () => {
      const { sibling, built, run } = clones();
      const first = run(["--ensure", "26", "--apply"], { now: Date.now });
      expect(first.code).toBe(0);
      expect(built(sibling)).toBe(true);
      expect(first.output).toContain("app2 skipped, recent: ");
      expect(first.output).toMatch(/ Bun cache: cleaned\n.* Docker: review\nFree: 1\.0 GiB -> 26\.0 GiB, enough$/);
      const short = run(["--ensure", "500", "--apply"], { now: Date.now });
      expect(short.code).toBe(1);
      expect(short.output).toEndWith("Free: 26.0 GiB -> 26.0 GiB, still below 500.0 GiB");
    }, 30_000);

    test("leaves a repository another process is working in, and moves on to the next", () => {
      const { app, worktree, built, run } = clones();
      const procs = [{ pid: 900001, ppid: 0, name: "cargo", args: "cargo test", cwd: worktree }];
      const { code, output } = run(["--ensure", "11", "--apply"], { procs });
      expect(code).toBe(0);
      expect(built(worktree)).toBe(true);
      expect(built(app)).toBe(false);
      expect(output).toContain("app-wt skipped, busy: cargo 900001");
    }, 30_000);

    test("from a matrix workspace, cleans its checkouts' worktrees before the checkouts and itself", () => {
      const workspace = realpathSync(tempDir("space-ensure-matrix"));
      const make = (root: string, ignore: string) => {
        mkdirSync(root, { recursive: true });
        gitInit(root);
        write(root, { ".gitignore": ignore, "Cargo.toml": "[package]" });
        gitIn(root, "add", ".");
        gitIn(root, "commit", "-qm", "init");
      };
      make(workspace, "target/\ncheckouts/\n");
      write(workspace, { "matrix.json": "{}" });
      const checkout = path.join(workspace, "checkouts", "app");
      make(checkout, "target/\n");
      const worktree = path.join(realpathSync(tempDir("space-ensure-wt")), "slice");
      gitIn(checkout, "worktree", "add", "-q", "-b", "feat/slice", worktree);
      const order = [worktree, checkout, workspace];
      for (const root of order) write(root, { "target/debug/app": "x" });
      const left = () => order.filter(root => existsSync(path.join(root, "target")));
      const until = (gone: number) => space(["--ensure", String(gone), "--apply"], workspace, () => [], () => {}, Date.now, undefined, () => (3 - left().length) * GIB, () => []);
      for (const gone of [1, 2, 3]) {
        expect(until(gone)).toBe(0);
        expect(left()).toEqual(order.slice(gone));
      }
    }, 30_000);

    test("reports what it cleaned when processes can no longer be listed, and why it stopped", () => {
      const { app, sibling, worktree, built, run } = clones();
      /** Lists nothing `listings` times, then fails: one listing opens a stage, and one more precedes each repository it cleans. */
      const failingAfter = (listings: number) => {
        let calls = 0;
        return (): Proc[] => {
          if (++calls > listings) throw new Error("cannot list processes with lsof");
          return [];
        };
      };
      // Nothing removed yet, whether the stage or the first repository could not be judged: the run cannot vouch for anything.
      for (const listings of [0, 1]) {
        expect(() => run(["--ensure", "500", "--apply"], { discover: failingAfter(listings) })).toThrow("cannot list processes");
        expect(built(worktree) && built(app)).toBe(true);
      }
      // The worktree is cleaned; the repository's own check fails, and nothing after it is tried.
      const { code, output } = run(["--ensure", "500", "--apply"], { discover: failingAfter(2) });
      expect(code).toBe(1);
      expect(built(worktree)).toBe(false);
      expect(built(app) && built(sibling)).toBe(true);
      expect(output).toMatch(/ app-wt cleaned\n.* app not cleaned\nStopped early: cannot list processes with lsof\nFree: 1\.0 GiB -> 11\.0 GiB, still below 500\.0 GiB$/);
      // The same at a developer cache: stage and repository for app, stage and repository for app2, then the caches' stage.
      const atCaches = run(["--ensure", "500", "--apply"], { discover: failingAfter(5) });
      expect(atCaches.code).toBe(1);
      expect(built(app) || built(sibling)).toBe(false);
      expect(atCaches.output).toMatch(/ Bun cache: not cleaned\n.* Docker: review\nStopped early: cannot list processes with lsof\nFree: 11\.0 GiB -> 31\.0 GiB, still below 500\.0 GiB$/);
      write(app, { "target/debug/app": "x" });
      const json = JSON.parse(run(["--ensure", "500", "--apply", "--json"], { discover: failingAfter(4) }).output);
      expect(json).toMatchObject({ ensure: { reached: false }, stopped: "cannot list processes with lsof", machine: [{ id: "bun" }, { id: "docker", reportOnly: true }] });
      // With every build gone, a failure there has removed nothing.
      expect(() => run(["--ensure", "500", "--apply"], { discover: failingAfter(3) })).toThrow("cannot list processes");
    }, 30_000);

    test("names a repository it could not clean", () => {
      const { app, worktree, run } = clones();
      let calls = 0;
      // Credentials appear in the build output between the scan and the removal.
      const discover = (): Proc[] => {
        if (++calls === 2) write(worktree, { "target/.env": "SECRET=1" });
        return [];
      };
      const { code, output } = run(["--ensure", "11", "--apply"], { discover });
      expect(code).toBe(0);
      expect(output).toContain("app-wt not cleaned\n    FAILED target: contains target/.env");
      expect(existsSync(path.join(worktree, "target/debug/app"))).toBe(true);
      expect(existsSync(path.join(app, "target"))).toBe(false);
    }, 30_000);

    // The generated permission rules allow `space --ensure` by prefix, which is safe only while these are refused.
    test("rejects options that would widen it, and sizes that are not positive", () => {
      for (const extra of [["app"], ["--deps"], ["--builds"], ["--machine"], ["--siblings"], ["--include-busy"], ["--min-age", "1h"]])
        expect(() => parseOptions(["--ensure", "20", ...extra])).toThrow("--ensure chooses what to clean");
      for (const value of ["0", "-1", "lots", "20MB", "", "9".repeat(400)]) expect(() => parseOptions(["--ensure", value])).toThrow("--ensure needs a number of GiB");
      expect(() => parseOptions(["--ensure"])).toThrow("--ensure needs a number of GiB");
      expect(parseOptions(["--ensure", "1.5GiB", "--apply"]).ensureBytes).toBe(1.5 * GIB);
    });

    test("skips report-only host probes and directory measurements during --ensure --apply while --machine keeps them", () => {
      const { app } = clones();
      const home = tempDir("space-ensure-machine-home");
      write(home, {
        ".bun/install/cache/pkg/x": "x",
        ".gradle/caches/x": "x",
        "Library/Caches/ms-playwright/x": "x",
        "Library/Developer/Xcode/iOS DeviceSupport/x": "x",
        "Library/Developer/CoreSimulator/Devices/x": "x",
      });
      const hasCalls: string[] = [];
      const outputCalls: string[] = [];
      const measuredPaths: string[] = [];
      let bunCleaned = false;
      const fakeHost: Host = {
        home,
        has: command => {
          hasCalls.push(command);
          return ["bun", "xcrun", "tmutil", "docker"].includes(command);
        },
        output: (command, _args) => {
          outputCalls.push(command);
          if (command === "bun") return path.join(home, ".bun/install/cache");
          if (command === "xcrun") return "    iPhone 8 (ABC) (Shutdown) (unavailable, runtime profile not found)\n";
          if (command === "tmutil") return "com.apple.TimeMachine.1.local\n";
          return "";
        },
        run: (command, args) => {
          if (command === "bun" && args.join(" ") === "pm cache rm") bunCleaned = true;
          return "cleaned";
        },
        measure: paths => {
          measuredPaths.push(...paths);
          return new Map(paths.map(entry => [entry, 4096]));
        },
      };

      let ensureOut = "";
      const ensureCode = space(
        ["--ensure", "10", "--apply", "--json"],
        app,
        () => [],
        text => {
          ensureOut += text;
        },
        Date.now,
        undefined,
        () => (bunCleaned ? 12 : 1) * GIB,
        (procs, options) => machineItems(procs, fakeHost, options),
      );
      expect(ensureCode).toBe(0);
      expect(bunCleaned).toBe(true);
      const ensureReport = JSON.parse(ensureOut);
      expect(ensureReport.machine.map((item: { id: string }) => item.id)).toEqual(["bun-cache"]);
      expect(ensureReport.machine.every((item: { reportOnly: boolean }) => !item.reportOnly)).toBe(true);
      for (const skippedCmd of ["xcrun", "tmutil", "docker"]) {
        expect(hasCalls).not.toContain(skippedCmd);
        expect(outputCalls).not.toContain(skippedCmd);
      }
      for (const skippedDir of [
        path.join(home, ".gradle/caches"),
        path.join(home, "Library/Caches/ms-playwright"),
        path.join(home, "Library/Developer/Xcode/iOS DeviceSupport"),
        path.join(home, "Library/Developer/CoreSimulator/Devices"),
      ]) {
        expect(measuredPaths).not.toContain(skippedDir);
      }

      // `space --machine` still probes and reports every report-only item unchanged.
      hasCalls.length = 0;
      outputCalls.length = 0;
      measuredPaths.length = 0;
      let machineOut = "";
      const machineCode = space(
        [app, "--machine", "--json"],
        app,
        () => [],
        text => {
          machineOut += text;
        },
        Date.now,
        undefined,
        () => 12 * GIB,
        (procs, options) => machineItems(procs, fakeHost, options),
      );
      expect(machineCode).toBe(0);
      const machineReport = JSON.parse(machineOut);
      expect(
        machineReport.machine
          .filter((item: { reportOnly: boolean }) => item.reportOnly)
          .map((item: { id: string }) => item.id),
      ).toEqual([
        "unavailable-simulators",
        "gradle-caches",
        "playwright-browsers",
        "ios-device-support",
        "simulator-devices",
        "local-snapshots",
        "docker",
      ]);
      expect(hasCalls).toContain("xcrun");
      expect(hasCalls).toContain("tmutil");
      expect(hasCalls).toContain("docker");
      expect(measuredPaths).toContain(path.join(home, ".gradle/caches"));
      expect(measuredPaths).toContain(path.join(home, "Library/Caches/ms-playwright"));
    }, 30_000);
  });

  test("rejects unknown options", () => {
    expect(() => parseOptions(["--force"])).toThrow("unknown option --force");
    expect(parseOptions(["--builds", "--deps", "tearleads"]).tiers).toEqual(new Set(["caches", "builds", "deps"]));
  });

  test("parses every option into its field", () => {
    const none = parseOptions([]);
    expect(Object.keys(none)).toEqual(["names", "tiers", "apply", "json", "machine", "includeBusy", "siblings"]);
    expect(none).toEqual({ names: [], tiers: new Set(["caches"]), apply: false, json: false, machine: false, includeBusy: false, siblings: false });
    expect(parseOptions(["a", "--apply", "--json", "--machine", "--include-busy", "--siblings", "--min-age", "8h", "--builds", "b"])).toEqual({
      names: ["a", "b"],
      tiers: new Set(["caches", "builds"]),
      apply: true,
      json: true,
      machine: true,
      includeBusy: true,
      siblings: true,
      minAgeMs: 8 * 60 * 60 * 1000,
    });
    expect(parseOptions(["--min-age=30m"]).minAgeMs).toBe(30 * 60 * 1000);
    expect(() => parseOptions(["--min-age"])).toThrow("missing value for --min-age");
    expect(() => parseOptions(["--min-age="])).toThrow("missing value for --min-age");
    expect(() => parseOptions(["--min-age", "0h"])).toThrow("invalid duration 0h");
    expect(() => parseOptions(["--min-age", "abc"])).toThrow("invalid duration abc");
    expect(() => parseOptions(["-x"])).toThrow("unknown option -x\n\nUsage: agent-tool space");
  });

  test("parses durations, ages, porcelain status, and ps etime", () => {
    expect(parseDuration("45s")).toBe(45_000);
    expect(parseDuration("15m")).toBe(900_000);
    expect(parseDuration("8h")).toBe(28_800_000);
    expect(parseDuration("2d")).toBe(172_800_000);
    expect(formatAge(12_000)).toBe("12s");
    expect(formatAge(5 * 60_000)).toBe("5m");
    expect(formatAge((2 * 60 + 15) * 60_000)).toBe("2h 15m");
    expect(formatAge(8 * 3600_000)).toBe("8h");
    expect(formatAge(27 * 3600_000)).toBe("1d 3h");
    expect(parsePorcelain("?? new.txt\0!! dist/\0R  b.ts\0a.ts\0 M src/a.ts\0")).toEqual({
      ignored: ["dist"],
      dirty: ["new.txt", "b.ts", "src/a.ts"],
    });
    expect(parseEtime("00:05")).toBe(5);
    expect(parseEtime("28:18")).toBe(1698);
    expect(parseEtime("08:41:31")).toBe(31291);
    expect(parseEtime("01-18:06:53")).toBe(151613);
    expect(parseEtime("not-a-time")).toBeUndefined();
    const table = [" 10   1  10 501 S    08:41:31 agy", " 11   1  11 501 S    My App"].join("\n");
    const procs = parseProcesses(table, " 10 agy\n 11 My App", "p10\nn/a\np11\nn/b\n", 501, () => true);
    expect(procs).toEqual([
      { pid: 10, ppid: 1, pgid: 10, name: "agy", args: "agy", ageSeconds: 31291, cwd: "/a" },
      { pid: 11, ppid: 1, pgid: 11, name: "My App", args: "My App", cwd: "/b" },
    ]);
  });

  test("discovers sibling clones, sibling matrix workspaces, rename aliases, and linked worktrees with --siblings", () => {
    const parent = realpathSync(tempDir("space-siblings"));
    const makeRepo = (rel: string, remote?: string) => {
      const dir = path.join(parent, rel);
      fixture(dir);
      if (remote) gitIn(dir, "remote", "add", "origin", remote);
      return realpathSync(dir);
    };
    const matrix = makeRepo("matrix", "git@github.com:a2f0/matrix.git");
    write(matrix, {
      ".gitignore": "checkouts/\n",
      "matrix.json": JSON.stringify({ repos: ["a2f0/app", "a2f0/balebase"] }),
    });
    const matrixApp = makeRepo("matrix/checkouts/app", "git@github.com:a2f0/app.git");
    const matrix2 = makeRepo("matrix2", "git@github.com:a2f0/matrix.git");
    write(matrix2, { ".gitignore": "checkouts/\n", "matrix.json": JSON.stringify({ repos: ["a2f0/app"] }) });
    const matrix2App = makeRepo("matrix2/checkouts/app", "git@github.com:a2f0/app.git");
    const app = makeRepo("app", "git@github.com:a2f0/app.git");
    const app2 = makeRepo("app2", "https://github.com/A2F0/app");
    const balebase = makeRepo("balebase", "git@github.com:a2f0/stealth.git");
    makeRepo("unrelated", "git@github.com:a2f0/other.git");
    const badMatrix = makeRepo("matrix-bad", "git@github.com:a2f0/matrix.git");
    write(badMatrix, { "matrix.json": "{}", checkouts: "not-a-directory" });
    mkdirSync(path.join(parent, "broken", ".git"), { recursive: true });
    write(parent, {
      "matrix-artifacts/balebase/repository.json": JSON.stringify({ repo: "a2f0/balebase", aliases: ["a2f0/stealth"] }),
      "matrix-artifacts/broken/repository.json": "null",
    });
    const wtDir = path.join(parent, "app-wt", "slice");
    mkdirSync(path.dirname(wtDir), { recursive: true });
    gitIn(app, "worktree", "add", "-q", "-b", "feat/slice", wtDir);
    const worktree = realpathSync(wtDir);

    const fromMatrix = resolveTargets(matrix, [], { siblings: true });
    expect(fromMatrix.targets.map(target => target.name)).toEqual([
      "app",
      "app-wt/slice",
      "app2",
      "balebase",
      "matrix",
      "matrix-bad",
      "matrix/checkouts/app",
      "matrix2",
      "matrix2/checkouts/app",
    ]);
    expect(fromMatrix.targets.map(target => target.root)).toContain(balebase);
    expect(fromMatrix.targets.map(target => target.root)).toContain(worktree);

    const fromSingle = resolveTargets(app, [], { siblings: true });
    expect(fromSingle.targets.map(target => target.name)).toEqual(["app", "app-wt/slice", "app2", "matrix/checkouts/app", "matrix2/checkouts/app"]);
    expect(fromSingle.targets.map(target => target.root).sort()).toEqual([app, app2, matrixApp, matrix2App, worktree].sort());

    const namedFromMatrix = resolveTargets(matrix, ["app"], { siblings: true });
    expect(namedFromMatrix.targets.map(target => target.name)).toEqual(["app", "app-wt/slice", "app2", "matrix/checkouts/app", "matrix2/checkouts/app"]);

    // Seeds in separate parent directories scan each seed's parent.
    const otherParent = realpathSync(tempDir("space-siblings-other"));
    const web = realpathSync(fixture(path.join(otherParent, "web")));
    gitIn(web, "remote", "add", "origin", "git@github.com:a2f0/web.git");
    const web2 = realpathSync(fixture(path.join(otherParent, "web2")));
    gitIn(web2, "remote", "add", "origin", "git@github.com:a2f0/web.git");
    const multiParent = resolveTargets(parent, [app, web], { siblings: true });
    expect(multiParent.targets.map(target => target.root)).toContain(app2);
    expect(multiParent.targets.map(target => target.root)).toContain(web);
    expect(multiParent.targets.map(target => target.root)).toContain(web2);

    // An out-of-parent linked worktree sorts first by its leading `/`, but `anchor` stays the seed repository.
    const externalWt = path.join(tempDir("space-siblings-ext"), "wt");
    gitIn(app, "worktree", "add", "-q", "-b", "feat/ext", externalWt);
    const withExternal = resolveTargets(app, [], { siblings: true });
    expect(withExternal.targets[0]!.root).toBe(realpathSync(externalWt));
    expect(withExternal.anchor).toBe(app);
  }, 30_000);

  test("skips repositories with active git locks or live recorded agent-tool processes", () => {
    const root = realpathSync(fixture());
    const dirs = gitDirs(root)!;
    writeFileSync(path.join(dirs.gitDir, "index.lock"), "");
    expect(gitLockReason(dirs.gitDir)).toBe("git index.lock");
    let output = "";
    expect(main([root, "--apply", "--json"], root, () => [], text => { output += text; })).toBe(0);
    expect(JSON.parse(output).repos[0]).toMatchObject({ skipped: "busy", busyReason: "git index.lock" });
    let textOutput = "";
    expect(main([root], root, () => [], text => { textOutput += text; })).toBe(0);
    expect(textOutput).toContain(`${path.basename(root)} skipped, busy: git index.lock`);
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);
    rmSync(path.join(dirs.gitDir, "index.lock"));

    const procDir = path.join(dirs.commonDir, "agent-tool", "processes");
    saveRecord(procDir, {
      schemaVersion: 1,
      id: "abcd1234",
      label: "dev",
      pid: 77777,
      started: "Fri Oct 30 21:43:01 2026",
      command: ["bun", "run", "dev"],
      cwd: root,
      log: "/tmp/dev.log",
      startedAt: "2026-10-30T21:43:01.000Z",
      keep: false,
    });
    const table = new Map<number, ProcessRow>([
      [77777, { pid: 77777, ppid: 1, pgid: 77777, uid: 501, started: "Fri Oct 30 21:43:01 2026", command: "bun run dev" }],
    ]);
    expect(recordedBusyProcesses(root, dirs.commonDir, [root], () => table)).toEqual([{ pid: 77777, name: "bun", cwd: root }]);
    // A recorded process in a nested worktree attributes only to the deepest matching target root, not the parent repository.
    const nestedWt = path.join(root, ".claude", "worktrees", "x");
    mkdirSync(nestedWt, { recursive: true });
    const realNestedWt = realpathSync(nestedWt);
    saveRecord(procDir, {
      schemaVersion: 1,
      id: "ef567890",
      label: "wt-dev",
      pid: 77780,
      started: "Fri Oct 30 21:43:05 2026",
      command: ["bun", "run", "dev"],
      cwd: realNestedWt,
      log: "/tmp/wt-dev.log",
      startedAt: "2026-10-30T21:43:05.000Z",
      keep: false,
    });
    const nestedTable = new Map<number, ProcessRow>([
      [77780, { pid: 77780, ppid: 1, pgid: 77780, uid: 501, started: "Fri Oct 30 21:43:05 2026", command: "bun run dev" }],
    ]);
    expect(recordedBusyProcesses(root, dirs.commonDir, [root, realNestedWt], () => nestedTable)).toEqual([]);
    expect(recordedBusyProcesses(realNestedWt, dirs.commonDir, [root, realNestedWt], () => nestedTable)).toEqual([{ pid: 77780, name: "bun", cwd: realNestedWt }]);
    rmSync(path.join(procDir, "ef567890.json"), { force: true });
    rmSync(path.join(root, ".claude"), { recursive: true, force: true });
    // Multi-step cherry-pick/revert sequencer state marks a repository busy; a stale REBASE_HEAD without rebase-merge/rebase-apply does not.
    writeFileSync(path.join(dirs.gitDir, "REBASE_HEAD"), "0".repeat(40));
    expect(gitLockReason(dirs.gitDir)).toBeUndefined();
    rmSync(path.join(dirs.gitDir, "REBASE_HEAD"), { force: true });
    mkdirSync(path.join(dirs.gitDir, "sequencer"), { recursive: true });
    expect(gitLockReason(dirs.gitDir)).toBe("git cherry-pick or revert in progress");
    rmSync(path.join(dirs.gitDir, "sequencer"), { recursive: true, force: true });
    // The current process, its ancestors, and pipeline filters in its process group never mark their own repository busy.
    const selfTable = new Map<number, ProcessRow>([
      [77777, { pid: 77777, ppid: 1, pgid: 77777, uid: 501, started: "Fri Oct 30 21:43:01 2026", command: "sh -c agent-tool space --apply | tee log" }],
      [77778, { pid: 77778, ppid: 77777, pgid: 77777, uid: 501, started: "Fri Oct 30 21:43:02 2026", command: "bun src/index.ts space" }],
      [77779, { pid: 77779, ppid: 77777, pgid: 77777, uid: 501, started: "Fri Oct 30 21:43:02 2026", command: "tee log" }],
    ]);
    expect(recordedBusyProcesses(root, dirs.commonDir, [root], () => selfTable, 77778)).toEqual([]);

    output = "";
    expect(main([root, "--apply", "--json"], root, () => [], text => { output += text; }, Date.now, () => table)).toBe(0);
    expect(JSON.parse(output).repos[0]).toMatchObject({ skipped: "busy", busy: [{ pid: 77777, name: "bun", cwd: root }] });
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);

    // --include-busy tolerates an unreadable process table even when a ledger record exists, and still reports live processes in JSON without skipping.
    const throwingTable = (): Map<number, ProcessRow> => {
      throw new Error("ps failed");
    };
    expect(main([root, "--include-busy", "--json"], root, () => { throw new Error("lsof failed"); }, () => {}, Date.now, throwingTable)).toBe(0);
    output = "";
    expect(
      main(
        [root, "--include-busy", "--json"],
        root,
        () => [{ pid: 900111, ppid: 1, name: "node", args: "vite", cwd: root }],
        text => { output += text; },
        Date.now,
        throwingTable,
      ),
    ).toBe(0);
    expect(JSON.parse(output).repos[0]).toMatchObject({ busy: [{ pid: 900111, name: "node", cwd: root }] });
    expect(JSON.parse(output).repos[0].skipped).toBeUndefined();

    // A process-table error mid-apply reports `not cleaned:` on that repository without losing earlier removals.
    const other = realpathSync(fixture());
    let tableCalls = 0;
    const failOnApply = (): Map<number, ProcessRow> => {
      if (++tableCalls > 1) throw new Error("ps failed mid-apply");
      return new Map();
    };
    output = "";
    expect(main([other, root, "--apply", "--json"], other, () => [], text => { output += text; }, Date.now, failOnApply)).toBe(1);
    const partial = JSON.parse(output);
    expect(partial.repos[0].removed).toContain(".turbo");
    expect(partial.repos[1]).toMatchObject({ error: "not cleaned: ps failed mid-apply" });
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);

    // Once the recorded process exits, the same repository cleans cleanly.
    expect(main([root, "--apply"], root, () => [], () => {}, Date.now, () => new Map())).toBe(0);
    expect(existsSync(path.join(root, ".turbo"))).toBe(false);

    // Busy at scan, idle at apply: transitions busy -> ready -> cleaned with no stale `busy` or `skipped` in JSON.
    const transient = realpathSync(fixture());
    let transientCalls = 0;
    output = "";
    expect(
      main(
        [transient, "--apply", "--json"],
        transient,
        () => (transientCalls++ === 0 ? [{ pid: 900222, ppid: 1, name: "node", args: "vite", cwd: transient }] : []),
        text => { output += text; },
      ),
    ).toBe(0);
    const cleanedTransient = JSON.parse(output).repos[0];
    expect(cleanedTransient.removed).toContain(".turbo");
    expect(cleanedTransient.busy).toBeUndefined();
    expect(cleanedTransient.skipped).toBeUndefined();
  }, 30_000);

  test("enforces --min-age across git state, dirty files, and candidates while ignoring passive FETCH_HEAD", () => {
    const root = realpathSync(fixture());
    const dirs = gitDirs(root)!;
    const now = Date.now();
    const oldTime = new Date(now - 10 * 3600_000);
    const eightHours = 8 * 3600_000;
    const ageAll = (dir: string) => {
      const walk = (target: string) => {
        if (!existsSync(target)) return;
        utimesSync(target, oldTime, oldTime);
      };
      walk(dir);
      for (const rel of ["HEAD", "index", "ORIG_HEAD", "packed-refs", "logs/HEAD", "refs/heads", "refs/heads/main", "refs/heads/master"]) {
        walk(path.join(dirs.gitDir, rel));
      }
      for (const rel of [
        "coverage",
        "coverage/lcov.info",
        "test-results",
        "test-results/vendor",
        "test-results/vendor/clone",
        "test-results/vendor/clone/.git",
        "test-results/vendor/clone/notes.md",
        "src/index.ts",
        ".turbo",
        ".turbo/cache",
        ".turbo/cache/a",
        "packages/app/.turbo",
        "packages/app/.turbo/.env.example",
        "node_modules/.cache",
        "node_modules/.cache/babel",
        "node_modules/.cache/babel/a",
        ".wrangler/tmp",
        ".wrangler/tmp/bundle.js",
        "dist",
        "dist/index.js",
      ]) {
        walk(path.join(root, rel));
      }
    };
    ageAll(root);
    // Passive FETCH_HEAD and packed-refs touches do not make an otherwise quiet repository look recently edited.
    writeFileSync(path.join(dirs.gitDir, "FETCH_HEAD"), "abc\n");
    writeFileSync(path.join(dirs.gitDir, "packed-refs"), "# pack-refs with: peeled fully-peeled sorted\n");
    const candidates = findCandidates(root);
    expect(recentActivity(root, dirs.gitDir, candidates, new Set(["caches"]), [], now, eightHours)).toBeUndefined();

    // A newly created dirty symlink is detected by its own lstat mtime without following into its target.
    const oldTarget = tempDir("space-symlink-target");
    write(oldTarget, { "file.txt": "x" });
    utimesSync(path.join(oldTarget, "file.txt"), oldTime, oldTime);
    utimesSync(oldTarget, oldTime, oldTime);
    symlinkSync(oldTarget, path.join(root, "new-link"));
    expect(recentActivity(root, dirs.gitDir, candidates, new Set(["caches"]), ["new-link"], now, eightHours)).toMatchObject({ path: "new-link" });
    rmSync(path.join(root, "new-link"));

    // Touching a build candidate marks the repo recent when --builds is selected, but not for caches alone.
    const recentTime = new Date(now - 5 * 60_000);
    utimesSync(path.join(root, "dist/index.js"), recentTime, recentTime);
    expect(recentActivity(root, dirs.gitDir, candidates, new Set(["caches"]), [], now, eightHours)).toBeUndefined();
    expect(recentActivity(root, dirs.gitDir, candidates, new Set(["caches", "builds"]), [], now, eightHours)).toMatchObject({ path: "dist/index.js" });

    // A dry run / apply with --min-age 8h skips a recently modified repo and reports `recent` in both text and JSON.
    let recentText = "";
    expect(main([root, "--builds", "--min-age", "8h"], root, () => [], text => { recentText += text; }, () => now)).toBe(0);
    expect(recentText).toContain(`${path.basename(root)} skipped, recent: dist/index.js (5m ago)`);
    let output = "";
    expect(main([root, "--builds", "--min-age", "8h", "--apply", "--json"], root, () => [], text => { output += text; }, () => now)).toBe(0);
    expect(JSON.parse(output).repos[0]).toMatchObject({ skipped: "recent", recent: { path: "dist/index.js" } });
    expect(existsSync(path.join(root, "dist"))).toBe(true);

    // Aging dist back lets cleanup proceed unless a tracked file is edited between scan and apply.
    utimesSync(path.join(root, "dist/index.js"), oldTime, oldTime);
    let calls = 0;
    const discover = (): Proc[] => {
      if (++calls === 2) writeFileSync(path.join(root, "src/index.ts"), "edited mid-apply");
      return [];
    };
    output = "";
    expect(main([root, "--builds", "--min-age", "8h", "--apply", "--json"], root, discover, text => { output += text; }, () => now)).toBe(0);
    expect(JSON.parse(output).repos[0]).toMatchObject({ skipped: "recent", recent: { path: "src/index.ts" } });
    expect(existsSync(path.join(root, "dist"))).toBe(true);

    // Once quiet again, --apply removes builds and caches — unless a quiet harness is present AND --deps is requested.
    gitIn(root, "checkout", "--", "src/index.ts");
    ageAll(root);
    const idleAgy: Proc[] = [{ pid: 900100, ppid: 1, name: "agy", args: "agy", ageSeconds: 10 * 3600, cwd: root }];
    output = "";
    expect(main([root, "--builds", "--deps", "--min-age", "8h", "--apply", "--json"], root, () => idleAgy, text => { output += text; }, () => now)).toBe(0);
    expect(JSON.parse(output).repos[0]).toMatchObject({ skipped: "busy", busy: [{ pid: 900100, name: "agy", cwd: root }] });
    expect(existsSync(path.join(root, "dist"))).toBe(true);
    expect(existsSync(path.join(root, "node_modules"))).toBe(true);

    // Without --deps, the same quiet harness + quiet repo allows cleaning builds and caches while keeping node_modules.
    expect(main([root, "--builds", "--min-age", "8h", "--apply"], root, () => idleAgy, () => {}, () => now)).toBe(0);
    expect(existsSync(path.join(root, "dist"))).toBe(false);
    expect(existsSync(path.join(root, ".turbo"))).toBe(false);
    expect(existsSync(path.join(root, "node_modules"))).toBe(true);

    // Deleting an entire nested tracked directory removes its immediate parent too; recency walks up to the surviving ancestor (`src`).
    const deletedTree = realpathSync(fixture());
    write(deletedTree, { "src/feature/a.ts": "x" });
    gitIn(deletedTree, "add", "src/feature/a.ts");
    gitIn(deletedTree, "commit", "-qm", "add feature");
    const deletedDirs = gitDirs(deletedTree)!;
    for (const rel of ["HEAD", "index", "logs/HEAD", "refs/heads", "refs/heads/main", "refs/heads/master"]) {
      const full = path.join(deletedDirs.gitDir, rel);
      if (existsSync(full)) utimesSync(full, oldTime, oldTime);
    }
    for (const rel of ["src", "src/feature", "src/feature/a.ts"]) utimesSync(path.join(deletedTree, rel), oldTime, oldTime);
    rmSync(path.join(deletedTree, "src/feature"), { recursive: true, force: true });
    expect(recentActivity(deletedTree, deletedDirs.gitDir, [], new Set(["caches"]), ["src/feature/a.ts"], now, eightHours)).toMatchObject({ path: "src" });

    // If `gitDirs` fails mid-apply, fail closed rather than skipping git-lock and recency checks.
    const vanishedGit = realpathSync(fixture());
    let vanishedCalls = 0;
    output = "";
    expect(
      main(
        [vanishedGit, "--apply", "--json"],
        vanishedGit,
        () => {
          if (++vanishedCalls === 2) rmSync(path.join(vanishedGit, ".git"), { recursive: true, force: true });
          return [];
        },
        text => { output += text; },
      ),
    ).toBe(1);
    expect(JSON.parse(output).repos[0]).toMatchObject({ error: "not cleaned: could not locate git directory" });
    expect(existsSync(path.join(vanishedGit, ".turbo"))).toBe(true);

    // If `git status` fails mid-apply during the --min-age recheck, fail closed rather than treating the repo as clean.
    const corrupt = realpathSync(fixture());
    const corruptDirs = gitDirs(corrupt)!;
    const oldCorrupt = new Date(now - 10 * 3600_000);
    for (const rel of ["HEAD", "index", "logs/HEAD", "refs/heads", "refs/heads/main", "refs/heads/master"]) {
      const full = path.join(corruptDirs.gitDir, rel);
      if (existsSync(full)) utimesSync(full, oldCorrupt, oldCorrupt);
    }
    for (const rel of ["coverage", "coverage/lcov.info", "test-results", "test-results/vendor", "test-results/vendor/clone", "test-results/vendor/clone/.git", "test-results/vendor/clone/notes.md", ".turbo", ".turbo/cache", ".turbo/cache/a", "packages/app/.turbo", "packages/app/.turbo/.env.example", "node_modules/.cache", "node_modules/.cache/babel", "node_modules/.cache/babel/a", ".wrangler/tmp", ".wrangler/tmp/bundle.js"]) {
      const full = path.join(corrupt, rel);
      if (existsSync(full)) utimesSync(full, oldCorrupt, oldCorrupt);
    }
    let corruptCalls = 0;
    output = "";
    expect(
      main(
        [corrupt, "--min-age", "8h", "--apply", "--json"],
        corrupt,
        () => {
          if (++corruptCalls === 2) writeFileSync(path.join(corruptDirs.gitDir, "index"), "not an index");
          return [];
        },
        text => {
          output += text;
        },
        () => now,
      ),
    ).toBe(1);
    expect(JSON.parse(output).repos[0]).toMatchObject({ error: "not cleaned: git status failed" });
    expect(existsSync(path.join(corrupt, ".turbo"))).toBe(true);
  }, 30_000);

  test("treats long-idle agent harnesses as quiet only with --min-age and without --deps", () => {
    const nineHours = 9 * 3600;
    const twoHours = 2 * 3600;
    const eightHoursMs = 8 * 3600_000;
    const procs: Proc[] = [
      // Long-idle agy with Sentry MCP server launchers (`npm exec` and `bun x`).
      { pid: 100, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/idle" },
      { pid: 101, ppid: 100, name: "mcp-server@0.42.0", args: "npm exec @sentry/mcp-server@0.42.0", ageSeconds: nineHours, cwd: "/w/matrix" },
      { pid: 102, ppid: 101, name: "node", args: "node /cache/mcp-server/index.js", ageSeconds: nineHours, cwd: "/w/matrix" },
      { pid: 103, ppid: 100, name: "bun", args: "bun x @sentry/mcp-server@0.42.0", ageSeconds: nineHours, cwd: "/w/matrix" },
      // Newly started agy (< 8h): must stay busy.
      { pid: 200, ppid: 1, name: "agy", args: "agy", ageSeconds: twoHours, cwd: "/w/fresh" },
      // Long-running agy with an active worker child: must stay busy.
      { pid: 300, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/working" },
      { pid: 301, ppid: 300, name: "bun", args: "bun test", ageSeconds: 10, cwd: "/w/working" },
      // Standalone MCP server (not owned by a harness): must stay busy.
      { pid: 400, ppid: 1, name: "node", args: "node /x/node_modules/.bin/mcp-server", ageSeconds: nineHours, cwd: "/w/mcp-repo" },
      // Hermes daemon running via ~/.hermes/tools/python3 with its hermes_cli entrypoint and MCP child.
      { pid: 500, ppid: 1, name: "python3", args: "/Users/me/.hermes/tools/python3 -I -c import hermes_cli; hermes_cli.main()", ageSeconds: nineHours, cwd: "/w/hermes-idle" },
      { pid: 501, ppid: 500, name: "mcp-server@0.42.0", args: "npm exec @sentry/mcp-server@0.42.0", ageSeconds: nineHours, cwd: "/w/matrix" },
      // A non-Hermes server launched with Hermes's Python binary must stay busy.
      { pid: 510, ppid: 1, name: "python3", args: "/Users/me/.hermes/tools/python3 -m http.server --directory dist", ageSeconds: nineHours, cwd: "/w/hermes-http" },
      // Wrapper harness (`node .../bin/codex` spawning native `codex`, both >= 8h) counts as quiet.
      { pid: 600, ppid: 1, name: "node", args: "node /opt/bin/codex", ageSeconds: nineHours, cwd: "/w/codex-wrap" },
      { pid: 601, ppid: 600, name: "codex", args: "/opt/bin/codex-native", ageSeconds: nineHours, cwd: "/w/codex-wrap" },
      // Long-running harness that just spawned a fresh child harness subagent (< 8h) must stay busy.
      { pid: 610, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/subagent" },
      { pid: 611, ppid: 610, name: "codex", args: "codex exec", ageSeconds: 30, cwd: "/w/subagent" },
      // Workers whose arguments merely mention `mcp-server` are NOT MCP servers and must keep their harness busy.
      { pid: 700, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/mcp-dev" },
      { pid: 701, ppid: 700, name: "bun", args: "bun --watch packages/mcp-server/src/index.ts", ageSeconds: nineHours, cwd: "/w/mcp-dev" },
      { pid: 710, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/mcp-cargo" },
      { pid: 711, ppid: 710, name: "cargo", args: "cargo test -p mcp-server", ageSeconds: 10, cwd: "/w/mcp-cargo" },
      { pid: 720, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/mcp-path" },
      { pid: 721, ppid: 720, name: "vite", args: "/Users/me/mcp-server/node_modules/.bin/vite", ageSeconds: nineHours, cwd: "/w/mcp-path" },
      // An MCP entry script running out of a target repo's `dist/` still marks that repo busy by its argument path.
      { pid: 800, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/mcp-arg-host" },
      { pid: 801, ppid: 800, name: "node", args: "node /w/tools/dist/mcp-server.js", ageSeconds: nineHours, cwd: "/w/mcp-arg-host" },
      // A direct binary or bare script MCP server running from a target repo's build output also keeps that repo busy.
      { pid: 802, ppid: 800, name: "mcp-server", args: "/w/tools-bin/target/release/mcp-server", ageSeconds: nineHours, cwd: "/w/mcp-arg-host" },
      { pid: 803, ppid: 800, name: "node", args: "node mcp-server.js", ageSeconds: nineHours, cwd: "/w/tools-bare/dist" },
      // An MCP server that spawned a non-MCP grandchild (such as a preview server) keeps both its harness and the target repo busy.
      { pid: 810, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/mcp-spawn-host" },
      { pid: 811, ppid: 810, name: "mcp-server@0.42.0", args: "npm exec @sentry/mcp-server@0.42.0", ageSeconds: nineHours, cwd: "/w/mcp-spawn-host" },
      { pid: 812, ppid: 811, name: "node", args: "node /cache/mcp-server/index.js", ageSeconds: nineHours, cwd: "/w/mcp-spawn-host" },
      { pid: 813, ppid: 812, name: "vite", args: "vite preview", ageSeconds: 60, cwd: "/w/preview-app" },
      // A direct interpreter MCP binary spawning a childless interpreter worker (e.g. `python3 -m http.server`) keeps both busy.
      { pid: 820, ppid: 1, name: "agy", args: "agy", ageSeconds: nineHours, cwd: "/w/mcp-worker-host" },
      { pid: 821, ppid: 820, name: "node", args: "node /x/node_modules/.bin/mcp-server", ageSeconds: nineHours, cwd: "/w/mcp-worker-host" },
      { pid: 822, ppid: 821, name: "python3", args: "python3 -m http.server --directory dist", ageSeconds: nineHours, cwd: "/w/mcp-http-app" },
    ];
    const roots = [
      "/w/idle",
      "/w/matrix",
      "/w/fresh",
      "/w/working",
      "/w/mcp-repo",
      "/w/hermes-idle",
      "/w/hermes-http",
      "/w/codex-wrap",
      "/w/subagent",
      "/w/mcp-dev",
      "/w/mcp-cargo",
      "/w/mcp-path",
      "/w/mcp-arg-host",
      "/w/tools",
      "/w/tools-bin",
      "/w/tools-bare",
      "/w/mcp-spawn-host",
      "/w/preview-app",
      "/w/mcp-worker-host",
      "/w/mcp-http-app",
    ];
    // Without quietHarnessMinAgeMs (default or --deps): every repo with a harness or MCP server stays busy.
    const strict = busyRoots(procs, roots, 999);
    expect([...strict.keys()].sort()).toEqual(roots.sort());
    // With quietHarnessMinAgeMs = 8h: only truly quiet harnesses and their quiet MCP cwds are ignored.
    const relaxed = busyRoots(procs, roots, 999, { quietHarnessMinAgeMs: eightHoursMs });
    expect(Object.fromEntries([...relaxed].map(([root, list]) => [root, list.map(proc => proc.pid)]))).toEqual({
      "/w/fresh": [200],
      "/w/working": [300, 301],
      "/w/mcp-repo": [400],
      "/w/hermes-http": [510],
      "/w/subagent": [610, 611],
      "/w/mcp-dev": [700, 701],
      "/w/mcp-cargo": [710, 711],
      "/w/mcp-path": [720, 721],
      "/w/tools": [801],
      "/w/tools-bin": [802],
      "/w/tools-bare": [803],
      "/w/mcp-spawn-host": [810, 811, 812],
      "/w/preview-app": [813],
      "/w/mcp-worker-host": [820, 821],
      "/w/mcp-http-app": [822],
    });

    // When a long-running harness (e.g. Hermes cron) runs `space` itself, its own shell/command chain does not count as an active worker.
    const cronProcs: Proc[] = [
      { pid: 500, ppid: 1, name: "python3", args: "/Users/me/.hermes/tools/python3 -I -c import hermes_cli; hermes_cli.main()", ageSeconds: nineHours, cwd: "/w/matrix" },
      { pid: 501, ppid: 500, name: "mcp-server@0.42.0", args: "npm exec @sentry/mcp-server@0.42.0", ageSeconds: nineHours, cwd: "/w/matrix" },
      { pid: 502, ppid: 501, name: "node", args: "node /x/node_modules/.bin/sentry-mcp", ageSeconds: nineHours, cwd: "/w/matrix" },
      { pid: 503, ppid: 500, name: "sh", args: "sh -c agent-tool space --min-age 8h", ageSeconds: 1, cwd: "/w/matrix" },
      { pid: 504, ppid: 503, name: "bun", args: "bun src/index.ts space --min-age 8h", ageSeconds: 1, cwd: "/w/matrix" },
    ];
    expect(busyRoots(cronProcs, ["/w/matrix"], 504, { quietHarnessMinAgeMs: eightHoursMs }).size).toBe(0);

    // Direct classifier checks for positive and negative MCP and Hermes patterns.
    expect(isMcpServer({ pid: 1, ppid: 0, name: "npx", args: "npx -y @modelcontextprotocol/server-filesystem /tmp" })).toBe(true);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "bun", args: "bun --watch packages/mcp-server/src/index.ts" })).toBe(false);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "bun", args: "bun --filter mcp-server dev" })).toBe(false);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "bun", args: "bun --filter @acme/mcp-server build" })).toBe(false);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "bun", args: "bun --cwd packages/mcp-server test" })).toBe(false);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "mcp-server", args: "npm test packages/mcp-server" })).toBe(false);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "cargo", args: "cargo test -p mcp-server" })).toBe(false);
    expect(isMcpServer({ pid: 1, ppid: 0, name: "node", args: "node /Users/me/mcp-server/dist/index.js" })).toBe(false);
    expect(isHarness({ pid: 1, ppid: 0, name: "python3", args: "/Users/me/.hermes/tools/python3 -m hermes" })).toBe(true);
    expect(isHarness({ pid: 1, ppid: 0, name: "node", args: "node /opt/bin/codex" })).toBe(true);
    expect(isHarness({ pid: 1, ppid: 0, name: "python3", args: "/Users/me/.hermes/tools/python3 -m http.server --directory dist" })).toBe(false);
    expect(isHarness({ pid: 1, ppid: 0, name: "node", args: "node dist/gemini.js" })).toBe(false);
    expect(isHarness({ pid: 1, ppid: 0, name: "bun", args: "bun src/goose.ts" })).toBe(false);
    expect(isHarness({ pid: 1, ppid: 0, name: "python3", args: "python3 hermes.py" })).toBe(false);

    // Pure repository outcome transitions keep terminal scan errors and cleaned states sticky, and accept `cleaned` only from `ready`.
    const err = repoTransition({ status: "ready" }, { type: "scan-error", error: "git status failed" });
    expect(err).toEqual({ status: "error", error: "git status failed" });
    expect(repoTransition(err, { type: "ready" })).toEqual(err);
    const cleaned = repoTransition({ status: "ready" }, { type: "cleaned", removed: [".turbo"], failed: [] });
    expect(repoTransition(cleaned, { type: "busy", busyReason: "git index.lock" })).toEqual(cleaned);
    const busyState = { status: "busy" as const, busyReason: "git index.lock" };
    expect(repoTransition(busyState, { type: "cleaned", removed: [], failed: [] })).toEqual(busyState);
    const recentState = repoTransition(busyState, { type: "recent", recent: { path: "dist", ageSeconds: 5 } });
    expect(recentState).toEqual({ status: "recent", recent: { path: "dist", ageSeconds: 5 } });
    expect(repoTransition(recentState, { type: "cleaned", removed: [], failed: [] })).toEqual(recentState);
  });

  test("ignores already-spawned one-off runners such as MCP servers in the package-cache install guard", () => {
    const mcpParent: Proc = { pid: 10, ppid: 1, name: "mcp-server@0.42.0", args: "npm exec @sentry/mcp-server@0.42.0", cwd: "/w" };
    const mcpChild: Proc = { pid: 11, ppid: 10, name: "node", args: "node /x/node_modules/.bin/sentry-mcp", cwd: "/w" };
    expect(isInstallingProcess(mcpParent, [mcpParent, mcpChild])).toBe(false);
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 11, ppid: 10, name: "node", args: "node /cache/mcp-server/index.js", cwd: "/w" }])).toBe(false);
    // Without a spawned child yet, a one-off runner still blocks cache cleanup.
    expect(isInstallingProcess(mcpParent, [mcpParent])).toBe(true);
    // A one-off runner whose child is a lifecycle shell, exec-replaced `node install.js`, native build bin, fetch helper (`git`), or another install still blocks.
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 12, ppid: 10, name: "sh", args: "sh -c node-gyp rebuild", cwd: "/w" }])).toBe(true);
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 14, ppid: 10, name: "node", args: "node install.js", cwd: "/w" }])).toBe(true);
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 17, ppid: 10, name: "node", args: "node /x/node_modules/mcp-server/postinstall.js", cwd: "/w" }])).toBe(true);
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 18, ppid: 10, name: "node", args: "node /x/node_modules/.bin/node-gyp-build", cwd: "/w" }])).toBe(true);
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 19, ppid: 10, name: "node", args: "node /x/node_modules/.bin/prebuild-install", cwd: "/w" }])).toBe(true);
    expect(isInstallingProcess(mcpParent, [mcpParent, { pid: 22, ppid: 10, name: "cargo", args: "cargo build --release", cwd: "/w" }])).toBe(true);
    const gitNpx: Proc = { pid: 15, ppid: 1, name: "npx", args: "npx github:owner/repo", cwd: "/w" };
    expect(isInstallingProcess(gitNpx, [gitNpx, { pid: 16, ppid: 15, name: "git", args: "git clone https://github.com/owner/repo", cwd: "/w" }])).toBe(true);
    expect(isInstallingProcess(mcpParent, [mcpParent, mcpChild, { pid: 13, ppid: 11, name: "bun", args: "bun install", cwd: "/w" }])).toBe(true);
    // A real `bun install` always blocks even if it has spawned a node child.
    const realInstall: Proc = { pid: 20, ppid: 1, name: "bun", args: "bun install --frozen-lockfile", cwd: "/w" };
    expect(isInstallingProcess(realInstall, [realInstall, { pid: 21, ppid: 20, name: "node", args: "node postinstall.js", cwd: "/w" }])).toBe(true);
  });

  test("names each unsafe path's first failing check, in order", () => {
    const root = fixture();
    for (const rel of ["", "/abs", "a/../b", "./dist", "dist/.git/x"]) expect(unsafeReason(root, rel), rel).toBe("outside the repository");
    expect(unsafeReason(root, "nothing-here")).toBe("missing");
    symlinkSync(path.join(root, "dist"), path.join(root, "linked"));
    expect(unsafeReason(root, "linked/index.js")).toBe("symlink");
    // A repository named like credentials is reported as the repository.
    mkdirSync(path.join(root, ".env.d/.git"), { recursive: true });
    write(root, { ".env.d/build/x": "x" });
    expect(unsafeReason(root, ".env.d/build")).toBe("inside repository .env.d");
    expect(unsafeReason(root, "src/index.ts")).toBe("tracked");
    expect(unsafeReason(root, "coverage")).toBe("not ignored");
    expect(unsafeReason(root, "dist")).toBeUndefined();
  }, 30_000);

  test("counts a process with an unreadable cwd by its absolute path arguments, without stopping the run", () => {
    const table = [" 10   1  10 501 S    sd-pam", " 11   1  11 501 S    make"].join("\n");
    const lsof = "p10\nfcwd\nn/proc/10/cwd (readlink: Permission denied)\np11\nfcwd\nn/proc/11/cwd (stat: Permission denied)\n";
    const procs = parseProcesses(table, " 10 (sd-pam)\n 11 make -C /w/checkouts/a ../b", lsof, 501, () => true);
    expect(procs).toEqual([
      { pid: 10, ppid: 1, pgid: 10, name: "sd-pam", args: "(sd-pam)", cwd: undefined, unreadable: true },
      { pid: 11, ppid: 1, pgid: 11, name: "make", args: "make -C /w/checkouts/a ../b", cwd: undefined, unreadable: true },
    ]);
    const busy = busyRoots(procs, ["/w", "/w/checkouts/a", "/w/checkouts/b"], 99);
    expect(Object.fromEntries([...busy].map(([root, list]) => [root, list.map(proc => proc.pid)]))).toEqual({ "/w/checkouts/a": [11] });
  });

  test("refuses to run from inside a nested checkout Git cannot read, and names a repository by a file in it", () => {
    const workspace = realpathSync(fixture());
    write(workspace, { "matrix.json": "{}", ".gitignore": "checkouts/\n" });
    mkdirSync(path.join(workspace, "checkouts", "broken", ".git"), { recursive: true });
    mkdirSync(path.join(workspace, "checkouts", "broken", "src"));
    expect(() => resolveTargets(path.join(workspace, "checkouts", "broken", "src"), [])).toThrow("has its own .git, but Git resolved the enclosing repository");
    expect(resolveTargets(tempDir("space-cleanup-elsewhere"), [path.join(workspace, "src", "index.ts")]).targets.map(target => target.root)).toEqual([workspace]);
  }, 30_000);

  test("refuses a named checkout whose .git Git cannot read", () => {
    const workspace = realpathSync(fixture());
    write(workspace, { "matrix.json": "{}", ".gitignore": "checkouts/\n" });
    mkdirSync(path.join(workspace, "checkouts", "broken", ".git"), { recursive: true });
    expect(() => resolveTargets(workspace, ["broken"])).toThrow("checkouts/broken is not a Git repository Git can read");
  }, 30_000);

  test("joins process listings field by field", () => {
    const table = [" 10   1  10 501 S    /usr/bin/node", " 11  10  10 501 S+   bun", "garbage"].join("\n");
    const args = " 10 node build\n 11 bun test --watch";
    const lsof = "n/ignored-before-any-pid\np10\nfcwd\nn/repo\np11\nn/repo/app\n";
    expect(parseProcesses(table, args, lsof, 501, () => true)).toEqual([
      { pid: 10, ppid: 1, pgid: 10, name: "node", args: "node build", cwd: "/repo" },
      { pid: 11, ppid: 10, pgid: 10, name: "bun", args: "bun test --watch", cwd: "/repo/app" },
    ]);
    const many = [1, 2, 3, 4, 5, 6].map(pid => ` ${pid} 0 ${pid} 501 S proc${pid}`).join("\n");
    let probed = 0;
    expect(() => parseProcesses(many, "", "", 501, () => { probed += 1; return true; })).toThrow(
      /^cannot read the working directory of proc1 1, proc2 2, proc3 3, \.\.\.; without every process's/,
    );
    expect(probed).toBe(4);
  });
});

describe("agent-tool space", () => {
  const cli = path.resolve(import.meta.dir, "../index.ts");
  const run = (args: string[], cwd: string) => Bun.spawnSync([process.execPath, cli, ...args], { cwd, stdout: "pipe", stderr: "pipe" });

  test("prints the JSON report and keeps the dry run's exit status", () => {
    const root = realpathSync(fixture());
    const result = run(["space", "--json", "--include-busy"], root);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout.toString());
    expect(report).toMatchObject({ applied: false, workspace: null, tiers: ["caches"] });
    expect(report.repos.map((repo: { root: string }) => repo.root)).toEqual([root]);
    expect(existsSync(path.join(root, ".turbo"))).toBe(true);
  }, 30_000);

  test("lists this machine's processes and finds one working in a repository, and dry-runs without --include-busy", async () => {
    const root = realpathSync(fixture());
    // A grandchild: this process's own children are excluded as the command's helpers.
    const shell = spawn("sh", ["-c", "sleep 30; true"], { cwd: path.join(root, "src"), detached: true, stdio: "ignore" });
    try {
      // lsof can take a moment to see a process that has just started.
      let found: Proc[] = [];
      for (let attempt = 0; attempt < 50 && !found.some(proc => proc.name === "sleep"); attempt++) {
        found = busyRoots(processes(), [root]).get(root) ?? [];
        if (!found.some(proc => proc.name === "sleep")) await Bun.sleep(100);
      }
      const sleeper = found.find(proc => proc.name === "sleep");
      expect(sleeper).toMatchObject({ ppid: shell.pid, cwd: path.join(root, "src") });
      const busy = run(["space", "--json"], root);
      expect(busy.exitCode, busy.stderr.toString()).toBe(0);
      expect(JSON.parse(busy.stdout.toString()).repos[0]).toMatchObject({ root, skipped: "busy", busy: expect.arrayContaining([expect.objectContaining({ pid: sleeper!.pid, name: "sleep" })]) });
    } finally {
      process.kill(-shell.pid!, "SIGKILL");
    }
    // A process that is still exiting is listed by ps but no longer by lsof, which space refuses to guess
    // about; wait until the killed group is gone, as a person would rerun after it ends.
    const gone = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    for (let attempt = 0; attempt < 100 && !gone(-shell.pid!); attempt++) await Bun.sleep(50);
    const idle = run(["space", "--json"], root);
    expect(idle.exitCode, idle.stderr.toString()).toBe(0);
    expect(JSON.parse(idle.stdout.toString()).repos[0].skipped).toBeUndefined();
  }, 30_000);

  test("classifies Rust target and wasm-pack pkg directories under builds", () => {
    const root = realpathSync(tempDir("space-cleanup-rust"));
    gitInit(root);
    write(root, {
      ".gitignore": ["target/", "pkg/", "packages/*/target/", "packages/*/pkg/", "unrelated/pkg/"].join("\n"),
      "Cargo.toml": '[workspace]\nmembers = ["packages/core"]\n',
      "target/debug/lib.rlib": "x",
      "packages/core/Cargo.toml": '[package]\nname = "core"\n',
      "packages/core/target/wasm32-unknown-unknown/release/core.wasm": "x",
      "packages/core/pkg/core_bg.wasm": "x",
      // A Cargo crate with an ignored pkg/ that has no *_bg.wasm artifact is left alone.
      "packages/native/Cargo.toml": '[package]\nname = "native"\n',
      "packages/native/pkg/README.txt": "x",
      "packages/web/package.json": "{}",
      "packages/web/pkg/web_bg.wasm": "x",
      // A plain JS package with an unrelated pkg/ directory (no *_bg.wasm) is left alone.
      "packages/plain/package.json": "{}",
      "packages/plain/pkg/notes.txt": "x",
      // Without a sibling Cargo.toml or package.json, pkg/ is left alone.
      "unrelated/pkg/data.txt": "x",
    });
    gitIn(
      root,
      "add",
      ".gitignore",
      "Cargo.toml",
      "packages/core/Cargo.toml",
      "packages/native/Cargo.toml",
      "packages/web/package.json",
      "packages/plain/package.json",
    );
    gitIn(root, "commit", "-qm", "init");
    expect(Object.fromEntries(findCandidates(root).map(candidate => [candidate.path, candidate.tier]))).toEqual({
      target: "builds",
      "packages/core/target": "builds",
      "packages/core/pkg": "builds",
      "packages/web/pkg": "builds",
    });
  }, 30_000);

  test("cleans Cargo registry caches while keeping bin, credentials, protected fixtures, and waiting for Rust builds", () => {
    const home = tempDir("space-cleanup-cargo-home");
    const customCargo = path.join(home, "custom-cargo");
    write(customCargo, {
      "bin/wasm-pack": "x",
      "credentials.toml": "token = 'secret'",
      "registry/cache/index.crates.io/foo-0.1.0.crate": "x",
      "registry/src/index.crates.io/foo-0.1.0/src/lib.rs": "x",
      // One crate shipping a test .env fixture is kept while sibling crates still clean.
      "registry/src/index.crates.io/bar-0.1.0/.env": "TEST=1",
      "registry/index/index.crates.io/config.json": "{}",
    });
    expect(cargoCacheRemovals(customCargo).toSorted()).toEqual([
      path.join(customCargo, "registry/cache/index.crates.io/foo-0.1.0.crate"),
      path.join(customCargo, "registry/src/index.crates.io/foo-0.1.0"),
    ]);

    const fake: Host = { home, cargoHome: customCargo, has: () => false, output: () => "", run: () => "" };
    for (const procName of ["cargo", "cargo-nextest", "bacon", "rust-analyzer"]) {
      const busyItems = machineItems([{ pid: 42, ppid: 1, name: procName, args: procName, cwd: "/repo" }], fake);
      expect(busyItems.find(item => item.id === "cargo-registry-cache")?.skipped).toBe(`${procName} is running (pid 42)`);
    }

    const items = machineItems([], fake);
    expect(items.find(item => item.id === "cargo-registry-cache")?.skipped).toBeUndefined();
    expect(applyMachine(items, () => [])).toBe(0);
    expect(existsSync(path.join(customCargo, "registry/cache/index.crates.io/foo-0.1.0.crate"))).toBe(false);
    expect(existsSync(path.join(customCargo, "registry/src/index.crates.io/foo-0.1.0"))).toBe(false);
    expect(existsSync(path.join(customCargo, "registry/src/index.crates.io/bar-0.1.0/.env"))).toBe(true);
    expect(existsSync(path.join(customCargo, "bin/wasm-pack"))).toBe(true);
    expect(existsSync(path.join(customCargo, "credentials.toml"))).toBe(true);
    expect(existsSync(path.join(customCargo, "registry/index/index.crates.io/config.json"))).toBe(true);

    // Symlinked Cargo home with a registry fails apply cleanly; one without a registry is ignored.
    const symlinkHome = tempDir("space-cleanup-cargo-symlink");
    const externalWithRegistry = tempDir("space-cleanup-cargo-ext-reg");
    write(externalWithRegistry, { "registry/cache/index/a.crate": "x" });
    symlinkSync(externalWithRegistry, path.join(symlinkHome, ".cargo"));
    const blockedItems = machineItems([], { home: symlinkHome, has: () => false, output: () => "", run: () => "" });
    expect(blockedItems.find(item => item.id === "cargo-registry-cache")).toBeDefined();
    expect(applyMachine(blockedItems, () => [])).toBe(1);
    expect(blockedItems.find(item => item.id === "cargo-registry-cache")?.result).toContain("is a symlink or a repository");

    const emptySymlinkHome = tempDir("space-cleanup-cargo-empty-symlink");
    const externalEmpty = tempDir("space-cleanup-cargo-ext-empty");
    write(externalEmpty, { "bin/cargo": "x" });
    symlinkSync(externalEmpty, path.join(emptySymlinkHome, ".cargo"));
    expect(
      machineItems([], { home: emptySymlinkHome, has: () => false, output: () => "", run: () => "" }).find(
        item => item.id === "cargo-registry-cache",
      ),
    ).toBeUndefined();
  }, 30_000);

  test("exits 2 with the message when it cannot run", () => {
    const result = run(["space", "--force"], tempDir("space-cleanup-cli"));
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toStartWith("unknown option --force\n\nUsage: agent-tool space");
    const help = run(["space", "--help"], tempDir("space-cleanup-cli"));
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toStartWith("Usage: agent-tool space");
  }, 30_000);
});
