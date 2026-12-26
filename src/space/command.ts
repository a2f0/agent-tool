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
import { applyMachine, type MachineItem, type MachineItemsOptions, machineItems } from "./machine";
import { busyRoots, type Proc, processes } from "./processes";
import { resolveTargets, type Target } from "./targets";

export type RepoOutcome =
  | { readonly status: "ready" }
  | { readonly status: "busy"; readonly busy: readonly [BusyProcess, ...BusyProcess[]]; readonly busyReason?: string }
  | { readonly status: "busy"; readonly busy?: undefined; readonly busyReason: string }
  | { readonly status: "recent"; readonly recent: RecentHit }
  | { readonly status: "error"; readonly error: string }
  | { readonly status: "cleaned"; readonly removed: string[]; readonly failed: Array<{ path: string; error: string }> };

export type RepoEvent =
  | { readonly type: "scan-error"; readonly error: string }
  | { readonly type: "busy"; readonly busy: readonly [BusyProcess, ...BusyProcess[]]; readonly busyReason?: string }
  | { readonly type: "busy"; readonly busy?: undefined; readonly busyReason: string }
  | { readonly type: "recent"; readonly recent: RecentHit }
  | { readonly type: "ready" }
  | { readonly type: "apply-error"; readonly error: string }
  | { readonly type: "cleaned"; readonly removed: string[]; readonly failed: Array<{ path: string; error: string }> };

/** Pure state transition for one repository across scan and apply phases. */
export function repoTransition(state: RepoOutcome, event: RepoEvent): RepoOutcome {
  if (state.status === "error" || state.status === "cleaned") return state;
  switch (event.type) {
    case "scan-error":
    case "apply-error":
      return { status: "error", error: event.error };
    case "busy":
      return event.busy
        ? { status: "busy", busy: event.busy, ...(event.busyReason ? { busyReason: event.busyReason } : {}) }
        : { status: "busy", busyReason: event.busyReason };
    case "recent":
      return { status: "recent", recent: event.recent };
    case "ready":
      return { status: "ready" };
    case "cleaned":
      return state.status === "ready" ? { status: "cleaned", removed: event.removed, failed: event.failed } : state;
  }
}

interface RepoState {
  readonly name: string;
  readonly root: string;
  busy?: BusyProcess[];
  candidates: Candidate[];
  outcome: RepoOutcome;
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
  /** Bytes that must be free: check, and with `apply` clean in stages until they are. */
  readonly ensureBytes?: number;
}

export const SPACE_USAGE = `Usage: agent-tool space [checkout-or-path...] [--siblings] [--min-age <duration>] [--builds] [--deps] [--machine] [--include-busy] [--apply] [--json]
       agent-tool space --ensure <GiB> [--apply] [--json]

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
  --ensure <GiB>   exit 0 when that much is free, else 1; with --apply, first clean caches and
                   build outputs until it is: this repository's linked worktrees, this
                   repository, siblings idle for 8 hours, then developer caches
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
  let ensureBytes: number | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--min-age" || arg.startsWith("--min-age=")) {
      const value = arg === "--min-age" ? argv[++index] : arg.slice("--min-age=".length);
      if (!value) throw new Error(`missing value for --min-age\n\n${SPACE_USAGE}`);
      try {
        minAgeMs = parseDuration(value);
      } catch (error) {
        throw new Error(`${(error as Error).message}\n\n${SPACE_USAGE}`);
      }
      continue;
    }
    if (arg === "--ensure" || arg.startsWith("--ensure=")) {
      const value = arg === "--ensure" ? argv[++index] : arg.slice("--ensure=".length);
      ensureBytes = parseGibibytes(value);
      continue;
    }
    const field = SWITCHES.get(arg);
    const tier = TIER_OPTIONS.get(arg);
    if (field) switches[field] = true;
    else if (tier) tiers.add(tier);
    else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n\n${SPACE_USAGE}`);
    else names.push(arg);
  }
  // Its stages choose what to clean; an option that widened them would remove more than "enough space" needs.
  if (ensureBytes !== undefined && (names.length > 0 || tiers.size > 1 || switches.machine || switches.includeBusy || switches.siblings || minAgeMs !== undefined))
    throw new Error(`--ensure chooses what to clean; combine it only with --apply and --json\n\n${SPACE_USAGE}`);
  return { names, tiers, ...switches, ...(minAgeMs !== undefined ? { minAgeMs } : {}), ...(ensureBytes !== undefined ? { ensureBytes } : {}) };
}

