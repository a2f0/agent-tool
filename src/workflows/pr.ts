import { execFileSync, spawnSync } from "node:child_process";
import { gitEnvironment } from "../git/environment";
import { appendFileSync, closeSync, constants as fsConstants, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { createLog } from "../commands/logFile";
import { DEFAULT_LIMITS, logTail, outputLimit } from "../commands/output";
import { loadConfig } from "../config";
import { githubBranchHead, resolveFreshBaseRef, resolvePr, type PrIdentity } from "../git/prContext";
import { boundedTimeout } from "../system/boundedCalls";
import { retryGitHubResult } from "../system/githubRetry";
import { assertMergeChecks } from "../pr/mergeChecks";
import { assertStrictBaseFreshness } from "../pr/baseFreshness";
import {
  collectBranchReviewSummary,
  parsePrReviewSummary,
  resolveBranchCommits,
  upsertPrReviewSummary,
} from "../review/prSummary";
import { syncReviewsBestEffort } from "../review/sync";
import { baseFreshness, behindReason, cancelRuns, type BaseFreshness } from "./prFreshness";
import { resolvePullRequestMergeTarget, squashMerge, type PullRequestMergeTarget } from "../pr/squashMerge";
import { planVersions } from "../version/bumpVersions";
import { assert, clean, currentBranch, git, graphql, head, json, oid, option, flag, output, poll, timeoutOptions, type Page } from "./core";

export interface PullRequest {
  number: number; url: string; state: string; title: string; headRefName: string; headRefOid: string;
  baseRefName: string; baseRefOid: string; isDraft: boolean; mergeable: string; mergeStateStatus: string;
  isCrossRepository: boolean; mergeCommit: { oid: string } | null;
}
export function pullRequest(number?: string, repo?: string): PullRequest {
  return json<PullRequest>(["pr", "view", ...(number ? [number] : []), ...(repo ? ["-R", repo] : []), "--json", "number,url,state,title,headRefName,headRefOid,baseRefName,baseRefOid,isDraft,mergeable,mergeStateStatus,isCrossRepository,mergeCommit"]);
}
interface Check { name: string; state: string; workflow: string }
interface CheckSnapshot { ok: boolean; waiting: boolean; headOid: string; checks: Check[]; reason: string | null }
const NOT_FAILED = ["SUCCESS", "SKIPPED", "NEUTRAL", "PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"];

/** Default timeout for a single `gh run view --log-failed` call. Mutable for tests. */
export const FAILED_JOB_LOG_LIMIT = { timeoutMs: 120_000 };

function readCheckSnapshot(pr: { prNumber: string; repo: string }, expected: string): { snapshot: CheckSnapshot; pr: PullRequest } {
  const initial = json<{ headRefOid: string; statusCheckRollup: unknown[] }>(["pr", "view", pr.prNumber, "-R", pr.repo, "--json", "headRefOid,statusCheckRollup"]);
  assert(initial.headRefOid === expected, "PR HEAD changed while waiting; review the new commit.");
  assert(Array.isArray(initial.statusCheckRollup), "Could not read checks.");
  const checks = initial.statusCheckRollup.length ? json<Check[]>(["pr", "checks", pr.prNumber, "-R", pr.repo, "--json", "name,state,workflow"]) : [];
  assert(Array.isArray(checks), "Could not read checks.");
  const after = pullRequest(pr.prNumber, pr.repo);
  assert(after.headRefOid === expected && after.state === "OPEN", "PR HEAD or state changed while waiting.");
  try {
    assertMergeChecks(JSON.stringify({ headRefOid: expected, checks }), expected);
    return { snapshot: { ok: true, waiting: false, headOid: expected, checks, reason: null }, pr: after };
  } catch (error) {
    const requiredSkippedOrNeutral = loadConfig().merge.requiredChecks.some(required => {
      const matches = checks.filter(check => check.name === required.name && (required.workflow === undefined || check.workflow === required.workflow));
      return matches.length > 0 && matches.every(check => check.state === "SKIPPED" || check.state === "NEUTRAL");
    });
    const failed = requiredSkippedOrNeutral || checks.some(check => !NOT_FAILED.includes(check.state));
    return { snapshot: { ok: false, waiting: !failed, headOid: expected, checks, reason: (error as Error).message }, pr: after };
  }
}

/** Each failed GitHub Actions job of the PR head, saved to a private log with a bounded tail. */
export function failedJobLogs(pr: { prNumber: string; repo: string }, expected: string, limits = DEFAULT_LIMITS) {
  const view = json<{ headRefOid: string }>(["pr", "view", pr.prNumber, "-R", pr.repo, "--json", "headRefOid"]);
  assert(view.headRefOid === expected, "PR HEAD differs from the requested head; pass --head with the PR's commit.");
  const checks = json<(Check & { link: string })[]>(["pr", "checks", pr.prNumber, "-R", pr.repo, "--json", "name,state,workflow,link"]);
  assert(Array.isArray(checks), "Could not read checks.");
  const failed = checks.filter(check => !NOT_FAILED.includes(check.state)).map(check => {
    const job = check.link?.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
    if (!job) return { ...check, log: null, note: "Not a GitHub Actions job; follow its link." };
    const { log, fd } = createLog("agent-tool-ci-");
    closeSync(fd);
    let timeout = boundedTimeout(FAILED_JOB_LOG_LIMIT.timeoutMs);
    const result = retryGitHubResult(() => {
      timeout = boundedTimeout(FAILED_JOB_LOG_LIMIT.timeoutMs);
      const out = openSync(log, fsConstants.O_WRONLY | fsConstants.O_TRUNC, 0o600);
      try {
        return spawnSync(
          "gh",
          ["run", "view", job[1]!, "-R", pr.repo, "--job", job[2]!, "--log-failed"],
          {
            stdio: ["ignore", out, "pipe"],
            encoding: "utf8",
            env: gitEnvironment(),
            maxBuffer: 8 * 1024 * 1024,
            timeout,
            killSignal: "SIGKILL",
          },
        );
      } finally {
        closeSync(out);
      }
    });
    if (result.stderr) appendFileSync(log, result.stderr);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      appendFileSync(log, `gh run view did not finish within ${Math.ceil(timeout / 1000)} seconds; stopped it.\n`);
    } else if (result.error) {
      appendFileSync(log, `${result.error.message}\n`);
    }
    const tail = logTail(log, limits);
    return { ...check, runId: Number(job[1]), jobId: Number(job[2]), ok: !result.error && result.status === 0, log, tail: tail.text, truncated: tail.truncated };
  });
  // A push while reading would label another commit's logs with the requested head.
  assert(json<{ headRefOid: string }>(["pr", "view", pr.prNumber, "-R", pr.repo, "--json", "headRefOid"]).headRefOid === expected, "PR HEAD changed while reading logs; read them again for the new head.");
  return failed;
}

