import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  breakingMerges,
  classify,
  evaluateBaseHealthWait,
  lastGreen,
  latestRuns,
  openRepairs,
  outcome,
  requiredStates,
  waitForBaseHealth,
  type BaseHealthReport,
  type WorkflowRun,
} from "./baseHealth";
import { TransientGitHubError } from "../system/githubRetry";

const cli = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const tip = "c".repeat(40), older = "b".repeat(40), green = "a".repeat(40);
const run = (id: number, workflowId: number, name: string, headSha: string, conclusion: string | null, createdAt: string, status = "completed"): WorkflowRun =>
  ({ id, workflowId, name, headSha, status, conclusion, url: `https://github.com/o/r/actions/runs/${id}`, createdAt });

test("conclusions map to outcomes: only success, skipped, and neutral pass", () => {
  expect(outcome("completed", "success")).toBe("passing");
  expect(outcome("completed", "skipped")).toBe("passing");
  expect(outcome("completed", "neutral")).toBe("passing");
  for (const conclusion of ["failure", "cancelled", "timed_out", "startup_failure", "action_required", "stale", null]) expect(outcome("completed", conclusion)).toBe("failing");
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) expect(outcome(status, null)).toBe("pending");
});

test("the tip's status is a closed classification of its workflows and required checks", () => {
  expect(classify([], [])).toBe("no-ci");
  expect(classify([], ["missing"])).toBe("no-ci");
  expect(classify(["passing", "pending"], [])).toBe("pending");
  expect(classify(["passing"], ["pending"])).toBe("pending");
  expect(classify(["passing", "failing", "pending"], [])).toBe("red");
  expect(classify(["passing"], ["failing"])).toBe("red");
  expect(classify([], ["failing"])).toBe("red");
  expect(classify(["passing", "passing"], ["passing", "missing"])).toBe("green");
});

test("each workflow keeps its latest run, so a path-filtered tip neither hides nor clears a failure", () => {
  const runs = [run(3, 1, "CI", older, "failure", "2026-11-02T00:00:00Z"), run(1, 1, "CI", green, "success", "2026-11-01T00:00:00Z"), run(4, 2, "Publish", tip, "success", "2026-11-03T00:00:00Z"), run(2, 3, "CI", green, "success", "2026-11-01T00:00:00Z")];
  expect(latestRuns(runs).map(item => [item.workflowId, item.id])).toEqual([[1, 3], [3, 2], [2, 4]]);
  expect(lastGreen(runs, runs[0]!)?.id).toBe(1);
  expect(lastGreen(runs, runs[1]!)).toBeNull();
  // Runs created in the same second order by id.
  const sameSecond = [run(7, 1, "CI", tip, "failure", "2026-11-04T00:00:00Z"), run(6, 1, "CI", older, "success", "2026-11-04T00:00:00Z"), run(5, 1, "CI", green, "success", "2026-11-04T00:00:00Z")];
  expect(latestRuns(sameSecond).map(item => item.id)).toEqual([7]);
  expect(lastGreen(sameSecond, sameSecond[0]!)?.id).toBe(6);
});

