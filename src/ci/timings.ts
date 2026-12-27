/**
 * Pure analysis behind `agent-tool ci timings`: which jobs hold a workflow's
 * wall clock across recent runs, where one run's jobs spend their steps, and
 * which tasks and test files a job log executed.
 */

export interface TimedStep { name: string; conclusion: string | null; startedAt: string | null; completedAt: string | null }
export interface TimedJob { id: number; name: string; conclusion: string | null; startedAt: string | null; completedAt: string | null; steps?: TimedStep[] }
export interface TimedRun { id: number; event: string; attempt: number; createdAt: string; jobs: TimedJob[] }

const minutesBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 60_000;
const round = (value: number, places = 1) => Number(value.toFixed(places));

/** The nearest-rank value at fraction `q` of `values`; 0 when there are none. */
export function quantile(values: number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

/** A job's lane: its name without shard counters such as `2/3`, so a split suite's shards count as one. */
export function lane(name: string): string {
  return name.replace(/\s*\b\d+\/\d+\b\s*/g, " ").replace(/\(\s*\)/g, "").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/\s{2,}/g, " ").trim();
}

/** Jobs that ran in this attempt: skipped jobs and jobs without both timestamps are left out. */
export function executedJobs(jobs: TimedJob[]): (TimedJob & { startedAt: string; completedAt: string })[] {
  return jobs.filter((job): job is TimedJob & { startedAt: string; completedAt: string } =>
    job.conclusion !== "skipped" && !!job.startedAt && !!job.completedAt && Date.parse(job.completedAt) >= Date.parse(job.startedAt));
}

export interface Spread { median: number; p90: number; min: number; max: number }
const spread = (values: number[], places = 1): Spread =>
  ({ median: round(quantile(values, 0.5), places), p90: round(quantile(values, 0.9), places), min: round(values.length ? Math.min(...values) : 0, places), max: round(values.length ? Math.max(...values) : 0, places) });

export interface JobStats {
  name: string;
  lane: string;
  runs: number;
  minutes: Spread;
  /** Share of runs in which the job took at least the threshold: how often it did real work rather than replay a cache. */
  overThresholdShare: number;
  /** Seconds from the run's creation to the job's start; a steady lag is a `needs` chain, a spiky p90 is queueing. */
  startLagSeconds: Spread;
}

export interface TimingSummary {
  runs: number;
  /** Runs left out: re-run attempts mix timestamps of several attempts, runs in which no job executed, and runs without the named gate job. */
  excluded: { reruns: number; noJobs: number; missingGate: number };
  thresholdMinutes: number;
  /** Run creation to the gate job's end, or to the last job's end without a gate. */
  wallMinutes: Spread;
  /** Run creation to its first job's start: time spent waiting for any runner. */
  firstStartLagSeconds: Spread;
  /** How often each lane finished last among the jobs the gate waits for, which is what holds the wall clock. */
  lastToFinish: { lane: string; runs: number }[];
  jobs: JobStats[];
}

export type ExecutedJob = TimedJob & { startedAt: string; completedAt: string };

/** One run's critical path, or why it has none: no job executed, or the named gate job is missing. */
export type RunMeasure =
  | { status: "noJobs" }
  | { status: "missingGate" }
  | { status: "measured"; end: string; firstStart: string; work: ExecutedJob[]; finisher: ExecutedJob | undefined };

/**
 * Where one run's wall clock ends and which job finished last among the jobs that held it. A gate job,
 * when named, ends the wall clock. A gate that `needs` its jobs starts after they end, so jobs that ended
 * after it started (optional lanes, post-gate deploys) did not hold it. A gate that polls starts early:
 * when most jobs ended after it started, it is taken to poll, and the jobs that ended before it did are
 * the ones it waited for.
 */
