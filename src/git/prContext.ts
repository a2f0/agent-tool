import { gitEnvironment } from "./environment";
import { spawnSync } from "node:child_process";
import { boundedExecFileSync, boundedTimeout } from "../system/boundedCalls";
import { retryGitHubRead } from "../system/githubRetry";
import { outputTail } from "../system/outputTail";
import { randomUUID } from "node:crypto";

import { viewCurrentBranchPr } from "./currentBranchPr";

export interface PrIdentity {
  readonly branch: string;
  readonly repo: string;
  readonly prNumber: string;
  readonly title: string;
}

export interface PrContext extends PrIdentity {
  readonly baseRef: string;
}

export interface PrView extends PrIdentity {
  readonly baseRefName: string;
}

interface SpawnResult {
  readonly status: number | null;
  readonly signal: string | null;
  readonly error?: Error;
}

// Large diffs blow past execFileSync's default 1 MiB maxBuffer and throw
// ENOBUFS before we can hand the diff to a reviewer, so capture generously.
export const MAX_BUFFER_BYTES = 512 * 1024 * 1024;

export function run(command: string, args: string[]): string {
  return boundedExecFileSync(command, args, {
    env: gitEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_BUFFER_BYTES,
  }).trim();
}

/**
 * `run` for a read-only GitHub call, through `gh` or Git's transport
 * (`ls-remote`, `fetch`): a transient network, SSH, or server failure is
 * repeated within `retryGitHubRead`'s budget. Never use it for a mutation,
 * such as a push or a merge.
 */
export function runRead(command: string, args: string[]): string {
  return retryGitHubRead(() => run(command, args));
}

function tryRun(command: string, args: string[]): string | null {
  try {
    return runRead(command, args);
  } catch {
    return null;
  }
}

function safeParse(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function stringField(source: string, key: string): string {
  const value = fieldOf(safeParse(source), key);
  return typeof value === "string" ? value : "";
}

function firstPrNumber(source: string | null): string {
  if (source === null) {
    return "";
  }
  const parsed = safeParse(source);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return "";
  }
  const numberField = fieldOf(parsed[0], "number");
  return typeof numberField === "number" ? String(numberField) : "";
}

function gitRefExists(ref: string): boolean {
  if (ref.length === 0) {
    return false;
  }
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { stdio: "ignore", env: gitEnvironment() },
  );
  return result.status === 0;
}

type RefExists = (ref: string) => boolean;

interface FreshBaseRefDependencies {
  readonly fetch: (repositoryUrl: string, target: string) => string;
  readonly refExists: RefExists;
  readonly repositoryGitUrl: (repo: string) => string;
}

/** Resolve an optional exact review base supplied by the coordinating skill. */
export function resolvePinnedReviewBase(
  pinnedBaseOid: string | undefined,
  refExists: RefExists = gitRefExists,
): string | undefined {
  const oid = pinnedBaseOid?.trim() ?? "";
  if (oid.length === 0) {
    return undefined;
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(oid)) {
    throw new Error("AGENT_TOOL_REVIEW_BASE_OID must be a full Git OID.");
  }
  if (!refExists(oid)) {
    throw new Error(
      `Pinned review base '${oid}' is unavailable locally. Fetch it and retry.`,
    );
  }
  return oid;
}

/** Select a repository fetch URL using the protocol configured for `gh`. */
export function selectRepositoryGitUrl(
  protocol: string,
  httpsUrl: string,
  sshUrl: string,
): string {
  if (protocol === "https" && httpsUrl.length > 0) {
    return httpsUrl;
  }
  if (protocol === "ssh" && sshUrl.length > 0) {
    return sshUrl;
  }
  throw new Error(`Unsupported or unavailable git protocol '${protocol}'.`);
}

interface CachedRepositoryUrls {
  readonly httpsUrl: string;
  readonly sshUrl: string;
}

const repositoryUrlsCache = new Map<string, CachedRepositoryUrls>();
const gitProtocolCache = new Map<string, string>();
const repositoryGitUrlCache = new Map<string, string>();

function cacheEnvKey(): string {
  return [
    process.env.PATH ?? "",
    process.env.GH_HOST ?? "",
    process.env.GH_CONFIG_DIR ?? "",
  ].join("\0");
}

