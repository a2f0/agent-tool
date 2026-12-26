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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { AGENT_TOOL_VERSION } from "../system/manifestVersion";
import {
  detectRequestedBy,
  parseRepoSlug,
  type ReviewCarriedEvent,
  type ReviewFinishedEvent,
  type ReviewLedgerEvent,
  type ReviewStartedEvent,
  resolveRepoSlug,
  reviewLedgerDir,
} from "./ledger";
import { MAX_REVIEW_ATTEMPTS } from "./runReview";

const cli =
  process.env["AGENT_TOOL_TEST_CLI"] ?? path.resolve(import.meta.dir, "../index.ts");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      execFileSync("chmod", ["-R", "u+rwx", root], { stdio: "ignore" });
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

function readLedgerEvents(ledgerDir: string): {
  readonly files: string[];
  readonly events: ReviewLedgerEvent[];
} {
  const v1 = path.join(ledgerDir, "v1");
  if (!existsSync(v1)) return { files: [], events: [] };
  const files: string[] = [];
  const events: ReviewLedgerEvent[] = [];
  for (const dateDir of readdirSync(v1).sort()) {
    const fullDate = path.join(v1, dateDir);
    for (const file of readdirSync(fullDate).sort()) {
      if (!file.endsWith(".json")) continue;
      const full = path.join(fullDate, file);
      files.push(full);
      events.push(JSON.parse(readFileSync(full, "utf8")) as ReviewLedgerEvent);
    }
  }
  return { files, events };
}

