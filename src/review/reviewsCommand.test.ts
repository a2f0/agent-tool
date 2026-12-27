import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { claudePermissions, codexRules } from "../permissions/catalog";
import { formatDuration } from "./command";
import {
  REVIEW_LEDGER_SCHEMA_VERSION,
  reviewEventPath,
  type ReviewCarriedEvent,
  type ReviewFinishedEvent,
  type ReviewLedgerEvent,
  type ReviewStartedEvent,
} from "./ledger";
import {
  ABANDONED_GRACE_MS,
  parseReviewEvent,
  readReviewLedger,
  walkReviewLedgerFiles,
} from "./readLedger";
import { computeReviewStats, orderedReviewedHeads } from "./stats";

const CLI = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "reviews-cmd-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function writeEvent(ledgerDir: string, event: ReviewLedgerEvent): string {
  const file = reviewEventPath(ledgerDir, event.at, event.id, event.event);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(event, null, 2)}\n`);
  return file;
}

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const BASE_OID = "0".repeat(40);

function makeStarted(overrides: Partial<ReviewStartedEvent> = {}): ReviewStartedEvent {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "started",
    id: "run-1",
    at: "2026-12-18T10:00:00.000Z",
    source: "live",
    repo: "owner/repo",
    branch: "feat/demo",
    prNumber: 42,
    reviewer: "claude",
    requestedModel: null,
    effort: "xhigh",
    effortSource: "default",
    baseCommit: BASE_OID,
    headCommit: HEAD_A,
    diffBytes: 1200,
    changedFiles: 3,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "agy",
    agentToolVersion: "0.1.102",
    machineId: "00000000-0000-4000-8000-000000000001",
    ...overrides,
  };
}

function makeFinished(overrides: Partial<ReviewFinishedEvent> = {}): ReviewFinishedEvent {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "finished",
    id: "run-1",
    at: "2026-12-18T10:01:00.000Z",
    source: "live",
    durationMs: 60_000,
    attempts: [{ durationMs: 60_000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
    actualModel: "claude-opus-5-5",
    outcome: { status: "reviewed", verdict: "CLEAN" },
    usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500 },
    costUsd: 0.1234,
    ...overrides,
  };
}

function makeCarried(overrides: Partial<ReviewCarriedEvent> = {}): ReviewCarriedEvent {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "carried",
    id: "carry-1",
    at: "2026-12-18T10:05:00.000Z",
    source: "live",
    repo: "owner/repo",
    branch: "feat/demo",
    reviewedHead: HEAD_A,
    head: HEAD_B,
    baseCommit: BASE_OID,
    ...overrides,
  };
}

test("readReviewLedger returns empty snapshot when ledger directory does not exist", () => {
  const dir = path.join(makeTempDir(), "nonexistent");
  expect(readReviewLedger(dir)).toEqual({ dir, reviews: [], carried: [], skipped: [] });
});

test("readReviewLedger pairs events, derives abandoned vs in-progress, accepts backfill, and skips malformed files", () => {
  const dir = makeTempDir();
  const baseMs = Date.parse("2026-12-18T12:00:00.000Z");

  // 1. Live reviewed run
  writeEvent(dir, makeStarted({ id: "live-1", at: "2026-12-18T10:00:00.000Z" }));
  writeEvent(dir, makeFinished({ id: "live-1", at: "2026-12-18T10:01:00.000Z" }));

  // 2. Backfill run with nullable fields
  writeEvent(
    dir,
    makeStarted({
      id: "bf-1",
      at: "2026-12-17T08:00:00.000Z",
      source: "backfill",
      effortSource: null,
      diffBytes: null,
      changedFiles: null,
      timeoutMs: null,
      maxAttempts: null,
      requestedBy: null,
      agentToolVersion: null,
      machineId: null,
    }),
  );
  writeEvent(
    dir,
    makeFinished({
      id: "bf-1",
      at: "2026-12-17T08:02:00.000Z",
      source: "backfill",
      actualModel: null,
      durationMs: 120_000,
      usage: undefined,
      costUsd: undefined,
    }),
  );

  // 3. Unpaired in-progress (within timeoutMs * maxAttempts + ABANDONED_GRACE_MS = 1_260_000ms)
  writeEvent(
    dir,
    makeStarted({
      id: "prog-1",
      at: new Date(baseMs - 600_000).toISOString(),
      timeoutMs: 600_000,
      maxAttempts: 2,
    }),
  );

  // 4. Unpaired abandoned (past timeoutMs * maxAttempts + ABANDONED_GRACE_MS)
  writeEvent(
    dir,
    makeStarted({
      id: "aband-1",
      at: new Date(baseMs - (600_000 * 2 + ABANDONED_GRACE_MS + 1000)).toISOString(),
      timeoutMs: 600_000,
      maxAttempts: 2,
    }),
  );

  // 5. Carried event + duplicate carried event in a second file
  writeEvent(dir, makeCarried({ id: "carry-1", at: "2026-12-18T10:05:00.000Z" }));

  // 6. Malformed JSON, bad repo path, orphan finished, duplicate started/carried, oversize, and symlink
  const dayDir = path.join(dir, "v1", "2026-12-18");
  writeFileSync(
    path.join(dayDir, "z-dup-carry-1.carried.json"),
    JSON.stringify(makeCarried({ id: "carry-1", at: "2026-12-18T10:06:00.000Z" })),
  );
  writeFileSync(path.join(dayDir, "broken.started.json"), "{not-json");
  writeFileSync(
    path.join(dayDir, "bad-repo.started.json"),
    JSON.stringify({ ...makeStarted({ id: "bad-repo" }), repo: "/Users/me/secret-path" }),
  );
  writeEvent(dir, makeFinished({ id: "orphan-1", at: "2026-12-18T11:00:00.000Z" }));
  writeFileSync(
    path.join(dayDir, "z-dup-live-1.started.json"),
    JSON.stringify(makeStarted({ id: "live-1" })),
  );
  writeFileSync(path.join(dayDir, "oversize.started.json"), " ".repeat(1024 * 1024 + 5));
  const outside = path.join(dir, "outside.json");
  writeFileSync(outside, JSON.stringify(makeStarted({ id: "sym-1" })));
  symlinkSync(outside, path.join(dayDir, "sym-1.started.json"));

  const snapshot = readReviewLedger(dir, baseMs);
  expect(snapshot.reviews.map((r) => [r.id, r.status, r.source])).toEqual([
    ["prog-1", "in-progress", "live"],
    ["aband-1", "abandoned", "live"],
    ["live-1", "reviewed", "live"],
    ["bf-1", "reviewed", "backfill"],
  ]);
  expect(snapshot.carried.map((c) => c.id)).toEqual(["carry-1"]);
  expect(snapshot.skipped.map((s) => path.basename(s.file)).sort()).toEqual([
    "bad-repo.started.json",
    "broken.started.json",
    "orphan-1.finished.json",
    "oversize.started.json",
    "sym-1.started.json",
    "z-dup-carry-1.carried.json",
    "z-dup-live-1.started.json",
  ]);
});

test("parseReviewEvent normalizes OIDs to lowercase and rejects invalid fields", () => {
  const event = parseReviewEvent(
    JSON.stringify(makeStarted({ baseCommit: "A".repeat(40), headCommit: "B".repeat(40) })),
  );
  expect(event.event).toBe("started");
  if (event.event === "started") {
    expect(event.baseCommit).toBe("a".repeat(40));
    expect(event.headCommit).toBe("b".repeat(40));
  }
  expect(() => parseReviewEvent(JSON.stringify({ ...makeStarted(), schemaVersion: 99 }))).toThrow(
    "Unsupported schemaVersion",
  );
  expect(() => parseReviewEvent(JSON.stringify({ ...makeStarted(), repo: "../escape" }))).toThrow(
    "Invalid 'repo'",
  );
});

test("computeReviewStats groups by (reviewer, actualModel, effort), excludes backfill durations by default, and derives deterministic rounds", () => {
  const dir = makeTempDir();
  const baseMs = Date.parse("2026-12-18T12:00:00.000Z");

  // Round 1 on feat/a: claude BLOCKING (MAJOR) + agy MINOR on same HEAD_A -> 1 round, 2 runs
  writeEvent(
    dir,
    makeStarted({
      id: "r1-claude",
      at: "2026-12-18T09:00:00.000Z",
      branch: "feat/a",
      headCommit: HEAD_A,
      reviewer: "claude",
      effort: "xhigh",
    }),
  );
  writeEvent(
    dir,
    makeFinished({
      id: "r1-claude",
      at: "2026-12-18T09:00:30.000Z",
      durationMs: 30_000,
      actualModel: "claude-opus-5-5",
      outcome: { status: "reviewed", verdict: "MAJOR" },
      costUsd: 0.25,
    }),
  );
  writeEvent(
    dir,
    makeStarted({
      id: "r1-agy",
      at: "2026-12-18T09:00:05.000Z",
      branch: "feat/a",
      headCommit: HEAD_A,
      reviewer: "agy",
      effort: "high",
    }),
  );
  writeEvent(
    dir,
    makeFinished({
      id: "r1-agy",
      at: "2026-12-18T09:00:25.000Z",
      durationMs: 20_000,
      actualModel: null,
      outcome: { status: "reviewed", verdict: "MINOR" },
      costUsd: undefined,
    }),
  );

  // Failed run on HEAD_B (timeout) — does NOT add a round
  writeEvent(
    dir,
    makeStarted({
      id: "r2-fail",
      at: "2026-12-18T09:05:00.000Z",
      branch: "feat/a",
      headCommit: HEAD_B,
      reviewer: "claude",
      effort: "xhigh",
    }),
  );
  writeEvent(
    dir,
    makeFinished({
      id: "r2-fail",
      at: "2026-12-18T09:15:00.000Z",
      durationMs: 600_000,
      actualModel: null,
      outcome: { status: "failed", reason: "timeout" },
      costUsd: undefined,
    }),
  );

  // Round 2 on feat/a: claude NONE on HEAD_B
  writeEvent(
    dir,
    makeStarted({
      id: "r2-ok",
      at: "2026-12-18T09:16:00.000Z",
      branch: "feat/a",
      headCommit: HEAD_B,
      reviewer: "claude",
      effort: "xhigh",
    }),
  );
  writeEvent(
    dir,
    makeFinished({
      id: "r2-ok",
      at: "2026-12-18T09:16:50.000Z",
      durationMs: 50_000,
      actualModel: "claude-opus-5-5",
      outcome: { status: "reviewed", verdict: "CLEAN" },
      costUsd: 0.15,
    }),
  );

  // Carried head HEAD_C from HEAD_B — does NOT add a round
  writeEvent(
    dir,
    makeCarried({
      id: "c1",
      at: "2026-12-18T09:20:00.000Z",
      branch: "feat/a",
      reviewedHead: HEAD_B,
      head: HEAD_C,
    }),
  );

  // Backfill run on feat/a with huge duration (excluded from duration percentiles by default)
  writeEvent(
    dir,
    makeStarted({
      id: "bf-claude",
      at: "2026-12-17T08:00:00.000Z",
      source: "backfill",
      branch: "feat/b",
      headCommit: HEAD_C,
      reviewer: "claude",
      effort: "xhigh",
    }),
  );
  writeEvent(
    dir,
    makeFinished({
      id: "bf-claude",
      at: "2026-12-17T08:10:00.000Z",
      source: "backfill",
      durationMs: 900_000,
      actualModel: "claude-opus-5-5",
      outcome: { status: "reviewed", verdict: "BLOCKER" },
      costUsd: undefined,
    }),
  );

  const snapshot = readReviewLedger(dir, baseMs);
  expect(
    orderedReviewedHeads(snapshot.reviews.filter((r) => r.branch === "feat/a")),
  ).toEqual([HEAD_A, HEAD_B]);

  const stats = computeReviewStats(snapshot.reviews, snapshot.carried);
  expect(stats.includeBackfillDurations).toBe(false);
  expect(stats.totals).toEqual({
    runs: 5,
    liveRuns: 4,
    backfillRuns: 1,
    reviewed: 4,
    failed: 1,
    abandoned: 0,
    inProgress: 0,
    blocking: 2,
    blockingRate: 0.5,
    carried: 1,
    totalCostUsd: 0.4,
  });
  expect(stats.failuresByReason).toEqual({ timeout: 1 });

  const claudeVerified = stats.groups.find(
    (g) => g.reviewer === "claude" && g.model === "claude-opus-5-5",
  );
  expect(claudeVerified).toMatchObject({
    runs: 3,
    liveRuns: 2,
    backfillRuns: 1,
    reviewed: 3,
    blocking: 2,
    durationCount: 2,
    p50DurationMs: 30_000,
    p90DurationMs: 50_000,
    maxDurationMs: 50_000,
    totalCostUsd: 0.4,
  });

  // Failed claude run had actualModel: null, kept separate from verified model group
  const claudeUnknown = stats.groups.find(
    (g) => g.reviewer === "claude" && g.model === null,
  );
  expect(claudeUnknown).toMatchObject({
    runs: 1,
    reviewed: 0,
    failed: 1,
    failuresByReason: { timeout: 1 },
  });

  // Including backfill durations adds the 900_000ms run into percentiles
  const withBackfill = computeReviewStats(snapshot.reviews, snapshot.carried, {
    includeBackfillDurations: true,
  });
  const claudeVerifiedWithBf = withBackfill.groups.find(
    (g) => g.reviewer === "claude" && g.model === "claude-opus-5-5",
  );
  expect(claudeVerifiedWithBf).toMatchObject({
    durationCount: 3,
    p50DurationMs: 50_000,
    p90DurationMs: 900_000,
    maxDurationMs: 900_000,
  });

  const featA = stats.rounds.byBranch.find((b) => b.branch === "feat/a");
  expect(featA).toMatchObject({
    rounds: 2,
    runs: 4,
    reviewedRuns: 3,
    failedRuns: 1,
    carriedCount: 1,
    finalHead: HEAD_B,
    finalVerdict: "CLEAN",
    totalDurationMs: 700_000,
  });
  const featB = stats.rounds.byBranch.find((b) => b.branch === "feat/b");
  expect(featB?.totalDurationMs).toBe(0);
  const featBWithBf = withBackfill.rounds.byBranch.find((b) => b.branch === "feat/b");
  expect(featBWithBf?.totalDurationMs).toBe(900_000);
});

test("formatDuration handles minute rollover boundaries cleanly", () => {
  expect(formatDuration(null)).toBe("n/a");
  expect(formatDuration(999)).toBe("999ms");
  expect(formatDuration(1000)).toBe("1.0s");
  expect(formatDuration(59_949)).toBe("59.9s");
  expect(formatDuration(59_960)).toBe("1m00s");
  expect(formatDuration(119_700)).toBe("2m00s");
});

test("CLI reviews list and stats work outside a Git repository with filters, JSON, text, and ANSI stripping", () => {
  const nonGitCwd = makeTempDir("non-git-cwd-");
  const ledgerDir = makeTempDir("reviews-cli-ledger-");

  writeEvent(
    ledgerDir,
    makeStarted({
      id: "cli-1",
      at: "2026-12-18T10:00:00-05:00",
      repo: "owner/alpha",
      branch: "feat/safe\x1b[31mred\x1b[0m",
      headCommit: HEAD_A,
    }),
  );
  writeEvent(
    ledgerDir,
    makeFinished({
      id: "cli-1",
      at: "2026-12-18T10:01:00-05:00",
      durationMs: 60_000,
      actualModel: "claude-opus-5-5",
      outcome: { status: "reviewed", verdict: "CLEAN" },
    }),
  );
  writeEvent(
    ledgerDir,
    makeStarted({
      id: "cli-2",
      at: "2026-12-17T10:00:00.000Z",
      repo: "owner/beta",
      branch: "fix/other",
      headCommit: HEAD_B,
    }),
  );
  writeEvent(
    ledgerDir,
    makeFinished({
      id: "cli-2",
      at: "2026-12-17T10:00:10.000Z",
      durationMs: 10_000,
      actualModel: "claude-opus-5-5",
      outcome: { status: "reviewed", verdict: "BLOCKER" },
    }),
  );

  const env = { ...process.env, AGENT_TOOL_REVIEWS_DIR: ledgerDir };

  const listJson = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--repo", "OWNER/Alpha", "--branch", "feat/safe\x1b[31mred\x1b[0m", "--head", HEAD_A.toUpperCase(), "--json"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(listJson.status).toBe(0);
  const parsedList = JSON.parse(listJson.stdout);
  expect(parsedList.reviews).toHaveLength(1);
  expect(parsedList.reviews[0].id).toBe("cli-1");

  const emptyFilterText = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--branch", "does-not-exist"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(emptyFilterText.status).toBe(0);
  expect(emptyFilterText.stdout).toContain("No matching reviews in ");

  const listText = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--since", "2026-12-18T00:00:00Z"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(listText.status).toBe(0);
  // Converted -05:00 to UTC (15:00:00Z) and stripped ANSI escapes from branch name
  expect(listText.stdout).toContain("2026-12-18T15:00:00Z");
  expect(listText.stdout).toContain("feat/safered");
  expect(listText.stdout).not.toContain("\x1b[");
  expect(listText.stdout).not.toContain("owner/beta");

  const statsJson = spawnSync(
    process.execPath,
    [CLI, "reviews", "stats", "--include-backfill", "--json"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(statsJson.status).toBe(0);
  const parsedStats = JSON.parse(statsJson.stdout);
  expect(parsedStats.includeBackfillDurations).toBe(true);
  expect(parsedStats.totals.runs).toBe(2);
  expect(parsedStats.totals.blocking).toBe(1);

  const statsText = spawnSync(
    process.execPath,
    [CLI, "reviews", "stats"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(statsText.status).toBe(0);
  expect(statsText.stdout).toContain("Totals: 2 runs (2 live, 0 backfill)");
  expect(statsText.stdout).toContain("claude / claude-opus-5-5 / xhigh");

  const badRepo = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--repo", "/bad/path"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(badRepo.status).not.toBe(0);
  expect(badRepo.stderr).toContain("Invalid --repo");

  const badSince = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--since", "not-a-date"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(badSince.status).not.toBe(0);
  expect(badSince.stderr).toContain("Invalid --since");
});

test("walkReviewLedgerFiles, readReviewLedger, and CLI --since prune older date directories accurately", () => {
  const nonGitCwd = makeTempDir("non-git-since-");
  const ledgerDir = makeTempDir("reviews-since-ledger-");
  const emptyLedgerDir = makeTempDir("reviews-empty-ledger-");
  const baseMs = Date.parse("2026-12-18T12:00:00.000Z");

  // Old date directory with both a valid review and a broken file that must not be parsed when pruned.
  writeEvent(ledgerDir, makeStarted({ id: "old-1", at: "2026-12-10T10:00:00.000Z" }));
  writeEvent(ledgerDir, makeFinished({ id: "old-1", at: "2026-12-10T10:01:00.000Z" }));
  writeFileSync(path.join(ledgerDir, "v1", "2026-12-10", "broken.started.json"), "{not-json");

  // Cross-midnight review: started before --since date, finished on --since date.
  writeEvent(ledgerDir, makeStarted({ id: "mid-1", at: "2026-12-17T23:59:00.000Z" }));
  writeEvent(
    ledgerDir,
    makeFinished({ id: "mid-1", at: "2026-12-18T00:01:00.000Z", durationMs: 120_000 }),
  );

  // Genuine orphan finished event on 2026-12-18 (still reported in skipped), plus one with a huge durationMs
  // that would overflow JS Date range if not guarded.
  writeEvent(ledgerDir, makeFinished({ id: "true-orphan", at: "2026-12-18T09:00:00.000Z" }));
  writeEvent(
    ledgerDir,
    makeFinished({
      id: "huge-dur-orphan",
      at: "2026-12-18T09:05:00.000Z",
      durationMs: Number.MAX_SAFE_INTEGER,
    }),
  );

  // Negative-offset event filed under 2026-12-17 whose UTC instant is 2026-12-18T04:30:00Z.
  writeEvent(ledgerDir, makeStarted({ id: "neg-offset", at: "2026-12-17T23:30:00-05:00" }));
  writeEvent(ledgerDir, makeFinished({ id: "neg-offset", at: "2026-12-17T23:31:00-05:00" }));

  // Current review and carried event on 2026-12-18.
  writeEvent(ledgerDir, makeStarted({ id: "cur-1", at: "2026-12-18T10:00:00.000Z" }));
  writeEvent(ledgerDir, makeFinished({ id: "cur-1", at: "2026-12-18T10:01:00.000Z" }));
  writeEvent(ledgerDir, makeCarried({ id: "carry-1", at: "2026-12-18T10:05:00.000Z" }));

  expect(() =>
    walkReviewLedgerFiles(ledgerDir, { sinceDate: "2026-12-18T00:00:00Z" }),
  ).toThrow("Invalid sinceDate");

  const walked = walkReviewLedgerFiles(ledgerDir, { sinceDate: "2026-12-18" });
  expect(walked.prunedDateDirs).toEqual(["2026-12-10", "2026-12-17"]);
  expect(walked.skipped).toEqual([]);
  expect(walked.entries.every((entry) => entry.dateName >= "2026-12-18")).toBe(true);

  const expectedOrphans = [
    {
      file: path.join("v1", "2026-12-18", "huge-dur-orphan.finished.json"),
      reason: "Orphan finished event without started event 'huge-dur-orphan'.",
    },
    {
      file: path.join("v1", "2026-12-18", "true-orphan.finished.json"),
      reason: "Orphan finished event without started event 'true-orphan'.",
    },
  ];
  const pruned = readReviewLedger(ledgerDir, baseMs, { sinceDate: "2026-12-18" });
  expect(pruned.reviews.map((r) => r.id)).toEqual(["cur-1"]);
  expect(pruned.carried.map((c) => c.id)).toEqual(["carry-1"]);
  // Pruned read skips 2026-12-10/broken.started.json and does not misclassify mid-1.finished.json as an orphan.
  expect(pruned.skipped).toEqual(expectedOrphans);

  const full = readReviewLedger(ledgerDir, baseMs);
  expect(full.reviews.map((r) => r.id)).toEqual(["cur-1", "neg-offset", "mid-1", "old-1"]);
  expect(full.skipped.map((s) => path.basename(s.file)).sort()).toEqual([
    "broken.started.json",
    "huge-dur-orphan.finished.json",
    "true-orphan.finished.json",
  ]);

  // CLI --since keeps one calendar day of margin so negative-offset events filed under
  // the prior local date (2026-12-17) are never dropped while older dates (2026-12-10) stay pruned.
  const env = { ...process.env, AGENT_TOOL_REVIEWS_DIR: ledgerDir };
  const listJson = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--since", "2026-12-18T00:00:00Z", "--json"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(listJson.status).toBe(0);
  const parsedList = JSON.parse(listJson.stdout);
  expect(parsedList.reviews.map((r: { id: string }) => r.id)).toEqual(["cur-1", "neg-offset"]);
  expect(parsedList.carried.map((c: { id: string }) => c.id)).toEqual(["carry-1"]);
  expect(parsedList.skipped).toEqual(expectedOrphans);

  const statsJson = spawnSync(
    process.execPath,
    [CLI, "reviews", "stats", "--since", "2026-12-18T00:00:00Z", "--json"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(statsJson.status).toBe(0);
  const parsedStats = JSON.parse(statsJson.stdout);
  expect(parsedStats.totals.runs).toBe(2);
  expect(parsedStats.totals.carried).toBe(1);
  expect(parsedStats.skipped).toEqual(parsedList.skipped);

  // When --since prunes all earlier events, text output still distinguishes "No matching reviews" from an empty ledger.
  const futureList = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--since", "2026-12-25T00:00:00Z"],
    { cwd: nonGitCwd, env, encoding: "utf8" },
  );
  expect(futureList.status).toBe(0);
  expect(futureList.stdout).toContain("No matching reviews in ");

  const emptyList = spawnSync(
    process.execPath,
    [CLI, "reviews", "list", "--since", "2026-12-25T00:00:00Z"],
    { cwd: nonGitCwd, env: { ...process.env, AGENT_TOOL_REVIEWS_DIR: emptyLedgerDir }, encoding: "utf8" },
  );
  expect(emptyList.status).toBe(0);
  expect(emptyList.stdout).toContain("No reviews recorded in ");
});

test("reviews list and reviews stats are classified as read-only allow commands", () => {
  const claude = claudePermissions();
  expect(claude.allow).toContain("Bash(agent-tool reviews list *)");
  expect(claude.allow).toContain("Bash(agent-tool reviews stats *)");
  const codex = codexRules();
  expect(codex).toContain('"reviews", ["list", "stats"]');
});
