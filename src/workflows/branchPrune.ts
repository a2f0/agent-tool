import { readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config";
import { remoteBranchHead, resolveRepositoryGitUrl } from "../git/prContext";
import { deleteLocalBranch, deleteRemoteBranch, localBranchOid, switchToUpdatedDefault } from "./branchRefs";
import { assert, clean, flag, git, graphql, head, json, nativeBranch, oid, option, output, read, repository, type Page } from "./core";

/** A same-repository PR whose head is the branch, as GitHub reports it. */
export interface BranchPr { number: number; state: string; headRefOid: string; url: string }

/** What GitHub says about one branch, and the PRs opened from it, newest first. */
export interface BranchFacts {
  name: string;
  oid: string;
  committedDate: string | null;
  /** Classic protection or an active ruleset that forbids deleting it. */
  protected: boolean;
  prs: BranchPr[];
  /** False when the branch has more PRs than one page reports. */
  prsComplete: boolean;
}

export interface PruneContext { defaultBranch: string; exempt: string[]; openPrBases: Set<string> }

/**
 * Why a branch stays: the default or an exempt branch, protected, an open PR's head or base, a
 * long-lived branch that merged more than once (`shared`), commits pushed after its last PR
 * (`moved`), commits on no PR and not on the default branch (`unmerged`), or facts GitHub did not
 * fully report (`unread`).
 */
export type KeepReason = "default" | "exempt" | "protected" | "open-pr" | "pr-base" | "shared" | "moved" | "unmerged" | "unread";
/**
 * Why a branch can go: its last PR merged or closed at the branch's tip (GitHub keeps those commits
 * on the PR, which can restore the branch), or it holds nothing the default branch lacks.
 */
export type PruneReason = "merged" | "closed" | "contained";
export type Verdict = { action: "keep"; reason: KeepReason } | { action: "delete"; reason: PruneReason; pr: BranchPr | null };

/**
 * Decide one branch. A branch with no PR is compared with the default branch only when
 * nothing else keeps it, so `aheadBy` (commits the default branch lacks) is read lazily.
 */
export function classifyBranch(branch: BranchFacts, context: PruneContext, aheadBy: () => number | null): Verdict {
  const keep = (reason: KeepReason): Verdict => ({ action: "keep", reason });
  if (branch.name === context.defaultBranch) return keep("default");
  if (context.exempt.includes(branch.name)) return keep("exempt");
  if (branch.protected) return keep("protected");
  if (branch.prs.some(pr => pr.state === "OPEN")) return keep("open-pr");
  // Deleting the base of an open PR would close that PR.
  if (context.openPrBases.has(branch.name)) return keep("pr-base");
  if (!branch.prsComplete) return keep("unread");
  if (branch.prs.filter(pr => pr.state === "MERGED").length > 1) return keep("shared");
  const atTip = branch.prs.filter(pr => pr.headRefOid === branch.oid);
  const merged = atTip.find(pr => pr.state === "MERGED");
  if (merged) return { action: "delete", reason: "merged", pr: merged };
  const closed = atTip.find(pr => pr.state === "CLOSED");
  if (closed) return { action: "delete", reason: "closed", pr: closed };
  if (branch.prs.length) return keep("moved");
  const ahead = aheadBy();
  if (ahead === null) return keep("unread");
  return ahead === 0 ? { action: "delete", reason: "contained", pr: null } : keep("unmerged");
}

interface RefNode {
  name: string;
  branchProtectionRule: { pattern: string } | null;
  rules: { nodes: { type: string }[] } | null;
  target: { oid: string; committedDate?: string } | null;
  associatedPullRequests: { totalCount: number; nodes: (BranchPr & { isCrossRepository: boolean })[] };
}
interface RepositoryRefs { deleteBranchOnMerge: boolean; defaultBranchRef: { name: string; target: { oid: string } } | null; refs: Page<RefNode> }

const REFS_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){deleteBranchOnMerge defaultBranchRef{name target{oid}} refs(refPrefix:"refs/heads/",first:50,after:$cursor){nodes{name branchProtectionRule{pattern} rules(first:50){nodes{type}} target{oid ... on Commit{committedDate}} associatedPullRequests(first:20,orderBy:{field:CREATED_AT,direction:DESC}){totalCount nodes{number state headRefOid url isCrossRepository}}} pageInfo{hasNextPage endCursor}}}}`;
const OPEN_BASES_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:100,after:$cursor){nodes{baseRefName} pageInfo{hasNextPage endCursor}}}}`;

