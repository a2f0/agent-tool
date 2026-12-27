import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BufferedRunItem, goneFromGitHub, type JsonlStreamState, jsonlStreamTransition, listCompletedRuns, listRuns, parseKnownRuns, parseSinceDate } from "./command";
import { executedJobs, type ExportRunInput, exportRuns, lane, measureRun, parseJobLog, quantile, runSteps, summarizeRuns, type TimedJob, type TimedRun, turboCounts } from "./timings";

const cli = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const at = (minute: number) => new Date(Date.UTC(2026, 10, 26, 12, 0, 0) + minute * 60_000).toISOString();
const job = (id: number, name: string, start: number, end: number, conclusion: string | null = "success"): TimedJob =>
  ({ id, name, conclusion, startedAt: at(start), completedAt: at(end) });
const run = (id: number, jobs: TimedJob[], attempt = 1): TimedRun => ({ id, event: "pull_request", attempt, createdAt: at(0), jobs });

test("quantiles take the nearest rank, and no values give zero", () => {
  expect(quantile([], 0.5)).toBe(0);
  expect(quantile([4, 1, 3, 2], 0.5)).toBe(2);
  expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
  expect(quantile([7], 0.9)).toBe(7);
});

test("a lane drops shard counters so a split suite's jobs count as one", () => {
  expect(lane("Test (api 1/3)")).toBe("Test (api)");
  expect(lane("Web E2E (2/3)")).toBe("Web E2E");
  expect(lane("checks / Test (bob-and-alice 2/2)")).toBe("checks / Test (bob-and-alice)");
  expect(lane("Protocol models (check:protocol-models)")).toBe("Protocol models (check:protocol-models)");
  expect(lane("Lint")).toBe("Lint");
});

test("only jobs that ran in the attempt count", () => {
  const jobs = [job(1, "a", 0, 2), job(2, "skipped", 1, 1, "skipped"), { ...job(3, "unstarted", 0, 1), startedAt: null }, job(4, "backwards", 5, 4)];
  expect(executedJobs(jobs).map(item => item.name)).toEqual(["a"]);
});

test("the summary ends wall clock at the gate and names the lane that finished last", () => {
  const runs = [
    run(1, [job(1, "Lint", 0, 6), job(2, "Test (api 1/2)", 0, 9), job(3, "Test (api 2/2)", 0, 4), job(4, "CI gate", 9, 10)]),
    run(2, [job(1, "Lint", 1, 8), job(2, "Test (api 1/2)", 1, 3), job(3, "Test (api 2/2)", 1, 3), job(4, "CI gate", 8, 9)]),
    run(3, [job(1, "Lint", 0, 5), job(2, "Test (api 1/2)", 0, 12), job(4, "CI gate", 12, 13)]),
    // A re-run mixes attempts' timestamps; a run without the gate job cannot be measured to it.
    run(4, [job(1, "Lint", 0, 60), job(4, "CI gate", 60, 61)], 2),
    run(5, [job(1, "Lint", 0, 3)]),
  ];
  const summary = summarizeRuns(runs, { gate: "CI gate", thresholdMinutes: 5 });
  expect(summary.runs).toBe(3);
  expect(summary.excluded).toEqual({ reruns: 1, noJobs: 0, missingGate: 1 });
  expect(summary.wallMinutes).toEqual({ median: 10, p90: 13, min: 9, max: 13 });
  expect(summary.firstStartLagSeconds).toEqual({ median: 0, p90: 60, min: 0, max: 60 });
  expect(summary.lastToFinish).toEqual([{ lane: "Test (api)", runs: 2 }, { lane: "Lint", runs: 1 }]);
  const lint = summary.jobs.find(item => item.name === "Lint")!;
  expect(lint).toEqual({ name: "Lint", lane: "Lint", runs: 3, minutes: { median: 6, p90: 7, min: 5, max: 7 }, overThresholdShare: 1, startLagSeconds: { median: 0, p90: 60, min: 0, max: 60 } });
  const shard = summary.jobs.find(item => item.name === "Test (api 2/2)")!;
  expect(shard.runs).toBe(2);
  expect(shard.overThresholdShare).toBe(0);
  expect(summary.jobs.map(item => item.name)).toEqual(["Test (api 1/2)", "Lint", "Test (api 2/2)"]);
  expect(summary.jobs.some(item => item.name === "CI gate")).toBe(false);
});

test("with a gate, jobs that end after it starts do not count as finishing last", () => {
  const summary = summarizeRuns([
    run(1, [job(1, "Lint", 0, 4), job(2, "Test", 0, 6), job(3, "CI gate", 6, 7), job(4, "Optional", 0, 15), job(5, "Deploy", 7, 12)]),
    run(2, [job(1, "Lint", 0, 3), job(3, "CI gate", 3, 4), job(5, "Deploy", 4, 9)]),
    run(3, [job(1, "Lint", 0, 0, "skipped")]),
  ], { gate: "CI gate", thresholdMinutes: 2 });
  expect(summary.lastToFinish).toEqual([{ lane: "Lint", runs: 1 }, { lane: "Test", runs: 1 }]);
  expect(summary.wallMinutes.max).toBe(7);
  expect(summary.excluded).toEqual({ reruns: 0, noJobs: 1, missingGate: 0 });
  expect(summary.jobs.find(item => item.name === "Optional")?.runs).toBe(1);
});

test("a gate that polls counts the last job to end before it does, even behind a fast filter job", () => {
  const summary = summarizeRuns([
    run(1, [job(1, "CI gate", 0, 9), job(2, "Lint", 0, 4), job(3, "Test (api 1/2)", 1, 8), job(4, "Deploy", 9, 12)]),
    run(2, [job(5, "changes", 0, 0.2), job(1, "CI gate", 0.5, 10), job(2, "Lint", 1, 4), job(3, "Test (api 2/2)", 1, 9), job(6, "Web E2E", 1, 7)]),
  ], { gate: "CI gate", thresholdMinutes: 2 });
  expect(summary.lastToFinish).toEqual([{ lane: "Test (api)", runs: 2 }]);
  expect(summary.wallMinutes.max).toBe(10);
});

test("without a gate the wall clock ends with the last job", () => {
  const summary = summarizeRuns([run(1, [job(1, "a", 0, 4), job(2, "b", 2, 7)])], { thresholdMinutes: 2 });
  expect(summary.wallMinutes.median).toBe(7);
  expect(summary.lastToFinish).toEqual([{ lane: "b", runs: 1 }]);
});

test("a run's steps list the longest jobs first and drop short steps", () => {
  const steps = (name: string, start: number, end: number) => ({ name, conclusion: "success", startedAt: at(start), completedAt: at(end) });
  const jobs = [
    { ...job(1, "Lint", 0, 2), steps: [steps("Checkout", 0, 0.05), steps("Lint", 0.05, 2)] },
    { ...job(2, "Build", 1, 10), steps: [steps("Install", 1, 1.5), steps("Test", 1.5, 10), { name: "Post", conclusion: null, startedAt: null, completedAt: null }] },
    job(3, "Skipped", 0, 0, "skipped"),
  ];
  expect(runSteps(at(0), jobs, 10)).toEqual([
    { id: 2, name: "Build", minutes: 9, startOffsetMinutes: 1, steps: [{ name: "Install", seconds: 30 }, { name: "Test", seconds: 510 }] },
    { id: 1, name: "Lint", minutes: 2, startOffsetMinutes: 0, steps: [{ name: "Lint", seconds: 117 }] },
  ]);
});

