import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";
import { gitEnvironment } from "../git/environment";
import { cacheRepositoryUrls, runRead } from "../git/prContext";
import { boundedExecFileSync, withCallDeadline } from "../system/boundedCalls";
import { TransientGitHubError } from "../system/githubRetry";
import { outputTail } from "../system/outputTail";

export function output(value: unknown): void { writeSync(1, `${JSON.stringify(value, null, 2)}\n`); }
export function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
export function oid(value: string): string { assert(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value), "Expected a full commit OID."); return value; }
export function read(command: string, args: string[], cwd = process.cwd()): string {
  return boundedExecFileSync(command, args, { cwd, env: gitEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trimEnd();
}
export function git(args: string[], cwd = process.cwd()): string { return read("git", args, cwd); }
/** A read-only `gh` call's JSON output; transient failures are retried (`runRead`), so never pass a mutation. */
export function json<T>(args: string[]): T { return JSON.parse(runRead("gh", args)) as T; }
export interface Page<T> { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
/** A GraphQL query, retried after a transient failure, or a mutation, which is sent once. */
export function graphql<T>(query: string, variables: Record<string, string | number>, mutation = false): T {
  const args = ["api", "graphql", "-f", `query=${query}`, ...Object.entries(variables).flatMap(([key, value]) => [typeof value === "number" ? "-F" : "-f", `${key}=${value}`])];
  const response = (mutation ? JSON.parse(read("gh", args)) : json(args)) as { data?: T; errors?: unknown[] };
  assert(response.data && !response.errors?.length, "GitHub GraphQL response was incomplete.");
  return response.data;
}
/**
 * Mutating Git commands deliberately retain normal hooks and their environment.
 * This one streams Git's and its hooks' output to stderr for commands people
 * watch live, such as a push and its push gate.
 */
export function mutateGit(args: string[]): void {
  const result = spawnSync("git", args, { stdio: ["inherit", 2, 2], env: process.env });
  if (result.error) throw result.error;
  assert(result.status === 0, `git ${args[0]} failed (${result.signal ?? result.status}). Inspect checkout state before retrying.`);
}
/**
 * A local Git mutation whose output nobody reads live, with the same hooks and
 * environment as `mutateGit`. Its output and its hooks' are captured rather than
 * inherited: a caller whose stderr pipe lost its reader (`2>&1 | jq` once jq
 * quits) would otherwise kill Git with SIGPIPE part-way through a multi-step
 * mutation. Stdin is closed, since a prompt could not be seen. On failure the
 * error carries Git's exit status or signal and the tail of its stderr.
 */
export function mutateGitCaptured(args: string[]): void {
  const result = spawnSync("git", args, { stdio: ["ignore", "pipe", "pipe"], env: process.env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === 0) return;
  const detail = outputTail(result.stderr || result.stdout || "");
  throw new Error(`git ${args[0]} failed (${result.signal ?? result.status})${detail ? `: ${detail}` : "."} Inspect checkout state before retrying.`);
}
export function clean(): void { assert(!git(["status", "--porcelain=v1", "--untracked-files=all"]), "Checkout has local changes; preserve them before continuing."); }
export function head(): string { return oid(git(["rev-parse", "HEAD"])); }
export function currentBranch(): string {
  const branch = git(["branch", "--show-current"]);
  assert(branch, "Detached HEAD; supply a branch name to checks or attach a branch before mutations.");
  return branch;
}
/**
 * Git skips a `.git` it cannot open (unreadable, or without HEAD while it is
 * rewritten) and keeps searching upward, so a checkout nested inside another
 * repository, such as a workspace's `checkouts/<name>`, would silently resolve
 * to the outer one. Refuse that instead of acting on another repository.
 */
export function assertOwnCheckout(root: string, cwd = process.cwd()): void {
  const top = realpathSync(root);
  const relative = path.relative(top, realpathSync(cwd));
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
  let current = top;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    assert(!hasEntry(path.join(current, ".git")), `${current} has its own .git, but Git resolved the enclosing repository ${top}; the nested checkout's Git directory is unreadable or incomplete (mid-checkout?). Retry once it is readable.`);
  }
}
/** Whether anything, even a dangling link, exists at `file`; an entry that cannot be inspected counts. */
function hasEntry(file: string): boolean {
  try { lstatSync(file); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}
/** The top level of the checkout Git resolves from `cwd`, never an enclosing repository. */
export function checkoutRoot(cwd = process.cwd()): string {
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  assertOwnCheckout(root, cwd);
  return root;
}
export interface Repository { nameWithOwner: string; defaultBranchRef: { name: string }; url: string; sshUrl: string }
export function repository(): Repository {
  // gh resolves the repository from the same Git discovery; outside any checkout it may still use GH_REPO.
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvironment() });
  if (top.status === 0) assertOwnCheckout(top.stdout.trim());
  const repo = json<Repository>(["repo", "view", "--json", "nameWithOwner,defaultBranchRef,url,sshUrl"]);
  assert(/^[^/\s]+\/[^/\s]+$/.test(repo.nameWithOwner) && repo.defaultBranchRef?.name, "Could not resolve repository identity and default branch.");
  cacheRepositoryUrls(repo.nameWithOwner, repo.url ?? "", repo.sshUrl ?? "");
  return repo;
}
export function nativeBranch(name: string): boolean {
  return !name.startsWith("-") && !name.includes("@{") && spawnSync("git", ["check-ref-format", "--branch", name], { stdio: "ignore", env: gitEnvironment() }).status === 0;
}
export function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  assert(value && !value.startsWith("--"), `${name} requires a value.`);
  args.splice(index, 2);
  assert(!args.includes(name), `Duplicate ${name}.`);
  return value;
}
export function flag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index === -1) return false;
  args.splice(index, 1);
  assert(!args.includes(name), `Duplicate ${name}.`);
  return true;
}
/** `--timeout` and `--interval` win over the caller's defaults (900s and 10s unless supplied). */
export function timeoutOptions(args: string[], defaultSeconds = 900, defaultInterval = 10): { timeoutMs: number; intervalMs: number } {
  const seconds = Number(option(args, "--timeout") ?? defaultSeconds);
  const interval = Number(option(args, "--interval") ?? defaultInterval);
  assert(Number.isFinite(seconds) && seconds >= 0 && seconds <= 86400 && Number.isFinite(interval) && interval >= 1 && interval <= 60, "Timeout must be 0–86400 seconds and interval 1–60 seconds.");
  return { timeoutMs: seconds * 1000, intervalMs: interval * 1000 };
}
export type PollOutcome<T> =
  | { readonly status: "done"; readonly value: T }
  | { readonly status: "timed-out"; readonly value: T; readonly transientError?: TransientGitHubError };

