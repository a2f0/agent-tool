import { readFileSync } from "node:fs";
import path from "node:path";
import { remoteBranchHead, resolveRepositoryGitUrl } from "../git/prContext";
import { deleteLocalBranch, deleteRemoteBranch, localBranchOid, REMOTE_BRANCH_MOVED, switchToUpdatedDefault } from "./branchRefs";
import { assert, clean, flag, git, graphql, head, json, nativeBranch, oid, option, output, read, repository, type Page } from "./core";

/** A same-repository PR whose head is the branch, as GitHub reports it. */
export type PrState = "OPEN" | "CLOSED" | "MERGED";
export interface BranchPr { number: number; state: PrState; headRefOid: string; url: string }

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

/** `conforms` says whether a name passes the repository's branch naming policy; with none, every name does. */
export interface PruneContext { defaultBranch: string; exempt: string[]; openPrBases: Set<string>; conforms: (name: string) => boolean }

/**
 * Why a branch stays: the default or an exempt branch, protected, a name the repository's branch
 * naming policy rejects (`nonconforming`, such as `gh-pages` where agents push only
 * `<type>/<topic>` branches), an open PR's head or base, a long-lived branch (`shared`: it merged more than once, or PRs merged into it), commits pushed
 * after its last PR (`moved`), no PR and nothing the default branch lacks (`contained`, which a
 * branch updated only by direct pushes, such as a deploy branch, can be), commits on no PR and
 * not on the default branch (`unmerged`), or facts GitHub did not fully report (`unread`).
 */
export type KeepReason = "default" | "exempt" | "protected" | "nonconforming" | "open-pr" | "pr-base" | "shared" | "moved" | "contained" | "unmerged" | "unread";
/** Why a branch can go: a PR at its tip merged or closed, so GitHub keeps its commits on the PR, which can restore it. */
export type PruneReason = "merged" | "closed";
/** A kept branch compared with the default branch carries `aheadBy`, the commits the default branch lacks. */
export type Verdict = { action: "keep"; reason: KeepReason; aheadBy?: number } | { action: "delete"; reason: PruneReason; pr: BranchPr };

/** Reads only some branches need, made lazily; null when GitHub could not answer. */
export interface BranchLookups {
  /** Commits the branch has that the default branch lacks. */
  aheadBy(): number | null;
  /** Whether a PR into this branch ever merged, which makes it an integration branch like `staging`. */
  mergedInto(): boolean | null;
}

/** Decide one branch; `lookups` are asked only when nothing earlier decides it. */
export function classifyBranch(branch: BranchFacts, context: PruneContext, lookups: BranchLookups): Verdict {
  const keep = (reason: KeepReason): Verdict => ({ action: "keep", reason });
  if (branch.name === context.defaultBranch) return keep("default");
  if (context.exempt.includes(branch.name)) return keep("exempt");
  if (branch.protected) return keep("protected");
  if (!context.conforms(branch.name)) return keep("nonconforming");
  if (branch.prs.some(pr => pr.state === "OPEN")) return keep("open-pr");
  // Deleting the base of an open PR would close that PR.
  if (context.openPrBases.has(branch.name)) return keep("pr-base");
  if (!branch.prsComplete) return keep("unread");
  if (branch.prs.filter(pr => pr.state === "MERGED").length > 1) return keep("shared");
  const atTip = branch.prs.filter(pr => pr.headRefOid === branch.oid);
  const ended = atTip.find(pr => pr.state === "MERGED") ?? atTip.find(pr => pr.state === "CLOSED");
  if (ended) {
    const integration = lookups.mergedInto();
    if (integration === null) return keep("unread");
    if (integration) return keep("shared");
    return { action: "delete", reason: ended.state === "MERGED" ? "merged" : "closed", pr: ended };
  }
  if (branch.prs.length) return keep("moved");
  const ahead = lookups.aheadBy();
  if (ahead === null) return keep("unread");
  return { action: "keep", reason: ahead === 0 ? "contained" : "unmerged", aheadBy: ahead };
}

/**
 * A ref's protection as GraphQL reports it: a classic rule (`branchProtectionRule` for admins,
 * `refUpdateRule` for every token that can read the repository) and the ruleset rules that apply.
 */
