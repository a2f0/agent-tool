/**
 * `agent-tool space`: dry-run-first disk cleanup for one repository, a matrix
 * workspace and its checkouts, optional sibling clones and worktrees, and
 * optionally this machine's developer caches.
 *
 * In a repository it removes only paths that git reports as ignored and
 * untracked, whose names mark them as regenerable output, that are not
 * symlinks or nested repositories, in repositories no other process is
 * working in. It never runs `git clean`, never touches tracked or untracked
 * (unignored) files, and never deletes clones.
 */
import { rmSync, statfsSync, writeSync } from "node:fs";
import path from "node:path";
import { type ProcessRow, processTable } from "../processes/table";
import {
  type BusyProcess,
  dirtyWorkingPaths,
  formatAge,
  gitDirs,
  gitLockReason,
  parseDuration,
  type RecentHit,
  recentActivity,
  recordedBusyProcesses,
} from "./activity";
import { type Candidate, measure, scanWorkingTree, selected, TIERS, type Tier, unsafeReason } from "./candidates";
import { applyMachine, type MachineItem, machineItems } from "./machine";
import { busyRoots, type Proc, processes } from "./processes";
import { resolveTargets, type Target } from "./targets";

interface RepoReport {
  readonly name: string;
  readonly root: string;
  busy?: BusyProcess[];
  busyReason?: string;
  recent?: RecentHit;
  error?: string;
  candidates: Candidate[];
  removed?: string[];
  failed?: Array<{ path: string; error: string }>;
}

interface RepoMeta {
  readonly gitDir?: string;
  readonly commonDir?: string;
  readonly dirty: string[];
}

export interface Options {
  readonly names: string[];
  readonly tiers: Set<Tier>;
  readonly apply: boolean;
  readonly json: boolean;
  readonly machine: boolean;
  readonly includeBusy: boolean;
  readonly siblings: boolean;
  readonly minAgeMs?: number;
}

export const SPACE_USAGE = `Usage: agent-tool space [checkout-or-path...] [--siblings] [--min-age <duration>] [--builds] [--deps] [--machine] [--include-busy] [--apply] [--json]

Reports regenerable, git-ignored, untracked paths and removes them with --apply.
From a matrix workspace it covers the workspace and every checkout, or the
named checkouts; elsewhere, the repository holding the working directory.

  (default)        caches: .turbo, .parcel-cache, .eslintcache, .stylelintcache, coverage,
                   .nyc_output, test-results, playwright-report, blob-report, __pycache__,
                   .pytest_cache, .mypy_cache, .ruff_cache, node_modules/.cache and .vite,
                   .next/cache, .wrangler/tmp
  --builds         also build outputs: dist, build, out, .next, .nuxt, .output, .svelte-kit,
                   .expo, .gradle, .build, DerivedData, *.tsbuildinfo, Cargo's target, wasm-pack pkg
  --deps           also installed dependencies: node_modules, .venv, Pods, vendor/bundle
  --machine        also developer caches outside repositories (DerivedData, brew, bun, npm, cargo)
  --siblings       also matching sibling clones (by origin), sibling matrix checkouts, and linked worktrees
  --min-age <dur>  skip repositories active within <dur> (e.g. 30m, 8h, 1d); without --deps,
                   allows cleaning quiet agent harnesses older than <dur> with no worker children
  --include-busy   clean repositories other processes are working in
  --apply          remove what the report lists; without it nothing changes
  --json           JSON output for agents`;

type Switches = Record<"apply" | "json" | "machine" | "includeBusy" | "siblings", boolean>;

/** The boolean options, by the field each sets. */
const SWITCHES = new Map<string, keyof Switches>([
  ["--apply", "apply"],
  ["--json", "json"],
  ["--machine", "machine"],
  ["--include-busy", "includeBusy"],
  ["--siblings", "siblings"],
]);

/** The options that add a tier to the default caches. */
const TIER_OPTIONS = new Map<string, Tier>([
  ["--builds", "builds"],
  ["--deps", "deps"],
]);

export function parseOptions(argv: string[]): Options {
  const names: string[] = [];
  const tiers = new Set<Tier>(["caches"]);
  const switches: Switches = { apply: false, json: false, machine: false, includeBusy: false, siblings: false };
  let minAgeMs: number | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--min-age") {
      const value = argv[++index];
      if (!value) throw new Error(`missing value for --min-age\n\n${SPACE_USAGE}`);
      try {
        minAgeMs = parseDuration(value);
      } catch (error) {
        throw new Error(`${(error as Error).message}\n\n${SPACE_USAGE}`);
      }
      continue;
    }
    if (arg.startsWith("--min-age=")) {
      const value = arg.slice("--min-age=".length);
      if (!value) throw new Error(`missing value for --min-age\n\n${SPACE_USAGE}`);
      try {
        minAgeMs = parseDuration(value);
      } catch (error) {
        throw new Error(`${(error as Error).message}\n\n${SPACE_USAGE}`);
      }
      continue;
    }
    const field = SWITCHES.get(arg);
    const tier = TIER_OPTIONS.get(arg);
    if (field) switches[field] = true;
    else if (tier) tiers.add(tier);
    else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n\n${SPACE_USAGE}`);
    else names.push(arg);
  }
  return { names, tiers, ...switches, ...(minAgeMs !== undefined ? { minAgeMs } : {}) };
}

function size(bytes: number | undefined): string {
  if (bytes === undefined) return "?";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes,
    unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit > 1 ? 1 : 0)} ${units[unit]}`;
}

