import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { claudePermissions, codexRules } from "../permissions/catalog";
import {
  REVIEW_LEDGER_SCHEMA_VERSION,
  reviewEventPath,
  type ReviewCarriedEvent,
  type ReviewFinishedEvent,
  type ReviewLedgerEvent,
  type ReviewStartedEvent,
} from "./ledger";
import {
  buildPrReviewSummaryPayload,
  collectBranchReviewSummary,
  formatPrReviewSummaryBlock,
  mergePrReviewSummaries,
  parsePrReviewSummary,
  serializeCommentJson,
  upsertPrReviewSummary,
  type PrReviewSummaryRun,
} from "./prSummary";
import { mostSevereVerdict } from "./stats";

const CLI = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "pr-summary-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function writeEvent(ledgerDir: string, event: ReviewLedgerEvent): void {
  const file = reviewEventPath(ledgerDir, event.at, event.id, event.event);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(event, null, 2)}\n`);
}

const BASE = "0".repeat(40);
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const HEAD_3 = "3".repeat(40);

function makeRun(overrides: Partial<PrReviewSummaryRun> = {}): PrReviewSummaryRun {
  return {
    id: "run-1",
    reviewer: "claude",
    model: "claude-opus-5-5",
    effort: "xhigh",
    headCommit: HEAD_1,
    status: "reviewed",
    verdict: "CLEAN",
    reason: null,
    durationMs: 65_000,
    startedAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

test("serializeCommentJson escapes <, >, and -- and round-trips cleanly through parsePrReviewSummary", () => {
  const payload = buildPrReviewSummaryPayload([
    makeRun({ id: "r--1", model: "model<v1>-->beta" }),
  ]);
  const serialized = serializeCommentJson(payload);
  expect(serialized).not.toContain("<");
  expect(serialized).not.toContain(">");
  expect(serialized).not.toContain("--");

  const block = formatPrReviewSummaryBlock(payload);
  expect(block).toContain("Reviewed by claude (xhigh): 1 round (1 run), final verdict CLEAN on 1111111, 1m05s total.");
  const parsed = parsePrReviewSummary(`Intro.\n\n${block}\n\nFooter.\n`);
  expect(parsed.status).toBe("valid");
  if (parsed.status === "valid") {
    expect(parsed.payload).toEqual(payload);
    expect(parsed.summaryLine).toContain("Reviewed by claude (xhigh)");
  }
});

test("mostSevereVerdict and payload finalVerdict pick the most severe verdict on multi-reviewer heads", () => {
  expect(mostSevereVerdict(["CLEAN", "MAJOR", "MINOR"])).toBe("MAJOR");
  expect(mostSevereVerdict(["SUGGESTION", "BLOCKER", "CLEAN"])).toBe("BLOCKER");
  expect(mostSevereVerdict([])).toBeNull();

  const payload = buildPrReviewSummaryPayload([
    makeRun({ id: "r1", reviewer: "claude", headCommit: HEAD_1, verdict: "BLOCKER", startedAt: "2026-12-18T10:00:00.000Z" }),
    makeRun({ id: "r2", reviewer: "agy", effort: "high", headCommit: HEAD_1, verdict: "CLEAN", startedAt: "2026-12-18T10:01:00.000Z" }),
  ]);
  expect(payload.rounds).toBe(1);
  expect(payload.runs).toBe(2);
  expect(payload.finalVerdict).toBe("BLOCKER");
});

test("upsertPrReviewSummary preserves surrounding bytes verbatim and never shrinks an existing multi-machine block", () => {
  const machineA = buildPrReviewSummaryPayload([
    makeRun({ id: "mA-1", reviewer: "agy", effort: "high", headCommit: HEAD_1, verdict: "MAJOR", durationMs: 120_000, startedAt: "2026-12-18T10:00:00.000Z" }),
  ]);
  const machineB = buildPrReviewSummaryPayload(
    [
      makeRun({ id: "mB-2", reviewer: "claude", effort: "xhigh", headCommit: HEAD_2, verdict: "CLEAN", durationMs: 60_000, startedAt: "2026-12-18T10:10:00.000Z" }),
    ],
    [HEAD_3],
  );

  const prefix = "Part of a2f0/agent-tool#108.\r\n\r\n## Notes\r\nExact prose!\r\n\r\n";
  const suffix = "\r\n\r\nFooter stays identical.";
  const initialBody = `${prefix}${formatPrReviewSummaryBlock(machineA, "\r\n")}${suffix}`;

  const updated = upsertPrReviewSummary(initialBody, machineB);
  expect(updated.status).toBe("updated");
  expect(updated.changed).toBe(true);
  if (updated.status === "updated") {
    expect(updated.payload.rounds).toBe(2);
    expect(updated.payload.runs).toBe(2);
    expect(updated.payload.carried).toBe(1);
    expect(updated.payload.finalHead).toBe(HEAD_2);
    expect(updated.payload.finalVerdict).toBe("CLEAN");
    expect(updated.body.startsWith(prefix)).toBe(true);
    expect(updated.body.endsWith(suffix)).toBe(true);
  }

  // Upserting with null or partial subset never shrinks the existing block
  const withNull = upsertPrReviewSummary(updated.body, null);
  expect(withNull.changed).toBe(false);
  expect(withNull.body).toBe(updated.body);

  // Merge prefers reviewed over in-progress for the same ID
  const merged = mergePrReviewSummaries(
    buildPrReviewSummaryPayload([makeRun({ id: "same", status: "in-progress", verdict: null, durationMs: null })]),
    buildPrReviewSummaryPayload([makeRun({ id: "same", status: "reviewed", verdict: "MINOR", durationMs: 45_000 })]),
  );
  expect(merged.entries[0]?.status).toBe("reviewed");
  expect(merged.entries[0]?.verdict).toBe("MINOR");

  // Absent incoming adds nothing to a body without a block
  expect(upsertPrReviewSummary("Plain body", null)).toEqual({
    status: "unchanged",
    body: "Plain body",
    changed: false,
    payload: null,
  });

  // Invalid existing block is left untouched with a warning
  const broken = upsertPrReviewSummary(
    "Intro\n<!-- agent-tool:reviews v1 {bad-json} -->\nEnd",
    machineA,
  );
  expect(broken.status).toBe("unchanged");
  expect(broken.body).toBe("Intro\n<!-- agent-tool:reviews v1 {bad-json} -->\nEnd");
  if (broken.status === "unchanged") expect(broken.warning).toContain("Malformed JSON");

  // Tampered visible summary line is rejected by parsePrReviewSummary
  const forgedLine = `Reviewed by claude (xhigh): 1 round (1 run), final verdict CLEAN on 1111111, 1m00s total.\n<!-- agent-tool:reviews v1 ${serializeCommentJson(machineA)} -->`;
  const parsedForged = parsePrReviewSummary(forgedLine);
  expect(parsedForged.status).toBe("invalid");

  // Body near GitHub's 65,536-char limit skips appending with a warning
  const hugeBody = "x".repeat(65_500);
  const capped = upsertPrReviewSummary(hugeBody, machineA);
  expect(capped.status).toBe("unchanged");
  expect(capped.body).toBe(hugeBody);
  if (capped.status === "unchanged") expect(capped.warning).toContain("65536");

  // Inline prose or fenced code blocks mentioning the marker do not interfere with real blocks
  const proseMention = "Docs mention `<!-- agent-tool:reviews v1 {...} -->` inline.\n```text\n<!-- agent-tool:reviews v1 {} -->\n```\n";
  expect(parsePrReviewSummary(proseMention)).toEqual({ status: "absent" });
  const withProse = upsertPrReviewSummary(proseMention, machineA);
  expect(withProse.status).toBe("updated");
});

test("collectBranchReviewSummary isolates by repo and branch commits/mergeBase", () => {
  const ledgerDir = makeTempDir("pr-summary-ledger-");
  const startBase: ReviewStartedEvent = {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "started",
    id: "match-1",
    at: "2026-12-18T10:00:00.000Z",
    source: "live",
    repo: "owner/repo",
    branch: "feat/x",
    prNumber: null,
    reviewer: "claude",
    requestedModel: null,
    effort: "xhigh",
    effortSource: "default",
    baseCommit: BASE,
    headCommit: HEAD_1,
    diffBytes: 100,
    changedFiles: 1,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "agy",
    agentToolVersion: "0.1.103",
    machineId: "00000000-0000-4000-8000-000000000001",
  };
  const finBase: ReviewFinishedEvent = {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "finished",
    id: "match-1",
    at: "2026-12-18T10:01:00.000Z",
    source: "live",
    durationMs: 60_000,
    attempts: [{ durationMs: 60_000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
    actualModel: "claude-opus-5-5",
    outcome: { status: "reviewed", verdict: "CLEAN" },
  };
  const carryEvent: ReviewCarriedEvent = {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "carried",
    id: "carry-1",
    at: "2026-12-18T10:05:00.000Z",
    source: "live",
    repo: "owner/repo",
    branch: "feat/x",
    reviewedHead: HEAD_1,
    head: HEAD_2,
    baseCommit: BASE,
  };
  writeEvent(ledgerDir, startBase);
  writeEvent(ledgerDir, finBase);
  writeEvent(ledgerDir, carryEvent);
  // Different repo with same head commit must be excluded
  writeEvent(ledgerDir, { ...startBase, id: "other-repo", repo: "owner/other" });
  writeEvent(ledgerDir, { ...finBase, id: "other-repo" });
  // Same branch name from an older PR on a different baseCommit must be excluded
  writeEvent(ledgerDir, { ...startBase, id: "stale-pr", baseCommit: "9".repeat(40), headCommit: "8".repeat(40) });
  writeEvent(ledgerDir, { ...finBase, id: "stale-pr" });

  // Stacked parent branch commit reviewed under another branch name must be excluded
  writeEvent(ledgerDir, { ...startBase, id: "parent-branch", branch: "feat/parent" });
  writeEvent(ledgerDir, { ...finBase, id: "parent-branch" });

  const summary = collectBranchReviewSummary({
    repo: "OWNER/Repo",
    branch: "feat/x",
    commits: new Set([HEAD_1, HEAD_2]),
    mergeBase: BASE,
    ledgerDir,
  });
  expect(summary).not.toBeNull();
  expect(summary?.entries.map((e) => e.id)).toEqual(["match-1"]);
  expect(summary?.carriedHeads).toEqual([HEAD_2]);
});

test("CLI pr open appends review summary block and pr reviews check validates it", () => {
  const root = makeTempDir("pr-open-e2e-");
  const repoDir = path.join(root, "repo");
  const remoteDir = path.join(root, "remote.git");
  const binDir = path.join(root, "bin");
  const ledgerDir = path.join(root, "ledger");
  const capturedBodyFile = path.join(root, "captured-body.txt");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const runGit = (cwd: string, args: string[]) => {
    const res = spawnSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
    });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  runGit(root, ["init", "--bare", remoteDir]);
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["remote", "add", "origin", remoteDir]);
  writeFileSync(path.join(repoDir, "agent-tool.json"), JSON.stringify({ schemaVersion: 1 }));
  writeFileSync(path.join(repoDir, "file.txt"), "base\n");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "chore: initial"]);
  runGit(repoDir, ["push", "-u", "origin", "main"]);
  const baseOid = runGit(repoDir, ["rev-parse", "HEAD"]);

  runGit(repoDir, ["checkout", "-b", "feat/demo"]);
  writeFileSync(path.join(repoDir, "file.txt"), "feature\n");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "feat: demo change"]);
  runGit(repoDir, ["push", "-u", "origin", "feat/demo"]);
  const headOid = runGit(repoDir, ["rev-parse", "HEAD"]);

  // Record a live review for this head commit
  writeEvent(ledgerDir, {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "started",
    id: "rev-open-1",
    at: "2026-12-18T11:00:00.000Z",
    source: "live",
    repo: "owner/demo",
    branch: "feat/demo",
    prNumber: null,
    reviewer: "claude",
    requestedModel: null,
    effort: "xhigh",
    effortSource: "default",
    baseCommit: baseOid,
    headCommit: headOid,
    diffBytes: 120,
    changedFiles: 1,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "agy",
    agentToolVersion: "0.1.103",
    machineId: "00000000-0000-4000-8000-000000000001",
  });
  writeEvent(ledgerDir, {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "finished",
    id: "rev-open-1",
    at: "2026-12-18T11:00:45.000Z",
    source: "live",
    durationMs: 45_000,
    attempts: [{ durationMs: 45_000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
    actualModel: "claude-opus-5-5",
    outcome: { status: "reviewed", verdict: "CLEAN" },
  });

  runGit(repoDir, ["config", `url.${remoteDir}.insteadOf`, "https://github.com/owner/demo"]);

  // Stub gh CLI for repo view, config get, pr list, pr create, pr view, pr edit, pr checks, and graphql merge
  const ghStub = path.join(binDir, "gh");
  writeFileSync(
    ghStub,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const reply = (value: unknown) => console.log(JSON.stringify(value));
if (args[0] === "repo" && args[1] === "view") {
  reply({ nameWithOwner: "owner/demo", defaultBranchRef: { name: "main" }, url: "https://github.com/owner/demo", sshUrl: "git@github.com:owner/demo.git" });
} else if (args[0] === "config" && args[1] === "get") {
  console.log("https");
} else if (args[0] === "pr" && args[1] === "list") {
  reply([]);
} else if (args[0] === "pr" && args[1] === "create") {
  writeFileSync(${JSON.stringify(capturedBodyFile)}, readFileSync(0, "utf8"));
  console.log("https://github.com/owner/demo/pull/7");
} else if (args[0] === "pr" && args[1] === "edit") {
  if (process.env.STUB_EDIT_FAIL === "1") { console.error("edit error"); process.exit(1); }
  writeFileSync(${JSON.stringify(capturedBodyFile)}, readFileSync(0, "utf8"));
} else if (args[0] === "pr" && args[1] === "checks") {
  reply([{ name: "verify", workflow: "CI", state: "SUCCESS" }]);
} else if (args[0] === "pr" && args[1] === "view") {
  const fields = args[args.indexOf("--json") + 1] ?? "";
  const body = readFileSync(${JSON.stringify(capturedBodyFile)}, "utf8");
  if (fields === "body") {
    reply({ body });
  } else if (fields.includes("body")) {
    reply({ body, headRefOid: ${JSON.stringify(headOid)}, baseRefName: "main", baseRefOid: ${JSON.stringify(baseOid)} });
  } else if (fields === "headRefOid,statusCheckRollup") {
    reply({ headRefOid: ${JSON.stringify(headOid)}, statusCheckRollup: [{}] });
  } else if (fields.startsWith("number,url,state")) {
    reply({ number: 7, url: "https://github.com/owner/demo/pull/7", state: "OPEN", title: "feat: demo change", headRefName: "feat/demo", headRefOid: ${JSON.stringify(headOid)}, baseRefName: "main", baseRefOid: ${JSON.stringify(baseOid)}, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", isCrossRepository: false, mergeCommit: null });
  } else if (args.includes("headRefOid")) {
    reply({ headRefOid: ${JSON.stringify(headOid)} });
  } else if (args.includes("state")) {
    reply({ state: "MERGED" });
  } else {
    reply({ number: 7, state: "OPEN", title: "feat: demo change", baseRefName: "main", url: "https://github.com/owner/demo/pull/7" });
  }
} else if (args[0] === "api" && args[1] === "graphql") {
  if (args.some((arg) => arg.includes("mutation("))) {
    reply({ data: { mergePullRequest: { pullRequest: { state: "MERGED" } } } });
  } else {
    reply({ data: { repository: { pullRequest: { id: "PR_7", headRefOid: ${JSON.stringify(headOid)}, baseRefName: "main", state: "OPEN", autoMergeRequest: null, isInMergeQueue: false } } } });
  }
} else {
  console.error("Unexpected gh args:", args);
  process.exit(1);
}
`,
  );
  chmodSync(ghStub, 0o755);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
  };
  const bodyFile = path.join(root, "pr-body.md");
  writeFileSync(bodyFile, "Demo PR body.\n");

  const opened = spawnSync(
    process.execPath,
    [CLI, "pr", "open", "feat: demo change", "--body-file", bodyFile],
    { cwd: repoDir, env, encoding: "utf8" },
  );
  expect(opened.status).toBe(0);
  const sentBody = readFileSync(capturedBodyFile, "utf8");
  expect(sentBody).toContain("Demo PR body.");
  expect(sentBody).toContain("Reviewed by claude (xhigh): 1 round (1 run), final verdict CLEAN");
  expect(sentBody).toContain("<!-- agent-tool:reviews v1 ");

  const checked = spawnSync(
    process.execPath,
    [CLI, "pr", "reviews", "check", "--require"],
    { cwd: repoDir, env, encoding: "utf8" },
  );
  expect(checked.status).toBe(0);
  const checkReport = JSON.parse(checked.stdout);
  expect(checkReport).toMatchObject({
    ok: true,
    present: true,
    valid: true,
    missingLocalIds: [],
    summary: { rounds: 1, runs: 1, finalVerdict: "CLEAN" },
  });

  // Add a second review locally before merge -> pr merge refreshes the block in place
  writeEvent(ledgerDir, {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "started",
    id: "rev-merge-2",
    at: "2026-12-18T11:05:00.000Z",
    source: "live",
    repo: "owner/demo",
    branch: "feat/demo",
    prNumber: 7,
    reviewer: "agy",
    requestedModel: null,
    effort: "high",
    effortSource: "default",
    baseCommit: baseOid,
    headCommit: headOid,
    diffBytes: 120,
    changedFiles: 1,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "claude",
    agentToolVersion: "0.1.103",
    machineId: "00000000-0000-4000-8000-000000000001",
  });
  writeEvent(ledgerDir, {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "finished",
    id: "rev-merge-2",
    at: "2026-12-18T11:06:00.000Z",
    source: "live",
    durationMs: 60_000,
    attempts: [{ durationMs: 60_000, outcome: { status: "reviewed", verdict: "MINOR" } }],
    actualModel: null,
    outcome: { status: "reviewed", verdict: "MINOR" },
  });

  const merged = spawnSync(
    process.execPath,
    [CLI, "pr", "merge", "", headOid, "main"],
    { cwd: repoDir, env, encoding: "utf8" },
  );
  expect(merged.status).toBe(0);
  const refreshedBody = readFileSync(capturedBodyFile, "utf8");
  expect(refreshedBody.startsWith("Demo PR body.\n\n")).toBe(true);
  expect(refreshedBody).toContain("1 round (2 runs), final verdict MINOR");
  const parsedAfterMerge = parsePrReviewSummary(refreshedBody);
  expect(parsedAfterMerge.status).toBe("valid");
  if (parsedAfterMerge.status === "valid") {
    expect(parsedAfterMerge.payload.runs).toBe(2);
    expect(parsedAfterMerge.payload.rounds).toBe(1);
    expect(parsedAfterMerge.payload.finalVerdict).toBe("MINOR");
  }

  // Failed gh pr edit after merge must NOT fail pr merge (exits 0 with stderr warning)
  writeEvent(ledgerDir, {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "started",
    id: "rev-merge-3",
    at: "2026-12-18T11:08:00.000Z",
    source: "live",
    repo: "owner/demo",
    branch: "feat/demo",
    prNumber: 7,
    reviewer: "claude",
    requestedModel: null,
    effort: "xhigh",
    effortSource: "default",
    baseCommit: baseOid,
    headCommit: headOid,
    diffBytes: 120,
    changedFiles: 1,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "agy",
    agentToolVersion: "0.1.103",
    machineId: "00000000-0000-4000-8000-000000000001",
  });
  writeEvent(ledgerDir, {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "finished",
    id: "rev-merge-3",
    at: "2026-12-18T11:09:00.000Z",
    source: "live",
    durationMs: 60_000,
    attempts: [{ durationMs: 60_000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
    actualModel: "claude-opus-5-5",
    outcome: { status: "reviewed", verdict: "CLEAN" },
  });
  const mergedWithEditFail = spawnSync(
    process.execPath,
    [CLI, "pr", "merge", "", headOid, "main"],
    { cwd: repoDir, env: { ...env, STUB_EDIT_FAIL: "1" }, encoding: "utf8" },
  );
  expect(mergedWithEditFail.status).toBe(0);
  expect(mergedWithEditFail.stderr).toContain("pr merge review summary warning");

  // Corrupting the PR body causes pr reviews check to fail
  writeFileSync(capturedBodyFile, "Broken\n<!-- agent-tool:reviews v1 {bad} -->\n");
  const badCheck = spawnSync(
    process.execPath,
    [CLI, "pr", "reviews", "check"],
    { cwd: repoDir, env, encoding: "utf8" },
  );
  expect(badCheck.status).toBe(1);
  expect(JSON.parse(badCheck.stdout)).toMatchObject({ ok: false, present: true, valid: false });
}, 60_000);

test("pr reviews check is classified as read-only allow", () => {
  expect(claudePermissions().allow).toContain("Bash(agent-tool pr reviews check *)");
  expect(codexRules()).toContain('"reviews", "check"');
});