/** Bytes in a positive number of GiB, written `20` or `20GiB`. */
function parseGibibytes(value: string | undefined): number {
  const match = /^(\d+(?:\.\d+)?)(?:GiB)?$/i.exec(value ?? "");
  const bytes = match ? Number(match[1]) * 1024 ** 3 : 0;
  if (bytes <= 0 || !Number.isFinite(bytes)) throw new Error(`--ensure needs a number of GiB, such as 20\n\n${SPACE_USAGE}`);
  return bytes;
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
function tierTotals(repos: RepoState[]): Record<Tier, number> {
  const totals: Record<Tier, number> = { caches: 0, builds: 0, deps: 0 };
  for (const tier of TIERS) for (const repo of repos) totals[tier] += tierBytes(repo.candidates, tier);
  return totals;
}

/** The busy processes reported for a repository; undefined when there are none. */
function workersOf(procs: Proc[] | undefined): BusyProcess[] | undefined {
  return procs?.map(({ pid, name, cwd }) => ({ pid, name, cwd: cwd ?? "(unreadable)" }));
}

function busyEvent(busy: BusyProcess[] | undefined, busyReason: string | undefined): Extract<RepoEvent, { type: "busy" }> | undefined {
  if (busy && busy.length > 0) return { type: "busy", busy: [busy[0]!, ...busy.slice(1)], ...(busyReason ? { busyReason } : {}) };
  if (busyReason) return { type: "busy", busyReason };
  return undefined;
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
  freeBytes: (directory: string) => number = free,
  developerCaches: (procs: Proc[], options?: MachineItemsOptions) => MachineItem[] = (procs, options) => machineItems(procs, undefined, options),
): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    print(SPACE_USAGE);
    return 0;
  }
  const options = parseOptions(argv);
  if (options.ensureBytes !== undefined) return ensure(options, options.ensureBytes, cwd, { discover, print, now, loadProcessTable, freeBytes, developerCaches });
  const { workspace, anchor, targets } = resolveTargets(cwd, options.names, { siblings: options.siblings });
  const before = freeBytes(anchor);
  const quietHarnessMinAgeMs = options.minAgeMs !== undefined && !options.tiers.has("deps") ? options.minAgeMs : undefined;
  const procs = listProcesses(discover, options.includeBusy);
  const targetRoots = targets.map(target => target.root);
  const busy = busyRoots(procs, targetRoots, process.pid, { quietHarnessMinAgeMs });

  const scanTable = lazyTable(loadProcessTable);
  const scanNow = now();
  const repos: RepoState[] = targets.map(target => scanRepo(target, targetRoots, busy, options, scanTable, scanNow));
  const machine = options.machine ? developerCaches(procs) : [];

  // A repository that could not be scanned was not cleaned: report it as a failure.
  let failures = repos.filter(repo => repo.outcome.status === "error").length;
  if (options.apply) {
    failures += cleanRepos(repos, targetRoots, options, discover, quietHarnessMinAgeMs, now, loadProcessTable);
    // --include-busy covers repositories only: package caches and DerivedData always wait for installs and builds.
    failures += applyMachine(machine, discover);
  }
  const after = options.apply ? freeBytes(anchor) : undefined;

  const report: Report = { options, workspace, before, after, totals: tierTotals(repos), repos, machine };
  print(options.json ? jsonReport(report) : textReport(report));
  return failures > 0 ? 1 : 0;
}

