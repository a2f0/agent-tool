import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { type Harness, HARNESSES, parseReviewArgs, review } from "../harnesses";
import { activeCooldowns, loadCooldowns, recordCooldown } from "./cooldowns";
import type { ReviewFailureReason } from "./failureReason";
import { readReviewLedger } from "./readLedger";
import type { ReviewOutcome } from "./runReview";

const cli =
  process.env["AGENT_TOOL_TEST_CLI"] ?? path.resolve(import.meta.dir, "../index.ts");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function parseReceipts(stderr: string): Record<string, unknown>[] {
  const receipts: Record<string, unknown>[] = [];
  for (const line of stderr.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.event === "review-receipt") receipts.push(parsed);
    } catch {
      continue;
    }
  }
  return receipts;
}

function parseReceipt(stderr: string): Record<string, unknown> | null {
  return parseReceipts(stderr)[0] ?? null;
}

function createReviewFixture(config?: Record<string, unknown>) {
  const root = mkdtempSync(path.join(tmpdir(), "agent-tool-review-cli-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const temp = path.join(root, "tmp");
  const ledgerDir = path.join(root, "ledger");
  const cooldownsFile = path.join(root, "cooldowns.json");
  for (const dir of [repo, bin, temp]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: temp,
    PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    AGENT_TOOL_CONFIG: "",
    AGENT_TOOL_REVIEW_BASE_OID: "",
    AGENT_TOOL_REVIEW_BASE_REF: "",
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_COOLDOWNS_FILE: cooldownsFile,
    ANTIGRAVITY_AGENT: "",
    ANTIGRAVITY_CONVERSATION_ID: "",
    CLAUDECODE: "",
    CODEX_THREAD_ID: "",
    CODEX_SANDBOX: "",
    OPENCODE: "",
    HERMES_SESSION_ID: "",
    HERMES_AGENT: "",
    OMP_SESSION_ID: "",
    OMP_AGENT: "",
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: repo, env, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  if (config) {
    writeFileSync(path.join(repo, "agent-tool.json"), `${JSON.stringify(config, null, 2)}\n`);
  }
  writeFileSync(path.join(repo, "AGENTS.md"), "BASE AGENTS\n");
  writeFileSync(path.join(repo, "REVIEW.md"), "BASE REVIEW\n");
  writeFileSync(path.join(repo, "file.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: base");
  const baseCommit = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "feat/change");
  writeFileSync(path.join(repo, "file.txt"), "changed\n");
  git("add", "file.txt");
  git("commit", "-q", "-m", "feat: change");
  const headCommit = git("rev-parse", "HEAD");
  return { root, repo, bin, temp, ledgerDir, cooldownsFile, env, baseCommit, headCommit, git };
}

describe("parseReviewArgs", () => {
  test("accepts effort, --base, and --model in any order", () => {
    expect(parseReviewArgs(["agy", "medium", "--base", "main", "--model", "claude-sonnet-5-5"])).toEqual({
      name: "agy",
      effort: "medium",
      base: "main",
      model: "claude-sonnet-5-5",
    });
    expect(parseReviewArgs(["opencode", "--model", "openai/gpt-5.5", "--base", "main", "low"])).toEqual({
      name: "opencode",
      effort: "low",
      base: "main",
      model: "openai/gpt-5.5",
    });
    expect(parseReviewArgs(["claude", "--base", "main", "high", "--model", "claude-opus-4-6"])).toEqual({
      name: "claude",
      effort: "high",
      base: "main",
      model: "claude-opus-4-6",
    });
  });

  test("rejects missing, duplicate, or flag-like --model and --base values", () => {
    for (const bad of [
      [],
      ["--model", "foo"],
      ["agy", "--model"],
      ["agy", "--model", "--base"],
      ["agy", "--model", "-m"],
      ["agy", "--model", "a", "--model", "b"],
      ["claude", "--base"],
      ["claude", "--base", "-invalid"],
      ["claude", "--base", "main", "--base", "other"],
      ["codex", "high", "low"],
      ["codex", "--unknown"],
    ]) {
      expect(() => parseReviewArgs(bad)).toThrow();
    }
  });

  test("parses auto, --fallback, --exclude, and --ignore-cooldown and rejects invalid combinations", () => {
    expect(parseReviewArgs(["auto", "high", "--base", "main", "--exclude", "codex,opencode", "--ignore-cooldown"])).toEqual({
      name: "auto",
      effort: "high",
      base: "main",
      model: undefined,
      exclude: ["codex", "opencode"],
      ignoreCooldown: true,
    });
    expect(parseReviewArgs(["claude", "--fallback"])).toEqual({
      name: "claude",
      effort: undefined,
      base: undefined,
      model: undefined,
      fallback: "auto",
    });
    // Bare --fallback before effort or another flag does not swallow the effort or flag.
    expect(parseReviewArgs(["claude", "--fallback", "medium", "--base", "main"])).toEqual({
      name: "claude",
      effort: "medium",
      base: "main",
      model: undefined,
      fallback: "auto",
    });
    expect(parseReviewArgs(["claude", "--fallback", "--ignore-cooldown"])).toEqual({
      name: "claude",
      effort: undefined,
      base: undefined,
      model: undefined,
      fallback: "auto",
      ignoreCooldown: true,
    });
    expect(parseReviewArgs(["claude", "--fallback", "agy,opencode", "--exclude", "codex", "low"])).toEqual({
      name: "claude",
      effort: "low",
      base: undefined,
      model: undefined,
      fallback: ["agy", "opencode"],
      exclude: ["codex"],
    });

    for (const bad of [
      ["auto", "--model", "claude-opus-4-6"],
      ["auto", "--fallback"],
      ["auto", "--fallback", "claude"],
      ["claude", "--model", "claude-opus-4-6", "--fallback"],
      ["claude", "--model", "claude-opus-4-6", "--fallback", "agy"],
      ["claude", "--fallback", "agy", "--fallback", "codex"],
      ["claude", "--fallback", ""],
      ["claude", "--fallback", "gemini"],
      ["claude", "--fallback", "agy,agy"],
      ["claude", "--fallback", "agy,"],
      ["claude", "--fallback", "claude"],
      ["claude", "--exclude"],
      ["claude", "--exclude", "--base"],
      ["claude", "--exclude", ""],
      ["claude", "--exclude", "gemini"],
      ["claude", "--exclude", "agy,agy"],
      ["claude", "--exclude", "agy", "--exclude", "codex"],
      ["claude", "--exclude", "claude"],
      ["claude", "--fallback", "agy", "--exclude", "agy"],
      ["auto", "--ignore-cooldown", "--ignore-cooldown"],
      ["claude", "--context-file"],
      ["claude", "--context-file", "--base"],
      ["claude", "--context-file", "a.md", "--context-file", "b.md"],
      ["claude", "--since-review"],
      ["claude", "--since-review", "--base"],
      ["claude", "--since-review", "abc", "--since-review", "def"],
    ]) {
      expect(() => parseReviewArgs(bad)).toThrow();
    }

    expect(
      parseReviewArgs([
        "auto",
        "--context-file",
        "notes.md",
        "--since-review",
        "HEAD~1",
        "medium",
        "--base",
        "main",
      ]),
    ).toEqual({
      name: "auto",
      effort: "medium",
      base: "main",
      model: undefined,
      contextFile: "notes.md",
      sinceReview: "HEAD~1",
    });
  });
});

describe("review --model validation and stderr review-receipt", () => {
  test("validates --model before creating a snapshot or spawning the reviewer", async () => {
    const setup = createReviewFixture();
    const spawnedMarker = path.join(setup.root, "spawned");
    for (const tool of ["agy", "claude", "codex", "opencode"]) {
      const stub = path.join(setup.bin, tool);
      writeFileSync(stub, `#!/bin/sh\ntouch ${JSON.stringify(spawnedMarker)}\n`);
      chmodSync(stub, 0o755);
    }

    // Exercise both direct programmatic validation and real CLI invocations with isolated PATH and TMPDIR.
    await expect(review(setup.repo, "agy", "high", "main", "claude sonnet")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "claude", "high", "main", "-flag")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "codex", "high", "main", "")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "opencode", "high", "main", "no-provider")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "opencode", "high", "main", "deepseek/deepseek-v4-pro#max")).rejects.toThrow("Invalid --model");

    for (const argv of [
      ["review", "agy", "high", "--base", "main", "--model", "claude sonnet"],
      ["review", "claude", "high", "--base", "main", "--model", "-flag"],
      ["review", "opencode", "high", "--base", "main", "--model", "no-provider"],
      ["review", "opencode", "high", "--base", "main", "--model", "deepseek/deepseek-v4-pro#max"],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...argv], {
        cwd: setup.repo,
        env: setup.env,
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(result.status).toBe(1);
      expect(parseReceipt(result.stderr)).toBeNull();
    }

    expect(existsSync(spawnedMarker)).toBe(false);
    expect(readdirSync(setup.temp)).toEqual([]);
  }, 60_000);

  test("refuses a reviewer the user config disables before snapshotting or spawning it", () => {
    const setup = createReviewFixture();
    const spawnedMarker = path.join(setup.root, "spawned");
    for (const tool of ["codex", "opencode"]) {
      writeFileSync(path.join(setup.bin, tool), `#!/bin/sh\ntouch ${JSON.stringify(spawnedMarker)}\n`, { mode: 0o755 });
    }
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Claude notes\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const userConfig = path.join(setup.root, "user-config.json");
    writeFileSync(userConfig, JSON.stringify({ schemaVersion: 1, review: { disabled: ["codex", "opencode"] } }));
    const env = { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig };
    const cliRun = (...argv: string[]) =>
      spawnSync(process.execPath, [cli, ...argv], { cwd: setup.repo, env, encoding: "utf8", timeout: 15_000 });

    for (const argv of [
      ["review", "codex", "--base", "main"],
      ["review", "opencode", "high", "--base", "main", "--model", "openai/gpt-5.5"],
      // Legacy actions obey the same setting.
      ["solicitCodexReview"],
      ["solicitOpencodeReview"],
    ]) {
      const result = cliRun(...argv);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`is disabled in ${userConfig} (review.disabled); enabled reviewers: agy, claude.`);
      expect(parseReceipt(result.stderr)).toBeNull();
    }
    expect(existsSync(spawnedMarker)).toBe(false);
    expect(readdirSync(setup.temp)).toEqual([]);

    // A relative path names a file in the invoking directory, not the repository root review moves to.
    const nested = path.join(setup.repo, "nested");
    mkdirSync(nested);
    const relative = spawnSync(process.execPath, [cli, "review", "codex", "--base", "main"], {
      cwd: nested,
      env: { ...env, AGENT_TOOL_USER_CONFIG: path.relative(nested, userConfig) },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(relative.status).toBe(1);
    // The invoking directory comes back with symlinks resolved, as macOS's /var is.
    expect(relative.stderr).toContain(`is disabled in ${realpathSync(userConfig)} (review.disabled)`);

    const enabled = cliRun("review", "claude", "--base", "main");
    expect(enabled.status).toBe(0);
    expect(parseReceipt(enabled.stderr)?.verdict).toBe("CLEAN");
  }, 60_000);

  test("overrides configured models per invocation without mutating agent-tool.json and emits stderr receipt", () => {
    const initialConfig = {
      schemaVersion: 1,
      review: {
        agyModel: "gemini-configured",
        claudeModel: "claude-configured",
        codexModel: "codex-configured",
        opencodeModel: "deepseek/configured",
      },
    };
    const setup = createReviewFixture(initialConfig);
    const configBefore = readFileSync(path.join(setup.repo, "agent-tool.json"), "utf8");
    const argvFile = path.join(setup.root, "argv");
    const configEnvFile = path.join(setup.root, "opencode-config");
    const q = (value: string) => JSON.stringify(value);

    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"Agy notes\\n**VERDICT: MINOR.**\\n"}}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Claude notes\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "codex"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--output-last-message" ]; then shift; printf 'Codex notes\\nVERDICT: **MAJOR**\\n' > "$1"; exit 0; fi\n  shift\ndone\nexit 92\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "opencode"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nprintf '%s' "$OPENCODE_CONFIG_CONTENT" > ${q(configEnvFile)}\nprintf '%s\\n' '{"type":"text","part":{"id":"prt_1","type":"text","text":"OpenCode notes\\n\`VERDICT: CLEAN\`\\n"}}'\n`,
      { mode: 0o755 },
    );

    const cases: [string, string, string, string, string, string][] = [
      ["agy", "medium", "claude-sonnet-5-5", "--model claude-sonnet-5-5", "Agy notes\n**VERDICT: MINOR.**\n", "MINOR"],
      ["claude", "high", "claude-opus-4-6", "--model claude-opus-4-6", "Claude notes\nVERDICT: CLEAN\n", "CLEAN"],
      ["codex", "low", "gpt-5.4-codex", "--model gpt-5.4-codex", "Codex notes\nVERDICT: **MAJOR**\n", "MAJOR"],
      ["opencode", "high", "openai/gpt-5.5", "--model openai/gpt-5.5#high", "OpenCode notes\n`VERDICT: CLEAN`\n", "CLEAN"],
    ];

    for (const [harness, effort, model, expectedArg, expectedStdout, expectedVerdict] of cases) {
      const result = spawnSync(
        process.execPath,
        [cli, "review", harness, "--model", model, effort, "--base", "main"],
        { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(expectedStdout);
      expect(readFileSync(argvFile, "utf8")).toContain(expectedArg);
      if (harness === "opencode") {
        const inline = JSON.parse(readFileSync(configEnvFile, "utf8")) as {
          agent: Record<string, { model: string }>;
        };
        expect(inline.agent["agent-tool-review"]?.model).toBe(model);
      }
      expect(parseReceipt(result.stderr)).toEqual({
        event: "review-receipt",
        reviewer: harness,
        model,
        actualModel: null,
        effort,
        baseCommit: setup.baseCommit,
        headCommit: setup.headCommit,
        verdict: expectedVerdict,
        reason: null,
        durationMs: expect.any(Number),
        attempts: 1,
      });
    }

    // Config file on disk is untouched and still applies when --model is omitted.
    expect(readFileSync(path.join(setup.repo, "agent-tool.json"), "utf8")).toBe(configBefore);
    const defaultRun = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(defaultRun.status).toBe(0);
    expect(readFileSync(argvFile, "utf8")).toContain("--model claude-configured");
    expect(parseReceipt(defaultRun.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: "claude-configured",
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: "CLEAN",
      reason: null,
      durationMs: expect.any(Number),
      attempts: 1,
    });
  }, 60_000);

  test("emits verdict: null and failure reason in review-receipt on failure, exhausted retries, and HEAD drift", () => {
    const setup = createReviewFixture();
    writeFileSync(
      path.join(setup.bin, "claude"),
      "#!/bin/sh\ncat > /dev/null\nprintf 'Credit balance too low\\n'\nexit 2\n",
      { mode: 0o755 },
    );
    const failed = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(failed.status).toBe(2);
    expect(failed.stdout).toBe("Credit balance too low\n");
    expect(parseReceipt(failed.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: null,
      reason: "quota",
      durationMs: expect.any(Number),
      attempts: 1,
    });

    // Exit 0 twice with no verdict exhausts retries, exits 1, and emits degenerate-output.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"I will review this diff.\\n"}'\nexit 0\n`,
      { mode: 0o755 },
    );
    const exhausted = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(exhausted.status).toBe(1);
    expect(exhausted.stdout).toBe("I will review this diff.\n");
    expect(exhausted.stderr).toContain("attempt 2/2");
    expect(parseReceipt(exhausted.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: null,
      reason: "degenerate-output",
      durationMs: expect.any(Number),
      attempts: 2,
    });

    // If HEAD moves during review, fail loudly and emit a head-moved receipt.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\ngit -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false -C ${JSON.stringify(setup.repo)} commit --allow-empty -qm 'chore: drift'\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"VERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const drifted = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(drifted.status).toBe(1);
    expect(drifted.stderr).toContain("HEAD changed during review");
    expect(parseReceipt(drifted.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: null,
      reason: "head-moved",
      durationMs: expect.any(Number),
      attempts: 1,
    });
  }, 60_000);
});