export function measureRun(run: Pick<TimedRun, "jobs">, gateName?: string): RunMeasure {
  const jobs = executedJobs(run.jobs);
  if (!jobs.length) return { status: "noJobs" };
  const gate = gateName === undefined ? undefined : jobs.find(job => job.name === gateName);
  if (gateName !== undefined && !gate) return { status: "missingGate" };
  const work = jobs.filter(job => job !== gate);
  const end = gate?.completedAt ?? work.reduce((latest, job) => job.completedAt > latest ? job.completedAt : latest, work[0]!.completedAt);
  const firstStart = jobs.reduce((first, job) => job.startedAt < first ? job.startedAt : first, jobs[0]!.startedAt);
  const beforeStart = gate ? work.filter(job => job.completedAt <= gate.startedAt) : work;
  const polls = gate !== undefined && beforeStart.length * 2 < work.length;
  const awaited = polls ? work.filter(job => job.completedAt <= gate.completedAt) : beforeStart;
  const finisher = awaited.reduce<ExecutedJob | undefined>((latest, job) => !latest || job.completedAt > latest.completedAt ? job : latest, undefined);
  return { status: "measured", end, firstStart, work, finisher };
}

/**
 * Summarize successful runs of one workflow. A gate job, when named, ends the wall clock; `lastToFinish`
 * then counts only jobs that finished before the gate started, which are the ones it waited for. When
 * most jobs ended after the gate started, the gate is taken to poll them, and the count uses its end.
 */
export function summarizeRuns(runs: TimedRun[], options: { gate?: string; thresholdMinutes: number }): TimingSummary {
  const excluded = { reruns: 0, noJobs: 0, missingGate: 0 };
  const walls: number[] = [], firstLags: number[] = [];
  const last = new Map<string, number>();
  const perJob = new Map<string, { durations: number[]; lags: number[] }>();
  for (const run of runs) {
    if (run.attempt > 1) { excluded.reruns++; continue; }
    const measured = measureRun(run, options.gate);
    if (measured.status !== "measured") { excluded[measured.status]++; continue; }
    walls.push(minutesBetween(run.createdAt, measured.end));
    firstLags.push(Math.max(0, minutesBetween(run.createdAt, measured.firstStart) * 60));
    if (measured.finisher) last.set(lane(measured.finisher.name), (last.get(lane(measured.finisher.name)) ?? 0) + 1);
    for (const job of measured.work) {
      const entry = perJob.get(job.name) ?? { durations: [], lags: [] };
      entry.durations.push(minutesBetween(job.startedAt, job.completedAt));
      entry.lags.push(Math.max(0, minutesBetween(run.createdAt, job.startedAt) * 60));
      perJob.set(job.name, entry);
    }
  }
  const jobs = [...perJob].map(([name, { durations, lags }]): JobStats => ({
    name,
    lane: lane(name),
    runs: durations.length,
    minutes: spread(durations),
    overThresholdShare: round(durations.filter(value => value >= options.thresholdMinutes).length / durations.length, 2),
    startLagSeconds: spread(lags, 0),
  })).sort((a, b) => b.minutes.median - a.minutes.median || a.name.localeCompare(b.name));
  return {
    runs: walls.length,
    excluded,
    thresholdMinutes: options.thresholdMinutes,
    wallMinutes: spread(walls),
    firstStartLagSeconds: spread(firstLags, 0),
    lastToFinish: [...last].map(([name, count]) => ({ lane: name, runs: count })).sort((a, b) => b.runs - a.runs || a.lane.localeCompare(b.lane)),
    jobs,
  };
}

export interface JobSteps { id: number; name: string; minutes: number; startOffsetMinutes: number; steps: { name: string; seconds: number }[] }