/** What a run reads from and writes to outside the repositories. */
interface Environment {
  readonly discover: () => Proc[];
  readonly print: (text: string) => void;
  readonly now: () => number;
  readonly loadProcessTable: () => Map<number, ProcessRow>;
  readonly freeBytes: (directory: string) => number;
  readonly developerCaches: (procs: Proc[], options?: MachineItemsOptions) => MachineItem[];
}

/** How long a sibling must have been quiet before `--ensure` cleans it: the scheduled cleanup's rule. */
const SIBLING_IDLE_MS = 8 * 60 * 60 * 1000;

/** What `--ensure` removes from a repository; never installed dependencies. */
const ENSURE_TIERS = new Set<Tier>(["caches", "builds"]);

/**
 * `--ensure`: 0 when `wanted` bytes are free, else 1. With --apply it first
 * cleans caches and build outputs, cheapest to lose first, and stops at the
 * first repository or developer cache that leaves enough: the linked worktrees
 * of the caller's repository (or of its workspace and checkouts), then those
 * repositories themselves with the caller's last, sibling clones idle for 8
 * hours, then developer caches. Each repository is scanned only when its turn
 * comes, so a full disk gets room after the first one. Busy checks and removal
 * checks are the same as every other run's. When processes cannot be listed it
 * throws before anything was cleaned, and afterwards stops and reports why.
 */
function ensure(options: Options, wanted: number, cwd: string, env: Environment): number {
  const { workspace, anchor, targets: seeds } = resolveTargets(cwd, []);
  const before = env.freeBytes(anchor);
  const enough = () => env.freeBytes(anchor) >= wanted;
  const repos: RepoState[] = [];
  const machine: MachineItem[] = [];
  const finish = (after: number, stopped?: string): number => {
    const report: EnsureReport = { options, workspace, wanted, reached: after >= wanted, before, after, repos, machine, ...(stopped !== undefined ? { stopped } : {}) };
    env.print(options.json ? ensureJson(report) : ensureText(report));
    return report.reached ? 0 : 1;
  };
  if (!options.apply || before >= wanted) return finish(before);

  const cleanStage = (targets: Target[], roots: string[], stage: Options) => {
    if (targets.length === 0 || enough()) return;
    const quietHarnessMinAgeMs = stage.minAgeMs;
    const busy = busyRoots(env.discover(), roots, process.pid, { quietHarnessMinAgeMs });
    const table = lazyTable(env.loadProcessTable);
    for (const target of targets) {
      if (enough()) return;
      const repo = scanRepo(target, roots, busy, stage, table, env.now(), stage.tiers);
      repos.push(repo);
      if (repo.outcome.status !== "ready" || repo.candidates.length === 0) continue;
      // Listed here, not in cleanRepos, which would report a failed listing as this repository's error and go on to the next.
      const fresh = env.discover();
      cleanRepos([repo], roots, stage, () => fresh, quietHarnessMinAgeMs, env.now, env.loadProcessTable);
    }
  };

  let stopped: string | undefined;
  try {
    const stage: Options = { ...options, tiers: ENSURE_TIERS };
    const own = resolveTargets(cwd, [], { worktrees: true }).targets;
    const ownRoots = own.map(target => target.root);
    const rank = (target: Target) => (target.root === anchor ? 2 : seeds.some(seed => seed.root === target.root) ? 1 : 0);
    cleanStage(own.toSorted((a, b) => rank(a) - rank(b)), ownRoots, stage);
    if (!enough()) {
      const all = resolveTargets(cwd, [], { siblings: true }).targets;
      cleanStage(
        all.filter(target => !ownRoots.includes(target.root)),
        all.map(target => target.root),
        { ...stage, minAgeMs: SIBLING_IDLE_MS },
      );
    }
    if (!enough()) {
      machine.push(...env.developerCaches(env.discover(), { includeReportOnly: false }));
      for (const item of machine) {
        if (enough()) break;
        if (item.reportOnly) continue;
        // Listed here for the same reason: applyMachine would report a failed listing as this item's skip.
        const fresh = env.discover();
        applyMachine([item], () => fresh);
      }
    }
  } catch (error) {
    const removedAny = repos.some(({ outcome }) => outcome.status === "cleaned" && outcome.removed.length > 0) || machine.some(item => item.result !== undefined);
    if (!removedAny) throw error;
    stopped = (error as Error).message;
  }
  return finish(env.freeBytes(anchor), stopped);
}