const log = [
  "2026-11-26T15:01:41.0116347Z ##[group]Run bun scripts/testing/runVerifiedTurbo.ts test",
  "2026-11-26T15:01:41.0116347Z ##[group]sdk:build",
  "2026-11-26T15:01:41.0116347Z cache hit, replaying logs c40ac02f0a3942c0",
  "2026-11-26T15:01:41.0116347Z ##[endgroup]",
  "2026-11-26T15:05:01.0983490Z ##[group]api:test",
  "2026-11-26T15:05:01.0983490Z \u001b[2mcache hit, replaying logs aefa8d3a36f5ef4e\u001b[0m",
  "2026-11-26T15:05:01.0983490Z ##[group]src/index.test.ts:",
  "2026-11-26T15:05:01.0983490Z (pass) replayed case [2000.00ms]",
  "2026-11-26T15:05:01.0983490Z ##[endgroup]",
  "2026-11-26T15:05:01.0983490Z ##[endgroup]",
  "2026-11-26T15:24:43.3076757Z ##[group]cli:test",
  "2026-11-26T15:24:43.3077435Z cache miss, executing 20f9e302b1286cb4",
  "2026-11-26T15:24:43.3077435Z $ bun test src",
  "2026-11-26T15:24:43.3078981Z ##[group]src/seed.e2e.test.ts:",
  "2026-11-26T15:24:43.3079741Z \u001b[32m(pass)\u001b[0m seed uploads a dataset [150752.25ms]",
  "2026-11-26T15:24:43.3079741Z (fail) seed retries [1.5s]",
  "2026-11-26T15:24:43.3079741Z (skip) seed offline",
  "2026-11-26T15:24:43.3079741Z ##[endgroup]",
  "2026-11-26T15:24:43.3079741Z ##[group]src/index.test.ts:",
  "2026-11-26T15:24:43.3079741Z (pass) prints help [3.00ms]",
  "2026-11-26T15:24:43.3079741Z (pass) a case Bun printed without a duration",
  "2026-11-26T15:24:43.3079741Z ##[endgroup]",
  "2026-11-26T15:24:43.3079741Z  124 pass",
  "2026-11-26T15:24:43.3079741Z ##[endgroup]",
  "2026-11-26T15:24:43.3079741Z ##[group]Unrelated group",
  "2026-11-26T15:24:43.3079741Z (pass) outside any file group [9.00ms]",
  "2026-11-26T15:24:43.3079741Z ##[endgroup]",
].join("\n");

test("a job log yields each Turbo task's cache result and each test file's time", () => {
  const timings = parseJobLog(log);
  expect(timings.tasks).toEqual([{ task: "sdk:build", cache: "hit" }, { task: "api:test", cache: "hit" }, { task: "cli:test", cache: "miss" }]);
  expect(timings.files).toEqual([
    { task: "cli:test", file: "src/seed.e2e.test.ts", seconds: 152.3, cases: 3, cached: false },
    // The same relative path in another task is another file, and a replayed task's files are marked cached.
    { task: "api:test", file: "src/index.test.ts", seconds: 2, cached: true, cases: 1 },
    { task: "cli:test", file: "src/index.test.ts", seconds: 0, cases: 2, cached: false },
  ]);
  expect(timings.casesWithoutDuration).toBe(1);
});

function githubFixture(state: Record<string, unknown>) {
  const root = mkdtempSync(path.join(tmpdir(), "ci-timings-")); directories.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env });
  const bin = path.join(root, ".git/bin"); mkdirSync(bin);
  const stateFile = path.join(root, ".git/state.json"); writeFileSync(stateFile, JSON.stringify(state));
  writeFileSync(path.join(bin, "gh"), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2), s = JSON.parse(readFileSync(process.env.API_STATE, "utf8"));
