import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { doctor } from "./doctor";
import { recordCooldown } from "./review/cooldowns";

// Stub executables stand in for the real CLIs, so the probe never depends on what is
// installed and never launches a model.
let binDir: string;
let originalPath: string | undefined;
let originalCooldowns: string | undefined;

/** A CLI that prints `version` for --version and `help` for anything else. */
function stub(name: string, version: string, help: string): void {
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; else echo "${help}"; fi\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), "agent-tool-doctor-"));
  originalPath = process.env.PATH;
  originalCooldowns = process.env.AGENT_TOOL_COOLDOWNS_FILE;
  process.env.PATH = binDir;
  process.env.AGENT_TOOL_COOLDOWNS_FILE = join(binDir, "cooldowns.json");
  stub("git", "git version 2.50.0", "usage: git");
  stub("agy", "1.5.18", "--input-format --output-format --disable-slash-commands --settings --effort");
  stub("claude", "2.1.0", "--safe-mode --permission-mode --effort --output-format");
  stub("codex", "codex-cli 0.160.0", "--ignore-user-config --ignore-rules --strict-config --ephemeral --output-last-message --json");
  stub("opencode", "opencode v2.3.2", "--model, -m string  Model to use in the format provider/model#variant --agent --archived --format --standalone");
});

afterEach(() => {
  process.env.PATH = originalPath;
  if (originalCooldowns === undefined) delete process.env.AGENT_TOOL_COOLDOWNS_FILE;
  else process.env.AGENT_TOOL_COOLDOWNS_FILE = originalCooldowns;
  rmSync(binDir, { recursive: true, force: true });
});

const gh = (rootDir: string) => doctor(rootDir).tools.find((tool) => tool.name === "gh");

test("reports a gh whose pr checks command takes --json as compatible", () => {
  stub("gh", "gh version 2.80.0", "      --json fields   Output JSON with the specified fields");
  expect(gh(binDir)).toEqual({ name: "gh", version: "gh version 2.80.0", compatible: true, missingFlags: [] });
});

test("flags a gh too old for pr checks --json, which pr merge relies on", () => {
  stub("gh", "gh version 2.45.0", "      --watch   Watch checks until they finish");
  expect(gh(binDir)).toEqual({ name: "gh", version: "gh version 2.45.0", compatible: false, missingFlags: ["--json"] });
});

const opencode = (rootDir: string) => doctor(rootDir).tools.find((tool) => tool.name === "opencode");

test("reports OpenCode 2, whose run takes provider/model#variant and --standalone, as compatible", () => {
  expect(opencode(binDir)).toEqual({ name: "opencode", version: "opencode v2.3.2", compatible: true, missingFlags: [] });
});

test("flags OpenCode 1, whose run has --pure and --variant instead", () => {
  stub("opencode", "1.17.0", "--model provider/model --variant --agent --pure");
  expect(opencode(binDir)).toEqual({ name: "opencode", version: "1.17.0", compatible: false, missingFlags: ["--standalone", "--archived", "--format", "provider/model#variant"] });
});

const agy = (rootDir: string) => doctor(rootDir).tools.find((tool) => tool.name === "agy");

test("reports Antigravity CLI (agy) with headless stream-json and --settings flags as compatible", () => {
  expect(agy(binDir)).toEqual({ name: "agy", version: "1.5.18", compatible: true, missingFlags: [] });
});

test("flags an agy build missing stream-json or --settings flags", () => {
  stub("agy", "1.0.0", "--print --model");
  expect(agy(binDir)).toEqual({ name: "agy", version: "1.0.0", compatible: false, missingFlags: ["--input-format", "--output-format", "--disable-slash-commands", "--settings", "--effort"] });
});

test("skips reviewers the user config disables and lists which are enabled", () => {
  const userConfig = join(binDir, "user-config.json");
  writeFileSync(userConfig, JSON.stringify({ schemaVersion: 1, review: { disabled: ["opencode", "codex"] } }));
  const previous = process.env.AGENT_TOOL_USER_CONFIG;
  process.env.AGENT_TOOL_USER_CONFIG = userConfig;
  try {
    const report = doctor(binDir);
    expect(report.reviewers).toEqual({
      userConfig,
      enabled: ["agy", "claude"],
      disabled: ["codex", "opencode"],
      order: ["agy", "claude"],
      cooldowns: {},
    });
    expect(report.tools.map(tool => tool.name)).toEqual(["git", "gh", "agy", "claude"]);
  } finally {
    if (previous === undefined) delete process.env.AGENT_TOOL_USER_CONFIG;
    else process.env.AGENT_TOOL_USER_CONFIG = previous;
  }
});

test("enables every reviewer without a user config", () => {
  expect(doctor(binDir).reviewers.enabled).toEqual(["agy", "claude", "codex", "opencode"]);
  expect(doctor(binDir).reviewers.order).toEqual(["agy", "claude", "codex", "opencode"]);
  expect(doctor(binDir).reviewers.cooldowns).toEqual({});
});

test("surfaces review.order and active non-expired cooldowns in reviewers", () => {
  const userConfig = join(binDir, "user-config.json");
  writeFileSync(
    userConfig,
    JSON.stringify({ schemaVersion: 1, review: { disabled: ["codex"], order: ["opencode", "codex", "claude"] } }),
  );
  const cooldownsFile = join(binDir, "cooldowns.json");
  const now = Date.now();
  const activeEntry = recordCooldown("claude", "quota", { filePath: cooldownsFile, now, ttlMs: 30 * 60 * 1000 });
  // Write an already-expired cooldown alongside the active one to verify filtering.
  writeFileSync(
    cooldownsFile,
    JSON.stringify({
      schemaVersion: 1,
      reviewers: {
        agy: {
          reason: "auth",
          recordedAt: new Date(now - 20 * 60 * 1000).toISOString(),
          until: new Date(now - 1000).toISOString(),
        },
        claude: activeEntry,
      },
    }),
  );
  const report = doctor(binDir, {
    ...process.env,
    AGENT_TOOL_USER_CONFIG: userConfig,
    AGENT_TOOL_COOLDOWNS_FILE: cooldownsFile,
  });
  expect(report.reviewers).toEqual({
    userConfig,
    enabled: ["agy", "claude", "opencode"],
    disabled: ["codex"],
    order: ["opencode", "claude", "agy"],
    cooldowns: { claude: activeEntry! },
  });
});

test("the doctor command exits 1 unless an enabled reviewer is compatible", () => {
  const cli = process.env["AGENT_TOOL_TEST_CLI"] ?? resolve(import.meta.dir, "index.ts");
  const userConfig = join(binDir, "user-config.json");
  const exitCode = (disabled: string[]) => {
    writeFileSync(userConfig, JSON.stringify({ schemaVersion: 1, review: { disabled } }));
    const result = spawnSync(process.execPath, [cli, "doctor"], { cwd: binDir, env: { ...process.env, AGENT_TOOL_USER_CONFIG: userConfig }, encoding: "utf8", timeout: 15_000 });
    return result.status;
  };
  expect(exitCode(["codex", "opencode"])).toBe(0);
  expect(exitCode(["agy", "claude", "codex", "opencode"])).toBe(1);
  // Only the disabled reviewers would work: agy and claude lack the flags review needs.
  stub("agy", "1.0.0", "--print --model");
  stub("claude", "1.0.0", "--print");
  expect(exitCode(["codex", "opencode"])).toBe(1);
  expect(exitCode([])).toBe(0);
}, 30_000);
