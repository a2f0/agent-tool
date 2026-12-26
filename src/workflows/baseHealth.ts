import { loadConfig, type RequiredCheck } from "../config";
import { runRead } from "../git/prContext";
import { TransientGitHubError } from "../system/githubRetry";
import { assert, flag, json, nativeBranch, oid, option, output, pollUntil, repository } from "./core";

/** The health of a branch's tip: one of four closed states. */
export type BaseHealthStatus = "green" | "red" | "pending" | "no-ci";
export type Outcome = "passing" | "failing" | "pending";

export interface WorkflowRun { id: number; workflowId: number; name: string; headSha: string; status: string; conclusion: string | null; url: string; createdAt: string }
export interface CheckRun { name: string; status: string; conclusion: string | null; url: string | null }
export interface Job { id: number; name: string; status: string; conclusion: string | null; url: string }
export interface MergedPull { number: number; title: string; url: string; headRefOid: string; mergeCommit: { oid: string } | null }
export interface OpenPull { number: number; title: string; body: string; url: string }
export interface RangeCommit { sha: string; message: string }

export const DEFAULT_LIMIT = 30;
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 600;
export const DEFAULT_WAIT_INTERVAL_SECONDS = 15;
const PASSING = ["success", "skipped", "neutral"];

/** A finished run passes only with success, skipped, or neutral; cancelled, timed-out, and every other conclusion fail. */
export function outcome(status: string, conclusion: string | null): Outcome {
  if (status !== "completed") return "pending";
  return conclusion !== null && PASSING.includes(conclusion) ? "passing" : "failing";
}

/** Runs order by creation time, then by id, which GitHub assigns increasingly, for runs created in the same second. */
const newer = (a: WorkflowRun, b: WorkflowRun) => a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id);

/**
 * Each workflow's most recent push run on the branch. A workflow whose path
 * filters skipped the tip keeps the state of its last run, so a docs-only
 * merge neither hides nor clears a failure.
 */
