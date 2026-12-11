import { spawnSync } from "node:child_process";
import { gitEnvironment } from "../git/environment";
import { remoteBranchHead, resolveFreshBaseRef } from "../git/prContext";
import { retryCheckedGitHubMutation } from "../system/githubRetry";
import { assert, clean, currentBranch, git, head, mutateGitCaptured, read } from "./core";

/** The commit a local branch points to, or null when there is no such branch. */
export function localBranchOid(name: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { encoding: "utf8", env: gitEnvironment() });
  assert(result.status === 0 || result.status === 1, `Could not inspect local branch ${name}.`);
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Fetch the default branch's live tip and switch to it, fast-forwarding an
 * existing local default branch and never moving one that diverged. `check`
 * sees the fetched tip before the checkout changes.
 */
export function switchToUpdatedDefault(repo: string, defaultBranch: string, check?: (defaultOid: string) => void): string {
  const defaultOid = resolveFreshBaseRef(repo, defaultBranch);
  check?.(defaultOid);
  const local = localBranchOid(defaultBranch);
  if (local) {
    assert(git(["merge-base", local, defaultOid]) === local, "Local default branch diverged; preserve it for inspection.");
    mutateGitCaptured(["switch", defaultBranch]);
    mutateGitCaptured(["merge", "--ff-only", defaultOid]);
  } else mutateGitCaptured(["switch", "--no-track", "-c", defaultBranch, defaultOid]);
  assert(currentBranch() === defaultBranch && head() === defaultOid, "Checkout changed during default-branch update.");
  clean();
  return defaultOid;
}

/** Delete a local branch only while it still points at `expected`. */
export function deleteLocalBranch(name: string, expected: string): void {
  assert(localBranchOid(name) === expected, "Local feature branch changed before deletion.");
  mutateGitCaptured(["branch", "-D", "--", name]);
}

/**
 * Delete a branch on GitHub while it still points at `expected`. REST avoids
 * pre-push hooks, but GitHub has no expected-OID delete guard, so the ref is
 * read first. A delete that failed in transit may have landed: `recheck` (and
 * the ref) are confirmed again before it is resent. Returns false when the
 * branch was already absent.
 */
/** The error `deleteRemoteBranch` raises when the GitHub branch is no longer at the expected head. */
export const REMOTE_BRANCH_MOVED = "Remote branch changed before deletion.";
export function deleteRemoteBranch(repo: string, url: string, name: string, expected: string, recheck?: () => void): boolean {
  const live = remoteBranchHead(url, name);
  if (!live) return false;
  assert(live === expected, REMOTE_BRANCH_MOVED);
  retryCheckedGitHubMutation(() => { read("gh", ["api", "--method", "DELETE", `repos/${repo}/git/refs/heads/${encodeURIComponent(name)}`]); }, () => {
    // These reads retry on their own too, so a recheck can add its own bounded backoff to the delete's.
    recheck?.();
    const remote = remoteBranchHead(url, name);
    assert(!remote || remote === expected, REMOTE_BRANCH_MOVED);
    return !remote;
  });
  return true;
}