interface RefGuards {
  branchProtectionRule: { pattern: string } | null;
  refUpdateRule?: { allowsDeletions: boolean } | null;
  rules: { nodes: { type: string }[]; pageInfo?: { hasNextPage: boolean } } | null;
}
/**
 * Whether GitHub forbids deleting the branch, or might: a classic protection rule, one that forbids
 * deletion, a ruleset `deletion` rule, or a rule list too long to read whole. Prune and abandon share it.
 */
const deletionProtected = (ref: RefGuards): boolean =>
  !!ref.branchProtectionRule || ref.refUpdateRule?.allowsDeletions === false || !!ref.rules?.pageInfo?.hasNextPage || (ref.rules?.nodes ?? []).some(rule => rule.type === "DELETION");
interface RefNode extends RefGuards {
  name: string;
  target: { oid: string; committedDate?: string } | null;
  associatedPullRequests: { totalCount: number; nodes: (BranchPr & { isCrossRepository: boolean })[] };
}
interface RepositoryRefs { deleteBranchOnMerge: boolean; defaultBranchRef: { name: string; target: { oid: string } } | null; refs: Page<RefNode> }

const REFS_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){deleteBranchOnMerge defaultBranchRef{name target{oid}} refs(refPrefix:"refs/heads/",first:50,after:$cursor){nodes{name branchProtectionRule{pattern} refUpdateRule{allowsDeletions} rules(first:50){nodes{type} pageInfo{hasNextPage}} target{oid ... on Commit{committedDate}} associatedPullRequests(first:20,orderBy:{field:CREATED_AT,direction:DESC}){totalCount nodes{number state headRefOid url isCrossRepository}}} pageInfo{hasNextPage endCursor}}}}`;
const MERGED_INTO_QUERY = `query($owner:String!,$name:String!,$base:String!){repository(owner:$owner,name:$name){pullRequests(baseRefName:$base,states:MERGED,first:1){totalCount}}}`;
const BRANCH_GUARDS_QUERY = `query($owner:String!,$name:String!,$ref:String!,$base:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){branchProtectionRule{pattern} refUpdateRule{allowsDeletions} rules(first:50){nodes{type} pageInfo{hasNextPage}}} pullRequests(baseRefName:$base,states:MERGED,first:1){totalCount}}}`;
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

interface ReportEntry { name: string; committedDate: string | null; pr: BranchPr | null }
/** A branch the scan deletes always has a tip; a kept one may not (`unread`). */
export type PruneEntry = ReportEntry & { action: "delete"; oid: string; reason: PruneReason };
export type BranchReport = PruneEntry | (ReportEntry & { action: "keep"; oid: string | null; reason: KeepReason; aheadBy?: number });

/** Classify every branch of the repository on GitHub. */
export function scanBranches(repo: string, exempt: string[], conforms: (name: string) => boolean): { defaultBranch: string; deleteBranchOnMerge: boolean; branches: BranchReport[] } {
  const [owner, name] = repo.split("/") as [string, string];
  let meta: Omit<RepositoryRefs, "refs"> | undefined;
  const refs = allPages<RefNode, { repository: RepositoryRefs }>(REFS_QUERY, { owner, name }, data => data.repository.refs, data => { meta = data.repository; });
  assert(meta?.defaultBranchRef, "Could not read the repository's default branch.");
  const { name: defaultBranch, target: { oid: defaultOid } } = meta.defaultBranchRef;
  const openPrBases = new Set(allPages<{ baseRefName: string }, { repository: { pullRequests: Page<{ baseRefName: string }> } }>(OPEN_BASES_QUERY, { owner, name }, data => data.repository.pullRequests).map(pr => pr.baseRefName));
  const context: PruneContext = { defaultBranch, exempt, openPrBases, conforms };
  const branches = refs.flatMap((ref): BranchReport[] => {
    if (!ref.target) return [{ name: ref.name, oid: null, committedDate: null, action: "keep", reason: "unread", pr: null }];
    const facts: BranchFacts = {
      name: ref.name, oid: ref.target.oid, committedDate: ref.target.committedDate ?? null,
      protected: deletionProtected(ref),
      prs: ref.associatedPullRequests.nodes.filter(pr => !pr.isCrossRepository).map(({ number, state, headRefOid, url }) => ({ number, state, headRefOid, url })),
      prsComplete: ref.associatedPullRequests.totalCount <= ref.associatedPullRequests.nodes.length,
    };
    const verdict = classifyBranch(facts, context, {
      aheadBy: () => {
        try {
          // One commit per page: only the count is read, not the commit and file lists.
          const compare = json<{ ahead_by: unknown }>(["api", `repos/${repo}/compare/${defaultOid}...${facts.oid}?per_page=1`, "--jq", "{ahead_by: .ahead_by}"]);
          return typeof compare.ahead_by === "number" ? compare.ahead_by : null;
        } catch (error) {
          // GitHub refusing this one comparison, as for unrelated histories, leaves the branch `unread`;
          // any other failure, such as authentication or a spent retry budget, ends the scan.
          if (/\(HTTP (404|422)\)/.test((error as Error).message)) return null;
          throw error;
        }
      },
      mergedInto: () => {
        const count = graphql<{ repository: { pullRequests: { totalCount: unknown } } }>(MERGED_INTO_QUERY, { owner, name, base: facts.name }).repository.pullRequests.totalCount;
        return typeof count === "number" ? count > 0 : null;
      },
    });
    const { name: branchName, oid, committedDate } = facts;
    if (verdict.action === "delete") return [{ name: branchName, oid, committedDate, action: "delete", reason: verdict.reason, pr: verdict.pr }];
    return [{ name: branchName, oid, committedDate, action: "keep", reason: verdict.reason, pr: facts.prs[0] ?? null, ...(verdict.aheadBy === undefined ? {} : { aheadBy: verdict.aheadBy }) }];
  });
  return { defaultBranch, deleteBranchOnMerge: meta.deleteBranchOnMerge, branches };
}

type PruneOutcome = { name: string; outcome: "deleted" | "absent" | "moved" } | { name: string; outcome: "failed"; error: string };

/**
 * `branch prune [--apply]`: delete branches on GitHub whose PR merged or closed at their tip.
 * `exempt` is `branch.exempt` and `conforms` applies the naming policy.
 */
export function pruneCommand(args: string[], exempt: string[], conforms: (name: string) => boolean): number {
  const apply = flag(args, "--apply");
  assert(!args.length, "Usage: branch prune [--apply]");
  const repo = repository().nameWithOwner;
  const scan = scanBranches(repo, exempt, conforms);
  const prune = scan.branches.filter((branch): branch is PruneEntry => branch.action === "delete");
  const keep = scan.branches.filter(branch => branch.action === "keep");
  const summary = { repo, defaultBranch: scan.defaultBranch, deleteBranchOnMerge: scan.deleteBranchOnMerge, prune, keep };
  if (!apply) { output({ ...summary, applied: false }); return 0; }
  const url = resolveRepositoryGitUrl(repo);
  const results = prune.map((branch): PruneOutcome => {
    try {
      const live = remoteBranchHead(url, branch.name);
      if (live !== branch.oid) return { name: branch.name, outcome: live ? "moved" : "absent" };
      // The scan can take minutes; a PR opened or reopened since then would close with the branch.
      assertNoOpenPrs(repo, branch.name);
      return { name: branch.name, outcome: deleteRemoteBranch(repo, url, branch.name, branch.oid, () => assertNoOpenPrs(repo, branch.name)) ? "deleted" : "absent" };
    } catch (error) {
      // A push between the reread and the deletion moves the branch too, and is not a failure.
      if ((error as Error).message === REMOTE_BRANCH_MOVED) return { name: branch.name, outcome: "moved" };
      return { name: branch.name, outcome: "failed", error: (error as Error).message };
    }
  });
  output({ ...summary, applied: true, results });
  return results.some(result => result.outcome === "failed") ? 1 : 0;
}

interface AbandonPr extends BranchPr { isCrossRepository: boolean }

/**
 * GitHub closes the open PRs from or into a branch it deletes, so check for them right before each
 * deletion. `--head` also matches forks' branches of the same name, whose PRs this deletion leaves open.
 */
function assertNoOpenPrs(repo: string, name: string, closed?: number): void {
  // `closed` is a PR abandon just closed, which GitHub's list can still show as open; it counts only once reopened.
  const reopened = (number: number) => json<{ state: PrState }>(["pr", "view", String(number), "-R", repo, "--json", "state"]).state !== "CLOSED";
  const open = [
    ...json<{ number: number; isCrossRepository: boolean }[]>(["pr", "list", "-R", repo, "--head", name, "--state", "open", "--json", "number,isCrossRepository", "--limit", "100"]).filter(pr => !pr.isCrossRepository && (pr.number !== closed || reopened(pr.number))),
    ...openPrsInto(repo, name),
  ];
  assert(!open.length, `Open PR ${open.map(pr => `#${pr.number}`).join(", ")} would close with ${name}; not deleting it.`);
}
const openPrsInto = (repo: string, name: string) => json<{ number: number }[]>(["pr", "list", "-R", repo, "--base", name, "--state", "open", "--json", "number", "--limit", "100"]);
function assertNoPrsInto(repo: string, name: string): void {
  const stacked = openPrsInto(repo, name);
  assert(!stacked.length, `Branch ${name} is the base of open PR ${stacked.map(entry => `#${entry.number}`).join(", ")}; deleting it would close them, so retarget or finish them first.`);
}

/** Another worktree of this repository that has the branch checked out, or null. */
function worktreeHolding(name: string): string | null {
  const here = git(["rev-parse", "--show-toplevel"]);
  let current: string | null = null;
  for (const line of git(["worktree", "list", "--porcelain"]).split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${name}` && current !== null && current !== here) return current;
  }
  return null;
}