/** Seed cached repository URLs from an earlier `gh repo view` in the same process. */
export function cacheRepositoryUrls(
  repo: string,
  httpsUrl: string,
  sshUrl: string,
): void {
  if (repo.length === 0 || httpsUrl.length === 0 || sshUrl.length === 0) {
    return;
  }
  repositoryUrlsCache.set(`${cacheEnvKey()}\0${repo}`, { httpsUrl, sshUrl });
}

/** Clear memoized repository URL and git-protocol lookups (for tests). */
export function clearRepositoryGitUrlCache(): void {
  repositoryUrlsCache.clear();
  gitProtocolCache.clear();
  repositoryGitUrlCache.clear();
}

export function resolveRepositoryGitUrl(repo: string): string {
  const envKey = cacheEnvKey();
  const repoKey = `${envKey}\0${repo}`;
  const cachedUrl = repositoryGitUrlCache.get(repoKey);
  if (cachedUrl !== undefined) {
    return cachedUrl;
  }

  let urls = repositoryUrlsCache.get(repoKey);
  if (urls === undefined) {
    const repoRaw = runRead("gh", ["repo", "view", repo, "--json", "url,sshUrl"]);
    const httpsUrl = stringField(repoRaw, "url");
    const sshUrl = stringField(repoRaw, "sshUrl");
    urls = { httpsUrl, sshUrl };
    if (httpsUrl.length > 0 && sshUrl.length > 0) {
      repositoryUrlsCache.set(repoKey, urls);
    }
  }

  let host = "";
  try {
    host = new URL(urls.httpsUrl).host;
  } catch {
    throw new Error(`Could not resolve the GitHub host for '${repo}'.`);
  }

  const hostKey = `${envKey}\0${host}`;
  let protocol = gitProtocolCache.get(hostKey);
  if (protocol === undefined) {
    protocol = run("gh", ["config", "get", "git_protocol", "--host", host]);
    gitProtocolCache.set(hostKey, protocol);
  }

  const url = selectRepositoryGitUrl(protocol, urls.httpsUrl, urls.sshUrl);
  repositoryGitUrlCache.set(repoKey, url);
  return url;
}

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

function encodeBranchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/** Parse a GitHub Git References API response for an exact `refs/heads/<branch>` commit. */
export function parseGitHubBranchRef(
  source: string,
  branch: string,
): string | null {
  const parsed = safeParse(source);
  // GitHub returns an array of prefix-matching refs when the exact ref is absent;
  // only an exact single-object match on `refs/heads/<branch>` counts.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  if (fieldOf(parsed, "ref") !== `refs/heads/${branch}`) {
    return null;
  }
  const object = fieldOf(parsed, "object");
  if (fieldOf(object, "type") !== "commit") {
    return null;
  }
  const sha = fieldOf(object, "sha");
  return typeof sha === "string" && FULL_OID.test(sha) ? sha : null;
}

function isGitHubNotFound(error: unknown): boolean {
  const parts: string[] = [];
  if (typeof error === "object" && error !== null) {
    const stderr = Reflect.get(error, "stderr");
    if (typeof stderr === "string") {
      parts.push(stderr);
    } else if (Buffer.isBuffer(stderr)) {
      parts.push(stderr.toString("utf8"));
    }
  }
  if (error instanceof Error) {
    parts.push(error.message);
  }
  return /\bHTTP 404\b/.test(parts.join("\n"));
}

/**
 * The commit a branch points to on GitHub via the Git References REST API, or
 * null when absent. Uses `runRead` so transient failures are retried and
 * bounded by any active poll deadline, without spawning SSH `git ls-remote`.
 */
export function githubBranchHead(
  repo: string,
  branch: string,
  read: typeof run = runRead,
): string | null {
  const parts = repo.split("/");
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    throw new Error(`Invalid repository slug '${repo}'.`);
  }
  try {
    const raw = read("gh", [
      "api",
      `repos/${repo}/git/ref/heads/${encodeBranchPath(branch)}`,
    ]);
    return parseGitHubBranchRef(raw, branch);
  } catch (error) {
    if (isGitHubNotFound(error)) {
      return null;
    }
    throw error;
  }
}

/** The line of an `ls-remote` listing naming exactly `refs/heads/<branch>`. */
export function parseRemoteBranchHead(
  listing: string,
  branch: string,
): string | null {
  for (const line of listing.split("\n")) {
    const [oid = "", ref = ""] = line.trim().split(/\s+/);
    if (ref === `refs/heads/${branch}` && oid.length > 0) return oid;
  }
  return null;
}