/** Bytes one tier would free, counting a nested path once with its parent. */
function tierBytes(candidates: Candidate[], tier: Tier): number {
  return selected(candidates, new Set([tier])).reduce((sum, candidate) => sum + candidate.bytes, 0);
}

/** Bytes each tier would free across every repository. */
function tierTotals(repos: RepoReport[]): Record<Tier, number> {
  const totals: Record<Tier, number> = { caches: 0, builds: 0, deps: 0 };
  for (const tier of TIERS) for (const repo of repos) totals[tier] += tierBytes(repo.candidates, tier);
  return totals;
}

/** The busy processes reported for a repository; undefined when there are none. */
function workersOf(procs: Proc[] | undefined): BusyProcess[] | undefined {
  return procs?.map(({ pid, name, cwd }) => ({ pid, name, cwd: cwd ?? "(unreadable)" }));
}

function mergeBusy(fromProcs: BusyProcess[] | undefined, fromLedger: BusyProcess[]): BusyProcess[] | undefined {
  if (!fromProcs?.length && fromLedger.length === 0) return undefined;
  const merged = new Map<number, BusyProcess>();
  for (const proc of fromProcs ?? []) merged.set(proc.pid, proc);
  for (const proc of fromLedger) if (!merged.has(proc.pid)) merged.set(proc.pid, proc);
  return [...merged.values()];
}

function free(directory: string): number {
  const stats = statfsSync(directory);
  return stats.bavail * stats.bsize;
}

const PRINT = (text: string) => {
  writeSync(1, `${text}\n`);
};

/** One cached `processTable()` call per pass, run only if a repository actually has recorded processes. */
function lazyTable(loader: () => Map<number, ProcessRow>): () => Map<number, ProcessRow> {
  let cached: Map<number, ProcessRow> | undefined;
  return () => (cached ??= loader());
}

/**
 * One cleanup run: report, and with --apply remove. Returns 1 when a repository
 * could not be scanned or a removal failed, else 0; throws on a usage error or
 * when processes cannot be listed.
 */
export function space(
  argv: string[],
  cwd = process.cwd(),
  discover: () => Proc[] = processes,
  print: (text: string) => void = PRINT,
  now: () => number = Date.now,
  loadProcessTable: () => Map<number, ProcessRow> = processTable,
): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    print(SPACE_USAGE);
    return 0;
  }
  const options = parseOptions(argv);
  const { workspace, targets } = resolveTargets(cwd, options.names, { siblings: options.siblings });
  const volume = workspace ?? targets[0]?.root ?? cwd;
  const before = free(volume);
  const quietHarnessMinAgeMs = options.minAgeMs !== undefined && !options.tiers.has("deps") ? options.minAgeMs : undefined;
  const procs = listProcesses(discover, options.includeBusy);
  const busy = busyRoots(
    procs,
    targets.map(target => target.root),
    process.pid,
    { quietHarnessMinAgeMs },
  );

  const scanTable = lazyTable(loadProcessTable);
  const scanNow = now();
  const meta = new Map<string, RepoMeta>();
  const repos: RepoReport[] = targets.map(target => scanRepo(target, busy, options, scanTable, scanNow, meta));
  const machine = options.machine ? machineItems(procs) : [];

  // A repository that could not be scanned was not cleaned: report it as a failure.
  let failures = repos.filter(repo => repo.error).length;
  if (options.apply) {
    failures += cleanRepos(repos, targets, options, discover, quietHarnessMinAgeMs, now, loadProcessTable, meta);
    // --include-busy covers repositories only: package caches and DerivedData always wait for installs and builds.
    failures += applyMachine(machine, discover);
  }
  const after = options.apply ? free(volume) : undefined;

  const report: Report = { options, workspace, before, after, totals: tierTotals(repos), repos, machine };
  print(options.json ? jsonReport(report) : textReport(report));
  return failures > 0 ? 1 : 0;
}