test("required checks map to their workflow's run and count as missing when the tip lacks them", () => {
  const runs = [run(10, 1, "CI", tip, "failure", "2026-11-02T00:00:00Z"), run(11, 2, "Lint", tip, "success", "2026-11-02T00:00:00Z")];
  const checks = [
    { name: "verify", status: "completed", conclusion: "success", url: "https://github.com/o/r/actions/runs/11/job/2" },
    { name: "verify", status: "completed", conclusion: "failure", url: "https://github.com/o/r/actions/runs/10/job/1" },
  ];
  expect(requiredStates([{ name: "verify", workflow: "CI" }, { name: "deploy" }], checks, runs)).toEqual([
    { name: "verify", workflow: "CI", outcome: "failing", conclusion: "failure", url: checks[1]!.url },
    { name: "deploy", workflow: null, outcome: "missing", conclusion: null, url: null },
  ]);
  // A passing push run of the configured workflow does not hide a same-named failure from another event on the tip.
  expect(requiredStates([{ name: "verify", workflow: "Lint" }], [checks[0]!, { name: "verify", status: "completed", conclusion: "failure", url: "https://github.com/o/r/actions/runs/999/job/3" }], runs)[0]).toMatchObject({ outcome: "failing", url: "https://github.com/o/r/actions/runs/999/job/3" });
  // Same-named runs from several apps or events: a failure anywhere fails the check, whatever comes first.
  const duplicates = [
    { name: "build", status: "completed", conclusion: "success", url: "https://ci.example.com/1" },
    { name: "build", status: "completed", conclusion: "failure", url: "https://ci.example.com/2" },
    { name: "lint", status: "completed", conclusion: "success", url: "https://ci.example.com/3" },
    { name: "lint", status: "in_progress", conclusion: null, url: "https://ci.example.com/4" },
  ];
  expect(requiredStates([{ name: "build" }, { name: "lint" }], duplicates, runs).map(state => [state.outcome, state.url])).toEqual([["failing", "https://ci.example.com/2"], ["pending", "https://ci.example.com/4"]]);
});

test("the breaking range names each merge's PR, and open PRs citing a failing run are repairs", () => {
  const merges = breakingMerges([
    { sha: "1".repeat(40), message: "feat: first (#12)\n\nbody" },
    { sha: "2".repeat(40), message: "Merge pull request #13 from o/branch\n\nfix" },
    { sha: "3".repeat(40), message: "chore: direct push" },
    { sha: "4".repeat(40), message: "fix: listed (#14)" },
  ], [{ number: 14, title: "fix: listed", url: "https://github.com/o/r/pull/14", headRefOid: "5".repeat(40), mergeCommit: { oid: "4".repeat(40) } }]);
  expect(merges).toEqual([
    { oid: "1".repeat(40), subject: "feat: first (#12)", pr: { number: 12, title: null, url: null, headOid: null } },
    { oid: "2".repeat(40), subject: "Merge pull request #13 from o/branch", pr: { number: 13, title: null, url: null, headOid: null } },
    { oid: "3".repeat(40), subject: "chore: direct push", pr: null },
    { oid: "4".repeat(40), subject: "fix: listed (#14)", pr: { number: 14, title: "fix: listed", url: "https://github.com/o/r/pull/14", headOid: "5".repeat(40) } },
  ]);
  const pulls = [
    { number: 20, title: "fix: repair main", body: "Fixes https://github.com/o/r/actions/runs/123456789/job/987654321", url: "u20" },
    { number: 21, title: "chore: unrelated", body: "Mentions 1234567890 only", url: "u21" },
    { number: 22, title: "fix: run 123456789", body: "", url: "u22" },
  ];
  expect(openRepairs(pulls, [{ runId: 123456789, jobIds: [987654321] }])).toEqual([
    { number: 20, title: "fix: repair main", url: "u20", references: ["123456789", "987654321"] },
    { number: 22, title: "fix: run 123456789", url: "u22", references: ["123456789"] },
  ]);
});

function githubFixture(state: Record<string, unknown>, config: Record<string, unknown> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "base-health-")); directories.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env });
  writeFileSync(path.join(root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, ...config }));
  const bin = path.join(root, ".git/bin"); mkdirSync(bin);
  const stateFile = path.join(root, ".git/state.json"); writeFileSync(stateFile, JSON.stringify(state));
  writeFileSync(path.join(bin, "gh"), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2);