function createFixture(options: {
  readonly config?: Record<string, unknown>;
  readonly remoteUrl?: string;
} = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-tool-review-ledger-")));
  roots.push(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const temp = path.join(root, "tmp");
  const ledgerDir = path.join(root, "ledger");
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
    AGENT_TOOL_COOLDOWNS_FILE: path.join(root, "cooldowns.json"),
    // Clear harness markers so tests assert exact requestedBy behavior deterministically.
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
      [
        "-c", "user.name=Test",
        "-c", "user.email=test@example.com",
        "-c", "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, env, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  if (options.remoteUrl) {
    git("remote", "add", "origin", options.remoteUrl);
  }
  if (options.config) {
    writeFileSync(path.join(repo, "agent-tool.json"), `${JSON.stringify(options.config, null, 2)}\n`);
  }
  writeFileSync(path.join(repo, "file.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: base");
  const baseCommit = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "feat/ledger");
  writeFileSync(path.join(repo, "file.txt"), "changed\n");
  git("add", "file.txt");
  git("commit", "-q", "-m", "feat: change");
  const headCommit = git("rev-parse", "HEAD");
  return { root, repo, bin, temp, ledgerDir, env, baseCommit, headCommit, git };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("review ledger helpers", () => {
  test("resolves ledger path with env override, XDG_STATE_HOME, and HOME default", () => {
    expect(reviewLedgerDir({ AGENT_TOOL_REVIEWS_DIR: "/custom/reviews", XDG_STATE_HOME: "/xdg" })).toBe(
      path.resolve("/custom/reviews"),
    );
    expect(reviewLedgerDir({ XDG_STATE_HOME: "/xdg/state", HOME: "/home/dev" })).toBe(
      path.join("/xdg/state", "agent-tool", "reviews"),
    );
    expect(reviewLedgerDir({ XDG_STATE_HOME: "relative/path", HOME: "/home/dev" })).toBe(
      path.join("/home/dev", ".local", "state", "agent-tool", "reviews"),
    );
    expect(reviewLedgerDir({})).toBe(
      path.join(homedir(), ".local", "state", "agent-tool", "reviews"),
    );
  });

  test("test suite preload isolates reviews away from the real home ledger", () => {
    const realDefault = path.join(homedir(), ".local", "state", "agent-tool", "reviews");
    expect(process.env.AGENT_TOOL_REVIEWS_DIR).toBeDefined();
    expect(path.resolve(process.env.AGENT_TOOL_REVIEWS_DIR!)).not.toBe(path.resolve(realDefault));
  });

  test("detectRequestedBy returns a harness only when unambiguous", () => {
    expect(detectRequestedBy({})).toBeNull();
    expect(detectRequestedBy({ ANTIGRAVITY_AGENT: "1" })).toBe("agy");
    expect(detectRequestedBy({ CLAUDECODE: "1" })).toBe("claude");
    expect(detectRequestedBy({ CODEX_THREAD_ID: "t-1" })).toBe("codex");
    expect(detectRequestedBy({ OPENCODE: "1" })).toBe("opencode");
    expect(detectRequestedBy({ HERMES_SESSION_ID: "h-1" })).toBe("hermes");
    expect(detectRequestedBy({ OMP_SESSION_ID: "o-1" })).toBe("omp");
    expect(detectRequestedBy({ CLAUDECODE: "1", ANTIGRAVITY_AGENT: "1" })).toBeNull();
  });

  test("parseRepoSlug and resolveRepoSlug normalize GitHub remotes and reject filesystem paths", () => {
    expect(parseRepoSlug("a2f0/agent-tool")).toBe("a2f0/agent-tool");
    expect(parseRepoSlug("/Users/dev/github/agent-tool")).toBeNull();
    expect(parseRepoSlug("a2f0/..")).toBeNull();

    const withGithub = createFixture({ remoteUrl: "git@github.com:a2f0/agent-tool.git" });
    expect(resolveRepoSlug(withGithub.repo, withGithub.repo)).toBe("a2f0/agent-tool");

    const localOnly = createFixture();
    expect(resolveRepoSlug(localOnly.repo, localOnly.repo)).toBeNull();
  });

  test("refuses symlinks inside the ledger directory and warns once without throwing", () => {
    const setup = createFixture();
    mkdirSync(setup.ledgerDir, { recursive: true, mode: 0o700 });
    const outside = path.join(setup.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, path.join(setup.ledgerDir, "v1"));

    const modulePath = path.join(import.meta.dir, "ledger.ts");
    const script = [
      `import { createReviewLedgerWriter } from ${JSON.stringify(modulePath)};`,
      `const writer = createReviewLedgerWriter({ AGENT_TOOL_REVIEWS_DIR: ${JSON.stringify(setup.ledgerDir)} });`,
      `const event = { schemaVersion: 1, id: "run-1", event: "carried", at: "2026-12-18T12:00:00.000Z", source: "live", repo: "a2f0/agent-tool", branch: "feat/ledger", reviewedHead: ${JSON.stringify("a".repeat(40))}, head: ${JSON.stringify("b".repeat(40))}, baseCommit: ${JSON.stringify("c".repeat(40))} };`,
      `console.log(JSON.stringify([writer.write(event), writer.write({ ...event, id: "run-2" })]));`,
    ].join("\n");
    const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10_000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual([false, false]);
    const warnings = result.stderr
      .split("\n")
      .filter((line) => line.startsWith("agent-tool review ledger warning:"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("symbolic link");
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("review ledger end-to-end recording", () => {
  test("records started and finished with 0700/0600 permissions, normalized repo slug, actualModel, and persistent machineId", () => {
    const setup = createFixture({ remoteUrl: "git@github.com:a2f0/example.git" });
    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"event":"init","conversation_id":"c1","model":"gemini-3-pro"}' '{"event":"result","result":{"status":"SUCCESS","response":"Looks clean.\\nVERDICT: CLEAN\\n","model":"gemini-4-neon"}}'\n`,
      { mode: 0o755 },
    );

    const first = spawnSync(
      process.execPath,
      [cli, "review", "agy", "medium", "--base", "main"],
      { cwd: setup.repo, env: { ...setup.env, CLAUDECODE: "1" }, encoding: "utf8", timeout: 15_000 },
    );
    expect(first.status).toBe(0);
    expect(first.stdout).toBe("Looks clean.\nVERDICT: CLEAN\n");

    const { files, events } = readLedgerEvents(setup.ledgerDir);
    expect(files).toHaveLength(2);
    const started = events.find((e): e is ReviewStartedEvent => e.event === "started")!;
    const finished = events.find((e): e is ReviewFinishedEvent => e.event === "finished")!;
    expect(started).toBeDefined();
    expect(finished).toBeDefined();
    expect(started.id).toBe(finished.id);
    expect(started).toMatchObject({
      schemaVersion: 1,
      event: "started",
      source: "live",
      repo: "a2f0/example",
      branch: "feat/ledger",
      prNumber: null,
      reviewer: "agy",
      requestedModel: null,
      effort: "medium",
      effortSource: "cli",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      changedFiles: 1,
      timeoutMs: 600_000,
      maxAttempts: MAX_REVIEW_ATTEMPTS,
      requestedBy: "claude",
      agentToolVersion: AGENT_TOOL_VERSION,
    });
    expect(started.diffBytes).toBeGreaterThan(0);
    expect(started.machineId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(finished).toMatchObject({
      schemaVersion: 1,
      event: "finished",
      source: "live",
      actualModel: "gemini-4-neon",
      outcome: { status: "reviewed", verdict: "CLEAN" },
    });
    expect(finished.attempts).toEqual([
      { durationMs: expect.any(Number), outcome: { status: "reviewed", verdict: "CLEAN" } },
    ]);

    // Check directory 0700 and file 0600 permissions.
    expect(statSync(setup.ledgerDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(setup.ledgerDir, "v1")).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(setup.ledgerDir, "machine-id")).mode & 0o777).toBe(0o600);
    for (const file of files) {
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    // Second run reuses the same machineId and records default effortSource.
    const second = spawnSync(
      process.execPath,
      [cli, "review", "agy", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(second.status).toBe(0);
    const allStarted = readLedgerEvents(setup.ledgerDir).events.filter(
      (e): e is ReviewStartedEvent => e.event === "started",
    );
    expect(allStarted).toHaveLength(2);
    expect(allStarted[0]!.machineId).toBe(allStarted[1]!.machineId);
    expect(allStarted.map((e) => e.effortSource).sort()).toEqual(["cli", "default"]);

    // A relative AGENT_TOOL_REVIEWS_DIR resolves against the invoking subdirectory, not the repo root.
    const nested = path.join(setup.repo, "nested");
    mkdirSync(nested);
    const relativeRun = spawnSync(
      process.execPath,
      [cli, "review", "agy", "--base", "main"],
      {
        cwd: nested,
        env: { ...setup.env, AGENT_TOOL_REVIEWS_DIR: "rel-ledger" },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(relativeRun.status).toBe(0);
    expect(readLedgerEvents(path.join(nested, "rel-ledger")).events).toHaveLength(2);
  }, 30_000);

  test("records retry-then-success, degenerate-output, missing CLI, nonzero classified exits, and timeout", () => {
    const setup = createFixture();
    const marker = path.join(setup.root, "flaked");

    // 1. Retry then success (verifying actualModel, summed usage, and summed costUsd across attempts).
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nif [ -f ${JSON.stringify(marker)} ]; then\n  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Good\\nVERDICT: MINOR\\n","total_cost_usd":0.02,"usage":{"input_tokens":100,"output_tokens":40},"modelUsage":{"claude-opus-5-5":{"inputTokens":100,"outputTokens":40,"costUSD":0.02}}}'\nelse\n  touch ${JSON.stringify(marker)}\n  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"I will review this diff.\\n","total_cost_usd":0.01,"usage":{"input_tokens":50,"output_tokens":10},"modelUsage":{"claude-opus-5-5":{"inputTokens":50,"outputTokens":10,"costUSD":0.01}}}'\nfi\n`,
      { mode: 0o755 },
    );
    const retried = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    expect(retried.status).toBe(0);
    let finished = readLedgerEvents(setup.ledgerDir).events.filter(
      (e): e is ReviewFinishedEvent => e.event === "finished",
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]!.outcome).toEqual({ status: "reviewed", verdict: "MINOR" });
    expect(finished[0]!.actualModel).toBe("claude-opus-5-5");
    expect(finished[0]!.usage).toEqual({ inputTokens: 150, outputTokens: 50 });
    expect(finished[0]!.costUsd).toBeCloseTo(0.03, 6);
    expect(finished[0]!.attempts).toEqual([
      { durationMs: expect.any(Number), outcome: { status: "failed", reason: "degenerate-output" } },
      { durationMs: expect.any(Number), outcome: { status: "reviewed", verdict: "MINOR" } },
    ]);
    // Local repo without origin records repo: null (never a filesystem path).
    const started = readLedgerEvents(setup.ledgerDir).events.find(
      (e): e is ReviewStartedEvent => e.event === "started",
    )!;
    expect(started.repo).toBeNull();

    // 2. Missing CLI (codex not installed in setup.bin) records reviewer-unavailable with 0 attempts.
    const missing = spawnSync(process.execPath, [cli, "review", "codex", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    expect(missing.status).toBe(1);
    const missingFinished = readLedgerEvents(setup.ledgerDir).events.find(
      (e): e is ReviewFinishedEvent =>
        e.event === "finished" && e.outcome.status === "failed" && e.outcome.reason === "reviewer-unavailable",
    )!;
    expect(missingFinished.attempts).toEqual([]);

    // 3. Nonzero exit classified as quota (exit code 2 preserved) and unknown reviewer-exit (exit code 7 preserved).
    writeFileSync(
      path.join(setup.bin, "claude"),
      "#!/bin/sh\ncat > /dev/null\necho 'Credit balance is too low' >&2\nexit 2\n",
      { mode: 0o755 },
    );
    const quota = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    expect(quota.status).toBe(2);

    writeFileSync(
      path.join(setup.bin, "claude"),
      "#!/bin/sh\ncat > /dev/null\necho 'mysterious crash' >&2\nexit 7\n",
      { mode: 0o755 },
    );
    const unknown = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    expect(unknown.status).toBe(7);

    // 4. Degenerate output exhausted.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"No verdict here\\n"}'\nexit 0\n`,
      { mode: 0o755 },
    );
    const degenerate = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    expect(degenerate.status).toBe(1);

    // 5. Timeout (apply short timeoutMs only for this scenario so loaded CI hosts never flake above).
    const timeoutConfig = path.join(setup.root, "timeout-config.json");
    writeFileSync(timeoutConfig, JSON.stringify({ schemaVersion: 1, review: { timeoutMs: 1000 } }));
    writeFileSync(
      path.join(setup.bin, "claude"),
      "#!/bin/sh\ncat > /dev/null\nexec sleep 30\n",
      { mode: 0o755 },
    );
    const timedOut = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo,
      env: { ...setup.env, AGENT_TOOL_CONFIG: timeoutConfig },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(timedOut.status).toBe(1);

    finished = readLedgerEvents(setup.ledgerDir).events.filter(
      (e): e is ReviewFinishedEvent => e.event === "finished",
    );
    const reasons = finished.map((e) =>
      e.outcome.status === "failed" ? e.outcome.reason : `reviewed:${e.outcome.verdict}`,
    );
    expect(reasons.sort()).toEqual([
      "degenerate-output",
      "quota",
      "reviewed:MINOR",
      "reviewer-exit",
      "reviewer-unavailable",
      "timeout",
    ]);
  }, 60_000);

  test("records head-moved while preserving the reviewer attempt outcome", () => {
    const setup = createFixture();
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\ngit -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false -C ${JSON.stringify(setup.repo)} commit --allow-empty -qm 'chore: move head'\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"All good\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const result = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("HEAD changed during review");

    const events = readLedgerEvents(setup.ledgerDir).events;
    const finished = events.find((e): e is ReviewFinishedEvent => e.event === "finished")!;
    expect(finished.outcome).toEqual({ status: "failed", reason: "head-moved" });
    expect(finished.attempts).toEqual([
      { durationMs: expect.any(Number), outcome: { status: "reviewed", verdict: "CLEAN" } },
    ]);
  }, 30_000);

  test("writes finished(interrupted) before re-raising SIGTERM, and leaves started-only on SIGKILL", async () => {
    const setup = createFixture();
    const pidFile = path.join(setup.root, "reviewer.pid");
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 60\n`,
      { mode: 0o755 },
    );

    const runAndKill = async (signal: "SIGTERM" | "SIGKILL", ledgerDir: string) => {
      rmSync(pidFile, { force: true });
      const child = spawn(process.execPath, [cli, "review", "claude", "--base", "main"], {
        cwd: setup.repo,
        env: { ...setup.env, AGENT_TOOL_REVIEWS_DIR: ledgerDir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.once("close", (code, sig) => resolve({ code, signal: sig })),
      );
      const deadline = Date.now() + 15_000;
      while (!(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()) && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      const reviewerPid = Number(readFileSync(pidFile, "utf8").trim());
      try {
        child.kill(signal);
        return await closed;
      } finally {
        if (alive(reviewerPid)) process.kill(reviewerPid, "SIGKILL");
      }
    };

    const termLedger = path.join(setup.root, "ledger-term");
    const termClosed = await runAndKill("SIGTERM", termLedger);
    expect(termClosed.signal).toBe("SIGTERM");
    const termEvents = readLedgerEvents(termLedger).events;
    const termStarted = termEvents.find((e): e is ReviewStartedEvent => e.event === "started")!;
    const termFinished = termEvents.find((e): e is ReviewFinishedEvent => e.event === "finished")!;
    expect(termStarted).toBeDefined();
    expect(termFinished).toBeDefined();
    expect(termFinished.id).toBe(termStarted.id);
    expect(termFinished.outcome).toEqual({ status: "failed", reason: "interrupted" });

    const killLedger = path.join(setup.root, "ledger-kill");
    const killClosed = await runAndKill("SIGKILL", killLedger);
    expect(killClosed.signal).toBe("SIGKILL");
    const killEvents = readLedgerEvents(killLedger).events;
    expect(killEvents.filter((e) => e.event === "started")).toHaveLength(1);
    expect(killEvents.filter((e) => e.event === "finished")).toHaveLength(0);

    // A reviewer that traps SIGTERM and exits 0 without a verdict must not retry and records interrupted.
    const countFile = path.join(setup.root, "trapped-count");
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ntrap 'printf "partial output\\n"; exit 0' TERM\ncat > /dev/null\necho x >> ${JSON.stringify(countFile)}\necho $$ > ${JSON.stringify(pidFile)}\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    );
    const trappedLedger = path.join(setup.root, "ledger-trapped");
    const trappedClosed = await runAndKill("SIGTERM", trappedLedger);
    expect(trappedClosed.signal).toBe("SIGTERM");
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);
    const trappedFinished = readLedgerEvents(trappedLedger).events.find(
      (e): e is ReviewFinishedEvent => e.event === "finished",
    )!;
    expect(trappedFinished.outcome).toEqual({ status: "failed", reason: "interrupted" });
    expect(trappedFinished.attempts).toHaveLength(1);

    // Pre-spawn interrupt (signal already pending before spawning reviewer) records 0 attempts.
    const preSpawnModule = path.join(import.meta.dir, "reviewerProcess.ts");
    const claudeModule = path.join(import.meta.dir, "solicitClaudeCodeReview.ts");
    const preSpawnOut = path.join(setup.root, "pre-spawn-result.json");
    const preSpawnScript = [
      `import { writeFileSync } from "node:fs";`,
      `import { withReviewInterrupts } from ${JSON.stringify(preSpawnModule)};`,
      `import { spawnClaudeReview } from ${JSON.stringify(claudeModule)};`,
      `await withReviewInterrupts(async () => {`,
      `  process.kill(process.pid, "SIGTERM");`,
      `  const until = Date.now() + 50; while (Date.now() < until) {}`,
      `  const attempts: unknown[] = [];`,
      `  let outcome: unknown = null;`,
      `  await spawnClaudeReview("prompt", "xhigh", ${JSON.stringify(setup.repo)}, { PATH: ${JSON.stringify(`${setup.bin}:/usr/bin:/bin`)} }, {`,
      `    onAttempt: (a) => attempts.push(a),`,
      `    onOutcome: (o) => { outcome = o; },`,
      `  });`,
      `  writeFileSync(${JSON.stringify(preSpawnOut)}, JSON.stringify({ attempts, outcome }));`,
      `});`,
    ].join("\n");
    const preSpawn = spawnSync(process.execPath, ["-e", preSpawnScript], { encoding: "utf8", timeout: 15_000 });
    expect(preSpawn.signal).toBe("SIGTERM");
    expect(JSON.parse(readFileSync(preSpawnOut, "utf8"))).toEqual({
      attempts: [],
      outcome: { status: "failed", reason: "interrupted" },
    });
  }, 45_000);

  test("unwritable ledger prints one stderr warning and leaves stdout and exit code identical", () => {
    const setup = createFixture();
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Detailed review.\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const blockedPath = path.join(setup.root, "not-a-dir");
    writeFileSync(blockedPath, "blocker\n");

    const okRun = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000,
    });
    const blockedRun = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
      cwd: setup.repo,
      env: { ...setup.env, AGENT_TOOL_REVIEWS_DIR: blockedPath },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(blockedRun.status).toBe(okRun.status);
    expect(blockedRun.stdout).toBe(okRun.stdout);
    const warnings = blockedRun.stderr
      .split("\n")
      .filter((line) => line.startsWith("agent-tool review ledger warning:"));
    expect(warnings).toHaveLength(1);

    if (process.getuid?.() !== 0) {
      const readOnlyDir = path.join(setup.root, "readonly-ledger");
      mkdirSync(readOnlyDir, { mode: 0o500 });
      chmodSync(readOnlyDir, 0o500);
      const roRun = spawnSync(process.execPath, [cli, "review", "claude", "--base", "main"], {
        cwd: setup.repo,
        env: { ...setup.env, AGENT_TOOL_REVIEWS_DIR: readOnlyDir },
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(roRun.status).toBe(okRun.status);
      expect(roRun.stdout).toBe(okRun.stdout);
      const roWarnings = roRun.stderr
        .split("\n")
        .filter((line) => line.startsWith("agent-tool review ledger warning:"));
      expect(roWarnings).toHaveLength(1);
    }
  }, 30_000);

  test("records carried event on review carry ok: true and writes nothing on ok: false", () => {
    const setup = createFixture({ remoteUrl: "git@github.com:a2f0/example.git" });
    // Reviewing HEAD against itself carries trivially (ok: true).
    const ok = spawnSync(
      process.execPath,
      [cli, "review", "carry", setup.headCommit, setup.headCommit, "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).ok).toBe(true);

    const carried = readLedgerEvents(setup.ledgerDir).events.filter(
      (e): e is ReviewCarriedEvent => e.event === "carried",
    );
    expect(carried).toHaveLength(1);
    expect(carried[0]).toMatchObject({
      schemaVersion: 1,
      event: "carried",
      source: "live",
      repo: "a2f0/example",
      branch: "feat/ledger",
      reviewedHead: setup.headCommit,
      head: setup.headCommit,
      baseCommit: setup.baseCommit,
    });

    // A non-version content commit fails review carry (ok: false) and records no second carried event.
    writeFileSync(path.join(setup.repo, "file.txt"), "extra\n");
    setup.git("add", "file.txt");
    setup.git("commit", "-q", "-m", "feat: extra");
    const newHead = setup.git("rev-parse", "HEAD");
    const failed = spawnSync(
      process.execPath,
      [cli, "review", "carry", setup.headCommit, newHead, "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stdout).ok).toBe(false);
    expect(readLedgerEvents(setup.ledgerDir).events.filter((e) => e.event === "carried")).toHaveLength(1);
  }, 30_000);

  test("routes legacy solicitClaudeCodeReview action through review() with ledger and receipt", () => {
    const setup = createFixture({ remoteUrl: "git@github.com:a2f0/legacy-repo.git" });
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Legacy routed review\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    // Stub gh for resolveReviewContext (no open PR -> uses default branch main).
    writeFileSync(
      path.join(setup.bin, "gh"),
      [
        "#!/bin/sh",
        'case "$1 $2" in',
        '  "repo view") printf \'{"nameWithOwner":"a2f0/legacy-repo","defaultBranchRef":{"name":"main"}}\\n\' ;;',
        '  "pr view") printf \'no pull requests found for branch "feat/ledger"\\n\' >&2; exit 1 ;;',
        '  "pr list") printf \'[]\\n\' ;;',
        '  *) exit 1 ;;',
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    const result = spawnSync(process.execPath, [cli, "solicitClaudeCodeReview", "high"], {
      cwd: setup.repo,
      env: {
        ...setup.env,
        AGENT_TOOL_REVIEW_BASE_OID: setup.baseCommit,
        AGENT_TOOL_REVIEW_BASE_REF: "main",
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("Legacy routed review\nVERDICT: CLEAN\n");
    expect(result.stderr).toContain('"event":"review-receipt"');

    const events = readLedgerEvents(setup.ledgerDir).events;
    const started = events.find((e): e is ReviewStartedEvent => e.event === "started")!;
    const finished = events.find((e): e is ReviewFinishedEvent => e.event === "finished")!;
    expect(started).toMatchObject({
      repo: "a2f0/legacy-repo",
      reviewer: "claude",
      effort: "high",
      effortSource: "cli",
    });
    expect(finished.outcome).toEqual({ status: "reviewed", verdict: "CLEAN" });
  }, 30_000);
});
