import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitEnvironment } from "../git/environment";
import { remoteBranchHead, resolveFreshBaseRef, resolveRepositoryGitUrl } from "../git/prContext";
import { retryCheckedGitHubMutation } from "../system/githubRetry";
import { assert, clean, currentBranch, git, head, mutateGitCaptured, read } from "./core";

function gitCapture(args: string[]): string | null {
  const result = spawnSync("git", args, { encoding: "utf8", env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0 ? result.stdout.trimEnd() : null;
}

function refOid(ref: string, label = `ref ${ref}`): string | null {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { encoding: "utf8", env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
  assert(result.status === 0 || result.status === 1, `Could not inspect ${label}.`);
  return result.status === 0 ? result.stdout.trim() : null;
}

function isSymbolicRef(ref: string): boolean {
  const result = spawnSync("git", ["symbolic-ref", "--quiet", ref], { encoding: "utf8", env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0;
}

function isAncestor(ancestor: string, descendant: string): boolean {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { encoding: "utf8", env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0;
}

function normalizeRemotePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return cleaned ? cleaned.toLowerCase() : null;
}

function normalizeLocalPath(raw: string, cwd: string): string | null {
  if (!raw) return null;
  const resolved = path.resolve(cwd, raw);
  let canonical = resolved;
  try { canonical = realpathSync(resolved); } catch {}
  const root = path.parse(canonical).root;
  return `local:${canonical === root ? canonical : canonical.replace(/[/\\]+$/, "")}`;
}

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  "https:": "443",
  "http:": "80",
  "ssh:": "22",
  "git:": "9418",
};

/**
 * Canonical identity for a Git remote URL so SSH, SSH-over-443, HTTPS, and
 * local bare-repo paths referring to the same repository match reliably while
 * distinct forks, hosts, non-default ports, or local paths never collide.
 */
export function normalizeGitRemoteUrl(url: string, cwd = process.cwd()): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try { return normalizeLocalPath(fileURLToPath(trimmed), cwd); } catch { return null; }
  }
  if (/^(?:git\+)?(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed.replace(/^git\+/i, ""));
      if (!parsed.hostname || parsed.search || parsed.hash) return null;
      const rawHost = parsed.hostname.toLowerCase();
      const sshOver443 = parsed.protocol === "ssh:" && rawHost === "ssh.github.com" && (parsed.port === "" || parsed.port === "443" || parsed.port === "22");
      const host = sshOver443 ? "github.com" : rawHost;
      const port = sshOver443 || !parsed.port || parsed.port === DEFAULT_PORTS[parsed.protocol] ? "" : `:${parsed.port}`;
      const repoPath = normalizeRemotePath(parsed.pathname);
      return repoPath ? `host:${host}${port}/${repoPath}` : null;
    } catch { return null; }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
  // Git's SCP-like SSH syntax (`[user@]host:path`), recognized only when no `/` precedes `:`.
  if (!/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const scp = /^(?:[^/@\\\s]+@)?(?:\[([^\]]+)\]|([^/:\\\s]+)):(.+)$/.exec(trimmed);
    if (scp) {
      const rawHost = (scp[1] ?? scp[2]!).toLowerCase();
      const host = rawHost === "ssh.github.com" ? "github.com" : rawHost;
      const repoPath = normalizeRemotePath(scp[3]!);
      return repoPath ? `host:${host}/${repoPath}` : null;
    }
  }
  return normalizeLocalPath(trimmed, cwd);
}

/** Local Git remotes whose fetch URL resolves to the same repository as `expectedUrl`. */
export function matchingRemotes(expectedUrl: string): string[] {
  const root = gitCapture(["rev-parse", "--show-toplevel"]) ?? process.cwd();
  const target = normalizeGitRemoteUrl(expectedUrl, root);
  if (!target) return [];
  const listed = gitCapture(["remote"]);
  if (!listed) return [];
  return listed.split("\n").map(line => line.trim()).filter(Boolean).filter(remote => {
    const remoteUrl = gitCapture(["remote", "get-url", "--", remote]);
    return remoteUrl !== null && normalizeGitRemoteUrl(remoteUrl, root) === target;
  });
}

function tryUpdateRef(args: string[]): void {
  // Best-effort tracking-ref sync: a concurrent fetch or ref lock in another
  // worktree must never abort cleanup/prune/abandon after the authoritative
  // local branch switch or GitHub deletion has already succeeded.
  spawnSync("git", ["update-ref", ...args], { stdio: ["ignore", "pipe", "pipe"], env: gitEnvironment() });
}

function syncDefaultTrackingRefs(expectedUrl: string, defaultBranch: string, defaultOid: string): void {
  const upstreamRemote = gitCapture(["config", "--get", "--", `branch.${defaultBranch}.remote`]);
  const upstreamMerge = gitCapture(["config", "--get", "--", `branch.${defaultBranch}.merge`]);
  const trackedRemote = upstreamMerge === `refs/heads/${defaultBranch}` ? upstreamRemote : null;
  for (const remote of matchingRemotes(expectedUrl)) {
    const trackingRef = `refs/remotes/${remote}/${defaultBranch}`;
    if (isSymbolicRef(trackingRef)) continue;
    const current = refOid(trackingRef);
    if (current === null && remote !== trackedRemote) continue;
    if (current === defaultOid) continue;
    if (current !== null && isAncestor(defaultOid, current)) continue;
    tryUpdateRef(["--no-deref", trackingRef, defaultOid, current ?? ""]);
  }
}

function pruneRemoteTrackingRefs(expectedUrl: string, name: string, expected: string): void {
  for (const remote of matchingRemotes(expectedUrl)) {
    const trackingRef = `refs/remotes/${remote}/${name}`;
    if (isSymbolicRef(trackingRef)) continue;
    if (refOid(trackingRef) !== expected) continue;
    tryUpdateRef(["--no-deref", "-d", trackingRef, expected]);
  }
}

/** The commit a local branch points to, or null when there is no such branch. */
export function localBranchOid(name: string): string | null {
  return refOid(`refs/heads/${name}`, `local branch ${name}`);
}

/**
 * Fetch the default branch's live tip and switch to it, fast-forwarding an
 * existing local default branch and never moving one that diverged. `check`
 * sees the fetched tip before the checkout changes. Matching remote-tracking
 * refs for `defaultBranch` are advanced to the fetched tip so the checkout does
 * not appear ahead of its upstream until the next manual fetch.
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
  syncDefaultTrackingRefs(resolveRepositoryGitUrl(repo), defaultBranch, defaultOid);
  clean();
  return defaultOid;
}

/** Delete a local branch only while it still points at `expected`. */
export function deleteLocalBranch(name: string, expected: string): void {
  assert(localBranchOid(name) === expected, "Local feature branch changed before deletion.");
  mutateGitCaptured(["branch", "-D", "--", name]);
}

/** The error `deleteRemoteBranch` raises when the GitHub branch is no longer at the expected head. */
export const REMOTE_BRANCH_MOVED = "Remote branch changed before deletion.";
/**
 * Delete a branch on GitHub while it still points at `expected`. REST avoids
 * pre-push hooks, but GitHub has no expected-OID delete guard, so the ref is
 * read first. A delete that failed in transit may have landed: `recheck` (and
 * the ref) are confirmed again before it is resent. Returns false when the
 * branch was already absent. Once confirmed absent on GitHub, matching local
 * remote-tracking refs still at `expected` are pruned atomically.
 */
export function deleteRemoteBranch(repo: string, url: string, name: string, expected: string, recheck?: () => void): boolean {
  const live = remoteBranchHead(url, name);
  if (!live) {
    pruneRemoteTrackingRefs(url, name, expected);
    return false;
  }
  assert(live === expected, REMOTE_BRANCH_MOVED);
  retryCheckedGitHubMutation(() => { read("gh", ["api", "--method", "DELETE", `repos/${repo}/git/refs/heads/${encodeURIComponent(name)}`]); }, () => {
    // These reads retry on their own too, so a recheck can add its own bounded backoff to the delete's.
    recheck?.();
    const remote = remoteBranchHead(url, name);
    assert(!remote || remote === expected, REMOTE_BRANCH_MOVED);
    return !remote;
  });
  pruneRemoteTrackingRefs(url, name, expected);
  return true;
}