/** One run's executed jobs, longest first, each with the steps that took at least `minSeconds`. */
export function runSteps(createdAt: string, jobs: TimedJob[], minSeconds: number): JobSteps[] {
  return executedJobs(jobs).map(job => ({
    id: job.id,
    name: job.name,
    minutes: round(minutesBetween(job.startedAt, job.completedAt)),
    startOffsetMinutes: round(Math.max(0, minutesBetween(createdAt, job.startedAt))),
    steps: (job.steps ?? []).filter(step => step.startedAt && step.completedAt)
      .map(step => ({ name: step.name, seconds: round(minutesBetween(step.startedAt!, step.completedAt!) * 60, 0) }))
      .filter(step => step.seconds >= minSeconds),
  })).sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name));
}

export interface LogTask { task: string; cache: "hit" | "miss" | "bypass" }
export interface LogFile { task: string | null; file: string; seconds: number; cases: number; cached: boolean }
export interface LogTimings { tasks: LogTask[]; files: LogFile[]; casesWithoutDuration: number }

// GitHub prefixes every log line with an ISO timestamp; Turbo and Bun color their output.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const CASE = /^\((pass|fail|skip|todo)\)\s/;
const DURATION = /\[(\d+(?:\.\d+)?)(ms|s)\]\s*$/;
const CACHE = /^cache (hit|miss|bypass)\b/;

/**
 * Read a GitHub Actions job log: each Turbo task's cache result (`##[group]<task>` followed by
 * `cache hit`, `cache miss`, or `cache bypass`), and each Bun test file's summed case durations
 * (`##[group]<file>:` followed by `(pass) name [12.34ms]` lines). Files a replayed (cached)
 * task printed are marked `cached`: their durations come from the run that filled the cache.
 */
export function parseJobLog(text: string): LogTimings {
  const lines = text.split(/\r?\n/).map(line => line.replace(TIMESTAMP, "").replace(ANSI, ""));
  const tasks: LogTask[] = [];
  const files = new Map<string, LogFile>();
  const stack: { kind: "task" | "file" | "other"; name: string; cached: boolean }[] = [];
  let casesWithoutDuration = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.startsWith("##[group]")) {
      const name = line.slice("##[group]".length).trim();
      let ahead = index + 1;
      while (ahead < lines.length && lines[ahead]!.trim() === "") ahead++;
      const next = lines[ahead]?.trim() ?? "";
      const cache = next.match(CACHE)?.[1] as LogTask["cache"] | undefined;
      const parent = [...stack].reverse().find(entry => entry.kind === "task");
      if (cache) { tasks.push({ task: name, cache }); stack.push({ kind: "task", name, cached: cache === "hit" }); }
      else if (name.endsWith(":")) stack.push({ kind: "file", name: name.slice(0, -1), cached: parent?.cached ?? false });
      else stack.push({ kind: "other", name, cached: parent?.cached ?? false });
      continue;
    }
    if (line.startsWith("##[endgroup]")) { stack.pop(); continue; }
    const trimmed = line.trim();
    if (!CASE.test(trimmed)) continue;
    const top = stack.at(-1);
    if (top?.kind !== "file") continue;
    const duration = trimmed.match(DURATION);
    const task = [...stack].reverse().find(entry => entry.kind === "task")?.name ?? null;
    const key = `${task ?? ""}\u0000${top.name}`;
    const entry = files.get(key) ?? { task, file: top.name, seconds: 0, cases: 0, cached: top.cached };
    entry.cases++;
    if (duration) entry.seconds += Number(duration[1]) / (duration[2] === "ms" ? 1000 : 1);
    else if (!trimmed.startsWith("(skip)") && !trimmed.startsWith("(todo)")) casesWithoutDuration++;
    files.set(key, entry);
  }
  return {
    tasks,
    files: [...files.values()].map(file => ({ ...file, seconds: round(file.seconds) })).sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file)),
    casesWithoutDuration,
  };
}

/** Turbo task cache results counted from one job log, or summed over several. */
export interface TurboCounts { hit: number; miss: number; bypass: number }

