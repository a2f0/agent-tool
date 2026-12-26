import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  activeCooldowns,
  clearCooldown,
  COOLDOWN_REASONS,
  COOLDOWNS_SCHEMA_VERSION,
  cooldownsPath,
  DEFAULT_COOLDOWN_MS,
  loadCooldowns,
  recordCooldown,
} from "./cooldowns";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix = "agent-tool-cooldowns-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

describe("cooldownsPath", () => {
  test("resolves explicit env override, then XDG_STATE_HOME, then ~/.local/state", () => {
    expect(
      cooldownsPath({
        AGENT_TOOL_COOLDOWNS_FILE: "/var/tmp/custom-cooldowns.json",
        XDG_STATE_HOME: "/xdg/state",
        HOME: "/home/me",
      }),
    ).toBe("/var/tmp/custom-cooldowns.json");
    expect(cooldownsPath({ XDG_STATE_HOME: "/xdg/state", HOME: "/home/me" })).toBe(
      "/xdg/state/agent-tool/cooldowns.json",
    );
    // Relative XDG_STATE_HOME is ignored per XDG spec.
    expect(cooldownsPath({ XDG_STATE_HOME: "relative", HOME: "/home/me" })).toBe(
      "/home/me/.local/state/agent-tool/cooldowns.json",
    );
    expect(cooldownsPath({ AGENT_TOOL_COOLDOWNS_FILE: "   ", HOME: "/home/me" })).toBe(
      "/home/me/.local/state/agent-tool/cooldowns.json",
    );
  });
});