/**
 * Shared bounded polling loop. An inspection whose GitHub read still failed
 * transiently after its retries is skipped while time remains; at the deadline
 * it returns the last observed value (with `transientError`) when one exists,
 * or rethrows if no observation ever succeeded.
 */
export async function pollUntil<T>(
  inspect: () => { done: boolean; value: T } | Promise<{ done: boolean; value: T }>,
  options: {
    timeoutMs: number;
    intervalMs: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<PollOutcome<T>> {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const deadline = now() + options.timeoutMs;
  let last: { readonly hasValue: true; readonly value: T } | { readonly hasValue: false } = { hasValue: false };
  while (true) {
    const callDeadline = options.now ? Date.now() + Math.max(0, deadline - now()) : deadline;
    let result: { done: boolean; value: T } | undefined;
    try {
      // Each external call inside an inspection is bounded too, so a hung one cannot outlast the wait.
      result = await withCallDeadline(callDeadline, inspect);
    } catch (error) {
      if (!(error instanceof TransientGitHubError) || now() >= deadline) {
        if (error instanceof TransientGitHubError && last.hasValue) {
          return { status: "timed-out", value: last.value, transientError: error };
        }
        throw error;
      }
    }
    if (result) {
      if (result.done) return { status: "done", value: result.value };
      last = { hasValue: true, value: result.value };
    }
    if (now() >= deadline && last.hasValue) {
      return { status: "timed-out", value: last.value };
    }
    await sleep(Math.max(0, Math.min(options.intervalMs, deadline - now())));
  }
}

/**
 * Inspect until done or the deadline passes. An inspection whose GitHub read
 * still failed transiently after its retries is a missed observation rather
 * than a failed wait while time remains; at the deadline its error is thrown.
 */
export async function poll<T>(
  inspect: () => { done: boolean; value: T } | Promise<{ done: boolean; value: T }>,
  options: { timeoutMs: number; intervalMs: number },
  onTimeout?: (value: T) => unknown,
): Promise<T> {
  const outcome = await pollUntil(inspect, options);
  if (outcome.status === "done") return outcome.value;
  if (outcome.transientError) throw outcome.transientError;
  let finalValue: unknown = outcome.value;
  if (onTimeout) {
    try { finalValue = await withCallDeadline(Date.now(), () => onTimeout(outcome.value)); } catch {}
  }
  assert(false, `Timed out waiting: ${JSON.stringify(finalValue)} Pass --timeout <seconds> to wait longer.`);
}