/** Count a parsed job log's Turbo tasks by cache result. */
export function turboCounts(log: Pick<LogTimings, "tasks">): TurboCounts {
  const counts: TurboCounts = { hit: 0, miss: 0, bypass: 0 };
  for (const task of log.tasks) counts[task.cache]++;
  return counts;
}

const addTurbo = (total: TurboCounts | null, next: TurboCounts | null | undefined): TurboCounts | null =>
  next ? { hit: (total?.hit ?? 0) + next.hit, miss: (total?.miss ?? 0) + next.miss, bypass: (total?.bypass ?? 0) + next.bypass } : total;

/** A job as GitHub lists it for the export, with the time it was queued. */
export interface ExportJobInput extends TimedJob { createdAt?: string | null }
/** A completed run as GitHub lists it, any conclusion, with its attempt's jobs and, when read, each job's Turbo counts by job id. */
export interface ExportRunInput {
  id: number; event: string; attempt: number; conclusion: string | null;
  createdAt: string; startedAt: string | null; updatedAt: string | null;
  jobs: ExportJobInput[];
  turbo?: Record<number, TurboCounts | null>;
}

/** One job in `ci timings --json`. */
export interface CiTimingsJob {
  id: number; name: string; lane: string; conclusion: string | null;
  startedAt: string | null; completedAt: string | null;
  /** completedAt - startedAt; null unless the job ran (not skipped, both timestamps). */
  durationMs: number | null;
  /** startedAt - the job's creation: time spent waiting for a runner; null when either is missing. */
  queueMs: number | null;
  /** Present only with --turbo-cache: null when the job did not run or its log could not be read. */
  turbo?: TurboCounts | null;
}

/** One run attempt in `ci timings --json`. */
export interface CiTimingsRun {
  id: number; attempt: number; event: string; conclusion: string | null;
  createdAt: string; startedAt: string | null; updatedAt: string | null;
  /** From the attempt's start (createdAt for attempt 1, startedAt for a re-run) to the gate job's end, or the last job's end. */
  wallMs: number | null;
  /** From the attempt's start to its first job's start. */
  startLagMs: number | null;
  /** The lane that finished last among the jobs the gate waited for. */
  lastToFinish: string | null;
  turbo?: TurboCounts | null;
  jobs: CiTimingsJob[];
}

export interface Percentiles { p50: number; p90: number }

export interface CiTimingsExportSummary {
  /** Runs measured into the percentiles: successful first attempts in which a job ran (and the gate job, when named). */
  runs: number;
  /** Listed runs that were re-run attempts (attempt above 1), of any conclusion. */
  reruns: number;
  /** Listed runs by conclusion; a missing conclusion counts as "unknown". */
  conclusions: Record<string, number>;
  excluded: { reruns: number; notSuccess: number; noJobs: number; missingGate: number };
  wallMs: Percentiles;
  startLagMs: Percentiles;
  lastToFinish: { lane: string; runs: number }[];
  /** Summed over every listed run with --turbo-cache; null without it. */
  turbo: TurboCounts | null;
}

const ms = (from: string, to: string) => Date.parse(to) - Date.parse(from);
const percentiles = (values: number[]): Percentiles => ({ p50: quantile(values, 0.5), p90: quantile(values, 0.9) });

export interface ExportedRunEntry {
  readonly record: CiTimingsRun;
  readonly measureStatus: RunMeasure["status"];
}