appendFileSync(process.env.API_STATE + ".calls", JSON.stringify(a) + "\\n");
const say = value => console.log(JSON.stringify(value)), target = a.find(arg => arg.startsWith("repos/")) ?? "";
if (a[0] === "repo") say({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" }, url: "https://github.com/o/r", sshUrl: "git@github.com:o/r.git" });
else if (/\\/actions\\/(workflows\\/[^/]+\\/)?runs\\?.*created=/.test(target)) say(s.exportPages[new URLSearchParams(target.split("?")[1]).get("page")] ?? { total: 0, runs: [] });
else if (/\\/actions\\/(workflows\\/[^/]+\\/)?runs\\?/.test(target)) say(s.pages[new URLSearchParams(target.split("?")[1]).get("page")] ?? []);
else if (/\\/actions\\/runs\\/\\d+\\/attempts\\/\\d+\\/jobs/.test(target)) for (const job of s.attempts[target.match(/runs\\/(\\d+\\/attempts\\/\\d+)\\/jobs/)[1]] ?? []) say(job);
else if (/\\/actions\\/runs\\/\\d+\\/jobs/.test(target)) for (const job of s.jobs[target.match(/runs\\/(\\d+)\\/jobs/)[1]] ?? []) say(job);
else if (/\\/actions\\/runs\\/\\d+$/.test(target)) say({ createdAt: s.createdAt });
else if (/\\/actions\\/jobs\\/\\d+\\/logs$/.test(target)) { const id = target.match(/jobs\\/(\\d+)\\/logs/)[1], marker = process.env.API_STATE + ".limited-" + id; if (s.rateLimitedOnce === Number(id) && !existsSync(marker)) { writeFileSync(marker, ""); console.error("gh: API rate limit exceeded for user ID 1. (HTTP 403)"); process.exit(1); } const failure = s.logErrors?.[id]; if (failure) { console.error(failure); process.exit(1); } process.stdout.write(s.log); }
else if (a[1] === "rate_limit") say({ remaining: 0, reset: Math.floor(Date.now() / 1000) + 1 });
else { console.error("unexpected gh call " + a.join(" ")); process.exit(1); }
`);
  chmodSync(path.join(bin, "gh"), 0o755);
  const runCli = (args: string[], cwd = root) => spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, API_STATE: stateFile }, encoding: "utf8", timeout: 30_000 });
  const timings = (args: string[]) => runCli(["ci", "timings", ...args]);
  const calls = () => readFileSync(`${stateFile}.calls`, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  return { root, timings, runCli, calls };
}

test("runs are read a page at a time until the limit", () => {
  const listed = (id: number) => ({ id, event: "push", attempt: 1, createdAt: at(0) });
  const pages: Record<string, ReturnType<typeof listed>[]> = { 1: Array.from({ length: 100 }, (_, index) => listed(index + 1)), 2: [listed(101), listed(102)] };
  const urls: string[] = [];
  const read = <T,>(args: string[]): T => { urls.push(args[1]!); return (pages[new URLSearchParams(args[1]!.split("?")[1]).get("page")!] ?? []) as T; };
  expect(listRuns("o/r", { workflow: "ci.yml", branch: "main" }, 101, read).map(item => item.id)).toEqual(Array.from({ length: 101 }, (_, index) => index + 1));
  expect(urls).toEqual(["repos/o/r/actions/workflows/ci.yml/runs?status=success&per_page=100&branch=main&page=1", "repos/o/r/actions/workflows/ci.yml/runs?status=success&per_page=100&branch=main&page=2"]);
  // A short page ends the listing, and without a workflow every workflow's runs are listed.
  urls.length = 0;
  expect(listRuns("o/r", {}, 200, read)).toHaveLength(102);
  expect(urls.at(-1)).toBe("repos/o/r/actions/runs?status=success&per_page=100&page=2");
});

test("the summary measures successful runs of the workflow and never reads a re-run's jobs", () => {
  const listed = (id: number, attempt = 1) => ({ id, event: "pull_request", attempt, createdAt: at(0) });
  const f = githubFixture({
    pages: { 1: [listed(11), listed(12, 2), listed(13)] },
    jobs: { 11: [job(1, "Lint", 0, 4), job(2, "CI gate", 4, 5)], 13: [job(1, "Lint", 0, 6), job(2, "CI gate", 6, 7)] },
  });
  const result = f.timings(["--workflow", "ci.yml", "--limit", "3", "--gate", "CI gate", "--event", "pull_request"]);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ repo: "o/r", workflow: "ci.yml", event: "pull_request", gate: "CI gate", runs: 2, excluded: { reruns: 1, noJobs: 0, missingGate: 0 }, wallMinutes: { median: 5, max: 7 } });
  const jobReads = f.calls().flat().filter(arg => /runs\/\d+\/jobs/.test(arg));
  expect(jobReads).toEqual(["repos/o/r/actions/runs/11/jobs?per_page=100", "repos/o/r/actions/runs/13/jobs?per_page=100"]);
});

test("a --gate that names no job in any run fails with a hint instead of an empty report", () => {
  const f = githubFixture({ pages: { 1: [{ id: 11, event: "push", attempt: 1, createdAt: at(0) }] }, jobs: { 11: [job(1, "Lint", 0, 4), job(2, "CI gate", 4, 5)] } });
  const result = f.timings(["--limit", "1", "--gate", "CI Gate"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("No run had a job named 'CI Gate'");
  expect(result.stdout).toBe("");
});

test("--run lists one run's steps and --job ranks one log's test files", () => {
  const f = githubFixture({ createdAt: at(0), jobs: { 7: [{ ...job(1, "Build", 0, 3), steps: [{ name: "Test", conclusion: "success", startedAt: at(0), completedAt: at(3) }] }] }, log });
  const steps = f.timings(["--run", "7", "--min-seconds", "0"]);
  expect(steps.status).toBe(0);
  expect(JSON.parse(steps.stdout)).toEqual({ repo: "o/r", run: 7, jobs: [{ id: 1, name: "Build", minutes: 3, startOffsetMinutes: 0, steps: [{ name: "Test", seconds: 180 }] }] });
  const files = f.timings(["--job", "9", "--top", "1"]);
  expect(files.status).toBe(0);
  expect(JSON.parse(files.stdout)).toEqual({
    repo: "o/r", job: 9, tasks: { total: 3, cached: 2, executed: ["cli:test"] },
    files: [{ task: "cli:test", file: "src/seed.e2e.test.ts", seconds: 152.3, cases: 3, cached: false }], fileCount: 3, casesWithoutDuration: 1,
  });
  expect(f.calls().find(call => call.some(arg => arg.endsWith("/logs")))).toEqual(["api", "--allow-escape-sequences", "repos/o/r/actions/jobs/9/logs"]);
});

test("modes refuse each other's options and malformed ids before calling GitHub", () => {
  const f = githubFixture({});
  for (const args of [["--run", "1", "--job", "2"], ["--run", "1", "--top", "3"], ["--job", "2", "--gate", "CI gate"], ["--top", "3"], ["--run", "abc"], ["--limit", "0"], ["--threshold", "-1"], ["extra"]]) {
    const result = f.timings(args);
    expect(result.status, args.join(" ")).toBe(1);
  }
  // No gh call was made: the call log was never created.
  expect(() => f.calls()).toThrow();
  const help = f.timings(["--help"]);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("ci timings --job <job-id>");
});

test("measureRun is the summary's per-run rule", () => {
  expect(measureRun(run(1, [job(1, "a", 0, 1, "skipped")]))).toEqual({ status: "noJobs" });
  expect(measureRun(run(1, [job(1, "Lint", 0, 2)]), "CI gate")).toEqual({ status: "missingGate" });
  const measured = measureRun(run(1, [job(1, "Lint", 1, 6), job(2, "Test", 2, 9), job(3, "CI gate", 9, 10), job(4, "Deploy", 10, 30)]), "CI gate");
  expect(measured).toMatchObject({ status: "measured", end: at(10), firstStart: at(1), finisher: { name: "Test" } });
});

const exportRun = (id: number, jobs: (TimedJob & { createdAt?: string })[], extra: Partial<ExportRunInput> = {}): ExportRunInput =>
  ({ id, event: "pull_request", attempt: 1, conclusion: "success", createdAt: at(0), startedAt: at(0), updatedAt: at(12), jobs, ...extra });

test("the export reports every run and measures only successful first attempts", () => {
  const queued = (item: TimedJob, minute: number) => ({ ...item, createdAt: at(minute) });
  const runs = [
    exportRun(1, [queued(job(10, "Test (api 1/2)", 1, 9), 0), queued(job(11, "Lint", 2, 4), 0), job(12, "CI gate", 9, 10), job(13, "Skipped", 0, 0, "skipped")]),
    exportRun(2, [job(20, "Test (api 2/2)", 0, 3), job(21, "Lint", 0, 5), job(22, "CI gate", 5, 6)]),
    exportRun(3, [job(30, "Lint", 0, 1, "failure"), job(31, "CI gate", 1, 2, "failure")], { conclusion: "failure" }),
    // A re-run measures from its own attempt's start, and never enters the percentiles.
    exportRun(4, [job(40, "Lint", 30, 32), job(41, "CI gate", 32, 33)], { attempt: 2, startedAt: at(29) }),
    exportRun(5, [], { conclusion: null }),
  ];
  const report = exportRuns(runs, { gate: "CI gate", turboCache: false });
  expect(report.summary).toEqual({
    runs: 2, reruns: 1, conclusions: { failure: 1, success: 3, unknown: 1 },
    excluded: { reruns: 1, notSuccess: 2, noJobs: 0, missingGate: 0 },
    wallMs: { p50: 360_000, p90: 600_000 }, startLagMs: { p50: 0, p90: 60_000 },
    lastToFinish: [{ lane: "Lint", runs: 1 }, { lane: "Test (api)", runs: 1 }], turbo: null,
  });
  const [first, , failed, rerun, empty] = report.runs;
  expect(Object.keys(first!)).toEqual(["id", "attempt", "event", "conclusion", "createdAt", "startedAt", "updatedAt", "wallMs", "startLagMs", "lastToFinish", "jobs"]);
  expect(first).toMatchObject({ id: 1, wallMs: 600_000, startLagMs: 60_000, lastToFinish: "Test (api)" });
  // Jobs come in start order; a skipped job has no duration, and a job without its creation time no queue time.
  expect(first!.jobs.map(item => [item.name, item.durationMs, item.queueMs])).toEqual([["Skipped", null, null], ["Test (api 1/2)", 480_000, 60_000], ["Lint", 120_000, 120_000], ["CI gate", 60_000, null]]);
  expect(Object.keys(first!.jobs[0]!)).toEqual(["id", "name", "lane", "conclusion", "startedAt", "completedAt", "durationMs", "queueMs"]);
  expect(failed).toMatchObject({ conclusion: "failure", wallMs: 120_000, lastToFinish: "Lint" });
  expect(rerun).toMatchObject({ attempt: 2, wallMs: 240_000, startLagMs: 60_000 });
  expect(empty).toMatchObject({ conclusion: null, wallMs: null, startLagMs: null, lastToFinish: null, jobs: [] });
  const noGate = exportRuns([exportRun(6, [job(60, "Lint", 0, 2)])], { gate: "CI gate", turboCache: false });
  expect(noGate.summary.excluded.missingGate).toBe(1);
  expect(noGate.runs[0]!.wallMs).toBeNull();
});

test("the export sums Turbo cache counts only when asked", () => {
  expect(turboCounts(parseJobLog(log))).toEqual({ hit: 2, miss: 1, bypass: 0 });
  const input = exportRun(1, [job(10, "Build", 0, 2), job(11, "Test", 0, 3), job(12, "Docs", 0, 0, "skipped")], { turbo: { 10: { hit: 2, miss: 1, bypass: 0 }, 11: null } });
  const withTurbo = exportRuns([input, exportRun(2, [job(20, "Build", 0, 1)], { turbo: { 20: { hit: 0, miss: 0, bypass: 1 } } })], { turboCache: true });
  expect(withTurbo.summary.turbo).toEqual({ hit: 2, miss: 1, bypass: 1 });
  expect(withTurbo.runs[0]!.turbo).toEqual({ hit: 2, miss: 1, bypass: 0 });
  expect(withTurbo.runs[0]!.jobs.map(item => item.turbo)).toEqual([{ hit: 2, miss: 1, bypass: 0 }, null, null]);
  const without = exportRuns([input], { turboCache: false });
  expect(without.summary.turbo).toBeNull();
  expect("turbo" in without.runs[0]!).toBe(false);
  expect("turbo" in without.runs[0]!.jobs[0]!).toBe(false);
  expect(exportRuns([], { turboCache: true }).summary).toMatchObject({ runs: 0, wallMs: { p50: 0, p90: 0 }, turbo: { hit: 0, miss: 0, bypass: 0 } });
});

test("--since takes a real UTC date", () => {
  expect(parseSinceDate("2026-09-22")).toBe(Date.UTC(2026, 8, 22));
  for (const value of ["2026-02-30", "2026-9-22", "2026-09-22T00:00:00Z", "yesterday"]) expect(() => parseSinceDate(value), value).toThrow("--since must be a date");
});

type Listed = { id: number; status: string; event: string; attempt: number; conclusion: string | null; createdAt: string; startedAt: string; updatedAt: string };
const listedRun = (id: number, time: number, status = "completed"): Listed => {
  const iso = new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");
  return { id, status, event: "push", attempt: 1, conclusion: status === "completed" ? "success" : null, createdAt: iso, startedAt: iso, updatedAt: iso };
};

/** A fake GitHub run listing over `all` that, like GitHub, serves at most 1000 runs of a filtered query. */
function fakeListing(all: Listed[]) {
  const urls: string[] = [];
  const read = <T,>(args: string[]): T => {
    urls.push(args[1]!);
    const query = new URLSearchParams(args[1]!.split("?")[1]);
    const created = query.get("created")!;
    const [from, to] = created.startsWith("<=") ? [Number.NEGATIVE_INFINITY, Date.parse(created.slice(2))] : created.split("..").map(Date.parse);
    const matching = all.filter(item => Date.parse(item.createdAt) >= from! && Date.parse(item.createdAt) <= to!).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
    const page = Number(query.get("page"));
    const served = matching.slice(0, 1000);
    return { total: matching.length, runs: served.slice((page - 1) * 100, page * 100) } as T;
  };
  return { read, urls };
}

test("a --since listing halves windows past GitHub's 1000-run cap and keeps every run once", () => {
  const start = Date.UTC(2026, 8, 22);
  // 2500 runs a minute apart, plus two in the same second as a window edge.
  const all = Array.from({ length: 2500 }, (_, index) => listedRun(index + 1, start + index * 60_000));
  all.push(listedRun(9001, start + 1250 * 60_000), listedRun(9002, start));
  // Runs still in progress are listed by GitHub but left out, and so are runs created after now.
  all.push(listedRun(9003, start + 2400 * 60_000, "in_progress"), listedRun(9004, start + 2700 * 60_000));
  const now = start + 2600 * 60_000;
  const { read, urls } = fakeListing(all);
  const listed = listCompletedRuns("o/r", { workflow: "ci.yml", event: "push" }, { since: start, now, limit: 20_000 }, read);
  expect(listed.complete).toBe(true);
  expect(listed.runs).toHaveLength(2502);
  expect(new Set(listed.runs.map(item => item.id)).size).toBe(2502);
  const times = listed.runs.map(item => item.createdAt);
  expect(times.every((value, index) => index === 0 || times[index - 1]! >= value)).toBe(true);
  expect(urls[0]).toBe(`repos/o/r/actions/workflows/ci.yml/runs?per_page=100&event=push&created=2026-09-22T00%3A00%3A00Z..${encodeURIComponent(new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z"))}&page=1`);
  // A limit stops the listing early, newest first, and says so.
  const limited = listCompletedRuns("o/r", { workflow: "ci.yml" }, { since: start, now, limit: 150 }, fakeListing(all).read);
  expect(limited.complete).toBe(false);
  expect(limited.runs.map(item => item.id)).toEqual(Array.from({ length: 150 }, (_, index) => 2500 - index));
  // A second GitHub cannot list in full makes the listing incomplete, but older windows are still read.
  const crowded = [...Array.from({ length: 1001 }, (_, index) => listedRun(20_000 + index, start + 600_000)), listedRun(1, start), listedRun(2, start + 1_200_000)];
  const partial = listCompletedRuns("o/r", {}, { since: start, now: start + 1_800_000, limit: 20_000 }, fakeListing(crowded).read);
  expect(partial.complete).toBe(false);
  expect(partial.runs.map(item => item.id)).toContain(1);
  expect(partial.runs.map(item => item.id)).toContain(2);
  // A date after now lists nothing.
  expect(listCompletedRuns("o/r", {}, { since: now + 86_400_000, now, limit: 10 }, fakeListing(all).read)).toEqual({ runs: [], complete: true });
});

test("a listing without --since stops at the limit or at GitHub's cap and reports whether it saw every run", () => {
  const start = Date.UTC(2026, 8, 22);
  const all = Array.from({ length: 1200 }, (_, index) => listedRun(index + 1, start + index * 60_000));
  const now = start + 1300 * 60_000;
  const capped = listCompletedRuns("o/r", {}, { limit: 1000, now }, fakeListing(all).read);
  expect(capped).toMatchObject({ complete: false });
  expect(capped.runs).toHaveLength(1000);
  const few = fakeListing([...all.slice(0, 40), listedRun(5000, start + 50 * 60_000, "queued")]);
  const listed = listCompletedRuns("o/r", { branch: "main" }, { limit: 100, now }, few.read);
  expect(listed).toMatchObject({ complete: true });
  expect(listed.runs).toHaveLength(40);
  expect(listed.runs[0]).toEqual({ id: 40, event: "push", attempt: 1, conclusion: "success", createdAt: all[39]!.createdAt, startedAt: all[39]!.createdAt, updatedAt: all[39]!.updatedAt });
  // Bounded by creation time, so a run that starts while the listing pages cannot shift a page.
  expect(few.urls).toEqual([`repos/o/r/actions/runs?per_page=100&branch=main&created=${encodeURIComponent(`<=${new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z")}`)}&page=1`]);
  // A limit reached exactly on the last run still reports a complete listing.
  expect(listCompletedRuns("o/r", {}, { limit: 40, now }, fakeListing(all.slice(0, 40)).read).complete).toBe(true);
});

test("--json exports one workflow's runs, reads each listed attempt's own jobs and, when asked, job logs", () => {
  const listed = (id: number, attempt = 1, conclusion = "success") => ({ id, status: "completed", event: "pull_request", attempt, conclusion, createdAt: at(0), startedAt: at(0), updatedAt: at(10) });
  const f = githubFixture({
    exportPages: { 1: { total: 2, runs: [listed(11), listed(12, 2, "failure")] } },
    attempts: { "11/attempts/1": [{ ...job(1, "Lint", 1, 4), createdAt: at(0) }, job(2, "CI gate", 4, 5)], "12/attempts/2": [job(3, "Lint", 1, 2, "failure"), job(4, "Docs", 0, 0, "skipped")] },
    log,
  });
  const result = f.timings(["--json", "--workflow", "ci.yml", "--gate", "CI gate", "--limit", "5", "--turbo-cache"]);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(Object.keys(report)).toEqual(["schemaVersion", "repo", "workflow", "branch", "event", "gate", "since", "limit", "turboCache", "listed", "skipped", "complete", "summary", "runs"]);
  expect(report).toMatchObject({ schemaVersion: 1, repo: "o/r", workflow: "ci.yml", gate: "CI gate", since: null, limit: 5, turboCache: true, listed: 2, skipped: 0, complete: true });
  expect(report.summary).toMatchObject({ runs: 1, reruns: 1, conclusions: { failure: 1, success: 1 }, wallMs: { p50: 300_000 }, turbo: { hit: 6, miss: 3, bypass: 0 } });
  // Runs are newest first, then by id.
  expect(report.runs.map((item: { id: number }) => item.id)).toEqual([12, 11]);
  expect(report.runs[1].jobs[0]).toEqual({ id: 1, name: "Lint", lane: "Lint", conclusion: "success", startedAt: at(1), completedAt: at(4), durationMs: 180_000, queueMs: 60_000, turbo: { hit: 2, miss: 1, bypass: 0 } });
  const reads = f.calls().flat().filter(arg => /\/(jobs|logs)\b/.test(arg));
  // Every run's jobs are read before any log, and skipped jobs' logs are never read.
  expect(reads).toEqual([
    "repos/o/r/actions/runs/12/attempts/2/jobs?per_page=100", "repos/o/r/actions/runs/11/attempts/1/jobs?per_page=100",
    "repos/o/r/actions/jobs/3/logs", "repos/o/r/actions/jobs/1/logs", "repos/o/r/actions/jobs/2/logs",
  ]);
}, 20_000);

test("--json counts an expired log as null, waits out a rate limit, stops on any other log failure, and checks --gate before reading logs", () => {
  const listed = { id: 11, status: "completed", event: "push", attempt: 1, conclusion: "success", createdAt: at(0), startedAt: at(0), updatedAt: at(10) };
  const state = { exportPages: { 1: { total: 1, runs: [listed] } }, attempts: { "11/attempts/1": [job(1, "Lint", 1, 4), job(2, "CI gate", 4, 5)] }, log, logErrors: { 1: "gh: Not Found (HTTP 404)" } };
  const expired = githubFixture(state).timings(["--json", "--workflow", "ci.yml", "--turbo-cache"]);
  expect(expired.status).toBe(0);
  expect(JSON.parse(expired.stdout).runs[0].jobs.map((item: { turbo: unknown }) => item.turbo)).toEqual([null, { hit: 2, miss: 1, bypass: 0 }]);
  const forbidden = githubFixture({ ...state, logErrors: { 2: "gh: Resource not accessible by integration (HTTP 403)" } }).timings(["--json", "--workflow", "ci.yml", "--turbo-cache"]);
  expect(forbidden.status).toBe(1);
  expect(forbidden.stderr).toContain("HTTP 403");
  expect(forbidden.stdout).toBe("");
  // A rate limit pauses until GitHub's reset time and reads again instead of losing the export.
  const limitedFixture = githubFixture({ ...state, logErrors: {}, rateLimitedOnce: 2 });
  const limited = limitedFixture.timings(["--json", "--workflow", "ci.yml", "--turbo-cache"]);
  expect(limited.status).toBe(0);
  expect(limited.stderr).toContain("GitHub rate limit reached; waiting");
  expect(JSON.parse(limited.stdout).summary.turbo).toEqual({ hit: 4, miss: 2, bypass: 0 });
  expect(limitedFixture.calls().filter(call => call.some(arg => arg.endsWith("/jobs/2/logs")))).toHaveLength(2);
  const typo = githubFixture(state);
  const wrongGate = typo.timings(["--json", "--workflow", "ci.yml", "--gate", "CI Gate", "--turbo-cache"]);
  expect(wrongGate.status).toBe(1);
  expect(wrongGate.stderr).toContain("No run had a job named 'CI Gate'");
  expect(typo.calls().flat().some(arg => arg.endsWith("/logs"))).toBe(false);
}, 20_000);

test("only a 404 or 410 from GitHub means a resource is gone", () => {
  expect(goneFromGitHub(Object.assign(new Error("Command failed"), { stderr: "gh: Not Found (HTTP 404)\n" }))).toBe(true);
  expect(goneFromGitHub(Object.assign(new Error("Command failed"), { stderr: Buffer.from("gh: Gone (HTTP 410)") }))).toBe(true);
  expect(goneFromGitHub(new Error("gh: API rate limit exceeded (HTTP 403)"))).toBe(false);
  expect(goneFromGitHub(new Error("gh: Server Error (HTTP 500)"))).toBe(false);
  expect(goneFromGitHub("HTTP 4040")).toBe(false);
});

test("--json refuses other modes' options and a missing workflow before calling GitHub", () => {
  const f = githubFixture({});
  for (const args of [["--json"], ["--json", "--workflow", "ci.yml", "--run", "1"], ["--json", "--workflow", "ci.yml", "--threshold", "2"], ["--json", "--workflow", "ci.yml", "--since", "2026-13-01"], ["--json", "--workflow", "ci.yml", "--limit", "1001"], ["--since", "2026-09-22"], ["--turbo-cache"], ["--known", "known.json"], ["--jsonl"], ["--json", "--json", "--workflow", "ci.yml"]]) {
    const result = f.timings(args);
    expect(result.status, args.join(" ")).toBe(1);
  }
  expect(() => f.calls()).toThrow();
}, 20_000);

test("parseKnownRuns accepts arrays, store objects, and JSONL, ignores unfinished runs, and checks turbo presence under --turbo-cache", () => {
  const fromArray = parseKnownRuns(JSON.stringify([{ id: 1, attempt: 1 }, { id: 2, attempt: 2, conclusion: "failure" }, { id: 3, attempt: 1, conclusion: null }, { id: 4, attempt: 1, status: "in_progress", conclusion: "success" }]), "arr.json", false);
  expect(fromArray.repo).toBeNull();
  expect(fromArray.workflow).toBeNull();
  expect(fromArray.gate).toBeUndefined();
  expect([...fromArray.keys]).toEqual(["1:1", "2:2"]);

  const storeText = JSON.stringify({
    schemaVersion: 1,
    repo: "o/r",
    workflow: "ci.yml",
    gate: "CI gate",
    runs: [
      // Omitted turbo: unread under --turbo-cache.
      { id: 10, attempt: 1, conclusion: "success" },
      // Explicit turbo: null (e.g. expired logs or no executed jobs) counts as known under --turbo-cache.
      { id: 11, attempt: 1, conclusion: "success", turbo: null },
      { id: 12, attempt: 1, conclusion: "success", turbo: { hit: 2, miss: 1, bypass: 0 } },
      { id: 13, attempt: 1, conclusion: "" },
    ],
  });
  const withoutTurbo = parseKnownRuns(storeText, "store.json", false);
  expect(withoutTurbo.repo).toBe("o/r");
  expect(withoutTurbo.workflow).toBe("ci.yml");
  expect(withoutTurbo.gate).toBe("CI gate");
  expect([...withoutTurbo.keys]).toEqual(["10:1", "11:1", "12:1"]);
  const withTurbo = parseKnownRuns(storeText, "store.json", true);
  expect([...withTurbo.keys]).toEqual(["11:1", "12:1"]);

  // An export explicitly marked turboCache: false skips nothing when --turbo-cache is requested.
  const nonTurboExport = JSON.stringify({ repo: "o/r", workflow: "ci.yml", gate: null, turboCache: false, runs: [{ id: 10, attempt: 1, conclusion: "success", turbo: null }] });
  expect([...parseKnownRuns(nonTurboExport, "export.json", true).keys]).toEqual([]);
  expect([...parseKnownRuns(nonTurboExport, "export.json", false).keys]).toEqual(["10:1"]);

  // Empty file yields zero known runs so resuming an early interrupted stream works cleanly.
  expect(parseKnownRuns("", "empty.jsonl", false)).toEqual({ repo: null, workflow: null, gate: undefined, keys: new Set() });
  expect(parseKnownRuns("   \n", "blank.jsonl", true)).toEqual({ repo: null, workflow: null, gate: undefined, keys: new Set() });

  // JSONL input (including a single line, per-run metadata, or a truncated final line from an interrupted stream) parses cleanly.
  const singleJsonl = `${JSON.stringify({ type: "run", repo: "o/r", workflow: "ci.yml", gate: "CI gate", run: { id: 21, attempt: 1, conclusion: "success" } })}\n`;
  const parsedSingle = parseKnownRuns(singleJsonl, "one.jsonl", false);
  expect(parsedSingle).toMatchObject({ repo: "o/r", workflow: "ci.yml", gate: "CI gate" });
  expect([...parsedSingle.keys]).toEqual(["21:1"]);
  const truncatedJsonl = `${JSON.stringify({ type: "run", repo: "o/r", workflow: "ci.yml", gate: "CI gate", run: { id: 21, attempt: 1, conclusion: "success", turbo: null } })}\n{"type":"run","run":{"id":22`;
  const parsedJsonl = parseKnownRuns(truncatedJsonl, "partial.jsonl", true);
  expect(parsedJsonl.repo).toBe("o/r");
  expect(parsedJsonl.workflow).toBe("ci.yml");
  expect(parsedJsonl.gate).toBe("CI gate");
  expect([...parsedJsonl.keys]).toEqual(["21:1"]);

  for (const bad of ["{", "123", JSON.stringify({ runs: "nope" }), JSON.stringify([{ id: 0, attempt: 1 }]), JSON.stringify([{ id: 1, attempt: 0 }]), JSON.stringify({ repo: 1, runs: [] }), JSON.stringify({ gate: 1, runs: [] }), JSON.stringify([{ id: 1, attempt: 1, conclusion: 42 }]), JSON.stringify([{ id: 1, attempt: 1, turbo: "bad" }]), `${singleJsonl}corrupt\n`]) {
    expect(() => parseKnownRuns(bad, "bad.json", false), bad).toThrow("--known file");
  }
});

test("--json --known skips stored finished attempts, still fetches new attempts and runs, and resolves relative to cwd", () => {
  const listed = (id: number, attempt = 1, conclusion = "success") => ({ id, status: "completed", event: "pull_request", attempt, conclusion, createdAt: at(0), startedAt: at(0), updatedAt: at(10) });
  const f = githubFixture({
    exportPages: { 1: { total: 3, runs: [listed(11, 1), listed(12, 2, "failure"), listed(13, 1)] } },
    attempts: {
      "12/attempts/2": [job(3, "Lint", 1, 2, "failure")],
      "13/attempts/1": [job(4, "Lint", 1, 3), job(5, "CI gate", 3, 4)],
    },
    log,
  });
  // Run from an unrelated cwd with `--repo` to verify `--known` resolves relative to invocation cwd.
  const callerDir = mkdtempSync(path.join(tmpdir(), "ci-known-caller-")); directories.push(callerDir);
  writeFileSync(path.join(callerDir, "known.json"), JSON.stringify({
    repo: "o/r",
    workflow: "ci.yml",
    gate: "CI gate",
    runs: [
      { id: 11, attempt: 1, conclusion: "success", turbo: { hit: 2, miss: 1, bypass: 0 } },
      // Earlier attempt 1 of run 12 does not skip attempt 2.
      { id: 12, attempt: 1, conclusion: "failure" },
      // Unfinished run 13 is not skipped.
      { id: 13, attempt: 1, conclusion: null },
    ],
  }));
  const result = f.runCli(["--repo", f.root, "ci", "timings", "--json", "--workflow", "ci.yml", "--gate", "CI gate", "--known", "known.json"], callerDir);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ listed: 3, skipped: 1, complete: true });
  expect(report.runs.map((item: { id: number; attempt: number }) => `${item.id}:${item.attempt}`)).toEqual(["13:1", "12:2"]);
  const jobReads = f.calls().flat().filter(arg => /\/attempts\/\d+\/jobs/.test(arg));
  expect(jobReads).toEqual([
    "repos/o/r/actions/runs/13/attempts/1/jobs?per_page=100",
    "repos/o/r/actions/runs/12/attempts/2/jobs?per_page=100",
  ]);

  // With --turbo-cache, an omitted turbo key is re-fetched while turbo counts or explicit turbo: null stay skipped.
  const fTurbo = githubFixture({
    exportPages: { 1: { total: 3, runs: [listed(11, 1), listed(14, 1), listed(16, 1)] } },
    attempts: { "14/attempts/1": [job(6, "Lint", 1, 2)] },
    log,
  });
  const turboKnown = path.join(callerDir, "turbo-known.json");
  writeFileSync(turboKnown, JSON.stringify([
    { id: 11, attempt: 1, conclusion: "success", turbo: { hit: 2, miss: 1, bypass: 0 } },
    { id: 14, attempt: 1, conclusion: "success" },
    { id: 16, attempt: 1, conclusion: "success", turbo: null },
  ]));
  const turboRes = fTurbo.timings(["--json", "--workflow", "ci.yml", "--turbo-cache", "--known", turboKnown]);
  expect(turboRes.status).toBe(0);
  expect(JSON.parse(turboRes.stdout)).toMatchObject({ listed: 3, skipped: 2 });
  expect(fTurbo.calls().flat().filter(arg => /\/(jobs|logs)\b/.test(arg))).toEqual([
    "repos/o/r/actions/runs/14/attempts/1/jobs?per_page=100",
    "repos/o/r/actions/jobs/6/logs",
  ]);

  // When --known skips runs and the remaining delta has only a gate-less/cancelled run, --gate warns on stderr without failing.
  const fCancelled = githubFixture({
    exportPages: { 1: { total: 2, runs: [listed(11, 1), listed(15, 1, "cancelled")] } },
    attempts: { "15/attempts/1": [job(7, "Lint", 1, 2, "cancelled")] },
  });
  const cancelledRes = fCancelled.timings(["--json", "--workflow", "ci.yml", "--gate", "CI gate", "--known", turboKnown]);
  expect(cancelledRes.status).toBe(0);
  expect(cancelledRes.stderr).toContain("none of the 1 fetched run(s) had a job named 'CI gate' (1 known run(s) skipped)");
  expect(JSON.parse(cancelledRes.stdout)).toMatchObject({ listed: 2, skipped: 1, runs: [{ id: 15, wallMs: null }] });
}, 20_000);

test("--json --known rejects missing, symlinked, or mismatched files cleanly", () => {
  const f = githubFixture({});
  const missing = f.timings(["--json", "--workflow", "ci.yml", "--known", path.join(f.root, "missing.json")]);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("--known file not found");
  expect(() => f.calls()).toThrow();

  const real = path.join(f.root, "real.json");
  const link = path.join(f.root, "link.json");
  writeFileSync(real, "[]");
  symlinkSync(real, link);
  const linked = f.timings(["--json", "--workflow", "ci.yml", "--known", link]);
  expect(linked.status).toBe(1);
  expect(linked.stderr).toContain("not a regular file");
  expect(() => f.calls()).toThrow();

  const wrongRepo = path.join(f.root, "wrong-repo.json");
  writeFileSync(wrongRepo, JSON.stringify({ repo: "other/repo", workflow: "ci.yml", runs: [] }));
  expect(f.timings(["--json", "--workflow", "ci.yml", "--known", wrongRepo]).stderr).toContain("describes 'other/repo', not 'o/r'");

  const wrongWf = path.join(f.root, "wrong-wf.json");
  writeFileSync(wrongWf, JSON.stringify({ repo: "o/r", workflow: "deploy.yml", runs: [] }));
  expect(f.timings(["--json", "--workflow", "ci.yml", "--known", wrongWf]).stderr).toContain("describes workflow 'deploy.yml', not 'ci.yml'");

  const wrongGate = path.join(f.root, "wrong-gate.json");
  writeFileSync(wrongGate, JSON.stringify({ repo: "o/r", workflow: "ci.yml", gate: "Other gate", runs: [] }));
  expect(f.timings(["--json", "--workflow", "ci.yml", "--gate", "CI gate", "--known", wrongGate]).stderr).toContain('used gate "Other gate", not "CI gate"');
}, 20_000);

test("--json --jsonl streams each fetched run followed by a matching summary line, including --turbo-cache and gate buffering", () => {
  const listed = (id: number, attempt = 1, conclusion = "success") => ({ id, status: "completed", event: "pull_request", attempt, conclusion, createdAt: at(0), startedAt: at(0), updatedAt: at(10) });
  // Ordering by id desc puts gate-less run 14 first, exercising buffering until run 13 confirms `CI gate`.
  const state = {
    exportPages: { 1: { total: 3, runs: [listed(11), listed(14, 2, "failure"), listed(13)] } },
    attempts: {
      "11/attempts/1": [{ ...job(1, "Lint", 1, 4), createdAt: at(0) }, job(2, "CI gate", 4, 5)],
      "14/attempts/2": [job(3, "Lint", 1, 2, "failure")],
      "13/attempts/1": [job(4, "Lint", 1, 3), job(5, "CI gate", 3, 4)],
    },
    log,
  };
  const f = githubFixture(state);
  const knownFile = path.join(f.root, "known.json");
  writeFileSync(knownFile, JSON.stringify([{ id: 13, attempt: 1, turbo: { hit: 1, miss: 0, bypass: 0 } }]));
  const jsonResult = f.timings(["--json", "--workflow", "ci.yml", "--gate", "CI gate", "--known", knownFile]);
  const jsonlResult = f.timings(["--json", "--jsonl", "--workflow", "ci.yml", "--gate", "CI gate", "--known", knownFile]);
  expect(jsonResult.status).toBe(0);
  expect(jsonlResult.status).toBe(0);
  const expected = JSON.parse(jsonResult.stdout);
  const lines = jsonlResult.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(lines).toHaveLength(3);
  expect(lines[0]).toEqual({ type: "run", repo: "o/r", workflow: "ci.yml", gate: "CI gate", run: expected.runs[0] });
  expect(lines[1]).toEqual({ type: "run", repo: "o/r", workflow: "ci.yml", gate: "CI gate", run: expected.runs[1] });
  const { runs: _runs, ...expectedHeaderAndSummary } = expected;
  expect(lines[2]).toEqual({ type: "summary", ...expectedHeaderAndSummary });

  // Combining --jsonl with --turbo-cache buffers leading gate-less run 14 until run 13 confirms `CI gate`, preserves order [14, 13, 11], and matches plain --json --turbo-cache.
  const fTurbo = githubFixture(state);
  const jsonTurbo = fTurbo.timings(["--json", "--workflow", "ci.yml", "--gate", "CI gate", "--turbo-cache"]);
  const jsonlTurbo = fTurbo.timings(["--json", "--jsonl", "--workflow", "ci.yml", "--gate", "CI gate", "--turbo-cache"]);
  expect(jsonTurbo.status).toBe(0);
  expect(jsonlTurbo.status).toBe(0);
  const expectedTurbo = JSON.parse(jsonTurbo.stdout);
  const turboLines = jsonlTurbo.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(turboLines).toHaveLength(4);
  expect(turboLines.slice(0, 3)).toEqual(expectedTurbo.runs.map((item: unknown) => ({ type: "run", repo: "o/r", workflow: "ci.yml", gate: "CI gate", run: item })));
  expect(turboLines.slice(0, 3).map((item: { run: { id: number } }) => item.run.id)).toEqual([14, 13, 11]);
  const { runs: _turboRuns, ...expectedTurboSummary } = expectedTurbo;
  expect(turboLines[3]).toEqual({ type: "summary", ...expectedTurboSummary });

  // Resuming from an interrupted --jsonl stream (run lines only, no summary) still enforces --gate consistency.
  const partialJsonl = path.join(f.root, "partial.jsonl");
  writeFileSync(partialJsonl, `${JSON.stringify(turboLines[0])}\n`);
  const mismatchedResume = f.timings(["--json", "--workflow", "ci.yml", "--gate", "Other gate", "--known", partialJsonl]);
  expect(mismatchedResume.status).toBe(1);
  expect(mismatchedResume.stderr).toContain('used gate "CI gate", not "Other gate"');

  // When --gate is set and no run executed any job, buffered runs flush at EOF cleanly.
  const noJobsFixture = githubFixture({
    exportPages: { 1: { total: 1, runs: [listed(20, 1, "skipped")] } },
    attempts: { "20/attempts/1": [job(9, "Docs", 0, 0, "skipped")] },
  });
  const noJobsRes = noJobsFixture.timings(["--json", "--jsonl", "--workflow", "ci.yml", "--gate", "CI gate"]);
  expect(noJobsRes.status).toBe(0);
  const noJobsLines = noJobsRes.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(noJobsLines).toHaveLength(2);
  expect(noJobsLines[0]).toMatchObject({ type: "run", repo: "o/r", workflow: "ci.yml", gate: "CI gate", run: { id: 20, wallMs: null } });
  expect(noJobsLines[1]).toMatchObject({ type: "summary", listed: 1, skipped: 0, complete: true });

  // A bad --gate with skipped === 0 fails with nothing written to stdout and zero job logs read.
  const badFixture = githubFixture(state);
  const badGate = badFixture.timings(["--json", "--jsonl", "--workflow", "ci.yml", "--gate", "CI Gate", "--turbo-cache"]);
  expect(badGate.status).toBe(1);
  expect(badGate.stderr).toContain("No run had a job named 'CI Gate'");
  expect(badGate.stdout).toBe("");
  expect(badFixture.calls().flat().some(arg => arg.endsWith("/logs"))).toBe(false);

  // Streaming without --gate emits every run and summary cleanly with no gate warning.
  const noGateRes = githubFixture(state).timings(["--json", "--jsonl", "--workflow", "ci.yml"]);
  expect(noGateRes.status).toBe(0);
  expect(noGateRes.stderr).toBe("");
  const noGateLines = noGateRes.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(noGateLines).toHaveLength(4);
  expect(noGateLines[0]).toMatchObject({ type: "run", gate: null, run: { id: 14 } });
  expect(noGateLines[3]).toMatchObject({ type: "summary", gate: null, listed: 3, skipped: 0, complete: true });

  // With --known skipping runs and no fetched run matching --gate, --jsonl warns on stderr, exits 0, and emits summary.
  const skippedNoGate = githubFixture({
    exportPages: { 1: { total: 2, runs: [listed(11), listed(14, 2, "failure")] } },
    attempts: { "14/attempts/2": [job(3, "Lint", 1, 2, "failure")] },
  });
  const knownOne = path.join(skippedNoGate.root, "known-one.json");
  writeFileSync(knownOne, JSON.stringify([{ id: 11, attempt: 1 }]));
  const warnRes = skippedNoGate.timings(["--json", "--jsonl", "--workflow", "ci.yml", "--gate", "CI gate", "--known", knownOne]);
  expect(warnRes.status).toBe(0);
  expect(warnRes.stderr).toContain("none of the 1 fetched run(s) had a job named 'CI gate' (1 known run(s) skipped)");
  const warnLines = warnRes.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(warnLines).toHaveLength(2);
  expect(warnLines[0]).toMatchObject({ type: "run", gate: "CI gate", run: { id: 14, wallMs: null } });
  expect(warnLines[1]).toMatchObject({ type: "summary", listed: 2, skipped: 1, complete: true });
}, 20_000);

test("jsonlStreamTransition covers buffering, streaming, gate confirmation, and EOF outcomes", () => {
  const mkItem = (id: number, hasExecuted: boolean): BufferedRunItem => {
    const itemJobs = hasExecuted ? [job(id * 10, "Lint", 1, 2)] : [job(id * 10, "Docs", 0, 0, "skipped")];
    return {
      run: { id, event: "push", attempt: 1, conclusion: "success", createdAt: at(0), startedAt: at(0), updatedAt: at(2) },
      jobs: itemJobs,
      executed: executedJobs(itemJobs),
    };
  };
  const emptyItem = mkItem(1, false);
  const execNoGate = mkItem(2, true);
  const execGate = mkItem(3, true);

  // Buffering: gate-less runs accumulate; first gate run flushes all buffered + current and enters streaming/confirmed.
  let state: JsonlStreamState = { status: "buffering", pending: [], sawExecutedJobs: false };
  let step = jsonlStreamTransition(state, { type: "fetched", item: emptyItem, hasGate: false });
  expect(step).toEqual({ state: { status: "buffering", pending: [emptyItem], sawExecutedJobs: false }, flush: [], gateMissing: false });
  step = jsonlStreamTransition(step.state, { type: "fetched", item: execNoGate, hasGate: false });
  expect(step).toEqual({ state: { status: "buffering", pending: [emptyItem, execNoGate], sawExecutedJobs: true }, flush: [], gateMissing: false });
  // EOF while buffering after seeing executed jobs flags gateMissing without flushing.
  expect(jsonlStreamTransition(step.state, { type: "eof" })).toEqual({ state: step.state, flush: [], gateMissing: true });
  // Confirming the gate flushes buffered items in order plus the confirming run.
  step = jsonlStreamTransition(step.state, { type: "fetched", item: execGate, hasGate: true });
  expect(step).toEqual({ state: { status: "streaming", gate: "confirmed", sawExecutedJobs: true }, flush: [emptyItem, execNoGate, execGate], gateMissing: false });
  expect(jsonlStreamTransition(step.state, { type: "eof" })).toEqual({ state: step.state, flush: [], gateMissing: false });

  // Buffering EOF with zero executed jobs flushes pending runs without flagging gateMissing.
  const onlyEmpty = jsonlStreamTransition({ status: "buffering", pending: [], sawExecutedJobs: false }, { type: "fetched", item: emptyItem, hasGate: false }).state;
  expect(jsonlStreamTransition(onlyEmpty, { type: "eof" })).toEqual({
    state: { status: "streaming", gate: "notRequired", sawExecutedJobs: false },
    flush: [emptyItem],
    gateMissing: false,
  });

  // Streaming without gate requirement never flags gateMissing.
  state = { status: "streaming", gate: "notRequired", sawExecutedJobs: false };
  step = jsonlStreamTransition(state, { type: "fetched", item: execNoGate, hasGate: false });
  expect(step).toEqual({ state: { status: "streaming", gate: "notRequired", sawExecutedJobs: true }, flush: [execNoGate], gateMissing: false });
  expect(jsonlStreamTransition(step.state, { type: "eof" })).toEqual({ state: step.state, flush: [], gateMissing: false });

  // Streaming awaiting gate (when --known skipped runs): flags gateMissing at EOF iff executed jobs ran without the gate.
  state = { status: "streaming", gate: "awaiting", sawExecutedJobs: false };
  const awaitingEmpty = jsonlStreamTransition(state, { type: "fetched", item: emptyItem, hasGate: false });
  expect(jsonlStreamTransition(awaitingEmpty.state, { type: "eof" }).gateMissing).toBe(false);
  const awaitingExec = jsonlStreamTransition(awaitingEmpty.state, { type: "fetched", item: execNoGate, hasGate: false });
  expect(jsonlStreamTransition(awaitingExec.state, { type: "eof" }).gateMissing).toBe(true);
  const confirmed = jsonlStreamTransition(awaitingExec.state, { type: "fetched", item: execGate, hasGate: true });
  expect(confirmed.state).toEqual({ status: "streaming", gate: "confirmed", sawExecutedJobs: true });
  expect(jsonlStreamTransition(confirmed.state, { type: "eof" }).gateMissing).toBe(false);
});