/** Everything one run found and did, as both reports print it. */
interface Report {
  readonly options: Options;
  readonly workspace: string | undefined;
  readonly before: number;
  readonly after: number | undefined;
  readonly totals: Record<Tier, number>;
  readonly repos: RepoReport[];
  readonly machine: MachineItem[];
}

/** The process list; with --include-busy a failure to list them counts as no processes. */
function listProcesses(discover: () => Proc[], includeBusy: boolean): Proc[] {
  try {
    return discover();
  } catch (error) {
    if (!includeBusy) throw error;
    return [];
  }
}

/** One repository's candidates, each sized, and the processes/locks/recency holding it back. */
function scanRepo(
  target: Target,
  busy: Map<string, Proc[]>,
  options: Options,
  loadTable: () => Map<number, ProcessRow>,
  nowMs: number,
  meta: Map<string, RepoMeta>,
): RepoReport {
  const report: RepoReport = { ...target, candidates: [] };
  const dirs = gitDirs(target.root);
  const recorded = dirs ? recordedBusyProcesses(target.root, dirs.commonDir, loadTable) : [];
  report.busy = mergeBusy(workersOf(busy.get(target.root)), recorded);
  report.busyReason = dirs ? gitLockReason(dirs.gitDir) : undefined;
  let dirty: string[] = [];
  try {
    const scanned = scanWorkingTree(target.root);
    report.candidates = scanned.candidates;
    dirty = scanned.dirty;
  } catch (error) {
    report.error = (error as Error).message;
  }
  meta.set(target.root, { gitDir: dirs?.gitDir, commonDir: dirs?.commonDir, dirty });
  // du counts a directory once per call, so a nested cache measured alongside its parent
  // would read as empty: measure outer paths and nested ones in separate calls.
  const nested = (candidate: Candidate) => report.candidates.some(other => candidate.path.startsWith(`${other.path}/`));
  for (const group of [report.candidates.filter(candidate => !nested(candidate)), report.candidates.filter(nested)]) {
    const sizes = measure(group.map(candidate => path.join(target.root, candidate.path)));
    for (const candidate of group) candidate.bytes = sizes.get(path.join(target.root, candidate.path)) ?? 0;
  }
  if (!report.error && options.minAgeMs !== undefined && (options.includeBusy || (!report.busy && !report.busyReason))) {
    report.recent = recentActivity(target.root, dirs?.gitDir, report.candidates, options.tiers, dirty, nowMs, options.minAgeMs);
  }
  return report;
}

/** Removes the chosen tiers from every scanned repository that is not busy or recent; returns the number of failed removals. */
function cleanRepos(
  repos: RepoReport[],
  targets: Target[],
  options: Options,
  discover: () => Proc[],
  quietHarnessMinAgeMs: number | undefined,
  now: () => number,
  loadProcessTable: () => Map<number, ProcessRow>,
  meta: Map<string, RepoMeta>,
): number {
  let failures = 0;
  const targetRoots = targets.map(target => target.root);
  for (const repo of repos) {
    if (repo.error) continue;
    const dirs = gitDirs(repo.root) ?? meta.get(repo.root);
    // Scans and earlier removals take a while; judge each repository from a fresh process list.
    if (!options.includeBusy) {
      let procs: Proc[];
      try {
        procs = discover();
      } catch (error) {
        // Earlier repositories were cleaned already: report this one as not cleaned, and the run's removals.
        repo.error = `not cleaned: ${(error as Error).message}`;
        // The scan-time list is stale and the repository was not judged busy: only the error stands.
        repo.busy = undefined;
        repo.busyReason = undefined;
        repo.recent = undefined;
        failures++;
        continue;
      }
      const recorded = dirs?.commonDir ? recordedBusyProcesses(repo.root, dirs.commonDir, lazyTable(loadProcessTable)) : [];
      repo.busy = mergeBusy(workersOf(busyRoots(procs, targetRoots, process.pid, { quietHarnessMinAgeMs }).get(repo.root)), recorded);
      repo.busyReason = dirs?.gitDir ? gitLockReason(dirs.gitDir) : undefined;
      if (repo.busy || repo.busyReason) {
        repo.recent = undefined;
        continue;
      }
    }
    if (options.minAgeMs !== undefined) {
      const dirty = dirtyWorkingPaths(repo.root);
      repo.recent = recentActivity(repo.root, dirs?.gitDir, repo.candidates, options.tiers, dirty, now(), options.minAgeMs);
      if (repo.recent) continue;
    }
    failures += removeCandidates(repo, options.tiers);
  }
  return failures;
}