describe("recordCooldown, activeCooldowns, and clearCooldown", () => {
  test("records cooldowns with default TTLs, mode 0600, atomic rename, and clears cleanly", () => {
    expect(COOLDOWN_REASONS).toEqual(["quota", "auth", "reviewer-unavailable"]);
    expect(DEFAULT_COOLDOWN_MS).toEqual({
      quota: 30 * 60 * 1000,
      auth: 15 * 60 * 1000,
      "reviewer-unavailable": 5 * 60 * 1000,
    });

    const root = tempDir();
    const filePath = path.join(root, "state", "agent-tool", "cooldowns.json");
    const warnings: string[] = [];
    const warn = (msg: string) => warnings.push(msg);

    // Missing file loads empty without warning, and clearCooldown is a no-op that does not create it.
    expect(loadCooldowns({ filePath, warn })).toEqual({
      schemaVersion: COOLDOWNS_SCHEMA_VERSION,
      reviewers: {},
    });
    expect(clearCooldown("claude", { filePath, warn })).toBe(false);
    expect(existsSync(filePath)).toBe(false);
    expect(warnings).toEqual([]);

    const t0 = Date.parse("2026-12-26T12:00:00.000Z");
    const quotaEntry = recordCooldown("claude", "quota", { filePath, now: t0, warn });
    expect(quotaEntry).toEqual({
      reason: "quota",
      recordedAt: "2026-12-26T12:00:00.000Z",
      until: "2026-12-26T12:30:00.000Z",
    });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    // No leftover temp files in directory.
    expect(readdirSync(path.dirname(filePath))).toEqual(["cooldowns.json"]);

    const authEntry = recordCooldown("agy", "auth", { filePath, now: t0 + 1000, warn });
    expect(authEntry).toEqual({
      reason: "auth",
      recordedAt: "2026-12-26T12:00:01.000Z",
      until: "2026-12-26T12:15:01.000Z",
    });
    const unavailableEntry = recordCooldown("codex", "reviewer-unavailable", {
      filePath,
      now: t0 + 2000,
      warn,
    });
    expect(unavailableEntry).toEqual({
      reason: "reviewer-unavailable",
      recordedAt: "2026-12-26T12:00:02.000Z",
      until: "2026-12-26T12:05:02.000Z",
    });

    // A shorter active cooldown never shortens a longer existing active cooldown for the same reviewer.
    const keptQuota = recordCooldown("claude", "reviewer-unavailable", {
      filePath,
      now: t0 + 3000,
      warn,
    });
    expect(keptQuota).toEqual(quotaEntry);

    const loaded = loadCooldowns({ filePath, warn });
    expect(Object.keys(loaded.reviewers)).toEqual(["agy", "claude", "codex"]);
    expect(activeCooldowns(loaded, t0 + 60_000)).toEqual({
      agy: authEntry!,
      claude: quotaEntry!,
      codex: unavailableEntry!,
    });
    // At exact expiry timestamp, codex is no longer active (strictly > nowMs).
    expect(activeCooldowns(loaded, Date.parse(unavailableEntry!.until))).toEqual({
      agy: authEntry!,
      claude: quotaEntry!,
    });
    expect(activeCooldowns(loaded, t0 + 20 * 60 * 1000)).toEqual({
      claude: quotaEntry!,
    });
    expect(activeCooldowns(loaded, t0 + 31 * 60 * 1000)).toEqual({});

    // Clearing an unrecorded reviewer returns false without warning.
    expect(clearCooldown("opencode", { filePath, now: t0 + 10_000, warn })).toBe(false);
    // Clearing claude removes it and prunes already-expired entries.
    expect(clearCooldown("claude", { filePath, now: t0 + 6 * 60 * 1000, warn })).toBe(true);
    const afterClear = JSON.parse(readFileSync(filePath, "utf8"));
    expect(afterClear).toEqual({
      schemaVersion: 1,
      reviewers: { agy: authEntry! },
    });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(warnings).toEqual([]);
  });

  test("degrades safely on malformed, wrong-schema, symlink, or unreadable cooldown files", () => {
    const root = tempDir();
    const filePath = path.join(root, "cooldowns.json");

    for (const invalid of [
      "not json",
      "[]",
      "{}",
      '{"schemaVersion":2,"reviewers":{}}',
      '{"schemaVersion":1,"reviewers":{},"extra":true}',
      '{"schemaVersion":1,"reviewers":[]}',
      '{"schemaVersion":1,"reviewers":{"gemini":{"reason":"quota","recordedAt":"2026-12-26T00:00:00Z","until":"2026-12-26T00:30:00Z"}}}',
      '{"schemaVersion":1,"reviewers":{"claude":{"reason":"timeout","recordedAt":"2026-12-26T00:00:00Z","until":"2026-12-26T00:30:00Z"}}}',
      '{"schemaVersion":1,"reviewers":{"claude":{"reason":"quota","recordedAt":"bad","until":"2026-12-26T00:30:00Z"}}}',
      '{"schemaVersion":1,"reviewers":{"claude":{"reason":"quota","recordedAt":"2026-12-26T00:00:00Z","until":"2026-12-26T00:30:00Z","extra":1}}}',
    ]) {
      writeFileSync(filePath, invalid);
      const warnings: string[] = [];
      expect(loadCooldowns({ filePath, warn: (m) => warnings.push(m) })).toEqual({
        schemaVersion: 1,
        reviewers: {},
      });
      expect(warnings.length).toBe(1);
      // clearCooldown never clobbers an unreadable/malformed file.
      const clearWarnings: string[] = [];
      expect(clearCooldown("claude", { filePath, warn: (m) => clearWarnings.push(m) })).toBe(false);
      expect(clearWarnings.length).toBe(1);
      expect(readFileSync(filePath, "utf8")).toBe(invalid);
    }

    // recordCooldown refuses to overwrite an unrecognized or non-cooldown file (such as an ambient shell rc file).
    const preciousContent = "export PATH=\"$HOME/bin:$PATH\"\n";
    writeFileSync(filePath, preciousContent);
    const refuseWarnings: string[] = [];
    const refused = recordCooldown("claude", "quota", {
      filePath,
      now: Date.parse("2026-12-26T12:00:00.000Z"),
      warn: (m) => refuseWarnings.push(m),
    });
    expect(refused).toBeNull();
    expect(refuseWarnings.length).toBe(1);
    expect(refuseWarnings[0]).toContain("Refusing to overwrite unrecognized cooldown file");
    expect(readFileSync(filePath, "utf8")).toBe(preciousContent);

    // Symlink cooldown file is refused for both read and write.
    const target = path.join(root, "target.json");
    writeFileSync(target, '{"schemaVersion":1,"reviewers":{}}');
    const linkPath = path.join(root, "link.json");
    symlinkSync(target, linkPath);
    const linkWarnings: string[] = [];
    expect(loadCooldowns({ filePath: linkPath, warn: (m) => linkWarnings.push(m) })).toEqual({
      schemaVersion: 1,
      reviewers: {},
    });
    expect(linkWarnings.length).toBe(1);
    const linkWriteWarnings: string[] = [];
    expect(recordCooldown("claude", "quota", { filePath: linkPath, warn: (m) => linkWriteWarnings.push(m) })).toBeNull();
    expect(linkWriteWarnings.length).toBeGreaterThanOrEqual(1);

    // Unreadable file degrades safely (skipped as root).
    if (process.getuid?.() !== 0) {
      const secretFile = path.join(root, "unreadable.json");
      writeFileSync(secretFile, '{"schemaVersion":1,"reviewers":{}}', { mode: 0o000 });
      try {
        const readWarnings: string[] = [];
        expect(loadCooldowns({ filePath: secretFile, warn: (m) => readWarnings.push(m) })).toEqual({
          schemaVersion: 1,
          reviewers: {},
        });
        expect(readWarnings.length).toBe(1);
      } finally {
        chmodSync(secretFile, 0o600);
      }
    }
  });

  test("refuses to write cooldowns inside any Git repository (direct, nested, or symlinked)", () => {
    const root = tempDir();
    const repo = path.join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "ignore" });

    const directPath = path.join(repo, "cooldowns.json");
    const nestedPath = path.join(repo, "nested", "dir", "cooldowns.json");
    const symlinkDir = path.join(root, "link-to-repo");
    symlinkSync(repo, symlinkDir);
    const viaSymlink = path.join(symlinkDir, "sub", "cooldowns.json");

    for (const candidate of [directPath, nestedPath, viaSymlink]) {
      const warnings: string[] = [];
      expect(recordCooldown("claude", "quota", { filePath: candidate, warn: (m) => warnings.push(m) })).toBeNull();
      expect(warnings.some((m) => m.includes("Refusing to write cooldowns inside Git repository"))).toBe(true);
      expect(existsSync(candidate)).toBe(false);
    }
    expect(existsSync(path.join(repo, "nested"))).toBe(false);

    // clearCooldown also refuses to write inside a Git repository.
    writeFileSync(
      directPath,
      JSON.stringify({
        schemaVersion: 1,
        reviewers: {
          claude: {
            reason: "quota",
            recordedAt: "2026-12-26T00:00:00.000Z",
            until: "2099-12-26T00:30:00.000Z",
          },
        },
      }),
    );
    const clearWarnings: string[] = [];
    expect(clearCooldown("claude", { filePath: directPath, warn: (m) => clearWarnings.push(m) })).toBe(false);
    expect(clearWarnings.some((m) => m.includes("Refusing to write cooldowns inside Git repository"))).toBe(true);
    expect(JSON.parse(readFileSync(directPath, "utf8")).reviewers.claude).toBeDefined();
  });

  test("recovers stale lockfiles and serializes concurrent multi-process updates without losing entries", async () => {
    const root = tempDir();
    const filePath = path.join(root, "cooldowns.json");
    const lockPath = `${filePath}.agent-tool-lock`;
    const unrelatedLock = `${filePath}.lock`;
    writeFileSync(unrelatedLock, "keep-me\n", { mode: 0o600 });
    writeFileSync(lockPath, '{"pid":999999,"at":0}\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 30_000);
    utimesSync(lockPath, oldTime, oldTime);
    utimesSync(unrelatedLock, oldTime, oldTime);

    const warnings: string[] = [];
    const recovered = recordCooldown("codex", "quota", { filePath, warn: (m) => warnings.push(m) });
    expect(recovered?.reason).toBe("quota");
    expect(warnings).toEqual([]);
    expect(existsSync(lockPath)).toBe(false);
    // An unrelated `<target>.lock` file is never touched or removed by stale-lock recovery.
    expect(readFileSync(unrelatedLock, "utf8")).toBe("keep-me\n");
    rmSync(unrelatedLock);

    // Spawn concurrent writers updating distinct reviewers in the same cooldowns file.
    const modulePath = path.join(import.meta.dir, "cooldowns.ts");
    const spawnWriter = (reviewer: "agy" | "claude" | "opencode", reason: "quota" | "auth" | "reviewer-unavailable") =>
      new Promise<number>((resolve, reject) => {
        const script = `import { recordCooldown } from ${JSON.stringify(modulePath)}; const res = recordCooldown(${JSON.stringify(reviewer)}, ${JSON.stringify(reason)}, { filePath: ${JSON.stringify(filePath)} }); if (!res) process.exit(2);`;
        const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
        child.once("error", reject);
        child.once("exit", (code) => resolve(code ?? 1));
      });
    const codes = await Promise.all([
      spawnWriter("agy", "auth"),
      spawnWriter("claude", "quota"),
      spawnWriter("opencode", "reviewer-unavailable"),
    ]);
    expect(codes).toEqual([0, 0, 0]);
    const loaded = loadCooldowns({ filePath });
    expect(Object.keys(loaded.reviewers)).toEqual(["agy", "claude", "codex", "opencode"]);
    expect(loaded.reviewers.agy?.reason).toBe("auth");
    expect(loaded.reviewers.claude?.reason).toBe("quota");
    expect(loaded.reviewers.opencode?.reason).toBe("reviewer-unavailable");
    expect(readdirSync(root)).toEqual(["cooldowns.json"]);
  }, 30_000);
});