export function latestRuns(runs: WorkflowRun[]): WorkflowRun[] {
  const latest = new Map<number, WorkflowRun>();
  for (const run of runs) {
    const current = latest.get(run.workflowId);
    if (!current || newer(run, current)) latest.set(run.workflowId, run);
  }
  return [...latest.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface RequiredState { name: string; workflow: string | null; outcome: Outcome | "missing"; conclusion: string | null; url: string | null }

/** Required checks as reported on the tip; a check absent there (a PR-only job, a path filter) is `missing` and decides nothing. */
export function requiredStates(required: RequiredCheck[], checkRuns: CheckRun[], runs: WorkflowRun[]): RequiredState[] {
  const workflowOf = (url: string | null) => { const id = url?.match(/\/actions\/runs\/(\d+)\//)?.[1]; return id ? runs.find(run => String(run.id) === id)?.name ?? null : null; };
  return required.map(check => {
    // Runs of the configured workflow and runs that cannot be attributed to a listed push run (another event,
    // another app, a run past the window) both count; only runs known to belong to another workflow are left out.
    const matches = checkRuns.filter(run => run.name === check.name && (check.workflow === undefined || [check.workflow, null].includes(workflowOf(run.url))));
    if (!matches.length) return { name: check.name, workflow: check.workflow ?? null, outcome: "missing", conclusion: null, url: null };
    // Several apps or events can report the same name: any failure fails it, then any unfinished run keeps it pending.
    const outcomes = matches.map(run => outcome(run.status, run.conclusion));
    const worst = matches[outcomes.indexOf("failing")] ?? matches[outcomes.indexOf("pending")] ?? matches[0]!;
    return { name: check.name, workflow: check.workflow ?? null, outcome: outcome(worst.status, worst.conclusion), conclusion: worst.conclusion, url: worst.url };
  });
}

/** Any failure makes the tip red; otherwise a branch without push runs has no CI, and unfinished runs keep it pending. */
export function classify(workflows: Outcome[], required: (Outcome | "missing")[]): BaseHealthStatus {
  if ([...workflows, ...required].includes("failing")) return "red";
  if (!workflows.length) return "no-ci";
  if ([...workflows, ...required].includes("pending")) return "pending";
  return "green";
}

/** The latest passing run of the same workflow created before the failing one, if the window holds one. */
export function lastGreen(runs: WorkflowRun[], failing: WorkflowRun): WorkflowRun | null {
  return runs.filter(run => run.workflowId === failing.workflowId && newer(failing, run) && outcome(run.status, run.conclusion) === "passing")
    .sort((a, b) => newer(a, b) ? -1 : newer(b, a) ? 1 : 0)[0] ?? null;
}

export interface Merge { oid: string; subject: string; pr: { number: number; title: string | null; url: string | null; headOid: string | null } | null }

/** Name the PR behind each commit in the breaking range: by merge commit, else by the `(#123)` or merge-commit subject. */
export function breakingMerges(commits: RangeCommit[], merged: MergedPull[]): Merge[] {
  return commits.map(commit => {
    const subject = commit.message.split("\n", 1)[0]!;
    const pull = merged.find(item => item.mergeCommit?.oid === commit.sha);
    if (pull) return { oid: commit.sha, subject, pr: { number: pull.number, title: pull.title, url: pull.url, headOid: pull.headRefOid } };
    const number = subject.match(/\(#(\d+)\)$/)?.[1] ?? subject.match(/^Merge pull request #(\d+)/)?.[1];
    return { oid: commit.sha, subject, pr: number ? { number: Number(number), title: null, url: null, headOid: null } : null };
  });
}

/** Open PRs whose title or body cites a failing run or job by URL or id, so a second session does not duplicate a repair. */
export function openRepairs(pulls: OpenPull[], failing: { runId: number; jobIds: number[] }[]): { number: number; title: string; url: string; references: string[] }[] {
  const ids = failing.flatMap(item => [String(item.runId), ...item.jobIds.map(String)]);
  return pulls.flatMap(pull => {
    const text = `${pull.title}\n${pull.body ?? ""}`;
    const references = ids.filter(id => new RegExp(`(?:^|[^0-9])${id}(?![0-9])`).test(text));
    return references.length ? [{ number: pull.number, title: pull.title, url: pull.url, references }] : [];
  });
}

export interface FailingJob { workflow: string | null; runId: number | null; runUrl: string | null; headOid: string; job: string; jobId: number | null; url: string | null; conclusion: string | null }
export interface WorkflowState { name: string; runId: number; url: string; headOid: string; onTip: boolean; status: string; conclusion: string | null; outcome: Outcome }
export interface BaseHealthReport {
  repo: string;
  branch: string;
  status: BaseHealthStatus;
  tip: { oid: string; hasRuns: boolean };
  inProgress: boolean;
  workflows: WorkflowState[];
  requiredChecks: RequiredState[];
  failingJobs: FailingJob[];
  lastGreen: { oid: string; workflows: string[] } | null;
  breakingRange: { from: string; to: string; merges: Merge[]; truncated: boolean } | null;
  openRepairs: ReturnType<typeof openRepairs>;
  limit: number;
  notes: string[];
}

export type BaseHealthWaitDecision =
  | { readonly status: "settled"; readonly report: BaseHealthReport }
  | { readonly status: "waiting"; readonly report: BaseHealthReport; readonly reason: string };

/** Pure settlement classifier for `repo base-health --wait`. */
export function evaluateBaseHealthWait(
  report: BaseHealthReport,
  expectTip: string | null,
  tipReached: boolean,
): BaseHealthWaitDecision {
  if (expectTip !== null && !tipReached) {
    return {
      status: "waiting",
      report,
      reason: `Expected tip ${expectTip} has not appeared on ${report.branch} yet (current tip: ${report.tip.oid}).`,
    };
  }
  if (report.status === "no-ci") {
    return { status: "settled", report };
  }
  if (report.status === "red") {
    const failingOnTip = report.workflows.some(item => item.outcome === "failing" && item.onTip)
      || report.requiredChecks.some(item => item.outcome === "failing");
    if (failingOnTip || (report.tip.hasRuns && !report.inProgress)) {
      return { status: "settled", report };
    }
    return {
      status: "waiting",
      report,
      reason: report.tip.hasRuns
        ? `Failing workflows on ${report.branch} are from an earlier commit while tip ${report.tip.oid} runs are still in progress.`
        : `Failing workflows on ${report.branch} are from an earlier commit and no push run has started on tip ${report.tip.oid} yet.`,
    };
  }
  if (report.status === "green" && report.tip.hasRuns) {
    return { status: "settled", report };
  }
  const reason = report.status === "pending"
    ? `Workflows or required checks on ${report.branch} are still pending.`
    : `No push run has started on ${report.branch} tip ${report.tip.oid} yet.`;
  return { status: "waiting", report, reason };
}

/**
 * Poll `observe` until base health settles (`red` on tip or after tip runs finish,
 * `no-ci`, or `green` with `tip.hasRuns` on or after `expectTip`) or the timeout expires.
 * On timeout, returns the latest report with `timedOut: true` and an explanatory note.
 */
export async function waitForBaseHealth(
  observe: () => BaseHealthReport,
  options: {
    timeoutMs: number;
    intervalMs: number;
    expectTip?: string | null;
    isTipReached?: (tipOid: string, expectTip: string) => boolean;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<BaseHealthReport & { timedOut: boolean }> {
  const expectTip = options.expectTip ? options.expectTip.toLowerCase() : null;
  const isTipReached = options.isTipReached ?? ((tipOid, expected) => tipOid.toLowerCase() === expected.toLowerCase());
  const outcome = await pollUntil<BaseHealthWaitDecision>(
    () => {
      const report = observe();
      const reached = expectTip === null || isTipReached(report.tip.oid, expectTip);
      const decision = evaluateBaseHealthWait(report, expectTip, reached);
      return { done: decision.status === "settled", value: decision };
    },
    options,
  );
  if (outcome.status === "done") return { ...outcome.value.report, timedOut: false };
  const waitedSeconds = Math.round(options.timeoutMs / 1000);
  const reason = outcome.value.status === "waiting" ? outcome.value.reason : "Base health did not settle.";
  const transientDetail = outcome.transientError
    ? ` Last poll failed transiently (${outcome.transientError.message}); returning the last observed snapshot.`
    : "";
  const timeoutNote = `Timed out after ${waitedSeconds}s waiting for base-health on ${outcome.value.report.branch} to settle: ${reason}${transientDetail} Pass --timeout <seconds> to wait longer.`;
  return { ...outcome.value.report, notes: [...outcome.value.report.notes, timeoutNote], timedOut: true };
}

const encode = (value: string) => value.split("/").map(encodeURIComponent).join("/");

function isExpectedTipReached(repoName: string, tip: string, expectTip: string, cache: Map<string, boolean>): boolean {
  const normalizedTip = tip.toLowerCase();
  const normalizedExpect = expectTip.toLowerCase();
  if (normalizedTip === normalizedExpect) return true;
  const cached = cache.get(normalizedTip);
  if (cached !== undefined) return cached;
  try {
    const compare = json<{ status?: string }>(["api", `repos/${repoName}/compare/${encodeURIComponent(normalizedExpect)}...${encodeURIComponent(normalizedTip)}`, "--jq", "{status}"]);
    const reached = compare.status === "ahead" || compare.status === "identical";
    cache.set(normalizedTip, reached);
    return reached;
  } catch (error) {
    if (error instanceof TransientGitHubError) throw error;
    if (/HTTP 404|Not Found/i.test((error as Error).message)) return false;
    throw error;
  }
}

function observeBaseHealth(name: string, branch: string, limit: number, required: RequiredCheck[]): BaseHealthReport {
  const tip = json<{ sha: string }>(["api", `repos/${name}/branches/${encode(branch)}`, "--jq", "{sha: .commit.sha}"]).sha;
  assert(/^[a-f0-9]{40,64}$/.test(tip), `Could not read the tip of ${name}:${branch}.`);
  const runs = json<WorkflowRun[]>(["api", `repos/${name}/actions/runs?branch=${encodeURIComponent(branch)}&event=push&per_page=${limit}`, "--jq", "[.workflow_runs[] | {id, workflowId: .workflow_id, name, headSha: .head_sha, status, conclusion, url: .html_url, createdAt: .created_at}]"]);
  assert(Array.isArray(runs), "Could not list workflow runs.");
  // Every page, one entry per line, so a failing required check is never past the first page. Required
  // checks are check runs or, for external CI, commit status contexts; the combined status keeps each context's latest.
  const lines = (args: string[]) => runRead("gh", args).split("\n").filter(Boolean).map(line => JSON.parse(line) as CheckRun);
  const checkRuns: CheckRun[] = required.length ? [
    ...lines(["api", "--paginate", `repos/${name}/commits/${tip}/check-runs?per_page=100`, "--jq", ".check_runs[] | {name, status, conclusion, url: .html_url}"]),
    ...lines(["api", "--paginate", `repos/${name}/commits/${tip}/status?per_page=100`, "--jq", '.statuses[] | {name: .context, status: (if .state == "pending" then "in_progress" else "completed" end), conclusion: (if .state == "success" then "success" elif .state == "pending" then null else .state end), url: .target_url}']),
  ] : [];
  const latest = latestRuns(runs);
  const requiredChecks = requiredStates(required, checkRuns, runs);
  const workflows = latest.map(run => ({ name: run.name, runId: run.id, url: run.url, headOid: run.headSha, onTip: run.headSha === tip, status: run.status, conclusion: run.conclusion, outcome: outcome(run.status, run.conclusion) }));
  const status = classify(workflows.map(item => item.outcome), requiredChecks.map(item => item.outcome));
  const notes: string[] = [];
  const tipHasRuns = runs.some(run => run.headSha === tip);
  if (status === "no-ci") notes.push(`No push-triggered workflow ran on ${branch} within the last ${limit} runs; this repository lacks CI on pushes to it.`);
  else if (!tipHasRuns) notes.push(`No push run has started on the tip yet, or path filters skipped it; workflows show their latest run on ${branch}.`);
  const failingRuns = latest.filter(run => outcome(run.status, run.conclusion) === "failing");
  const failingJobs: FailingJob[] = failingRuns.flatMap(run => runRead("gh", ["api", "--paginate", `repos/${name}/actions/runs/${run.id}/jobs?per_page=100`, "--jq", ".jobs[] | {id, name, status, conclusion, url: .html_url}"]).split("\n").filter(Boolean).map(line => JSON.parse(line) as Job)
    .filter(job => outcome(job.status, job.conclusion) === "failing")
    .map(job => ({ workflow: run.name, runId: run.id, runUrl: run.url, headOid: run.headSha, job: job.name, jobId: job.id, url: job.url, conclusion: job.conclusion })));
  // A failing required check outside those runs (another app, or a run beyond the window) is listed by its own link.
  for (const check of requiredChecks.filter(item => item.outcome === "failing" && !failingJobs.some(job => job.url === item.url))) {
    failingJobs.push({ workflow: check.workflow, runId: null, runUrl: null, headOid: tip, job: check.name, jobId: null, url: check.url, conclusion: check.conclusion });
  }
  let green: { oid: string; workflows: string[] } | null = null;
  let breakingRange: { from: string; to: string; merges: Merge[]; truncated: boolean } | null = null;
  let repairs: ReturnType<typeof openRepairs> = [];
  if (status === "red") {
    const greens = failingRuns.map(run => ({ run, green: lastGreen(runs, run) }));
    if (greens.length && greens.every(item => item.green)) {
      // The oldest of the failing workflows' last green runs starts a range that covers all of them.
      const oldest = greens.map(item => item.green!).sort((a, b) => newer(a, b) ? 1 : newer(b, a) ? -1 : 0)[0]!;
      green = { oid: oldest.headSha, workflows: failingRuns.map(run => run.name) };
      const compare = json<{ commits: RangeCommit[] }>(["api", `repos/${name}/compare/${oldest.headSha}...${tip}`, "--jq", "{commits: [.commits[] | {sha, message: .commit.message}]}"]);
      const merged = json<MergedPull[]>(["pr", "list", "-R", name, "--state", "merged", "--base", branch, "--limit", String(limit), "--json", "number,title,url,headRefOid,mergeCommit"]);
      breakingRange = { from: oldest.headSha, to: tip, merges: breakingMerges(compare.commits.slice(0, limit), merged), truncated: compare.commits.length > limit };
    } else if (failingRuns.length) notes.push(`No passing run of ${greens.filter(item => !item.green).map(item => item.run.name).join(", ")} within the last ${limit} push runs; raise --limit to find the breaking range.`);
    const pulls = json<OpenPull[]>(["pr", "list", "-R", name, "--state", "open", "--limit", String(limit), "--json", "number,title,body,url"]);
    // A failing required check outside the listed runs still names its run and job in its link.
    const cited = new Map<number, number[]>(failingRuns.map(run => [run.id, []]));
    for (const job of failingJobs) {
      const link = job.url?.match(/\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/);
      const runId = job.runId ?? (link ? Number(link[1]) : null);
      const jobId = job.jobId ?? (link?.[2] ? Number(link[2]) : null);
      if (runId === null) continue;
      if (!cited.has(runId)) cited.set(runId, []);
      if (jobId !== null) cited.get(runId)!.push(jobId);
    }
    repairs = openRepairs(pulls, [...cited].map(([runId, jobIds]) => ({ runId, jobIds })));
  }
  return { repo: name, branch, status, tip: { oid: tip, hasRuns: tipHasRuns }, inProgress: workflows.some(item => item.outcome === "pending"), workflows, requiredChecks, failingJobs, lastGreen: green, breakingRange, openRepairs: repairs, limit, notes };
}

export async function baseHealthCommand(args: string[]): Promise<number> {
  const branchOption = option(args, "--branch");
  const limitOption = option(args, "--limit");
  const wait = flag(args, "--wait");
  const timeoutOption = option(args, "--timeout");
  const intervalOption = option(args, "--interval");
  const expectTipOption = option(args, "--expect-tip");
  assert(!args.length, "Usage: repo base-health [--branch <name>] [--limit <n>] [--wait] [--timeout <seconds>] [--interval <seconds>] [--expect-tip <oid>]");
  assert(wait || (timeoutOption === undefined && intervalOption === undefined && expectTipOption === undefined), "--timeout, --interval, and --expect-tip require --wait.");
  const limit = Number(limitOption ?? DEFAULT_LIMIT);
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, "--limit must be an integer from 1 to 100.");
  const expectTip = expectTipOption === undefined ? null : oid(expectTipOption).toLowerCase();
  const timeoutSeconds = Number(timeoutOption ?? DEFAULT_WAIT_TIMEOUT_SECONDS);
  const intervalSeconds = Number(intervalOption ?? DEFAULT_WAIT_INTERVAL_SECONDS);
  assert(
    Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0 && timeoutSeconds <= 86400
      && Number.isFinite(intervalSeconds) && intervalSeconds >= 1 && intervalSeconds <= 60,
    "Timeout must be 0–86400 seconds and interval 1–60 seconds.",
  );
  const repo = repository();
  const branch = branchOption ?? repo.defaultBranchRef.name;
  assert(nativeBranch(branch), `Invalid branch name '${branch}'.`);
  const name = repo.nameWithOwner;
  const required = loadConfig().merge.requiredChecks;
  if (!wait) {
    output(observeBaseHealth(name, branch, limit, required));
    return 0;
  }
  const compareCache = new Map<string, boolean>();
  const settled = await waitForBaseHealth(
    () => observeBaseHealth(name, branch, limit, required),
    {
      timeoutMs: timeoutSeconds * 1000,
      intervalMs: intervalSeconds * 1000,
      expectTip,
      isTipReached: (tipOid, expected) => isExpectedTipReached(name, tipOid, expected, compareCache),
    },
  );
  output(settled);
  return settled.timedOut || settled.status === "red" ? 1 : 0;
}