/** Removes one repository's chosen candidates, rechecking each first; returns the number that failed. */
function removeCandidates(repo: RepoReport, tiers: Set<Tier>): number {
  const removed: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  repo.removed = removed;
  repo.failed = failed;
  for (const candidate of selected(repo.candidates, tiers)) {
    // Re-check at removal time: the tree may have changed since the scan.
    const reason = unsafeReason(repo.root, candidate.path);
    if (reason) {
      if (reason !== "missing") failed.push({ path: candidate.path, error: reason });
      continue;
    }
    try {
      rmSync(path.join(repo.root, candidate.path), { recursive: true, force: true });
      removed.push(candidate.path);
    } catch (error) {
      failed.push({ path: candidate.path, error: (error as Error).message });
    }
  }
  return failed.length;
}

function skipReason(repo: RepoReport, includeBusy: boolean): "busy" | "recent" | undefined {
  if (repo.error) return undefined;
  if (!includeBusy && (repo.busy || repo.busyReason)) return "busy";
  if (repo.recent) return "recent";
  return undefined;
}

function jsonReport({ options, workspace, before, after, totals, repos, machine }: Report): string {
  return JSON.stringify(
    {
      applied: options.apply,
      workspace: workspace ?? null,
      tiers: [...options.tiers],
      ...(options.minAgeMs !== undefined && { minAgeMs: options.minAgeMs }),
      free: { before, ...(after !== undefined && { after }) },
      totals,
      // A repository that could not be scanned reports its error, as the text report does, not also a busy/recent skip.
      repos: repos.map(repo => ({ ...repo, skipped: skipReason(repo, options.includeBusy) })),
      ...(options.machine && { machine: machine.map(({ apply: _apply, ...item }) => item) }),
    },
    null,
    2,
  );
}

function textReport({ options, workspace, before, after, totals, repos, machine }: Report): string {
  const lines = [`Space cleanup ${options.apply ? "(applied)" : "(dry run)"}: ${size(before)} free${workspace ? ` in matrix workspace ${workspace}` : ""}`];
  for (const repo of repos) lines.push(...repoLines(repo, options));
  if (options.machine) {
    lines.push("\nmachine");
    for (const item of machine) lines.push(`  ${size(item.bytes).padStart(10)}  ${item.description}: ${machineState(item, options.apply)}`);
  }
  lines.push(
    `\nTotals: caches ${size(totals.caches)}, builds ${size(totals.builds)}${options.tiers.has("builds") ? "" : " (--builds)"}, deps ${size(totals.deps)}${options.tiers.has("deps") ? "" : " (--deps)"}`,
  );
  if (after !== undefined) lines.push(`Free: ${size(before)} -> ${size(after)}`);
  else lines.push("Nothing changed; rerun with --apply to remove the listed tiers.");
  return lines.join("\n");
}

/** One repository's section: its status, per-tier sizes, largest chosen paths, and failures. */
function repoLines(repo: RepoReport, options: Options): string[] {
  const chosen = selected(repo.candidates, options.tiers);
  const perTier = TIERS.map(tier => `${tier} ${size(tierBytes(repo.candidates, tier))}`).join(", ");
  const lines = [`\n${repo.name}${repoStatus(repo, options.includeBusy)}\n  ${perTier}`];
  for (const candidate of chosen.toSorted((a, b) => b.bytes - a.bytes).slice(0, 8))
    lines.push(
      `  ${options.apply && repo.removed?.includes(candidate.path) ? "removed" : candidate.tier.padEnd(7)} ${size(candidate.bytes).padStart(10)}  ${candidate.path}`,
    );
  if (chosen.length > 8) lines.push(`  ... and ${chosen.length - 8} more`);
  for (const failure of repo.failed ?? []) lines.push(`  FAILED ${failure.path}: ${failure.error}`);
  return lines;
}

function repoStatus(repo: RepoReport, includeBusy: boolean): string {
  if (repo.error) return ` error: ${repo.error}`;
  if (!includeBusy && (repo.busy || repo.busyReason)) {
    const parts: string[] = [];
    if (repo.busy?.length) {
      const shown = repo.busy
        .slice(0, 3)
        .map(proc => `${proc.name} ${proc.pid}`)
        .join(", ");
      parts.push(`${shown}${repo.busy.length > 3 ? ", ..." : ""}`);
    }
    if (repo.busyReason) parts.push(repo.busyReason);
    return ` skipped, busy: ${parts.join("; ")}`;
  }
  if (repo.recent) return ` skipped, recent: ${repo.recent.path} (${formatAge(repo.recent.ageSeconds * 1000)} ago)`;
  return "";
}

function machineState(item: MachineItem, apply: boolean): string {
  if (item.reportOnly) return "review";
  if (item.skipped) return `skipped (${item.skipped})`;
  return item.result ?? (apply ? "" : "would clean");
}

/** The CLI entry: a run's exit status, or 2 with the message on stderr when it cannot run. */
export function spaceCommand(argv: string[]): number {
  try {
    return space(argv);
  } catch (error) {
    writeSync(2, `${(error as Error).message}\n`);
    return 2;
  }
}