/**
 * The commit a branch points to on the repository, or null when absent. The
 * listing is read-only, so a transient SSH or network failure is retried.
 */
export function remoteBranchHead(
  repositoryUrl: string,
  branch: string,
): string | null {
  return parseRemoteBranchHead(
    runRead("git", ["ls-remote", "--heads", repositoryUrl, `refs/heads/${branch}`]),
    branch,
  );
}

/** Build a fetch that records the requested branch in a caller-owned ref. */
export function buildBaseFetchArgs(
  repositoryUrl: string,
  target: string,
  temporaryRef: string,
): string[] {
  return [
    "fetch",
    "--quiet",
    "--no-tags",
    repositoryUrl,
    `+${target}:${temporaryRef}`,
  ];
}

/** Default timeout for a single `git fetch` in `fetchBase`. Mutable for tests. */
export const FETCH_BASE_LIMIT = { timeoutMs: 120_000 };

/**
 * Fetch `target` into a private ref and return its commit. The fetch only
 * reads the repository, so a transient SSH or network failure is retried
 * within `retryGitHubRead`'s budget, and each attempt is bounded by a timeout
 * so a hung transport cannot stall forever; Git's stderr explains a final failure.
 */
export function fetchBase(repositoryUrl: string, target: string): string {
  const temporaryRef = `refs/codex/review-base/${process.pid}-${randomUUID()}`;
  try {
    retryGitHubRead(() => {
      const timeout = boundedTimeout(FETCH_BASE_LIMIT.timeoutMs);
      const result = spawnSync(
        "git",
        buildBaseFetchArgs(repositoryUrl, target, temporaryRef),
        {
          stdio: ["ignore", "ignore", "pipe"],
          encoding: "utf8",
          env: gitEnvironment(),
          timeout,
          killSignal: "SIGKILL",
        },
      );
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        throw new Error(
          `Could not fetch base '${target}' from '${repositoryUrl}': git fetch did not finish within ${Math.ceil(timeout / 1000)} seconds; stopped it. Check network/SSH connectivity or run \`git fetch\` manually and retry.`,
        );
      }
      if (spawnExitCode("git fetch", result) === 0) return;
      const stderr = result.stderr ?? "";
      const detail = outputTail(stderr);
      // The retry classifies Git's whole stderr when there is any, rather than this bounded message.
      throw Object.assign(new Error(
        `Could not fetch base '${target}' from '${repositoryUrl}'${detail ? `: ${detail}` : "."}`,
      ), { stderr });
    });
    return run("git", ["rev-parse", `${temporaryRef}^{commit}`]);
  } finally {
    spawnSync("git", ["update-ref", "-d", temporaryRef], {
      stdio: "ignore",
      env: gitEnvironment(),
    });
  }
}

const freshBaseRefDependencies: FreshBaseRefDependencies = {
  fetch: fetchBase,
  refExists: gitRefExists,
  repositoryGitUrl: resolveRepositoryGitUrl,
};

/**
 * Base ref for a review, resolved to the exact base snapshot from the repository
 * that owns the PR. A branch cut from an older base would otherwise diff in
 * upstream commits it never authored — so a review (or repair round) could flag
 * or touch code the branch does not own.
 */
export function resolveFreshBaseRef(
  repo: string,
  baseRefName: string,
  dependencies: FreshBaseRefDependencies = freshBaseRefDependencies,
): string {
  const fetchedOid = dependencies.fetch(
    dependencies.repositoryGitUrl(repo),
    `refs/heads/${baseRefName}`,
  );
  if (!dependencies.refExists(fetchedOid)) {
    throw new Error(
      `Fetched base '${fetchedOid}' from '${repo}' is unavailable locally.`,
    );
  }
  return fetchedOid;
}

/** Prefer an already-fetched pinned base over any new repository lookup. */
export function selectReviewBaseRef(
  pinnedBaseRef: string | undefined,
  repo: string,
  baseRefName: string,
  dependencies: FreshBaseRefDependencies = freshBaseRefDependencies,
): string {
  return pinnedBaseRef ?? resolveFreshBaseRef(repo, baseRefName, dependencies);
}