/** Everything an `--ensure` run found and did, as both reports print it. */
interface EnsureReport {
  readonly options: Options;
  readonly workspace: string | undefined;
  readonly wanted: number;
  readonly reached: boolean;
  readonly before: number;
  readonly after: number;
  readonly repos: RepoState[];
  readonly machine: MachineItem[];
  /** Why the run ended before its last stage, when processes could no longer be listed. */
  readonly stopped?: string;
}

function ensureJson({ options, workspace, wanted, reached, before, after, repos, machine, stopped }: EnsureReport): string {
  return JSON.stringify(
    {
      applied: options.apply,
      workspace: workspace ?? null,
      ensure: { wanted, reached },
      free: { before, after },
      repos: repos.map(serializeRepo),
      machine: machine.map(({ apply: _apply, ...item }) => item),
      ...(stopped !== undefined && { stopped }),
    },
    null,
    2,
  );
}

function ensureText({ options, wanted, reached, before, after, repos, machine, stopped }: EnsureReport): string {
  if (repos.length === 0 && machine.length === 0) {
    const state = `${size(after)} free, ${size(wanted)} wanted`;
    return reached ? `Space: enough (${state}); nothing cleaned.` : `Space: LOW (${state})${options.apply ? "." : "; rerun with --apply to clean until it is free."}`;
  }
  const lines = [`Space cleanup until ${size(wanted)} is free: ${size(before)} free`];
  for (const repo of repos) {
    // Most worktrees hold no build output: name only those cleaned or left with some.
    if (repo.candidates.length === 0 && repo.outcome.status !== "error") continue;
    // Still "ready" when the run stopped just before cleaning it.
    const { removed, failed } = repo.outcome.status === "cleaned" ? repo.outcome : { removed: [], failed: [] };
    const bytes = selected(repo.candidates, ENSURE_TIERS).reduce((sum, candidate) => sum + candidate.bytes, 0);
    const cleaned = removed.length === 0 ? " not cleaned" : failed.length > 0 ? " partly cleaned" : " cleaned";
    lines.push(`  ${size(bytes).padStart(10)}  ${repo.name}${repoStatus(repo.outcome) || cleaned}`);
    for (const failure of failed) lines.push(`    FAILED ${failure.path}: ${failure.error}`);
  }
  if (machine.length > 0) {
    lines.push("developer caches");
    for (const item of machine) lines.push(`  ${size(item.bytes).padStart(10)}  ${item.description}: ${machineState(item, options.apply) || (stopped === undefined ? "not needed" : "not cleaned")}`);
  }
  if (stopped !== undefined) lines.push(`Stopped early: ${stopped}`);
  lines.push(`Free: ${size(before)} -> ${size(after)}, ${reached ? "enough" : `still below ${size(wanted)}`}`);
  return lines.join("\n");
}