const raw = JSON.parse(readFileSync(process.env.API_STATE, "utf8"));
let s = raw;
if (Array.isArray(raw.sequence)) {
  const counterFile = process.env.API_STATE + ".idx";
  const count = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0;
  if (a[0] === "api" && (a[1] ?? "").startsWith("repos/o/r/branches/")) {
    writeFileSync(counterFile, String(count + 1));
    s = raw.sequence[Math.min(count, raw.sequence.length - 1)];
  } else {
    s = raw.sequence[Math.min(Math.max(0, count - 1), raw.sequence.length - 1)];
  }
}
appendFileSync(process.env.API_STATE + ".calls", JSON.stringify(a) + "\\n");
const say = value => console.log(JSON.stringify(value)), path = a[1] ?? "";
if (a[0] === "repo") say({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" }, url: "https://github.com/o/r", sshUrl: "git@github.com:o/r.git" });
else if (a[0] === "api" && path.startsWith("repos/o/r/branches/")) say({ sha: s.tip });
else if (a[0] === "api" && path.startsWith("repos/o/r/actions/runs?")) say(s.runs);
else if (a[0] === "api" && a[1] === "--paginate" && /check-runs/.test(a[2])) for (const check of s.checkRuns ?? []) say(check);
else if (a[0] === "api" && a[1] === "--paginate" && /\\/status\\?/.test(a[2])) for (const status of s.statuses ?? []) say(status);
else if (a[0] === "api" && a[1] === "--paginate" && /actions\\/runs\\/\\d+\\/jobs/.test(a[2])) for (const job of (s.jobs ?? {})[a[2].match(/runs\\/(\\d+)\\/jobs/)[1]] ?? []) say(job);
else if (a[0] === "api" && path.includes("/compare/")) {
  if (a.includes("{status}")) {
    const spec = path.split("/compare/")[1];
    const status = (s.compareStatus ?? {})[spec] ?? "behind";
    if (status === "404") { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
    say({ status });
  } else {
    say({ commits: s.compare ?? [] });
  }
}
else if (a[0] === "pr" && a.includes("merged")) say(s.merged ?? []);
else if (a[0] === "pr" && a.includes("open")) say(s.open ?? []);
else { console.error("unexpected gh call " + a.join(" ")); process.exit(1); }
`);
  chmodSync(path.join(bin, "gh"), 0o755);
  const health = (args: string[] = []) => spawnSync(process.execPath, [cli, "repo", "base-health", ...args], { cwd: root, env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, API_STATE: stateFile }, encoding: "utf8", timeout: 30_000 });
  const calls = () => readFileSync(`${stateFile}.calls`, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  return { root, health, calls };
}

test("a red tip reports failing jobs, the last green commit, the merges since, and open repairs", () => {
  const f = githubFixture({
    tip,
    runs: [run(300, 1, "CI", tip, "failure", "2026-11-03T00:00:00Z"), run(299, 2, "Publish", tip, "success", "2026-11-03T00:00:00Z"), run(200, 1, "CI", older, "failure", "2026-11-02T00:00:00Z"), run(100, 1, "CI", green, "success", "2026-11-01T00:00:00Z")],
    checkRuns: [{ name: "verify", status: "completed", conclusion: "failure", url: "https://github.com/o/r/actions/runs/300/job/31" }],
    jobs: { 300: [{ id: 31, name: "verify", status: "completed", conclusion: "failure", url: "https://github.com/o/r/actions/runs/300/job/31" }, { id: 32, name: "lint", status: "completed", conclusion: "success", url: "u" }] },
    compare: [{ sha: older, message: "feat: one (#7)" }, { sha: tip, message: "feat: two (#8)" }],
    merged: [{ number: 8, title: "feat: two", url: "https://github.com/o/r/pull/8", headRefOid: "d".repeat(40), mergeCommit: { oid: tip } }],
    open: [{ number: 9, title: "fix: repair verify", body: "Repairs https://github.com/o/r/actions/runs/300", url: "https://github.com/o/r/pull/9" }],
  }, { merge: { requiredChecks: [{ name: "verify", workflow: "CI" }] } });
  const result = f.health(["--limit", "10"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    repo: "o/r", branch: "main", status: "red", tip: { oid: tip, hasRuns: true }, inProgress: false,
    workflows: [
      { name: "CI", runId: 300, url: "https://github.com/o/r/actions/runs/300", headOid: tip, onTip: true, status: "completed", conclusion: "failure", outcome: "failing" },
      { name: "Publish", runId: 299, url: "https://github.com/o/r/actions/runs/299", headOid: tip, onTip: true, status: "completed", conclusion: "success", outcome: "passing" },
    ],
    requiredChecks: [{ name: "verify", workflow: "CI", outcome: "failing", conclusion: "failure", url: "https://github.com/o/r/actions/runs/300/job/31" }],
    failingJobs: [{ workflow: "CI", runId: 300, runUrl: "https://github.com/o/r/actions/runs/300", headOid: tip, job: "verify", jobId: 31, url: "https://github.com/o/r/actions/runs/300/job/31", conclusion: "failure" }],
    lastGreen: { oid: green, workflows: ["CI"] },
    breakingRange: { from: green, to: tip, truncated: false, merges: [
      { oid: older, subject: "feat: one (#7)", pr: { number: 7, title: null, url: null, headOid: null } },
      { oid: tip, subject: "feat: two (#8)", pr: { number: 8, title: "feat: two", url: "https://github.com/o/r/pull/8", headOid: "d".repeat(40) } },
    ] },
    openRepairs: [{ number: 9, title: "fix: repair verify", url: "https://github.com/o/r/pull/9", references: ["300"] }],
    limit: 10, notes: [],
  });
  const calls = f.calls();
  expect(calls).toContainEqual(expect.arrayContaining([`repos/o/r/actions/runs?branch=main&event=push&per_page=10`]));
  expect(calls).toContainEqual(expect.arrayContaining([`repos/o/r/compare/${green}...${tip}`]));
  expect(calls.filter(call => call[0] === "pr").every(call => call.includes("--limit") && call[call.indexOf("--limit") + 1] === "10")).toBe(true);
}, 60_000);

test("green, pending, and no-ci tips make no follow-up calls", () => {
  let f = githubFixture({ tip, runs: [run(2, 1, "CI", tip, "success", "2026-11-02T00:00:00Z"), run(1, 2, "Docs", older, "success", "2026-11-01T00:00:00Z")] });
  let report = JSON.parse(f.health().stdout);
  expect(report).toMatchObject({ status: "green", tip: { hasRuns: true }, inProgress: false, limit: 30, failingJobs: [], lastGreen: null, breakingRange: null, openRepairs: [] });
  expect(report.workflows.map((item: { onTip: boolean }) => item.onTip)).toEqual([true, false]);
  expect(f.calls().map(call => call[0])).toEqual(["repo", "api", "api"]);
  f = githubFixture({ tip, runs: [run(2, 1, "CI", tip, null, "2026-11-02T00:00:00Z", "in_progress"), run(1, 1, "CI", older, "success", "2026-11-01T00:00:00Z")] });
  expect(JSON.parse(f.health().stdout)).toMatchObject({ status: "pending", inProgress: true });
  f = githubFixture({ tip, runs: [run(1, 1, "CI", older, "success", "2026-11-01T00:00:00Z")] });
  report = JSON.parse(f.health().stdout);
  expect(report).toMatchObject({ status: "green", tip: { hasRuns: false } });
  expect(report.notes[0]).toContain("path filters skipped it");
  f = githubFixture({ tip, runs: [] });
  report = JSON.parse(f.health().stdout);
  expect(report).toMatchObject({ status: "no-ci", workflows: [] });
  expect(report.notes[0]).toContain("lacks CI on pushes");
}, 60_000);

test("a failing required check outside the listed runs is still cited, and open PRs naming its run are repairs", () => {
  const f = githubFixture({
    tip, runs: [run(2, 1, "CI", tip, "success", "2026-11-02T00:00:00Z")],
    checkRuns: [{ name: "deploy", status: "completed", conclusion: "failure", url: "https://github.com/o/r/actions/runs/7770000001/job/8880000001" }],
    jobs: {}, open: [{ number: 4, title: "fix: deploy", body: "Repairs run 7770000001.", url: "u4" }, { number: 5, title: "chore: other", body: "", url: "u5" }],
  }, { merge: { requiredChecks: [{ name: "deploy" }] } });
  const report = JSON.parse(f.health().stdout);
  expect(report).toMatchObject({ status: "red", failingJobs: [{ workflow: null, runId: null, job: "deploy", jobId: null, url: "https://github.com/o/r/actions/runs/7770000001/job/8880000001" }] });
  expect(report.openRepairs).toEqual([{ number: 4, title: "fix: deploy", url: "u4", references: ["7770000001"] }]);
}, 60_000);

test("a required commit status from external CI counts like a check run", () => {
  const base = { tip, runs: [run(2, 1, "CI", tip, "success", "2026-11-02T00:00:00Z")], jobs: {}, open: [] };
  let f = githubFixture({ ...base, statuses: [{ name: "ci/external", status: "completed", conclusion: "failure", url: "https://ci.example.com/build/9" }] }, { merge: { requiredChecks: [{ name: "ci/external" }] } });
  let report = JSON.parse(f.health().stdout);
  expect(report).toMatchObject({ status: "red", requiredChecks: [{ name: "ci/external", outcome: "failing", conclusion: "failure", url: "https://ci.example.com/build/9" }], failingJobs: [{ job: "ci/external", url: "https://ci.example.com/build/9" }] });
  expect(f.calls().some(call => call.includes("repos/o/r/commits/" + tip + "/status?per_page=100"))).toBe(true);
  f = githubFixture({ ...base, statuses: [{ name: "ci/external", status: "in_progress", conclusion: null, url: "u" }] }, { merge: { requiredChecks: [{ name: "ci/external" }] } });
  expect(JSON.parse(f.health().stdout)).toMatchObject({ status: "pending", requiredChecks: [{ outcome: "pending" }] });
}, 60_000);

test("a failure without a green run in the window says how to widen it, and options are validated", () => {
  const f = githubFixture({ tip, runs: [run(2, 1, "CI", tip, "failure", "2026-11-02T00:00:00Z")], jobs: { 2: [{ id: 5, name: "test", status: "completed", conclusion: "timed_out", url: "j" }] }, open: [] });
  const report = JSON.parse(f.health(["--branch", "main"]).stdout);
  expect(report).toMatchObject({ status: "red", lastGreen: null, breakingRange: null, failingJobs: [{ job: "test", conclusion: "timed_out" }] });
  expect(report.notes[0]).toContain("raise --limit");
  for (const args of [
    ["--limit", "0"],
    ["--limit", "101"],
    ["--limit", "x"],
    ["extra"],
    ["--timeout", "10"],
    ["--interval", "5"],
    ["--expect-tip", tip],
    ["--wait", "--timeout", "-1"],
    ["--wait", "--interval", "0"],
    ["--wait", "--interval", "61"],
    ["--wait", "--expect-tip", "not-an-oid"],
  ]) expect(f.health(args).status).toBe(1);
  expect(f.health(["--branch", "bad..name"]).stderr).toContain("Invalid branch name");
}, 60_000);

function sampleReport(overrides: Partial<BaseHealthReport> = {}): BaseHealthReport {
  return {
    repo: "o/r",
    branch: "main",
    status: "green",
    tip: { oid: tip, hasRuns: true },
    inProgress: false,
    workflows: [],
    requiredChecks: [],
    failingJobs: [],
    lastGreen: null,
    breakingRange: null,
    openRepairs: [],
    limit: 30,
    notes: [],
    ...overrides,
  };
}

test("evaluateBaseHealthWait classifies settled and waiting states cleanly", () => {
  const failingOnTip = [{ name: "CI", runId: 2, url: "u2", headOid: tip, onTip: true, status: "completed", conclusion: "failure", outcome: "failing" as const }];
  const failingOffTip = [{ name: "CI", runId: 1, url: "u1", headOid: older, onTip: false, status: "completed", conclusion: "failure", outcome: "failing" as const }];
  expect(evaluateBaseHealthWait(sampleReport({ status: "red", workflows: failingOnTip }), null, true).status).toBe("settled");
  expect(evaluateBaseHealthWait(sampleReport({
    status: "red",
    tip: { oid: tip, hasRuns: false },
    workflows: failingOffTip,
    requiredChecks: [{ name: "verify", workflow: "CI", outcome: "failing", conclusion: "failure", url: "u" }],
  }), null, true).status).toBe("settled");
  // Red carried over from an older commit waits while the tip has no runs yet or still has in-progress runs.
  expect(evaluateBaseHealthWait(sampleReport({
    status: "red",
    tip: { oid: tip, hasRuns: false },
    workflows: failingOffTip,
  }), null, true)).toMatchObject({ status: "waiting", reason: expect.stringContaining("earlier commit") });
  expect(evaluateBaseHealthWait(sampleReport({
    status: "red",
    tip: { oid: tip, hasRuns: true },
    inProgress: true,
    workflows: [...failingOffTip, { name: "Lint", runId: 3, url: "u3", headOid: tip, onTip: true, status: "in_progress", conclusion: null, outcome: "pending" }],
  }), null, true)).toMatchObject({ status: "waiting", reason: expect.stringContaining("in progress") });
  // Once the tip's own runs have finished (e.g. a path-filtered workflow stayed red), red settles.
  expect(evaluateBaseHealthWait(sampleReport({
    status: "red",
    tip: { oid: tip, hasRuns: true },
    inProgress: false,
    workflows: [...failingOffTip, { name: "Docs", runId: 4, url: "u4", headOid: tip, onTip: true, status: "completed", conclusion: "success", outcome: "passing" }],
  }), null, true).status).toBe("settled");
  expect(evaluateBaseHealthWait(sampleReport({ status: "no-ci", tip: { oid: tip, hasRuns: false } }), null, true).status).toBe("settled");
  expect(evaluateBaseHealthWait(sampleReport({ status: "green", tip: { oid: tip, hasRuns: true } }), null, true).status).toBe("settled");
  expect(evaluateBaseHealthWait(sampleReport({ status: "green", tip: { oid: tip, hasRuns: false } }), null, true)).toMatchObject({ status: "waiting", reason: expect.stringContaining("No push run has started") });
  expect(evaluateBaseHealthWait(sampleReport({ status: "pending" }), null, true)).toMatchObject({ status: "waiting", reason: expect.stringContaining("still pending") });
  // When --expect-tip has not appeared yet, even red/green/no-ci on the prior tip keeps waiting.
  for (const status of ["green", "red", "no-ci", "pending"] as const) {
    expect(evaluateBaseHealthWait(sampleReport({ status, tip: { oid: older, hasRuns: true }, workflows: status === "red" ? failingOnTip : [] }), tip, false)).toMatchObject({
      status: "waiting",
      reason: expect.stringContaining(`Expected tip ${tip}`),
    });
  }
});

test("waitForBaseHealth polls instantaneously with fake clock until settled, retries transient errors, and emits timedOut on deadline", async () => {
  let clock = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
  const newerTip = "d".repeat(40);

  // Polls: lagging old tip -> expected tip without runs -> expected tip pending -> newer descendant green with runs.
  const observations = [
    sampleReport({ status: "green", tip: { oid: older, hasRuns: true } }),
    sampleReport({ status: "green", tip: { oid: tip, hasRuns: false } }),
    sampleReport({ status: "pending", tip: { oid: tip, hasRuns: true }, inProgress: true }),
    sampleReport({ status: "green", tip: { oid: newerTip, hasRuns: true } }),
  ];
  let idx = 0;
  const settled = await waitForBaseHealth(() => observations[idx++]!, {
    timeoutMs: 600_000,
    intervalMs: 15_000,
    expectTip: tip,
    isTipReached: (current, expected) => current === expected || current === newerTip,
    now: () => clock,
    sleep,
  });
  expect(settled.timedOut).toBe(false);
  expect(settled.status).toBe("green");
  expect(settled.tip).toEqual({ oid: newerTip, hasRuns: true });
  expect(sleeps).toEqual([15_000, 15_000, 15_000]);

  // Transient GitHub error before deadline is skipped and recovers on next tick.
  clock = 0;
  let attempts = 0;
  const recovered = await waitForBaseHealth(() => {
    attempts++;
    if (attempts === 1) throw new TransientGitHubError(4, new Error("HTTP 502"));
    return sampleReport({ status: "green", tip: { oid: tip, hasRuns: true } });
  }, { timeoutMs: 30_000, intervalMs: 5_000, now: () => clock, sleep });
  expect(recovered.timedOut).toBe(false);
  expect(attempts).toBe(2);

  // Deadline expiry returns latest report with timedOut: true and a clear note.
  clock = 0;
  const timedOut = await waitForBaseHealth(
    () => sampleReport({ status: "green", tip: { oid: tip, hasRuns: false }, notes: ["path filter note"] }),
    { timeoutMs: 25_000, intervalMs: 10_000, now: () => clock, sleep },
  );
  expect(timedOut.timedOut).toBe(true);
  expect(timedOut.status).toBe("green");
  expect(timedOut.notes).toEqual([
    "path filter note",
    expect.stringContaining("Timed out after 25s waiting for base-health on main to settle"),
  ]);

  // Transient error on the final poll after an earlier waiting snapshot preserves that snapshot with timedOut: true.
  clock = 0;
  let finalErrAttempts = 0;
  const preserved = await waitForBaseHealth(() => {
    finalErrAttempts++;
    if (finalErrAttempts === 1) return sampleReport({ status: "pending", tip: { oid: tip, hasRuns: true }, inProgress: true });
    throw new TransientGitHubError(4, new Error("HTTP 503"));
  }, { timeoutMs: 10_000, intervalMs: 10_000, now: () => clock, sleep });
  expect(preserved.timedOut).toBe(true);
  expect(preserved.status).toBe("pending");
  expect(preserved.notes.at(-1)).toContain("Last poll failed transiently");

  // If no poll ever succeeded before the deadline, transient error still throws.
  clock = 0;
  await expect(waitForBaseHealth(() => {
    throw new TransientGitHubError(4, new Error("HTTP 502"));
  }, { timeoutMs: 0, intervalMs: 1_000, now: () => clock, sleep })).rejects.toThrow("HTTP 502");
});

test("CLI repo base-health --wait settles on green, red, no-ci, expect-tip, and timeout", () => {
  // Pending -> green with runs settles with exit 0 and timedOut: false.
  let f = githubFixture({
    sequence: [
      { tip, runs: [run(2, 1, "CI", tip, null, "2026-11-02T00:00:00Z", "in_progress")] },
      { tip, runs: [run(2, 1, "CI", tip, "success", "2026-11-02T00:00:00Z")] },
    ],
  });
  let res = f.health(["--wait", "--interval", "1", "--timeout", "10"]);
  expect(res.status).toBe(0);
  expect(JSON.parse(res.stdout)).toMatchObject({ status: "green", timedOut: false, tip: { oid: tip, hasRuns: true } });

  // Repair merge onto a red base: old failed run (no tip runs yet) -> tip pending -> tip green settles with exit 0.
  f = githubFixture({
    sequence: [
      { tip, runs: [run(1, 1, "CI", older, "failure", "2026-11-01T00:00:00Z")], jobs: { 1: [{ id: 11, name: "verify", status: "completed", conclusion: "failure", url: "u1" }] }, open: [] },
      { tip, runs: [run(2, 1, "CI", tip, null, "2026-11-02T00:00:00Z", "in_progress"), run(1, 1, "CI", older, "failure", "2026-11-01T00:00:00Z")] },
      { tip, runs: [run(2, 1, "CI", tip, "success", "2026-11-02T00:00:00Z"), run(1, 1, "CI", older, "failure", "2026-11-01T00:00:00Z")] },
    ],
  });
  res = f.health(["--wait", "--expect-tip", tip, "--interval", "1", "--timeout", "10"]);
  expect(res.status).toBe(0);
  expect(JSON.parse(res.stdout)).toMatchObject({ status: "green", timedOut: false, tip: { oid: tip, hasRuns: true } });

  // Red stops immediately with full report and exit 1.
  f = githubFixture({
    tip,
    runs: [run(3, 1, "CI", tip, "failure", "2026-11-03T00:00:00Z")],
    jobs: { 3: [{ id: 31, name: "verify", status: "completed", conclusion: "failure", url: "u" }] },
    open: [],
  });
  res = f.health(["--wait", "--timeout", "10"]);
  expect(res.status).toBe(1);
  expect(JSON.parse(res.stdout)).toMatchObject({ status: "red", timedOut: false, failingJobs: [{ job: "verify" }] });

  // no-ci stops immediately with exit 0.
  f = githubFixture({ tip, runs: [] });
  res = f.health(["--wait", "--timeout", "10"]);
  expect(res.status).toBe(0);
  expect(JSON.parse(res.stdout)).toMatchObject({ status: "no-ci", timedOut: false });

  // Timeout 0 on !tip.hasRuns returns timedOut: true with note and exit 1.
  f = githubFixture({ tip, runs: [run(1, 1, "CI", older, "success", "2026-11-01T00:00:00Z")] });
  res = f.health(["--wait", "--timeout", "0"]);
  expect(res.status).toBe(1);
  const timedReport = JSON.parse(res.stdout);
  expect(timedReport).toMatchObject({ status: "green", timedOut: true, tip: { oid: tip, hasRuns: false } });
  expect(timedReport.notes.at(-1)).toContain("Timed out after 0s");

  // --expect-tip accepts a newer descendant commit via GitHub compare API.
  const newerTip = "d".repeat(40);
  f = githubFixture({
    tip: newerTip,
    runs: [run(4, 1, "CI", newerTip, "success", "2026-11-04T00:00:00Z")],
    compareStatus: { [`${tip}...${newerTip}`]: "ahead" },
  });
  res = f.health(["--wait", "--expect-tip", tip, "--timeout", "0"]);
  expect(res.status).toBe(0);
  expect(JSON.parse(res.stdout)).toMatchObject({ status: "green", timedOut: false, tip: { oid: newerTip, hasRuns: true } });

  // --expect-tip waits when branch tip is still behind expectTip, timing out with a clear note.
  f = githubFixture({
    tip: older,
    runs: [run(1, 1, "CI", older, "success", "2026-11-01T00:00:00Z")],
    compareStatus: { [`${tip}...${older}`]: "behind" },
  });
  res = f.health(["--wait", "--expect-tip", tip, "--timeout", "0"]);
  expect(res.status).toBe(1);
  expect(JSON.parse(res.stdout)).toMatchObject({
    status: "green",
    timedOut: true,
    tip: { oid: older, hasRuns: true },
    notes: [expect.stringContaining(`Expected tip ${tip}`)],
  });

  // --expect-tip treats a GitHub compare 404 (commit not propagated yet) as waiting rather than throwing,
  // and does not cache the 404 so a later poll succeeds once the tip catches up.
  f = githubFixture({
    sequence: [
      { tip: older, runs: [run(1, 1, "CI", older, "success", "2026-11-01T00:00:00Z")], compareStatus: { [`${tip}...${older}`]: "404" } },
      { tip, runs: [run(2, 1, "CI", tip, "success", "2026-11-02T00:00:00Z")] },
    ],
  });
  res = f.health(["--wait", "--expect-tip", tip, "--interval", "1", "--timeout", "10"]);
  expect(res.status).toBe(0);
  expect(JSON.parse(res.stdout)).toMatchObject({ status: "green", timedOut: false, tip: { oid: tip, hasRuns: true } });
}, 60_000);