/** Shape one listed run and its attempt's jobs into its `ci timings --json` record. */
export function exportRun(run: ExportRunInput, options: { gate?: string; turboCache: boolean }): ExportedRunEntry {
  const start = run.attempt > 1 ? run.startedAt ?? run.createdAt : run.createdAt;
  const measured = measureRun(run, options.gate);
  const executed = new Set<TimedJob>(executedJobs(run.jobs));
  const jobs = [...run.jobs]
    .sort((a, b) => (a.startedAt ?? "\uffff").localeCompare(b.startedAt ?? "\uffff") || a.name.localeCompare(b.name) || a.id - b.id)
    .map((job): CiTimingsJob => ({
      id: job.id,
      name: job.name,
      lane: lane(job.name),
      conclusion: job.conclusion,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      durationMs: executed.has(job) ? ms(job.startedAt!, job.completedAt!) : null,
      queueMs: job.createdAt && job.startedAt ? Math.max(0, ms(job.createdAt, job.startedAt)) : null,
      ...(options.turboCache ? { turbo: executed.has(job) ? run.turbo?.[job.id] ?? null : null } : {}),
    }));
  const runTurbo = options.turboCache ? jobs.reduce<TurboCounts | null>((total, job) => addTurbo(total, job.turbo), null) : null;
  const isMeasured = measured.status === "measured";
  const wallMs = isMeasured ? Math.max(0, ms(start, measured.end)) : null;
  const startLagMs = isMeasured ? Math.max(0, ms(start, measured.firstStart)) : null;
  const finisher = isMeasured && measured.finisher ? lane(measured.finisher.name) : null;
  return {
    measureStatus: measured.status,
    record: {
      id: run.id, attempt: run.attempt, event: run.event, conclusion: run.conclusion,
      createdAt: run.createdAt, startedAt: run.startedAt, updatedAt: run.updatedAt,
      wallMs, startLagMs, lastToFinish: finisher,
      ...(options.turboCache ? { turbo: runTurbo } : {}),
      jobs,
    },
  };
}

/** Summarize exported runs using the same rules as `summarizeRuns` (successful first attempts). */
export function summarizeExportedRuns(entries: readonly ExportedRunEntry[], options: { turboCache: boolean }): CiTimingsExportSummary {
  const excluded = { reruns: 0, notSuccess: 0, noJobs: 0, missingGate: 0 };
  const conclusions: Record<string, number> = {};
  const walls: number[] = [], lags: number[] = [];
  const last = new Map<string, number>();
  let reruns = 0, turboTotal: TurboCounts | null = null;
  for (const { record, measureStatus } of entries) {
    const conclusion = record.conclusion ?? "unknown";
    conclusions[conclusion] = (conclusions[conclusion] ?? 0) + 1;
    if (record.attempt > 1) reruns++;
    turboTotal = addTurbo(turboTotal, record.turbo);
    if (record.attempt > 1) excluded.reruns++;
    else if (record.conclusion !== "success") excluded.notSuccess++;
    else if (measureStatus !== "measured") excluded[measureStatus]++;
    else {
      walls.push(record.wallMs!);
      lags.push(record.startLagMs!);
      if (record.lastToFinish) last.set(record.lastToFinish, (last.get(record.lastToFinish) ?? 0) + 1);
    }
  }
  return {
    runs: walls.length,
    reruns,
    conclusions: Object.fromEntries(Object.entries(conclusions).sort(([a], [b]) => a.localeCompare(b))),
    excluded,
    wallMs: percentiles(walls),
    startLagMs: percentiles(lags),
    lastToFinish: [...last].map(([name, count]) => ({ lane: name, runs: count })).sort((a, b) => b.runs - a.runs || a.lane.localeCompare(b.lane)),
    turbo: options.turboCache ? turboTotal ?? { hit: 0, miss: 0, bypass: 0 } : null,
  };
}

/**
 * The per-run records and workflow summary behind `ci timings --json`. Every listed run is reported;
 * the percentiles and `lastToFinish` counts cover the same runs the summary mode measures (successful
 * first attempts), so a re-run's mixed attempts and a failed run's cut-short wall clock never skew them.
 */
export function exportRuns(runs: ExportRunInput[], options: { gate?: string; turboCache: boolean }): { summary: CiTimingsExportSummary; runs: CiTimingsRun[] } {
  const entries = runs.map(run => exportRun(run, options));
  return { summary: summarizeExportedRuns(entries, options), runs: entries.map(entry => entry.record) };
}
