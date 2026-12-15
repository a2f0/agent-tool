/** Repository-level activity checks: git locks, recorded processes, and recency cooldown. */
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { membersOf, readRecords } from "../processes/ledger";
import { ancestors, type ProcessRow, processTable } from "../processes/table";
import { isolatedGit } from "../system/checkouts";
import { type Candidate, parsePorcelain, selected, type Tier } from "./candidates";
import { PIPELINE_FILTERS } from "./processes";

const DURATION_UNITS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

/** Parses a positive duration such as `30m`, `8h`, or `1d` into milliseconds. */
export function parseDuration(raw: string): number {
  const match = /^([1-9]\d*)([smhd])$/i.exec(raw.trim());
  if (!match) throw new Error(`invalid duration ${raw}; use a positive value like 30m, 8h, or 1d`);
  return Number(match[1]) * DURATION_UNITS[match[2]!.toLowerCase()]!;
}

/** Compact human-readable age from milliseconds. */
export function formatAge(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/** Absolute `.git` directory and shared common directory for one repository, or undefined when unreadable. */
export function gitDirs(root: string): { gitDir: string; commonDir: string } | undefined {
  const result = isolatedGit(root, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (result.status !== 0) return undefined;
  const [rawGitDir, rawCommonDir] = result.stdout.trim().split("\n");
  if (!rawGitDir || !rawCommonDir) return undefined;
  const resolve = (dir: string) => {
    try {
      return realpathSync(dir);
    } catch {
      return path.resolve(root, dir);
    }
  };
  return { gitDir: resolve(rawGitDir), commonDir: resolve(rawCommonDir) };
}

/** Git lock files and in-progress operation markers inside a checkout's gitDir. */
const GIT_LOCKS: ReadonlyArray<readonly [string, string]> = [
  ["index.lock", "git index.lock"],
  ["HEAD.lock", "git HEAD.lock"],
  ["MERGE_HEAD", "git merge in progress"],
  ["REBASE_HEAD", "git rebase in progress"],
  ["rebase-merge", "git rebase in progress"],
  ["rebase-apply", "git rebase in progress"],
  ["CHERRY_PICK_HEAD", "git cherry-pick in progress"],
  ["REVERT_HEAD", "git revert in progress"],
  ["sequencer", "git cherry-pick or revert in progress"],
  ["BISECT_LOG", "git bisect in progress"],
];

/** Active git lock or multi-step git operation in `gitDir`, or undefined when idle. */
export function gitLockReason(gitDir: string): string | undefined {
  for (const [marker, reason] of GIT_LOCKS) {
    if (existsSync(path.join(gitDir, marker))) return reason;
  }
  return undefined;
}

export interface BusyProcess {
  readonly pid: number;
  readonly name: string;
  readonly cwd: string;
}

function deepestRoot(candidate: string, roots: readonly string[]): string | undefined {
  let resolved = candidate;
  try {
    resolved = realpathSync(candidate);
  } catch {
    resolved = path.resolve(candidate);
  }
  const byDepth = roots.toSorted((a, b) => b.length - a.length);
  return byDepth.find(root => resolved === root || resolved.startsWith(`${root}${path.sep}`));
}

/**
 * Live or orphaned processes recorded in `<commonDir>/agent-tool/processes/`
 * whose working directory belongs to `root` (as the deepest matching target root).
 * `loadTable` runs only when the repository actually has matching records.
 */
export function recordedBusyProcesses(
  root: string,
  commonDir: string,
  targetRoots: readonly string[] = [root],
  loadTable: () => Map<number, ProcessRow> = processTable,
  self = process.pid,
): BusyProcess[] {
  const dir = path.join(commonDir, "agent-tool", "processes");
  if (!existsSync(dir)) return [];
  const { records } = readRecords(dir);
  const matching = records.filter(record => deepestRoot(record.cwd, targetRoots) === root);
  if (matching.length === 0) return [];
  const table = loadTable();
  const own = ancestors(table, self);
  const group = table.get(self)?.pgid;
  const seen = new Set<number>();
  const busy: BusyProcess[] = [];
  for (const record of matching) {
    const { state, members } = membersOf(record, table, records);
    if (state !== "running" && state !== "orphaned") continue;
    for (const member of members) {
      const executable = path.basename(member.command.split(/\s+/, 1)[0] ?? "").replace(/^-/, "") || "process";
      const pipeline = group !== undefined && member.pgid === group && PIPELINE_FILTERS.has(executable);
      if (own.has(member.pid) || member.ppid === self || pipeline || seen.has(member.pid)) continue;
      seen.add(member.pid);
      busy.push({ pid: member.pid, name: executable, cwd: record.cwd });
    }
  }
  return busy;
}

export interface RecentHit {
  readonly path: string;
  readonly ageSeconds: number;
}

/** Current dirty/untracked non-ignored paths in `root`, or undefined when `git status` fails. */
export function dirtyWorkingPaths(root: string): string[] | undefined {
  const status = isolatedGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  if (status.status !== 0) return undefined;
  return parsePorcelain(status.stdout).dirty;
}

/** Git metadata paths that reflect local repository work (excluding FETCH_HEAD and packed-refs, which passive fetches touch). */
const GIT_STATE_FILES = ["HEAD", "index", "ORIG_HEAD", "logs/HEAD"];

function checkTreeRecent(fullPath: string, displayPath: string, cutoffMs: number, nowMs: number, recurse: boolean): RecentHit | undefined {
  let stat;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return undefined;
  }
  if (stat.mtimeMs >= cutoffMs) {
    return { path: displayPath, ageSeconds: Math.max(0, Math.floor((nowMs - stat.mtimeMs) / 1000)) };
  }
  if (stat.isSymbolicLink() || !recurse || !stat.isDirectory()) return undefined;
  let entries;
  try {
    entries = readdirSync(fullPath, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const hit = checkTreeRecent(path.join(fullPath, entry.name), `${displayPath}/${entry.name}`, cutoffMs, nowMs, true);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * First file or directory inside a repository's git state, dirty working tree,
 * or selected build/cache candidates modified within `minAgeMs` of `nowMs`;
 * undefined when the repository has been quiet at least `minAgeMs`.
 */
export function recentActivity(
  root: string,
  gitDir: string | undefined,
  candidates: Candidate[],
  tiers: ReadonlySet<Tier>,
  dirtyPaths: string[],
  nowMs: number,
  minAgeMs: number,
): RecentHit | undefined {
  const cutoffMs = nowMs - minAgeMs;
  if (gitDir) {
    for (const rel of GIT_STATE_FILES) {
      const hit = checkTreeRecent(path.join(gitDir, rel), `.git/${rel}`, cutoffMs, nowMs, false);
      if (hit) return hit;
    }
    const headsHit = checkTreeRecent(path.join(gitDir, "refs", "heads"), ".git/refs/heads", cutoffMs, nowMs, true);
    if (headsHit) return headsHit;
  }
  for (const rel of dirtyPaths) {
    const full = path.join(root, rel);
    const hit = checkTreeRecent(full, rel, cutoffMs, nowMs, true);
    if (hit) return hit;
    // A deleted file or directory tree has no entry to stat; walk up to the nearest existing ancestor inside `root`.
    if (!existsSync(full)) {
      let ancestorRel = path.posix.dirname(rel);
      while (true) {
        const ancestorFull = ancestorRel === "." ? root : path.join(root, ancestorRel);
        if (existsSync(ancestorFull)) {
          const ancestorHit = checkTreeRecent(ancestorFull, ancestorRel, cutoffMs, nowMs, false);
          if (ancestorHit) return ancestorHit;
          break;
        }
        if (ancestorRel === ".") break;
        const next = path.posix.dirname(ancestorRel);
        if (next === ancestorRel) break;
        ancestorRel = next;
      }
    }
  }
  for (const candidate of selected(candidates, tiers)) {
    const hit = checkTreeRecent(path.join(root, candidate.path), candidate.path, cutoffMs, nowMs, true);
    if (hit) return hit;
  }
  return undefined;
}