/**
 * Map a spawnSync result to a process exit code. A failure to launch (missing
 * binary) or a signal termination leaves `status` null; treat those as a
 * nonzero exit so callers can detect the failure and fall back.
 */
export function spawnExitCode(command: string, result: SpawnResult): number {
  if (result.error) {
    process.stderr.write(`Failed to run ${command}: ${result.error.message}\n`);
    return 1;
  }
  if (result.signal !== null) {
    process.stderr.write(`${command} terminated by signal ${result.signal}\n`);
    return 1;
  }
  return result.status ?? 1;
}

function defaultBranchName(source: string): string {
  const ref = fieldOf(safeParse(source), "defaultBranchRef");
  const name = fieldOf(ref, "name");
  return typeof name === "string" ? name : "";
}

/**
 * Resolve the current git branch, GitHub repo, and the repo's default branch.
 * Throws when on the default branch (or a conventional `main`/`master`) or when
 * the repo can't be determined (gh not authenticated).
 */
export function resolveRepoContext(): {
  branch: string;
  repo: string;
  defaultBranch: string;
} {
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);

  const infoRaw = tryRun("gh", [
    "repo",
    "view",
    "--json",
    "nameWithOwner,defaultBranchRef,url,sshUrl",
  ]);
  const repo = infoRaw === null ? "" : stringField(infoRaw, "nameWithOwner");
  if (repo.length === 0) {
    throw new Error(
      "Could not determine repository. Ensure gh is authenticated.",
    );
  }
  if (infoRaw !== null) {
    cacheRepositoryUrls(repo, stringField(infoRaw, "url"), stringField(infoRaw, "sshUrl"));
  }
  const defaultBranch = infoRaw === null ? "" : defaultBranchName(infoRaw);

  if (branch === defaultBranch || branch === "main" || branch === "master") {
    throw new Error(
      `Cannot run this on the default branch ('${branch}'). Checkout a feature branch first.`,
    );
  }

  return { branch, repo, defaultBranch };
}

/**
 * Number of the open PR for `branch`, or "" when the query **succeeded** and
 * found none. A failed `gh` call (auth, rate limit, network) throws rather than
 * reporting "" — callers use the empty string to mean "no PR yet" and would
 * otherwise pick the wrong review base or skip a duplicate-PR guard on a
 * transient failure.
 */
export function findOpenPrNumber(branch: string, repo: string): string {
  const raw = tryRun("gh", [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "number",
    "-R",
    repo,
  ]);
  if (raw === null) {
    throw new Error(
      `Could not list open PRs for branch '${branch}'. Ensure gh is authenticated and reachable.`,
    );
  }
  return firstPrNumber(raw);
}

/** Read a known-open PR's title and base identity from GitHub. */
function viewPr(branch: string, repo: string, prNumber: string): PrView {
  const viewRaw = runRead("gh", [
    "pr",
    "view",
    prNumber,
    "--json",
    "title,baseRefName",
    "-R",
    repo,
  ]);

  return {
    branch,
    repo,
    prNumber,
    title: stringField(viewRaw, "title"),
    baseRefName: stringField(viewRaw, "baseRefName"),
  };
}

export interface ReviewContextDependencies {
  readonly findOpenPrNumber: typeof findOpenPrNumber;
  readonly pinnedBaseRefName: string | undefined;
  readonly pinnedBaseOid: string | undefined;
  readonly resolvePinnedReviewBase: typeof resolvePinnedReviewBase;
  readonly resolveRepoContext: typeof resolveRepoContext;
  readonly selectReviewBaseRef: typeof selectReviewBaseRef;
  readonly viewCurrentBranchPr: typeof viewCurrentBranchPr;
  readonly viewPr: typeof viewPr;
}

/** Require a coordinator's named review target to match current GitHub state. */
export function assertPinnedReviewBaseRef(
  pinnedBaseRefName: string | undefined,
  actualBaseRefName: string,
): void {
  const expected = pinnedBaseRefName?.trim() ?? "";
  if (expected.length > 0 && expected !== actualBaseRefName) {
    // A remote-tracking or full ref such as origin/main is a common mistake for
    // the branch name; say so instead of reporting a retargeted PR.
    const hint = expected.endsWith(`/${actualBaseRefName}`)
      ? ` AGENT_TOOL_REVIEW_BASE_REF takes the base branch name; use '${actualBaseRefName}', not '${expected}'.`
      : "";
    throw new Error(
      `Review base changed from pinned branch '${expected}' to '${actualBaseRefName}'.${hint}`,
    );
  }
}