describe("single-snapshot reviewer fallback, review auto, and cooldowns", () => {
  function mockHarnesses(
    behaviors: Partial<
      Record<
        Harness["name"],
        (params: {
          readonly prompt: string;
          readonly effort: string;
          readonly snapshotRoot: string;
        }) => {
          readonly code: number;
          readonly outcome: ReviewOutcome;
          readonly output: string;
          readonly after?: () => void;
        }
      >
    >,
  ): { readonly harnesses: Harness[]; readonly calls: { reviewer: Harness["name"]; snapshotRoot: string; effort: string }[] } {
    const calls: { reviewer: Harness["name"]; snapshotRoot: string; effort: string }[] = [];
    const harnesses: Harness[] = HARNESSES.map((base) => ({
      ...base,
      review: async (prompt, effort, snapshotRoot, options) => {
        calls.push({ reviewer: base.name, snapshotRoot, effort });
        expect(existsSync(snapshotRoot)).toBe(true);
        const handler = behaviors[base.name];
        if (!handler) throw new Error(`Unexpected call to ${base.name}`);
        const res = handler({ prompt, effort, snapshotRoot });
        options?.onAttempt?.({ durationMs: 5, outcome: res.outcome }, { actualModel: null });
        options?.writeOutput?.(res.output);
        options?.onOutcome?.(res.outcome);
        res.after?.();
        return res.code;
      },
    }));
    return { harnesses, calls };
  }

  test("reuses a single materialized snapshot on quota/auth/reviewer-unavailable/service-error and manages cooldowns", async () => {
    const setup = createReviewFixture();
    const eligibleReasons = [
      "quota",
      "auth",
      "reviewer-unavailable",
      "service-error",
    ] as const;
    for (const reason of eligibleReasons) {
      rmSync(setup.cooldownsFile, { force: true });
      // Pre-seed a cooldown on opencode to prove a successful fallback clears it under --ignore-cooldown.
      recordCooldown("opencode", "quota", { filePath: setup.cooldownsFile });
      const { harnesses, calls } = mockHarnesses({
        claude: () => ({
          code: 2,
          outcome: { status: "failed", reason },
          output: `primary failed with ${reason}\n`,
        }),
        opencode: () => ({
          code: 0,
          outcome: { status: "reviewed", verdict: "CLEAN" },
          output: "Fallback review\nVERDICT: CLEAN\n",
        }),
      });
      const code = await review(setup.repo, "claude", undefined, "main", undefined, {
        fallback: ["opencode"],
        ignoreCooldown: true,
        env: setup.env,
        harnesses,
      });
      expect(code).toBe(0);
      expect(calls.map((c) => c.reviewer)).toEqual(["claude", "opencode"]);
      // Both reviewers saw the exact same snapshot directory, materialized once and removed after.
      expect(calls[0]!.snapshotRoot).toBe(calls[1]!.snapshotRoot);
      expect(existsSync(calls[0]!.snapshotRoot)).toBe(false);
      // Each harness used its own default effort when effort was omitted.
      expect(calls[0]!.effort).toBe("xhigh");
      expect(calls[1]!.effort).toBe("high");

      const active = activeCooldowns(loadCooldowns({ filePath: setup.cooldownsFile }));
      expect(active.opencode).toBeUndefined();
      if (reason === "service-error") {
        expect(active.claude).toBeUndefined();
      } else {
        expect(active.claude?.reason).toBe(reason);
      }
    }
  }, 30_000);

  test("never falls back on non-eligible failure reasons or HEAD drift before fallback", async () => {
    const setup = createReviewFixture();
    const nonFallbackReasons: ReviewFailureReason[] = [
      "interrupted",
      "head-moved",
      "invalid-request",
      "context-limit",
      "output-limit",
      "degenerate-output",
      "reviewer-exit",
      "timeout",
    ];
    for (const reason of nonFallbackReasons) {
      rmSync(setup.cooldownsFile, { force: true });
      const { harnesses, calls } = mockHarnesses({
        claude: () => ({
          code: 1,
          outcome: { status: "failed", reason },
          output: "",
        }),
        agy: () => ({
          code: 0,
          outcome: { status: "reviewed", verdict: "CLEAN" },
          output: "VERDICT: CLEAN\n",
        }),
      });
      const code = await review(setup.repo, "claude", "high", "main", undefined, {
        fallback: ["agy"],
        env: setup.env,
        harnesses,
      });
      expect(code).toBe(1);
      expect(calls.map((c) => c.reviewer)).toEqual(["claude"]);
      expect(activeCooldowns(loadCooldowns({ filePath: setup.cooldownsFile }))).toEqual({});
    }

    // If HEAD moves during the primary reviewer's quota failure, no fallback runs.
    const { harnesses: driftHarnesses, calls: driftCalls } = mockHarnesses({
      claude: () => ({
        code: 2,
        outcome: { status: "failed", reason: "quota" },
        output: "",
        after: () => {
          setup.git("commit", "--allow-empty", "-qm", "chore: head drift");
        },
      }),
      agy: () => ({
        code: 0,
        outcome: { status: "reviewed", verdict: "CLEAN" },
        output: "VERDICT: CLEAN\n",
      }),
    });
    await expect(
      review(setup.repo, "claude", "high", "main", undefined, {
        fallback: ["agy"],
        env: setup.env,
        harnesses: driftHarnesses,
      }),
    ).rejects.toThrow("HEAD changed during review");
    expect(driftCalls.map((c) => c.reviewer)).toEqual(["claude"]);
  }, 30_000);

  test("CLI end-to-end: single-snapshot fallback, clean stdout, dual ledger/receipts, cooldowns, and review auto", () => {
    const setup = createReviewFixture();
    const userConfig = path.join(setup.root, "user-config.json");
    writeFileSync(
      userConfig,
      JSON.stringify({
        schemaVersion: 1,
        review: { disabled: ["codex"], order: ["claude", "agy", "opencode"] },
      }),
    );
    const claudeStdin = path.join(setup.root, "claude-stdin.txt");
    const agyStdin = path.join(setup.root, "agy-stdin.txt");
    const q = (v: string) => JSON.stringify(v);

    // Claude fails with quota and captures its prompt stdin.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > ${q(claudeStdin)}\nprintf 'Credit balance too low\\n'\nexit 2\n`,
      { mode: 0o755 },
    );
    // Agy succeeds and captures its stream-json stdin.
    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ncat > ${q(agyStdin)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"Agy fallback review\\nVERDICT: MINOR\\n"}}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "opencode"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"text","part":{"id":"prt_1","type":"text","text":"OpenCode fallback review\\nVERDICT: CLEAN\\n"}}'\n`,
      { mode: 0o755 },
    );
    const baseEnv = { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig };
    const cliRun = (argv: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = setup.repo) =>
      spawnSync(process.execPath, [cli, ...argv], {
        cwd,
        env: { ...baseEnv, ...extraEnv },
        encoding: "utf8",
        timeout: 15_000,
      });

    // 1. Explicit --fallback with a disabled reviewer fails upfront before snapshotting or spawning.
    const disabledFallback = cliRun(["review", "claude", "--fallback", "codex", "--base", "main"]);
    expect(disabledFallback.status).toBe(1);
    expect(disabledFallback.stderr).toContain("Reviewer 'codex' is disabled");
    expect(existsSync(claudeStdin)).toBe(false);
    expect(readdirSync(setup.temp)).toEqual([]);

    // 2. Explicit primary + bare --fallback: claude fails (quota) -> falls back to agy on the exact same snapshot.
    const fallbackRun = cliRun(["review", "claude", "--fallback", "--base", "main"]);
    expect(fallbackRun.status).toBe(0);
    // Stdout contains ONLY the winning fallback review, not claude's error output.
    expect(fallbackRun.stdout).toBe("Agy fallback review\nVERDICT: MINOR\n");
    expect(fallbackRun.stderr).toContain(
      "Reviewer 'claude' failed (quota); falling back to 'agy' on the same pinned snapshot.",
    );
    const receipts = parseReceipts(fallbackRun.stderr);
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({ reviewer: "claude", verdict: null, reason: "quota" });
    expect(receipts[1]).toMatchObject({ reviewer: "agy", verdict: "MINOR", reason: null });

    // Both reviewers inspected the exact same snapshot directory.
    const claudePrompt = readFileSync(claudeStdin, "utf8");
    const agyPrompt = (JSON.parse(readFileSync(agyStdin, "utf8").trim()) as { message: { content: string } }).message.content;
    const claudeRoot = /^Repository root: (.+)$/m.exec(claudePrompt)?.[1];
    const agyRoot = /^Repository root: (.+)$/m.exec(agyPrompt)?.[1];
    expect(claudeRoot).toBeDefined();
    expect(agyRoot).toBe(claudeRoot);
    expect(existsSync(claudeRoot!)).toBe(false);

    // Ledger recorded both runs with identical pinned base/head commits.
    const ledger = readReviewLedger(setup.ledgerDir);
    expect(ledger.reviews).toHaveLength(2);
    expect(ledger.reviews.map((r) => `${r.reviewer}:${r.status}`).sort()).toEqual([
      "agy:reviewed",
      "claude:failed",
    ]);

    // Claude is now in active quota cooldown; agy is not.
    const afterFallbackCooldowns = activeCooldowns(loadCooldowns({ filePath: setup.cooldownsFile }));
    expect(afterFallbackCooldowns.claude?.reason).toBe("quota");
    expect(afterFallbackCooldowns.agy).toBeUndefined();

    // 3. `review auto` skips cooling-down claude and excludes caller agy -> picks opencode directly!
    const autoRun = cliRun(["review", "auto", "--base", "main"], { ANTIGRAVITY_AGENT: "1" });
    expect(autoRun.status).toBe(0);
    expect(autoRun.stdout).toBe("OpenCode fallback review\nVERDICT: CLEAN\n");
    expect(autoRun.stderr).toContain("Skipping reviewer 'claude' (cooling down due to quota");
    expect(parseReceipts(autoRun.stderr)).toHaveLength(1);
    expect(parseReceipts(autoRun.stderr)[0]).toMatchObject({ reviewer: "opencode", verdict: "CLEAN" });

    // 4. `review auto` when caller is the only remaining enabled non-excluded reviewer fails fast with explicit message.
    const selfOnly = cliRun(
      ["review", "auto", "--exclude", "claude,opencode", "--base", "main"],
      { ANTIGRAVITY_AGENT: "1" },
    );
    expect(selfOnly.status).toBe(1);
    expect(selfOnly.stderr).toContain("No enabled non-self reviewers remain for 'review auto'");
    expect(selfOnly.stderr).toContain("caller 'agy'");

    // 5. `review auto` when all eligible reviewers are cooling down fails fast listing reasons, expiry, and --ignore-cooldown.
    recordCooldown("opencode", "auth", { filePath: setup.cooldownsFile });
    const allCooling = cliRun(["review", "auto", "--base", "main"], { ANTIGRAVITY_AGENT: "1" });
    expect(allCooling.status).toBe(1);
    expect(allCooling.stderr).toContain("All eligible reviewers for 'review auto' are in active cooldown");
    expect(allCooling.stderr).toContain("claude: quota (until ");
    expect(allCooling.stderr).toContain("opencode: auth (until ");
    expect(allCooling.stderr).toContain("--ignore-cooldown");
    expect(parseReceipts(allCooling.stderr)).toEqual([]);

    // 6. `--ignore-cooldown` bypasses cooldowns and clears opencode's cooldown once reviewed.
    const forcedAuto = cliRun(
      ["review", "auto", "--ignore-cooldown", "--exclude", "claude", "--base", "main"],
      { ANTIGRAVITY_AGENT: "1" },
    );
    expect(forcedAuto.status).toBe(0);
    expect(forcedAuto.stdout).toBe("OpenCode fallback review\nVERDICT: CLEAN\n");
    expect(activeCooldowns(loadCooldowns({ filePath: setup.cooldownsFile })).opencode).toBeUndefined();

    // 7. Explicitly naming a cooling-down primary still runs it and clears its cooldown on success,
    // and relative AGENT_TOOL_COOLDOWNS_FILE resolves against the invoking directory.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Claude recovered\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const nested = path.join(setup.repo, "nested-cwd");
    mkdirSync(nested);
    const relativeCooldown = path.relative(nested, setup.cooldownsFile);
    const recovered = cliRun(
      ["review", "claude", "--base", "main"],
      { AGENT_TOOL_COOLDOWNS_FILE: relativeCooldown },
      nested,
    );
    expect(recovered.status).toBe(0);
    expect(recovered.stdout).toBe("Claude recovered\nVERDICT: CLEAN\n");
    expect(activeCooldowns(loadCooldowns({ filePath: setup.cooldownsFile })).claude).toBeUndefined();
  }, 60_000);

  test("handles nested multi-marker callers, review auto fallback, dynamic cooldown re-checks, and all-failing chains", async () => {
    const setup = createReviewFixture();
    const userConfig = path.join(setup.root, "user-config.json");
    writeFileSync(
      userConfig,
      JSON.stringify({
        schemaVersion: 1,
        review: { order: ["claude", "codex", "agy", "opencode"] },
      }),
    );
    const baseEnv = { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig };

    // 1. Nested session (CLAUDECODE + CODEX_THREAD_ID): both claude and codex are excluded for `review auto` and bare `--fallback`.
    const nestedEnv = { ...baseEnv, CLAUDECODE: "1", CODEX_THREAD_ID: "thread-1" };
    const { harnesses: nestedHarnesses, calls: nestedCalls } = mockHarnesses({
      agy: () => ({
        code: 2,
        outcome: { status: "failed", reason: "quota" },
        output: "agy quota\n",
      }),
      opencode: () => ({
        code: 0,
        outcome: { status: "reviewed", verdict: "CLEAN" },
        output: "OpenCode auto fallback\nVERDICT: CLEAN\n",
      }),
    });
    // `review auto` skips both claude and codex, starts at agy, and falls back to opencode on the same snapshot!
    const autoFallbackCode = await review(setup.repo, "auto", "high", "main", undefined, {
      env: nestedEnv,
      harnesses: nestedHarnesses,
    });
    expect(autoFallbackCode).toBe(0);
    expect(nestedCalls.map((c) => c.reviewer)).toEqual(["agy", "opencode"]);
    expect(nestedCalls[0]!.snapshotRoot).toBe(nestedCalls[1]!.snapshotRoot);

    // If only nested callers (claude, codex) remain enabled, `review auto` fails fast naming both callers.
    rmSync(setup.cooldownsFile, { force: true });
    await expect(
      review(setup.repo, "auto", "high", "main", undefined, {
        exclude: ["agy", "opencode"],
        env: nestedEnv,
        harnesses: nestedHarnesses,
      }),
    ).rejects.toThrow("callers 'claude, codex' excluded for cross-provider independence");

    // 2. Bare `--fallback` excludes caller(s) too (primary agy fails -> skips nested callers claude & codex -> falls back to opencode).
    rmSync(setup.cooldownsFile, { force: true });
    const { harnesses: bareFallbackHarnesses, calls: bareCalls } = mockHarnesses({
      agy: () => ({
        code: 2,
        outcome: { status: "failed", reason: "service-error" },
        output: "agy 503\n",
      }),
      opencode: () => ({
        code: 0,
        outcome: { status: "reviewed", verdict: "CLEAN" },
        output: "VERDICT: CLEAN\n",
      }),
    });
    expect(
      await review(setup.repo, "agy", "high", "main", undefined, {
        fallback: "auto",
        env: nestedEnv,
        harnesses: bareFallbackHarnesses,
      }),
    ).toBe(0);
    expect(bareCalls.map((c) => c.reviewer)).toEqual(["agy", "opencode"]);

    // 3. Dynamic cooldown re-check: agy cools down WHILE primary claude runs, so fallback skips agy and picks opencode;
    // conversely, a cooldown that expires before primary finishes does NOT block fallback.
    rmSync(setup.cooldownsFile, { force: true });
    const { harnesses: dynamicHarnesses, calls: dynamicCalls } = mockHarnesses({
      claude: () => ({
        code: 2,
        outcome: { status: "failed", reason: "quota" },
        output: "claude quota\n",
        after: () => {
          // Concurrent process puts agy on cooldown while claude was running.
          recordCooldown("agy", "auth", { filePath: setup.cooldownsFile });
        },
      }),
      opencode: () => ({
        code: 0,
        outcome: { status: "reviewed", verdict: "CLEAN" },
        output: "VERDICT: CLEAN\n",
      }),
    });
    expect(
      await review(setup.repo, "claude", "high", "main", undefined, {
        fallback: ["agy", "opencode"],
        env: baseEnv,
        harnesses: dynamicHarnesses,
      }),
    ).toBe(0);
    expect(dynamicCalls.map((c) => c.reviewer)).toEqual(["claude", "opencode"]);

    // Conversely, a fallback cooldown that expires while the primary runs is NOT skipped on fallback.
    rmSync(setup.cooldownsFile, { force: true });
    recordCooldown("agy", "reviewer-unavailable", { filePath: setup.cooldownsFile, ttlMs: 40 });
    const { harnesses: expiringHarnesses, calls: expiringCalls } = mockHarnesses({
      claude: () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
        return {
          code: 2,
          outcome: { status: "failed", reason: "quota" },
          output: "claude quota\n",
        };
      },
      agy: () => ({
        code: 0,
        outcome: { status: "reviewed", verdict: "CLEAN" },
        output: "VERDICT: CLEAN\n",
      }),
    });
    expect(
      await review(setup.repo, "claude", "high", "main", undefined, {
        fallback: ["agy", "opencode"],
        env: baseEnv,
        harnesses: expiringHarnesses,
      }),
    ).toBe(0);
    expect(expiringCalls.map((c) => c.reviewer)).toEqual(["claude", "agy"]);

    // 4. CLI end-to-end: explicit --fallback when all fallbacks are cooling down prints clear notice;
    // when every candidate fails, exits with last candidate's exit code and flushes only its stdout.
    rmSync(setup.cooldownsFile, { force: true });
    writeFileSync(
      path.join(setup.bin, "claude"),
      "#!/bin/sh\ncat > /dev/null\nprintf 'Credit balance too low\\n'\nexit 2\n",
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "opencode"),
      "#!/bin/sh\ncat > /dev/null\nprintf 'HTTP 401 unauthorized\\n'\nexit 7\n",
      { mode: 0o755 },
    );
    recordCooldown("opencode", "auth", { filePath: setup.cooldownsFile });
    const noFallbackAvail = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--fallback", "opencode", "--base", "main"],
      { cwd: setup.repo, env: baseEnv, encoding: "utf8", timeout: 15_000 },
    );
    expect(noFallbackAvail.status).toBe(2);
    expect(noFallbackAvail.stdout).toBe("Credit balance too low\n");
    expect(noFallbackAvail.stderr).toContain("Skipping fallback reviewer 'opencode' (cooling down due to auth");
    expect(noFallbackAvail.stderr).toContain("No fallback reviewer available; skipped due to active cooldown: opencode");
    expect(noFallbackAvail.stderr).toContain("--ignore-cooldown");

    const allFailed = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--fallback", "opencode", "--ignore-cooldown", "--base", "main"],
      { cwd: setup.repo, env: baseEnv, encoding: "utf8", timeout: 15_000 },
    );
    expect(allFailed.status).toBe(7);
    // Stdout holds only the final failing candidate's text (opencode), not claude's.
    expect(allFailed.stdout).toBe("HTTP 401 unauthorized\n");
    expect(parseReceipts(allFailed.stderr).map((r) => `${r.reviewer}:${r.reason}`)).toEqual([
      "claude:quota",
      "opencode:auth",
    ]);

    // 5. Plain `review <name>` does not pre-load cooldowns: a malformed file warns at most once (on clearCooldown), not twice.
    writeFileSync(setup.cooldownsFile, "{broken json");
    writeFileSync(
      path.join(setup.bin, "opencode"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"text","part":{"id":"prt_1","type":"text","text":"OK review\\nVERDICT: CLEAN\\n"}}'\n`,
      { mode: 0o755 },
    );
    const plainExplicit = spawnSync(
      process.execPath,
      [cli, "review", "opencode", "--base", "main"],
      { cwd: setup.repo, env: baseEnv, encoding: "utf8", timeout: 15_000 },
    );
    expect(plainExplicit.status).toBe(0);
    expect(plainExplicit.stdout).toBe("OK review\nVERDICT: CLEAN\n");
    const warningCount = (plainExplicit.stderr.match(/agent-tool review cooldowns warning:/g) ?? []).length;
    expect(warningCount).toBe(1);
    expect(readFileSync(setup.cooldownsFile, "utf8")).toBe("{broken json");
  }, 60_000);

  test("real SIGTERM during primary with --fallback never starts fallback and removes the snapshot", async () => {
    const setup = createReviewFixture();
    const readyFile = path.join(setup.root, "primary-ready.txt");
    const fallbackMarker = path.join(setup.root, "fallback-started");
    const q = (v: string) => JSON.stringify(v);

    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\nawk '/^Repository root: /{print substr($0, 18)}' > ${q(readyFile)}\nsleep 30\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ntouch ${q(fallbackMarker)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"VERDICT: CLEAN\\n"}}'\n`,
      { mode: 0o755 },
    );

    const child = spawn(
      process.execPath,
      [cli, "review", "claude", "--fallback", "agy", "--base", "main"],
      { cwd: setup.repo, env: setup.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });

    const deadline = Date.now() + 10_000;
    while ((!existsSync(readyFile) || readFileSync(readyFile, "utf8").trim().length === 0) && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    const snapshotRoot = readFileSync(readyFile, "utf8").trim();
    expect(snapshotRoot.length).toBeGreaterThan(0);
    expect(existsSync(snapshotRoot)).toBe(true);

    child.kill("SIGTERM");
    const closed = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    expect(closed.signal === "SIGTERM" || closed.code !== 0).toBe(true);
    expect(existsSync(fallbackMarker)).toBe(false);
    expect(existsSync(snapshotRoot)).toBe(false);
    expect(parseReceipts(stderr)).toHaveLength(1);
    expect(parseReceipts(stderr)[0]).toMatchObject({ reviewer: "claude", verdict: null, reason: "interrupted" });
  }, 30_000);

  test("pre-fallback HEAD drift aborts before starting fallback, flushes output, and warns once per invocation on corrupt cooldowns", () => {
    const setup = createReviewFixture();
    const userConfig = path.join(setup.root, "user-config.json");
    writeFileSync(userConfig, JSON.stringify({ schemaVersion: 1, review: { order: ["claude", "agy", "opencode"] } }));
    const fallbackMarker = path.join(setup.root, "fallback-started");
    const countFile = path.join(setup.root, "rev-parse-count");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const q = (v: string) => JSON.stringify(v);

    // Wrap git so the post-candidate rev-parse HEAD (after claude runs) sees the original commit,
    // and the pre-fallback rev-parse HEAD immediately afterward commits a drift before reporting HEAD.
    const claudeRan = path.join(setup.root, "claude-ran");
    writeFileSync(
      path.join(setup.bin, "git"),
      [
        "#!/bin/sh",
        `if [ -f ${q(claudeRan)} ] && [ "$3" = "rev-parse" ] && [ "$4" = "HEAD" ]; then`,
        `  n=$(cat ${q(countFile)} 2>/dev/null || echo 0)`,
        "  n=$((n + 1))",
        `  printf '%s' "$n" > ${q(countFile)}`,
        '  if [ "$n" = "2" ]; then',
        `    ${q(realGit)} -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false -C ${q(setup.repo)} commit --allow-empty -qm 'chore: between-fallback-drift'`,
        "  fi",
        "fi",
        `exec ${q(realGit)} "$@"`,
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\ntouch ${q(claudeRan)}\nprintf 'Credit balance too low\\n'\nexit 2\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ntouch ${q(fallbackMarker)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"VERDICT: CLEAN\\n"}}'\n`,
      { mode: 0o755 },
    );
    const driftedBeforeFallback = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--fallback", "agy", "--base", "main"],
      { cwd: setup.repo, env: { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig }, encoding: "utf8", timeout: 15_000 },
    );
    expect(driftedBeforeFallback.status).toBe(1);
    expect(driftedBeforeFallback.stdout).toBe("Credit balance too low\n");
    expect(driftedBeforeFallback.stderr).toContain("HEAD changed during review");
    expect(existsSync(fallbackMarker)).toBe(false);
    // Receipt was claude:quota (not head-moved), proving assertHeadStableBeforeFallback caught it.
    expect(parseReceipts(driftedBeforeFallback.stderr)).toHaveLength(1);
    expect(parseReceipts(driftedBeforeFallback.stderr)[0]).toMatchObject({ reviewer: "claude", reason: "quota" });

    // Remove the git wrapper for subsequent checks.
    rmSync(path.join(setup.bin, "git"));

    // Distinct exhaustion notices:
    // 1. Multiple attempted reviewers failed while another was cooling down.
    writeFileSync(
      path.join(setup.bin, "opencode"),
      "#!/bin/sh\ncat > /dev/null\nprintf 'HTTP 401 unauthorized\\n'\nexit 7\n",
      { mode: 0o755 },
    );
    rmSync(setup.cooldownsFile, { force: true });
    recordCooldown("agy", "auth", { filePath: setup.cooldownsFile });
    const multiFailSkipped = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--fallback", "agy,opencode", "--base", "main"],
      { cwd: setup.repo, env: { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig }, encoding: "utf8", timeout: 15_000 },
    );
    expect(multiFailSkipped.status).toBe(7);
    expect(multiFailSkipped.stderr).toContain("All attempted reviewers failed; skipped due to active cooldown: agy");

    // 2. Bare `--fallback` resolves to zero eligible fallback reviewers.
    rmSync(setup.cooldownsFile, { force: true });
    const noEligibleFallbacks = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--fallback", "--exclude", "agy,opencode,codex", "--base", "main"],
      { cwd: setup.repo, env: { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig }, encoding: "utf8", timeout: 15_000 },
    );
    expect(noEligibleFallbacks.status).toBe(2);
    expect(noEligibleFallbacks.stderr).toContain("No eligible fallback reviewers remained");

    // 3. `review auto` with a malformed cooldown file emits at most one cooldown warning per invocation.
    writeFileSync(setup.cooldownsFile, "{corrupt");
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Clean\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const autoCorrupt = spawnSync(
      process.execPath,
      [cli, "review", "auto", "--base", "main"],
      { cwd: setup.repo, env: { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig }, encoding: "utf8", timeout: 15_000 },
    );
    expect(autoCorrupt.status).toBe(0);
    expect(autoCorrupt.stdout).toBe("Clean\nVERDICT: CLEAN\n");
    const warnings = autoCorrupt.stderr.match(/agent-tool review cooldowns warning:/g) ?? [];
    expect(warnings.length).toBe(1);
    expect(readFileSync(setup.cooldownsFile, "utf8")).toBe("{corrupt");

    // 4. Closed stdout (EPIPE) still finalizes the review ledger and receipt instead of leaving an unpaired started event.
    rmSync(setup.cooldownsFile, { force: true });
    const epipeLedger = path.join(setup.root, "epipe-ledger");
    const bigLine = "x".repeat(4096);
    const bigReview = `${Array.from({ length: 40 }, () => bigLine).join("\n")}\nVERDICT: CLEAN\n`;
    const bigPayload = path.join(setup.root, "big-payload.json");
    writeFileSync(
      bigPayload,
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: bigReview })}\n`,
    );
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\ncat ${q(bigPayload)}\n`,
      { mode: 0o755 },
    );
    const epipeStderr = path.join(setup.root, "epipe-stderr.log");
    spawnSync(
      "/bin/sh",
      [
        "-c",
        `${q(process.execPath)} ${q(cli)} review claude --base main 2>${q(epipeStderr)} | head -c 1 > /dev/null`,
      ],
      {
        cwd: setup.repo,
        env: { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig, AGENT_TOOL_REVIEWS_DIR: epipeLedger },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    const epipeRecords = readReviewLedger(epipeLedger).reviews;
    expect(epipeRecords).toHaveLength(1);
    expect(epipeRecords[0]!.status).not.toBe("in-progress");
    expect(parseReceipts(readFileSync(epipeStderr, "utf8"))).toHaveLength(1);
  }, 60_000);

  test("CLI end-to-end: --context-file (relative to invoked cwd), --since-review, commit subjects, and pre-snapshot rejection", () => {
    const setup = createReviewFixture();
    const firstHead = setup.headCommit;
    writeFileSync(path.join(setup.repo, "file.txt"), "repaired-after-review\n");
    setup.git("add", "file.txt");
    setup.git("commit", "-q", "-m", "fix: address first review");
    const secondHead = setup.git("rev-parse", "HEAD");

    const promptFile = path.join(setup.root, "captured-prompt.txt");
    const spawnedMarker = path.join(setup.root, "spawned-ctx");
    const q = (v: string) => JSON.stringify(v);
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ntouch ${q(spawnedMarker)}\ncat > ${q(promptFile)}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Reviewed\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );

    // Relative --context-file resolves against invoked cwd BEFORE --repo chdir,
    // and must resolve to a regular, non-gitignored, non-secret, symlink-free file inside the repository.
    const callerDir = path.join(setup.root, "caller");
    mkdirSync(callerDir);
    writeFileSync(path.join(callerDir, "outside.txt"), "Out of repo secret\n");
    writeFileSync(path.join(setup.repo, "notes.txt"), "Extra review context from caller\n");
    symlinkSync(path.join(setup.repo, "notes.txt"), path.join(setup.repo, "link.txt"));
    symlinkSync(callerDir, path.join(setup.repo, "escape-dir"));
    writeFileSync(path.join(setup.repo, ".gitignore"), "ignored-notes.txt\n");
    writeFileSync(path.join(setup.repo, "ignored-notes.txt"), "Ignored notes\n");
    mkdirSync(path.join(setup.repo, ".secrets", "prod"), { recursive: true });
    writeFileSync(path.join(setup.repo, ".secrets", "prod", "token"), "top-secret\n");
    writeFileSync(path.join(setup.repo, ".env.local"), "API_KEY=secret\n");

    // Out-of-repo, symlinked, .git, gitignored, and secret --context-file paths, plus invalid --since-review,
    // all fail BEFORE snapshotting or spawning.
    const rejectedContextCases: readonly [string, string][] = [
      ["outside.txt", "outside the repository root"],
      ["../repo/link.txt", "symbolic link"],
      ["../repo/escape-dir/outside.txt", "symbolic link"],
      ["../repo/.git/config", "repository metadata"],
      ["../repo/ignored-notes.txt", "gitignored file"],
      ["../repo/.secrets/prod/token", "potential secret path"],
      ["../repo/.env.local", "potential secret path"],
    ];
    for (const [contextArg, expectedError] of rejectedContextCases) {
      const rejected = spawnSync(
        process.execPath,
        [cli, "--repo", setup.repo, "review", "claude", "--base", "main", "--context-file", contextArg],
        { cwd: callerDir, env: setup.env, encoding: "utf8", timeout: 15_000 },
      );
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain(expectedError);
    }

    const badSince = spawnSync(
      process.execPath,
      [cli, "--repo", setup.repo, "review", "claude", "--base", "main", "--since-review", secondHead],
      { cwd: callerDir, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(badSince.status).toBe(1);
    expect(badSince.stderr).toContain("is equal to HEAD");
    expect(existsSync(spawnedMarker)).toBe(false);
    expect(readdirSync(setup.temp)).toEqual([]);

    // Valid --context-file (relative to callerDir, resolving inside setup.repo) + --since-review + commit subjects.
    const ok = spawnSync(
      process.execPath,
      [
        cli,
        "--repo",
        setup.repo,
        "review",
        "claude",
        "--base",
        "main",
        "--context-file",
        "../repo/notes.txt",
        "--since-review",
        firstHead,
      ],
      { cwd: callerDir, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(ok.status).toBe(0);
    const prompt = readFileSync(promptFile, "utf8");
    expect(prompt).toContain("## PR Metadata (Untrusted Input)");
    expect(prompt).toContain("<BEGIN_UNTRUSTED_PR_METADATA_");
    expect(prompt).toContain("- fix: address first review");
    expect(prompt).toContain("- feat: change");
    expect(prompt).toContain("## Additional Context (Untrusted Input)");
    expect(prompt).toContain("<BEGIN_UNTRUSTED_CONTEXT_");
    expect(prompt).toContain("Extra review context from caller");
    expect(prompt).toContain("## Incremental Diff Since Previous Review (Untrusted Input)");
    expect(prompt).toContain("<BEGIN_UNTRUSTED_INCREMENTAL_DIFF_");
    expect(prompt).toContain("-changed");
    expect(prompt).toContain("+repaired-after-review");

    // Verify agy offload puts both full diff and --since-review incremental diff into diff.patch.
    writeFileSync(path.join(setup.repo, "large.txt"), `${"x".repeat(200)}\n`.repeat(900));
    setup.git("add", "large.txt");
    setup.git("commit", "-q", "-m", "feat: add large diff for offload");
    const agyStdin = path.join(setup.root, "agy-offload-stdin.json");
    const agyPatch = path.join(setup.root, "agy-offload-diff.patch");
    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ncat > ${q(agyStdin)}\ncp "$(dirname "$(pwd)")/diff.patch" ${q(agyPatch)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"Reviewed offloaded\\nVERDICT: CLEAN\\n"}}'\n`,
      { mode: 0o755 },
    );
    const agyOffload = spawnSync(
      process.execPath,
      [
        cli,
        "--repo",
        setup.repo,
        "review",
        "agy",
        "--base",
        "main",
        "--since-review",
        secondHead,
      ],
      { cwd: callerDir, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(agyOffload.status).toBe(0);
    const agyContent = (
      JSON.parse(readFileSync(agyStdin, "utf8").trim()) as {
        message: { content: string };
      }
    ).message.content;
    expect(agyContent).toContain("diff.patch");
    expect(agyContent).toContain(`incremental diff since previous review \`${secondHead}\``);
    expect(agyContent).not.toContain("<BEGIN_UNTRUSTED_INCREMENTAL_DIFF_");
    const offloadedPatch = readFileSync(agyPatch, "utf8");
    expect(offloadedPatch).toContain("<BEGIN_UNTRUSTED_DIFF_");
    expect(offloadedPatch).toContain("<BEGIN_UNTRUSTED_INCREMENTAL_DIFF_");
    expect(offloadedPatch).toContain("large.txt");
  }, 60_000);
});