/** Everything one run found and did, as both reports print it. */
interface Report {
  readonly options: Options;
  readonly workspace: string | undefined;
  readonly before: number;
  readonly after: number | undefined;
  readonly totals: Record<Tier, number>;
  readonly repos: RepoState[];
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

/** One repository's candidates (only those in `only`, when given), each sized, and the processes/locks/recency holding it back. */
function scanRepo(
  target: Target,
  targetRoots: readonly string[],
  busy: Map<string, Proc[]>,
  options: Options,
  loadTable: () => Map<number, ProcessRow>,
  nowMs: number,
  only?: ReadonlySet<Tier>,
): RepoState {
  const liveBusy = workersOf(busy.get(target.root));
  const repo: RepoState = {
    ...target,
    // Kept informational only under --include-busy; otherwise busy state lives solely in `outcome`.
    ...(options.includeBusy && liveBusy ? { busy: liveBusy } : {}),
    candidates: [],
    outcome: { status: "ready" },
  };
  const dirs = gitDirs(target.root);
  if (!dirs) {
    repo.outcome = repoTransition(repo.outcome, { type: "scan-error", error: "could not locate git directory" });
    return repo;
  }

  let dirty: string[] = [];
  try {
    const scanned = scanWorkingTree(target.root, only);
    repo.candidates = scanned.candidates;
    dirty = scanned.dirty;
  } catch (error) {
    repo.outcome = repoTransition(repo.outcome, { type: "scan-error", error: (error as Error).message });
    return repo;
  }

  // du counts a directory once per call, so a nested cache measured alongside its parent
  // would read as empty: measure outer paths and nested ones in separate calls.
  const nested = (candidate: Candidate) => repo.candidates.some(other => candidate.path.startsWith(`${other.path}/`));
  for (const group of [repo.candidates.filter(candidate => !nested(candidate)), repo.candidates.filter(nested)]) {
    const sizes = measure(group.map(candidate => path.join(target.root, candidate.path)));
    for (const candidate of group) candidate.bytes = sizes.get(path.join(target.root, candidate.path)) ?? 0;
  }

  if (!options.includeBusy) {
    const recorded = recordedBusyProcesses(target.root, dirs.commonDir, targetRoots, loadTable);
    const mergedBusy = mergeBusy(liveBusy, recorded);
    const busyReason = gitLockReason(dirs.gitDir);
    const blocked = busyEvent(mergedBusy, busyReason);
    if (blocked) {
      repo.outcome = repoTransition(repo.outcome, blocked);
      return repo;
    }
  }
  if (options.minAgeMs !== undefined) {
    const hit = recentActivity(target.root, dirs.gitDir, repo.candidates, options.tiers, dirty, nowMs, options.minAgeMs);
    if (hit) repo.outcome = repoTransition(repo.outcome, { type: "recent", recent: hit });
  }
  return repo;
}

/** Removes the chosen tiers from every scanned repository that is not busy or recent; returns the number of failed removals. */
function cleanRepos(
  repos: RepoState[],
  targetRoots: readonly string[],
  options: Options,
  discover: () => Proc[],
  quietHarnessMinAgeMs: number | undefined,
  now: () => number,
  loadProcessTable: () => Map<number, ProcessRow>,
): number {
  let failures = 0;
  for (const repo of repos) {
    if (repo.outcome.status === "error") continue;
    // Scans and earlier removals take a while; judge each repository from a fresh process list.
    let procs: Proc[] = [];
    if (!options.includeBusy) {
      try {
        procs = discover();
      } catch (error) {
        // Earlier repositories were cleaned already: report this one as not cleaned, and the run's removals.
        repo.outcome = repoTransition(repo.outcome, { type: "apply-error", error: `not cleaned: ${(error as Error).message}` });
        failures++;
        continue;
      }
    }
    const dirs = gitDirs(repo.root);
    if (!dirs) {
      repo.outcome = repoTransition(repo.outcome, { type: "apply-error", error: "not cleaned: could not locate git directory" });
      failures++;
      continue;
    }
    if (!options.includeBusy) {
      let mergedBusy: BusyProcess[] | undefined;
      try {
        const recorded = recordedBusyProcesses(repo.root, dirs.commonDir, targetRoots, lazyTable(loadProcessTable));
        mergedBusy = mergeBusy(workersOf(busyRoots(procs, targetRoots, process.pid, { quietHarnessMinAgeMs }).get(repo.root)), recorded);
      } catch (error) {
        repo.outcome = repoTransition(repo.outcome, { type: "apply-error", error: `not cleaned: ${(error as Error).message}` });
        failures++;
        continue;
      }
      const blocked = busyEvent(mergedBusy, gitLockReason(dirs.gitDir));
      if (blocked) {
        repo.outcome = repoTransition(repo.outcome, blocked);
        continue;
      }
    }
    if (options.minAgeMs !== undefined) {
      const dirty = dirtyWorkingPaths(repo.root);
      if (dirty === undefined) {
        repo.outcome = repoTransition(repo.outcome, { type: "apply-error", error: "not cleaned: git status failed" });
        failures++;
        continue;
      }
      const hit = recentActivity(repo.root, dirs.gitDir, repo.candidates, options.tiers, dirty, now(), options.minAgeMs);
      if (hit) {
        repo.outcome = repoTransition(repo.outcome, { type: "recent", recent: hit });
        continue;
      }
    }
    repo.outcome = repoTransition(repo.outcome, { type: "ready" });
    failures += removeCandidates(repo, options.tiers);
  }
  return failures;
}

/** Removes one repository's chosen candidates, rechecking each first; returns the number that failed. */
function removeCandidates(repo: RepoState, tiers: Set<Tier>): number {
  const removed: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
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
  repo.outcome = repoTransition(repo.outcome, { type: "cleaned", removed, failed });
  return failed.length;
}

function serializeRepo(repo: RepoState) {
  const { name, root, busy, candidates, outcome } = repo;
  switch (outcome.status) {
    case "ready":
      return { name, root, candidates, ...(busy ? { busy } : {}) };
    case "busy":
      return { name, root, candidates, ...(outcome.busy ? { busy: outcome.busy } : {}), ...(outcome.busyReason ? { busyReason: outcome.busyReason } : {}), skipped: "busy" as const };
    case "recent":
      return { name, root, candidates, ...(busy ? { busy } : {}), recent: outcome.recent, skipped: "recent" as const };
    case "error":
      return { name, root, candidates, error: outcome.error };
    case "cleaned":
      return { name, root, candidates, ...(busy ? { busy } : {}), removed: outcome.removed, failed: outcome.failed };
  }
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
      repos: repos.map(serializeRepo),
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
function repoLines(repo: RepoState, options: Options): string[] {
  const chosen = selected(repo.candidates, options.tiers);
  const perTier = TIERS.map(tier => `${tier} ${size(tierBytes(repo.candidates, tier))}`).join(", ");
  const lines = [`\n${repo.name}${repoStatus(repo.outcome)}\n  ${perTier}`];
  const removed = repo.outcome.status === "cleaned" ? repo.outcome.removed : undefined;
  const failed = repo.outcome.status === "cleaned" ? repo.outcome.failed : [];
  for (const candidate of chosen.toSorted((a, b) => b.bytes - a.bytes).slice(0, 8))
    lines.push(
      `  ${options.apply && removed?.includes(candidate.path) ? "removed" : candidate.tier.padEnd(7)} ${size(candidate.bytes).padStart(10)}  ${candidate.path}`,
    );
  if (chosen.length > 8) lines.push(`  ... and ${chosen.length - 8} more`);
  for (const failure of failed) lines.push(`  FAILED ${failure.path}: ${failure.error}`);
  return lines;
}

function repoStatus(outcome: RepoOutcome): string {
  switch (outcome.status) {
    case "error":
      return ` error: ${outcome.error}`;
    case "busy": {
      const parts: string[] = [];
      if (outcome.busy?.length) {
        const shown = outcome.busy
          .slice(0, 3)
          .map(proc => `${proc.name} ${proc.pid}`)
          .join(", ");
        parts.push(`${shown}${outcome.busy.length > 3 ? ", ..." : ""}`);
      }
      if (outcome.busyReason) parts.push(outcome.busyReason);
      return ` skipped, busy: ${parts.join("; ")}`;
    }
    case "recent":
      return ` skipped, recent: ${outcome.recent.path} (${formatAge(outcome.recent.ageSeconds * 1000)} ago)`;
    case "ready":
    case "cleaned":
      return "";
  }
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