/**
 * Resolve the open PR for the current branch from git + GitHub. Throws with an
 * actionable message when there is nothing reviewable (on main, no PR, gh not
 * authenticated).
 */
function fetchPrView(): PrView {
  const { branch, repo } = resolveRepoContext();

  const currentBranchPr = viewCurrentBranchPr(branch);
  if (currentBranchPr !== undefined) {
    return currentBranchPr;
  }

  const prNumber = findOpenPrNumber(branch, repo);
  if (prNumber.length === 0) {
    throw new Error(`No PR found for branch '${branch}'. Create a PR first.`);
  }

  return viewPr(branch, repo, prNumber);
}

/** Current GitHub state of a PR (e.g. "OPEN", "MERGED", "CLOSED"). */
export function prState(prNumber: string, repo: string): string {
  return stringField(
    runRead("gh", ["pr", "view", prNumber, "--json", "state", "-R", repo]),
    "state",
  );
}

/** Identity of the open PR for the current branch (no base-ref resolution). */
export function resolvePr(): PrIdentity {
  const view = fetchPrView();
  return {
    branch: view.branch,
    repo: view.repo,
    prNumber: view.prNumber,
    title: view.title,
  };
}

/**
 * PR identity plus a base ref that `git diff` can resolve locally, for a review
 * that may run *before* the branch has a PR.
 *
 * When an open PR exists this matches what a post-open review would see: the
 * base ref is the PR's own base, resolved to its current remote tip. When none
 * exists yet, `prNumber`/`title` are empty and the base ref is the repository's
 * current default branch — so the identical `base...HEAD` diff can be reviewed on
 * the local branch now and reviewed again once its PR is open. Either way the base
 * is fetched fresh, so a stale local ref never leaks upstream commits into the
 * diff. Throws on the default branch, via `resolveRepoContext`.
 */
export function resolveReviewContext(
  dependencies?: ReviewContextDependencies,
): PrContext {
  const {
    AGENT_TOOL_REVIEW_BASE_OID: pinnedBaseOid,
    AGENT_TOOL_REVIEW_BASE_REF: pinnedBaseRefName,
  } = process.env;
  const deps = dependencies ?? {
    findOpenPrNumber,
    pinnedBaseRefName,
    pinnedBaseOid,
    resolvePinnedReviewBase,
    resolveRepoContext,
    selectReviewBaseRef,
    viewCurrentBranchPr,
    viewPr,
  };
  const {
    branch,
    repo: checkoutRepo,
    defaultBranch,
  } = deps.resolveRepoContext();
  const pinnedBaseRef = deps.resolvePinnedReviewBase(deps.pinnedBaseOid);

  const currentBranchPr = deps.viewCurrentBranchPr(branch);
  const prNumber =
    currentBranchPr?.prNumber ?? deps.findOpenPrNumber(branch, checkoutRepo);
  if (prNumber.length === 0) {
    if (defaultBranch.length === 0) {
      throw new Error(
        "Could not determine the repository default branch to review against.",
      );
    }
    assertPinnedReviewBaseRef(deps.pinnedBaseRefName, defaultBranch);
    // No PR yet: review the local branch against the *current* remote default,
    // fetched fresh so a stale local ref cannot pull unrelated upstream commits
    // into the diff.
    return {
      branch,
      repo: checkoutRepo,
      prNumber: "",
      title: "",
      baseRef: deps.selectReviewBaseRef(
        pinnedBaseRef,
        checkoutRepo,
        defaultBranch,
      ),
    };
  }

  const view = currentBranchPr ?? deps.viewPr(branch, checkoutRepo, prNumber);
  if (view.baseRefName.length === 0) {
    throw new Error("Could not determine base branch from GitHub.");
  }
  assertPinnedReviewBaseRef(deps.pinnedBaseRefName, view.baseRefName);
  return {
    branch,
    repo: view.repo,
    prNumber,
    title: view.title,
    baseRef: deps.selectReviewBaseRef(
      pinnedBaseRef,
      view.repo,
      view.baseRefName,
    ),
  };
}