/** Every node of a paginated GraphQL connection. */
function allPages<T, D>(query: string, variables: Record<string, string>, connection: (data: D) => Page<T>, first?: (data: D) => void): T[] {
  const nodes: T[] = [];
  let cursor: string | undefined;
  do {
    const data = graphql<D>(query, { ...variables, ...(cursor ? { cursor } : {}) });
    if (!cursor) first?.(data);
    const page = connection(data);
    assert(Array.isArray(page.nodes), "Invalid GitHub page.");
    nodes.push(...page.nodes);
    assert(!page.pageInfo.hasNextPage || !!page.pageInfo.endCursor && page.pageInfo.endCursor !== cursor, "Invalid pagination cursor.");
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor! : undefined;
  } while (cursor);
  return nodes;
}

export interface BranchReport { name: string; oid: string; committedDate: string | null; action: Verdict["action"]; reason: KeepReason | PruneReason; pr: BranchPr | null; aheadBy?: number }

/** Classify every branch of the repository on GitHub. */
export function scanBranches(repo: string, exempt: string[]): { defaultBranch: string; deleteBranchOnMerge: boolean; branches: BranchReport[] } {
  const [owner, name] = repo.split("/") as [string, string];
  let meta: Omit<RepositoryRefs, "refs"> | undefined;
  const refs = allPages<RefNode, { repository: RepositoryRefs }>(REFS_QUERY, { owner, name }, data => data.repository.refs, data => { meta = data.repository; });
  assert(meta?.defaultBranchRef, "Could not read the repository's default branch.");
  const { name: defaultBranch, target: { oid: defaultOid } } = meta.defaultBranchRef;
  const openPrBases = new Set(allPages<{ baseRefName: string }, { repository: { pullRequests: Page<{ baseRefName: string }> } }>(OPEN_BASES_QUERY, { owner, name }, data => data.repository.pullRequests).map(pr => pr.baseRefName));
  const context: PruneContext = { defaultBranch, exempt, openPrBases };
  const branches = refs.flatMap((ref): BranchReport[] => {
    if (!ref.target) return [];
    const facts: BranchFacts = {
      name: ref.name, oid: ref.target.oid, committedDate: ref.target.committedDate ?? null,
      protected: !!ref.branchProtectionRule || (ref.rules?.nodes ?? []).some(rule => rule.type === "DELETION"),
      prs: ref.associatedPullRequests.nodes.filter(pr => !pr.isCrossRepository).map(({ number, state, headRefOid, url }) => ({ number, state, headRefOid, url })),
      prsComplete: ref.associatedPullRequests.totalCount <= ref.associatedPullRequests.nodes.length,
    };
    let aheadBy: number | undefined;
    const verdict = classifyBranch(facts, context, () => {
      const compare = json<{ ahead_by: unknown }>(["api", `repos/${repo}/compare/${defaultOid}...${facts.oid}`, "--jq", "{ahead_by: .ahead_by}"]);
      aheadBy = typeof compare.ahead_by === "number" ? compare.ahead_by : undefined;
      return aheadBy ?? null;
    });
    return [{ name: facts.name, oid: facts.oid, committedDate: facts.committedDate, action: verdict.action, reason: verdict.reason, pr: verdict.action === "delete" ? verdict.pr : facts.prs[0] ?? null, ...(aheadBy === undefined ? {} : { aheadBy }) }];
  });
  return { defaultBranch, deleteBranchOnMerge: meta.deleteBranchOnMerge, branches };
}

type PruneOutcome = { name: string; outcome: "deleted" | "absent" | "moved" } | { name: string; outcome: "failed"; error: string };

/** `branch prune [--apply]`: delete branches on GitHub that no PR or unmerged work still needs. */
export function pruneCommand(args: string[]): number {
  const apply = flag(args, "--apply");
  assert(!args.length, "Usage: branch prune [--apply]");
  const repo = repository().nameWithOwner;
  const scan = scanBranches(repo, loadConfig().branch.exempt);
  const prune = scan.branches.filter(branch => branch.action === "delete");
  const keep = scan.branches.filter(branch => branch.action === "keep");
  const summary = { repo, defaultBranch: scan.defaultBranch, deleteBranchOnMerge: scan.deleteBranchOnMerge, prune, keep };
  if (!apply) { output({ ...summary, applied: false }); return 0; }
  const url = resolveRepositoryGitUrl(repo);
  const results = prune.map((branch): PruneOutcome => {
    try {
      const live = remoteBranchHead(url, branch.name);
      if (live !== branch.oid) return { name: branch.name, outcome: live ? "moved" : "absent" };
      return { name: branch.name, outcome: deleteRemoteBranch(repo, url, branch.name, branch.oid) ? "deleted" : "absent" };
    } catch (error) { return { name: branch.name, outcome: "failed", error: (error as Error).message }; }
  });
  output({ ...summary, applied: true, results });
  return results.some(result => result.outcome === "failed") ? 1 : 0;
}