/** GitHub computes mergeability after the base moves; wait briefly instead of failing on UNKNOWN. */
function readyPullRequest(identity: { prNumber: string; repo: string }, initial?: PullRequest, attempts = 5, delayMs = 2000): PullRequest {
  let pr = initial ?? pullRequest(identity.prNumber, identity.repo);
  for (let attempt = 1; attempt < attempts && (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN"); attempt++) {
    Bun.sleepSync(delayMs);
    pr = pullRequest(identity.prNumber, identity.repo);
  }
  return pr;
}

function notReady(pr: PullRequest, baseBranch: string, strict: boolean): string {
  const state = `${pr.state}/${pr.mergeable}/${pr.mergeStateStatus}`;
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") return `PR conflicts with ${baseBranch} (${state}); integrate the base, resolve the conflict, validate, review, and push again.`;
  if (pr.mergeStateStatus === "BEHIND") return strict
    ? `PR is behind ${baseBranch} (${state}); integrate the base, validate, review, and push again.`
    : `GitHub still requires an up-to-date branch (${state}) although merge.requireStrictBaseFreshness is false; integrate the base, or turn off the up-to-date requirement in ${baseBranch}'s protection or ruleset.`;
  if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN") return `GitHub has not computed mergeability yet (${state}); run preflight again shortly.`;
  return `PR is not ready to merge (${state}).`;
}

interface PreflightResult {
  readonly report: {
    ok: true;
    repo: string;
    pr: number;
    url: string;
    headOid: string;
    baseBranch: string;
    baseOid: string;
    liveBaseOid: string;
    baseMoved: boolean;
    strictBaseFreshness: boolean;
    checks: Check[];
  };
  readonly target: PullRequestMergeTarget;
  readonly strict: boolean;
}

/**
 * Read-only merge readiness. `reviewedBase` is the base the review covered,
 * or null for `pr merge`, which supplies the base it just fetched in
 * `options.fetchedLiveBase` alongside its resolved `options.identity`. With
 * `merge.requireStrictBaseFreshness` the live base must equal the reviewed one
 * and the head must contain it. Without it a base that moved since review is
 * accepted: the reviewed head is still the PR head, its checks pass, GitHub
 * reports no conflict, and configured package versions must still be current
 * against the live base, since two merges taking the same version would leave
 * the second unpublishable.
 */
function runPreflight(
  expectedHead: string,
  baseBranch: string,
  reviewedBase: string | null,
  options?: { fetchedLiveBase?: string; identity?: PrIdentity },
): PreflightResult {
  oid(expectedHead); if (reviewedBase !== null) oid(reviewedBase); clean();
  assert(head() === expectedHead, "Local HEAD differs from reviewed HEAD.");
  const config = loadConfig();
  const strict = config.merge.requireStrictBaseFreshness;
  const identity = options?.identity ?? resolvePr();
  const branch = currentBranch();
  const pr = readyPullRequest(identity);
  assert(pr.headRefOid === expectedHead && pr.headRefName === branch, "PR does not match the current branch and reviewed HEAD.");
  assert(pr.baseRefName === baseBranch, `Pull request base changed from '${baseBranch}' to '${pr.baseRefName}'; revalidate and re-review before merging.`);
  // Specific structural blockers fail immediately; generic non-CLEAN states (BLOCKED, UNSTABLE, etc.)
  // are checked after readCheckSnapshot so failing or pending CI checks report actionable diagnostics first.
  assert(
    pr.state === "OPEN" && !pr.isDraft && pr.mergeable === "MERGEABLE"
      && pr.mergeStateStatus !== "DIRTY" && pr.mergeStateStatus !== "BEHIND"
      && pr.mergeStateStatus !== "UNKNOWN" && pr.mergeStateStatus !== "DRAFT",
    notReady(pr, baseBranch, strict),
  );
  const liveBase = options?.fetchedLiveBase ?? githubBranchHead(identity.repo, baseBranch);
  assert(liveBase, `Could not read the live ${baseBranch} branch of ${identity.repo}.`);
  const baseOid = reviewedBase ?? liveBase;
  if (strict) {
    assert(liveBase === baseOid, "Live base differs from reviewed base; integrate, validate and review again.");
    assert(git(["merge-base", expectedHead, baseOid]) === baseOid, "Reviewed HEAD does not include the reviewed base.");
    assertStrictBaseFreshness(identity.repo, baseBranch);
  } else if (reviewedBase !== null) {
    assert(git(["merge-base", expectedHead, reviewedBase]) === reviewedBase, "Reviewed HEAD does not include the reviewed base.");
  }
  const { snapshot: checks, pr: afterChecksPr } = readCheckSnapshot(identity, expectedHead);
  assert(checks.ok, checks.reason ?? "Checks have not passed.");
  assert(afterChecksPr.baseRefName === baseBranch, `Pull request base changed from '${baseBranch}' to '${afterChecksPr.baseRefName}'; revalidate and re-review before merging.`);
  // Always verify post-check mergeability from the already-fetched afterChecksPr (no extra view unless UNKNOWN),
  // catching both UNSTABLE/BLOCKED -> CLEAN transitions and PRs that became CONFLICTING/DIRTY/DRAFT during checks.
  const latestPr = readyPullRequest(identity, afterChecksPr);
  assert(latestPr.headRefOid === expectedHead && latestPr.headRefName === branch, "PR head changed during preflight.");
  assert(
    latestPr.state === "OPEN" && !latestPr.isDraft && latestPr.mergeable === "MERGEABLE" && latestPr.mergeStateStatus === "CLEAN",
    notReady(latestPr, baseBranch, strict),
  );
  // Explicit version policy opts in; unversioned repositories need no manifest.
  if (config.versions.packages !== null) {
    const versionBase = strict ? baseOid : liveBase;
    // Preflight is read-only, so it never fetches; `pr merge` fetched the live base before calling it.
    assert(versionBase === baseOid || spawnSync("git", ["cat-file", "-e", `${versionBase}^{commit}`], { stdio: "ignore", env: gitEnvironment() }).status === 0, `The live ${baseBranch} ${versionBase} moved since review and is not in this clone; fetch it with \`agent-tool repo context --fetch\`, then run preflight again to check package versions against it.`);
    assert(planVersions(process.cwd(), versionBase).every(plan => plan.headVersion === plan.targetVersion), strict || versionBase === reviewedBase
      ? "Package versions are stale against the reviewed base."
      : `Package versions are stale against the live ${baseBranch} ${versionBase}; another merge took this version. Integrate the base, prepare versions, validate, and review again.`);
    // A merge that landed while checks were read may have taken the same version; check against it instead.
    if (!strict) {
      const settled = githubBranchHead(identity.repo, baseBranch);
      assert(settled === liveBase, `The live ${baseBranch} moved from ${liveBase} to ${settled || "nothing"} during preflight; run it again so package versions are checked against the new base.`);
    }
  }
  // Resolve the GraphQL merge target last so base branch, merge queue, auto-merge, and head
  // are verified immediately before any merge mutation without a duplicate target query.
  const target = resolvePullRequestMergeTarget(identity, baseBranch);
  assert(target.headOid === expectedHead, "PR head changed during preflight.");
  assert(head() === expectedHead, "Local HEAD changed during preflight.");
  return {
    report: { ok: true, repo: identity.repo, pr: pr.number, url: pr.url, headOid: expectedHead, baseBranch, baseOid, liveBaseOid: liveBase, baseMoved: liveBase !== baseOid, strictBaseFreshness: strict, checks: checks.checks },
    target,
    strict,
  };
}

export function preflight(expectedHead: string, baseBranch: string, reviewedBase: string | null): unknown {
  return runPreflight(expectedHead, baseBranch, reviewedBase).report;
}

function warnStderr(message: string): void {
  try { writeSync(2, `${message}\n`); } catch {}
}

function refreshPrReviewSummaryAfterMerge(
  rootDir: string,
  identity: { prNumber: string; repo: string; branch: string },
  baseOid: string,
  expectedHead: string,
): void {
  try {
    const { commits, mergeBase } = resolveBranchCommits(rootDir, baseOid, expectedHead);
    const summary = collectBranchReviewSummary({
      repo: identity.repo,
      branch: identity.branch,
      commits,
      mergeBase,
      prNumber: Number(identity.prNumber),
    });
    if (!summary || (summary.runs === 0 && summary.carried === 0)) return;
    const view = json<{ body: string }>(["pr", "view", identity.prNumber, "-R", identity.repo, "--json", "body"]);
    const currentBody = typeof view.body === "string" ? view.body : "";
    const upserted = upsertPrReviewSummary(currentBody, summary);
    if (upserted.status === "unchanged") {
      if (upserted.warning) warnStderr(`agent-tool pr merge review summary warning: ${upserted.warning}`);
      return;
    }
    const edit = spawnSync(
      "gh",
      ["pr", "edit", identity.prNumber, "-R", identity.repo, "--body-file", "-"],
      { input: upserted.body, encoding: "utf8", env: gitEnvironment() },
    );
    if (edit.status !== 0) {
      const detail = (edit.stderr || edit.stdout || "").trim();
      warnStderr(`agent-tool pr merge review summary warning: gh pr edit failed${detail ? `: ${detail}` : "."}`);
    }
  } catch (error) {
    warnStderr(
      `agent-tool pr merge review summary warning: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Merge a reviewed HEAD only after every preflight gate passes against the
 * freshly fetched live base: a skipped, failed, or stale preflight run never
 * leads to a merge. The reviewed HEAD and base branch are required, so no
 * merge path skips preflight.
 */
export async function mergeReviewedHead(
  rootDir: string,
  subject: string | undefined,
  expectedHead: string,
  baseBranch: string,
  invokedDir?: string,
): Promise<number> {
  assert(!!expectedHead && !!baseBranch, "Merge requires a reviewed HEAD and a base branch.");
  oid(expectedHead);
  clean();
  assert(head() === expectedHead, "Local HEAD differs from reviewed HEAD.");
  const identity = resolvePr();
  const baseOid = resolveFreshBaseRef(identity.repo, baseBranch);
  // Under the strict policy the fetched base is the one the head must contain; otherwise it is only the live base.
  const strict = loadConfig(rootDir).merge.requireStrictBaseFreshness;
  let verified: PreflightResult;
  try {
    verified = runPreflight(expectedHead, baseBranch, strict ? baseOid : null, { fetchedLiveBase: baseOid, identity });
  } catch (error) {
    throw new Error(`Refusing to merge: preflight failed against live ${baseBranch} ${baseOid}: ${(error as Error).message}`);
  }
  // Bind the merge to the branch and target that just passed preflight.
  const status = squashMerge(rootDir, subject, expectedHead, baseBranch, {
    pr: identity,
    mergeTarget: verified.target,
    expectedHeadOid: expectedHead,
    strictBaseFreshness: verified.strict,
  });
  if (status === 0) {
    refreshPrReviewSummaryAfterMerge(rootDir, identity, baseOid, expectedHead);
    await syncReviewsBestEffort({ checkoutDirs: [rootDir], invokedDir });
  }
  return status;
}

interface Comment { id: string; databaseId: number; body: string; url: string; author: { login: string } | null }
interface Thread { id: string; isResolved: boolean; isOutdated: boolean; path: string; line: number | null; comments: Page<Comment> }
const commentFields = "nodes { id databaseId body url author { login } } pageInfo { hasNextPage endCursor }";
export function reviewThreads(pr: { prNumber: string; repo: string }): Thread[] {
  const [owner, name] = pr.repo.split("/") as [string, string];
  const threads: Thread[] = [];
  let cursor: string | undefined;
  do {
    const data = graphql<{ repository: { pullRequest: { reviewThreads: Page<Thread> } } }>(`query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){nodes{id isResolved isOutdated path line comments(first:100){${commentFields}}} pageInfo{hasNextPage endCursor}}}}}`, { owner, name, number: Number(pr.prNumber), ...(cursor ? { cursor } : {}) });
    const page = data.repository.pullRequest.reviewThreads;
    assert(Array.isArray(page.nodes), "Invalid review thread page.");
    threads.push(...page.nodes);
    assert(!page.pageInfo.hasNextPage || !!page.pageInfo.endCursor && page.pageInfo.endCursor !== cursor, "Invalid thread pagination cursor.");
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor! : undefined;
  } while (cursor);
  for (const thread of threads) {
    let page = thread.comments;
    const seen = new Set<string>();
    while (page.pageInfo.hasNextPage) {
      const after = page.pageInfo.endCursor;
      assert(after && !seen.has(after), "Invalid comment pagination cursor."); seen.add(after);
      const data = graphql<{ node: { comments: Page<Comment> } }>(`query($id:ID!,$cursor:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$cursor){${commentFields}}}}}`, { id: thread.id, cursor: after });
      page = data.node.comments;
      thread.comments.nodes.push(...page.nodes);
    }
    thread.comments.pageInfo = page.pageInfo;
  }
  return threads;
}

function threadsCommand(args: string[], invoked = process.cwd()): number {
  const action = args.shift();
  const identity = resolvePr();
  if (action === "list") { assert(!args.length, "Usage: pr threads list"); output({ ...identity, threads: reviewThreads(identity) }); return 0; }
  if (action === "reply") {
    const bodyFile = option(args, "--body-file");
    assert(args.length === 1 && /^\d+$/.test(args[0]!), "Usage: pr threads reply <comment-id> [--body-file <file>] (otherwise stdin)");
    const body = readFileSync(bodyFile === undefined ? 0 : path.resolve(invoked, bodyFile), "utf8");
    assert(body.trim(), "Reply body is empty.");
    const comment = json<{ pull_request_url: string }>(["api", `repos/${identity.repo}/pulls/comments/${args[0]}`]);
    assert(comment.pull_request_url.endsWith(`/repos/${identity.repo}/pulls/${identity.prNumber}`), "Comment belongs to another PR.");
    output(JSON.parse(execFileSync("gh", ["api", "--method", "POST", `repos/${identity.repo}/pulls/${identity.prNumber}/comments/${args[0]}/replies`, "--input", "-"], { input: JSON.stringify({ body }), encoding: "utf8", env: gitEnvironment(), maxBuffer: 64 * 1024 * 1024 }))); return 0;
  }
  assert(action === "resolve" && args.length === 1, "Usage: pr threads resolve <thread-id>");
  const thread = reviewThreads(identity).find(thread => thread.id === args[0]);
  assert(thread, "Thread does not belong to this PR.");
  if (thread.isResolved) { output({ id: thread.id, isResolved: true, changed: false }); return 0; }
  output(graphql("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}", { id: thread.id }, true)); return 0;
}

function prReviewsCommand(args: string[]): number {
  const action = args.shift();
  const requirePresent = flag(args, "--require");
  assert(action === "check" && args.length === 0, "Usage: pr reviews check [--require]");
  const identity = resolvePr();
  const pr = json<{ body: string; headRefOid: string; baseRefName: string; baseRefOid: string }>([
    "pr",
    "view",
    identity.prNumber,
    "-R",
    identity.repo,
    "--json",
    "body,headRefOid,baseRefName,baseRefOid",
  ]);
  const parsed = parsePrReviewSummary(typeof pr.body === "string" ? pr.body : "");
  const { commits, mergeBase } = resolveBranchCommits(process.cwd(), pr.baseRefOid || `origin/${pr.baseRefName}`, pr.headRefOid);
  const local = collectBranchReviewSummary({
    repo: identity.repo,
    branch: identity.branch,
    commits,
    mergeBase,
    prNumber: Number(identity.prNumber),
  });
  const recordedIds = new Set(parsed.status === "valid" ? parsed.payload.entries.map((e) => e.id) : []);
  const missingLocalIds = local ? local.entries.filter((e) => !recordedIds.has(e.id)).map((e) => e.id) : [];

  if (parsed.status === "invalid") {
    output({
      ...identity,
      ok: false,
      present: true,
      valid: false,
      summary: null,
      error: parsed.error,
      missingLocalIds,
    });
    return 1;
  }
  if (parsed.status === "absent") {
    const ok = !requirePresent;
    output({
      ...identity,
      ok,
      present: false,
      valid: true,
      summary: null,
      error: ok ? null : "PR body does not contain an agent-tool:reviews summary block.",
      missingLocalIds,
    });
    return ok ? 0 : 1;
  }
  output({
    ...identity,
    ok: true,
    present: true,
    valid: true,
    summary: parsed.payload,
    error: null,
    missingLocalIds,
  });
  return 0;
}

export async function prWorkflowCommand(args: string[], invoked = process.cwd()): Promise<number> {
  const action = args.shift();
  if (action === "threads") return threadsCommand(args, invoked);
  if (action === "reviews") return prReviewsCommand(args);
  if (action === "context") {
    assert(!args.length, "Usage: pr context");
    const identity = resolvePr(); const pr = pullRequest(identity.prNumber, identity.repo);
    output({ repo: identity.repo, ...pr, liveBaseOid: githubBranchHead(identity.repo, pr.baseRefName), localHeadOid: head() }); return 0;
  }
  if (action === "preflight") { assert(args.length === 3, "Usage: pr preflight <reviewed-head> <base-branch> <reviewed-base>"); output(preflight(args[0]!, args[1]!, args[2]!)); return 0; }
  if (action === "logs") {
    const expected = option(args, "--head") ?? head();
    const maxBytes = option(args, "--max-bytes"), tailLines = option(args, "--tail-lines");
    const limits = { maxBytes: maxBytes ? outputLimit("--max-bytes", maxBytes) : DEFAULT_LIMITS.maxBytes, tailLines: tailLines ? outputLimit("--tail-lines", tailLines) : DEFAULT_LIMITS.tailLines };
    assert(!args.length, "Usage: pr logs [--head <oid>] [--max-bytes N] [--tail-lines N]"); oid(expected);
    const identity = resolvePr();
    output({ ...identity, headOid: expected, failed: failedJobLogs(identity, expected, limits) }); return 0;
  }
  if (action === "cancel-runs") {
    const expected = option(args, "--head");
    assert(expected && !args.length, "Usage: pr cancel-runs --head <oid>"); oid(expected);
    const identity = resolvePr(); const pr = pullRequest(identity.prNumber, identity.repo);
    assert(!pr.isCrossRepository, "Cancelling runs supports same-repository PRs only.");
    // The current head's runs are its only CI; cancel them only once it can no longer merge as is,
    // which happens only under the strict policy: otherwise a head behind its base still merges.
    const base = pr.headRefOid === expected ? baseFreshness(identity.repo, expected, pr.baseRefName) : null;
    assert(!base || base.behind, "This is the PR's current head and it contains its live base; cancelling would leave it without CI.");
    assert(!base || loadConfig().merge.requireStrictBaseFreshness, "This is the PR's current head; without merge.requireStrictBaseFreshness it merges although its base moved, so cancelling would leave it without CI.");
    const result = cancelRuns(identity.repo, pr.headRefName, expected);
    output({ ...identity, headOid: expected, currentHead: pr.headRefOid, ...(base ? { base } : {}), ...result }); return result.ok ? 0 : 1;
  }
  assert(action === "checks", "Unknown PR workflow command.");
  const wait = flag(args, "--wait");
  const allowBehind = flag(args, "--allow-behind");
  const expected = option(args, "--head") ?? head();
  const { merge } = loadConfig();
  const options = timeoutOptions(args, merge.checksTimeoutSeconds);
  // Without the strict policy a head behind its base still merges, so its CI is worth waiting for.
  const stopBehind = merge.requireStrictBaseFreshness && !allowBehind;
  assert(!args.length, "Usage: pr checks [--wait] [--head <oid>] [--allow-behind] [--timeout seconds] [--interval seconds]"); oid(expected);
  const identity = resolvePr();
  const compared = new Map<string, Map<string, number>>();
  type CheckReport = CheckSnapshot & { behind: boolean; base: BaseFreshness };
  type CheckObservation =
    | { readonly status: "base-unread"; readonly snapshot: CheckSnapshot; readonly baseBranch: string }
    | { readonly status: "base-compared"; readonly report: CheckReport };
  const compareBase = (snapshot: CheckSnapshot, branch: string): CheckReport => {
    if (!compared.has(branch)) compared.set(branch, new Map());
    const base = baseFreshness(identity.repo, expected, branch, compared.get(branch));
    // Under the strict policy a head behind its base cannot ship as reviewed, so waiting on its CI only spends runner time.
    if (base.behind && stopBehind) {
      return { ...snapshot, ok: false, waiting: false, behind: true, base, reason: behindReason(base, expected) };
    }
    return { ...snapshot, behind: base.behind, base };
  };
  const inspect = (): { done: boolean; value: CheckObservation } => {
    // Reuse the post-check PR snapshot for baseRefName instead of issuing a second `gh pr view`.
    const { snapshot, pr } = readCheckSnapshot(identity, expected);
    if (wait && !stopBehind && snapshot.waiting) {
      // Without strict base freshness a head behind its base still merges, so skip per-tick base
      // polling while checks are running and read the live base once checks settle (or on timeout).
      return { done: false, value: { status: "base-unread", snapshot, baseBranch: pr.baseRefName } };
    }
    const report = compareBase(snapshot, pr.baseRefName);
    return { done: !report.waiting, value: { status: "base-compared", report } };
  };
  const finalizeTimeout = (last: CheckObservation): CheckSnapshot | CheckReport => {
    if (last.status === "base-compared") return last.report;
    // Preserve the last pending-check snapshot if the post-deadline base lookup fails transiently or otherwise.
    try { return compareBase(last.snapshot, last.baseBranch); } catch { return last.snapshot; }
  };
  const observation = wait
    ? await poll(inspect, options, finalizeTimeout)
    : inspect().value;
  const result = observation.status === "base-compared" ? observation.report : compareBase(observation.snapshot, observation.baseBranch);
  output({ ...identity, ...result }); return result.ok ? 0 : 1;
}