/**
 * `branch abandon <branch> <head> [--body-file file] [--apply]`: retire work that is no longer
 * needed, such as a fix another session already shipped. It closes the branch's open PR with the
 * body as its comment, deletes the branch on GitHub, and, when the checkout holds the branch,
 * returns it to the updated default branch and deletes the local branch, all only at `head`.
 */
export function abandonCommand(args: string[], invoked: string, exempt: string[]): number {
  const apply = flag(args, "--apply");
  const bodyFile = option(args, "--body-file");
  assert(args.length === 2 && nativeBranch(args[0]!), "Usage: branch abandon <branch> <head> [--body-file file] [--apply]");
  const name = args[0]!;
  const expected = oid(args[1]!);
  const repo = repository();
  const defaultBranch = repo.defaultBranchRef.name;
  assert(name !== defaultBranch && !exempt.includes(name), `Refusing to abandon ${name}: it is the default or an exempt branch.`);
  const listed = json<AbandonPr[]>(["pr", "list", "-R", repo.nameWithOwner, "--head", name, "--state", "all", "--json", "number,state,headRefOid,url,isCrossRepository", "--limit", "100"]);
  assert(listed.length < 100, `Branch ${name} has 100 or more PRs, more than abandon reads; retire it by hand.`);
  const prs = listed.filter(pr => !pr.isCrossRepository);
  const merged = prs.find(pr => pr.state === "MERGED" && pr.headRefOid === expected);
  assert(!merged, `PR #${merged?.number} merged ${expected}; prune it with repo cleanup instead.`);
  assert(prs.filter(pr => pr.state === "MERGED").length <= 1, `More than one PR from ${name} merged, so it is a long-lived branch; add it to branch.exempt or delete it by hand.`);
  const open = prs.filter(pr => pr.state === "OPEN");
  assert(open.length <= 1, `Branch ${name} heads ${open.length} open PRs; close them by hand.`);
  const pr = open[0];
  if (pr) assert(pr.headRefOid === expected, `Open PR #${pr.number} is at ${pr.headRefOid}, not ${expected}; inspect it before abandoning.`);
  // GitHub closes the open PRs into a branch it deletes, and they may be other sessions' work.
  assertNoPrsInto(repo.nameWithOwner, name);
  // Refuse before closing anything: GitHub would reject deleting a protected branch, and a branch PRs merged into is long-lived.
  const [owner, repoName] = repo.nameWithOwner.split("/") as [string, string];
  const facts = graphql<{ repository: { ref: RefGuards | null; pullRequests: { totalCount: number } } }>(BRANCH_GUARDS_QUERY, { owner, name: repoName, ref: `refs/heads/${name}`, base: name }).repository;
  assert(!facts.ref || !deletionProtected(facts.ref), `Branch ${name} is protected from deletion; it is not a session's feature branch.`);
  // A count GitHub leaves out refuses too, as prune keeps such a branch `unread`.
  assert(facts.pullRequests?.totalCount === 0, `PRs have merged into ${name}, so it is a long-lived branch; add it to branch.exempt or delete it by hand.`);
  const body = bodyFile === undefined ? undefined : readFileSync(path.resolve(invoked, bodyFile), "utf8").trim();
  assert(!pr || body, `Closing PR #${pr?.number} needs --body-file saying why, such as the change that superseded it.`);
  const url = resolveRepositoryGitUrl(repo.nameWithOwner);
  const remote = remoteBranchHead(url, name);
  assert(!remote || remote === expected, `Remote branch ${name} is at ${remote}, not ${expected}; inspect it before abandoning.`);
  const onBranch = git(["branch", "--show-current"]) === name;
  if (onBranch) { clean(); assert(head() === expected, `Checkout has commits beyond ${expected}; preserve them or abandon the newer head.`); }
  const local = localBranchOid(name);
  // A local branch with further commits, or checked out in another worktree, is kept.
  const elsewhere = local !== expected || onBranch ? null : worktreeHolding(name);
  const localBranch = local === null ? "absent" : local !== expected ? "moved" : elsewhere ? "elsewhere" : "delete";
  const plan = {
    repo: repo.nameWithOwner, branch: name, head: expected, defaultBranch, closePr: pr ? { number: pr.number, url: pr.url } : null,
    remoteBranch: remote ? "delete" : "absent", localBranch, ...(elsewhere ? { worktree: elsewhere } : {}), switchToDefault: onBranch,
  };
  assert(pr || remote || localBranch === "delete", `Nothing to abandon: ${name} has no open PR, no GitHub branch at ${expected}, and no local branch abandon may delete; check the branch and head.`);
  if (!apply) { output({ ...plan, applied: false }); return 0; }
  const completed: string[] = [];
  try {
    // Leave the branch first, as cleanup does: a switch that cannot happen stops abandon before GitHub changes.
    if (onBranch) { switchToUpdatedDefault(repo.nameWithOwner, defaultBranch); completed.push("updated-default"); }
    // A PR opened into the branch since the plan would close with it, so look again before closing anything.
    if (pr) { assertNoPrsInto(repo.nameWithOwner, name); closePullRequest(repo.nameWithOwner, pr.number, expected, body!); completed.push("closed-pr"); }
    if (remoteBranchHead(url, name)) assertNoOpenPrs(repo.nameWithOwner, name, pr?.number);
    if (deleteRemoteBranch(repo.nameWithOwner, url, name, expected, () => assertNoOpenPrs(repo.nameWithOwner, name, pr?.number))) completed.push("deleted-remote-branch");
    if (localBranch === "delete") { deleteLocalBranch(name, expected); completed.push("deleted-local-branch"); }
    output({ ...plan, applied: true, completed }); return 0;
  } catch (error) { output({ ...plan, applied: true, completed, error: (error as Error).message }); return 1; }
}

/**
 * Close the PR with a comment, only while it is still open at `expected`. The close is sent once;
 * after a failure, a PR GitHub reports closed at `expected` counts as closed, and otherwise the
 * close's own error is reported. The comment may have posted either way.
 */
function closePullRequest(repo: string, number: number, expected: string, body: string): void {
  const view = () => json<{ state: PrState; headRefOid: string }>(["pr", "view", String(number), "-R", repo, "--json", "state,headRefOid"]);
  const before = view();
  assert(before.state === "OPEN" && before.headRefOid === expected, `PR #${number} is ${before.state} at ${before.headRefOid}, not open at ${expected}; inspect it before abandoning.`);
  try { read("gh", ["pr", "close", String(number), "-R", repo, "--comment", body]); } catch (error) {
    let current: { state: PrState; headRefOid: string };
    try { current = view(); } catch { throw error; }
    if (current.state !== "CLOSED" || current.headRefOid !== expected) throw error;
  }
}