interface AbandonPr extends BranchPr { isCrossRepository: boolean }

/**
 * `branch abandon <branch> <head> [--body-file file] [--apply]`: retire work that is no longer
 * needed, such as a fix another session already shipped. It closes the branch's open PR with the
 * body as its comment, deletes the branch on GitHub, and, when the checkout holds the branch,
 * returns it to the updated default branch and deletes the local branch, all only at `head`.
 */
export function abandonCommand(args: string[], invoked: string): number {
  const apply = flag(args, "--apply");
  const bodyFile = option(args, "--body-file");
  assert(args.length === 2 && nativeBranch(args[0]!), "Usage: branch abandon <branch> <head> [--body-file file] [--apply]");
  const name = args[0]!;
  const expected = oid(args[1]!);
  const repo = repository();
  const defaultBranch = repo.defaultBranchRef.name;
  assert(name !== defaultBranch && !loadConfig().branch.exempt.includes(name), `Refusing to abandon ${name}: it is the default or an exempt branch.`);
  const prs = json<AbandonPr[]>(["pr", "list", "-R", repo.nameWithOwner, "--head", name, "--state", "all", "--json", "number,state,headRefOid,url,isCrossRepository", "--limit", "100"]).filter(pr => !pr.isCrossRepository);
  const merged = prs.find(pr => pr.state === "MERGED" && pr.headRefOid === expected);
  assert(!merged, `PR #${merged?.number} merged ${expected}; prune it with repo cleanup instead.`);
  const open = prs.filter(pr => pr.state === "OPEN");
  assert(open.length <= 1, `Branch ${name} heads ${open.length} open PRs; close them by hand.`);
  const pr = open[0];
  if (pr) assert(pr.headRefOid === expected, `Open PR #${pr.number} is at ${pr.headRefOid}, not ${expected}; inspect it before abandoning.`);
  const body = bodyFile === undefined ? undefined : readFileSync(path.resolve(invoked, bodyFile), "utf8").trim();
  assert(!pr || body, `Closing PR #${pr?.number} needs --body-file saying why, such as the change that superseded it.`);
  const url = resolveRepositoryGitUrl(repo.nameWithOwner);
  const remote = remoteBranchHead(url, name);
  assert(!remote || remote === expected, `Remote branch ${name} is at ${remote}, not ${expected}; inspect it before abandoning.`);
  const onBranch = git(["branch", "--show-current"]) === name;
  if (onBranch) { clean(); assert(head() === expected, `Checkout has commits beyond ${expected}; preserve them or abandon the newer head.`); }
  const local = localBranchOid(name);
  const plan = {
    repo: repo.nameWithOwner, branch: name, head: expected, defaultBranch, closePr: pr ? { number: pr.number, url: pr.url } : null,
    remoteBranch: remote ? "delete" : "absent", localBranch: local === null ? "absent" : local === expected ? "delete" : "keep", switchToDefault: onBranch,
  };
  if (!apply) { output({ ...plan, applied: false }); return 0; }
  const completed: string[] = [];
  try {
    if (pr) { closePullRequest(repo.nameWithOwner, pr.number, expected, body!); completed.push("closed-pr"); }
    if (deleteRemoteBranch(repo.nameWithOwner, url, name, expected)) completed.push("deleted-remote-branch");
    if (onBranch) { switchToUpdatedDefault(repo.nameWithOwner, defaultBranch); completed.push("updated-default"); }
    if (local === expected) { deleteLocalBranch(name, expected); completed.push("deleted-local-branch"); }
    output({ ...plan, applied: true, completed }); return 0;
  } catch (error) { output({ ...plan, applied: true, completed, error: (error as Error).message }); return 1; }
}

/** Close the PR with a comment, sent once; after a failure, a PR GitHub reports closed counts as closed. */
function closePullRequest(repo: string, number: number, expected: string, body: string): void {
  try { read("gh", ["pr", "close", String(number), "-R", repo, "--comment", body]); } catch (error) {
    const current = json<{ state: string; headRefOid: string }>(["pr", "view", String(number), "-R", repo, "--json", "state,headRefOid"]);
    if (current.state !== "CLOSED" || current.headRefOid !== expected) throw error;
  }
}
