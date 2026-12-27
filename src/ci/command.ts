/** `agent-tool ci timings`: read-only GitHub Actions timing reports; CI_TIMINGS_USAGE lists the modes. */
import path from "node:path";
import { writeAllSync } from "../commands/output";
import { runRead } from "../git/prContext";
import { readRegularFile } from "../system/files";
import { assert, flag, json, option, output, repository } from "../workflows/core";
import { type ExecutedJob, type ExportedRunEntry, type ExportJobInput, type ExportRunInput, executedJobs, exportRun, exportRuns, parseJobLog, runSteps, summarizeExportedRuns, summarizeRuns, type TimedJob, type TimedRun, type TurboCounts, turboCounts } from "./timings";

export const CI_TIMINGS_USAGE = `Usage: agent-tool ci timings [--workflow <file|id>] [--branch <name>] [--event <event>] [--limit <n>] [--gate <job>] [--threshold <minutes>]
       agent-tool ci timings --run <run-id> [--min-seconds <n>]
       agent-tool ci timings --job <job-id> [--top <n>]
       agent-tool ci timings --json --workflow <file|id> [--since <YYYY-MM-DD>] [--limit <n>] [--branch <name>] [--event <event>] [--gate <job>] [--turbo-cache] [--known <file>] [--jsonl]

Without --run or --job, summarizes the latest successful first-attempt runs
(default 50, at most 200): wall clock, the lane that finished last, and each
job's duration, how often it took at least --threshold minutes (default 2),
and how long it waited to start. --run lists one run's jobs and their steps
of at least --min-seconds (default 10). --job reads one job's log: Turbo task
cache results and Bun test files ranked by summed case time (--top, default 25).
--json exports every completed run of one workflow, any conclusion, as of its
latest attempt, with its jobs' durations and queue times, plus p50/p90 wall clock over the
successful first attempts (schemaVersion 1; docs/workflows.md lists the
fields). --since reads every run created on or after a UTC date (--limit,
default 20000); without it the latest --limit runs (default 100, at most 1000).
--turbo-cache also reads every executed job's log for Turbo cache counts (slow).
--known <file> reads a JSON array of {id, attempt} objects, an object with a
runs array (such as a previous export or run store), or --jsonl output and skips
per-run jobs and log reads for finished runs already present there (with
--turbo-cache, only runs carrying a turbo field are skipped). --jsonl streams
one {"type":"run"} line per fetched run followed by a final {"type":"summary"}
line so callers can save progress incrementally.
Prints JSON; reads GitHub through gh and changes nothing.`;

const JOB_FIELDS = "id, name, conclusion, startedAt: .started_at, completedAt: .completed_at";
const STEP_FIELDS = "steps: [(.steps // [])[] | {name, conclusion, startedAt: .started_at, completedAt: .completed_at}]";

function integer(value: string | undefined, name: string, fallback: number, min: number, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  assert(Number.isSafeInteger(parsed) && parsed >= min && parsed <= max, `${name} must be an integer from ${min} to ${max}.`);
  return parsed;
}

function id(value: string, name: string): string {
  assert(/^\d+$/.test(value), `${name} must be a numeric id.`);
  return value;
}

function jobs(repo: string, runId: number | string, steps: boolean): TimedJob[] {
  const fields = steps ? `${JOB_FIELDS}, ${STEP_FIELDS}` : JOB_FIELDS;
  return runRead("gh", ["api", "--paginate", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, "--jq", `.jobs[] | {${fields}}`])
    .split("\n").filter(Boolean).map(line => JSON.parse(line) as TimedJob);
}

/** Successful runs, newest first, a page of up to 100 at a time until `limit`; `read` is gh's JSON reader, replaced in tests. */
export function listRuns(repo: string, filters: { workflow?: string; branch?: string; event?: string }, limit: number, read: <T>(args: string[]) => T = json): Omit<TimedRun, "jobs">[] {
  const base = filters.workflow ? `repos/${repo}/actions/workflows/${encodeURIComponent(filters.workflow)}/runs` : `repos/${repo}/actions/runs`;
  const query = new URLSearchParams({ status: "success", per_page: String(Math.min(limit, 100)) });
  if (filters.branch) query.set("branch", filters.branch);
  if (filters.event) query.set("event", filters.event);
  const runs: Omit<TimedRun, "jobs">[] = [];
  for (let page = 1; runs.length < limit; page++) {
    query.set("page", String(page));
    const batch = read<Omit<TimedRun, "jobs">[]>(["api", `${base}?${query}`, "--jq", "[.workflow_runs[] | {id, event, attempt: .run_attempt, createdAt: .created_at}]"]);
    assert(Array.isArray(batch), "Could not list workflow runs.");
    runs.push(...batch);
    if (batch.length < Math.min(limit, 100)) break;
  }
  return runs.slice(0, limit);
}

const EXPORT_RUN_FIELDS = "{id, status, event, attempt: .run_attempt, conclusion, createdAt: .created_at, startedAt: .run_started_at, updatedAt: .updated_at}";
/** GitHub's list endpoint returns at most this many runs for any filtered query, whatever the page. */
export const GITHUB_FILTERED_RESULT_CAP = 1000;
type ListedRun = Omit<ExportRunInput, "jobs" | "turbo">;
type RunPage = { total: number; runs: (ListedRun & { status: string })[] };

/** A UTC calendar date `YYYY-MM-DD` that exists, as the epoch millisecond of its start. */
export function parseSinceDate(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const time = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : Number.NaN;
  assert(match && new Date(time).toISOString().startsWith(value), "--since must be a date in the form YYYY-MM-DD.");
  return time;
}

const isoSecond = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * Completed runs (any conclusion), newest first, created at or before `now`. Every query is bounded by
 * creation time and filters by status locally, so runs that start or finish while the listing pages
 * cannot shift a page and hide a run. Without `since` it pages the latest runs until `limit` (GitHub
 * serves at most 1000 runs, of any status, for a filtered query). With `since` it reads the created-date
 * window from `since` to `now`, halving any window GitHub reports more than 1000 runs for, so a 90-day
 * backfill is not cut at the cap. `complete` is false when `limit` or the cap stopped the listing first.
 */
export function listCompletedRuns(
  repo: string,
  filters: { workflow?: string; branch?: string; event?: string },
  window: { since?: number; now?: number; limit: number },
  read: <T>(args: string[]) => T = json,
): { runs: ListedRun[]; complete: boolean } {
  const base = filters.workflow ? `repos/${repo}/actions/workflows/${encodeURIComponent(filters.workflow)}/runs` : `repos/${repo}/actions/runs`;
  const page = (created: string, number: number): RunPage => {
    const query = new URLSearchParams({ per_page: "100" });
    if (filters.branch) query.set("branch", filters.branch);
    if (filters.event) query.set("event", filters.event);
    query.set("created", created);
    query.set("page", String(number));
    const result = read<RunPage>(["api", `${base}?${query}`, "--jq", `{total: .total_count, runs: [.workflow_runs[] | ${EXPORT_RUN_FIELDS}]}`]);
    assert(result && Number.isSafeInteger(result.total) && Array.isArray(result.runs), "Could not list workflow runs.");
    return result;
  };
  const seen = new Map<number, ListedRun>();
  // How one query's paging ended: exhausted, stopped by `limit`, or cut off at GitHub's cap.
  type Drained = "done" | "limit" | "cap";
  const drain = (created: string, first: RunPage): Drained => {
    let current = first;
    for (let number = 1; ; ) {
      for (const { status, ...run } of current.runs) {
        if (status !== "completed" || seen.has(run.id)) continue;
        if (seen.size >= window.limit) return "limit";
        seen.set(run.id, run);
      }
      const served = Math.min(current.total, GITHUB_FILTERED_RESULT_CAP);
      // GitHub stops serving a filtered query at its cap; runs past it are missing, not absent.
      if (current.runs.length < 100 || number * 100 >= served) return current.total <= GITHUB_FILTERED_RESULT_CAP ? "done" : "cap";
      current = page(created, ++number);
    }
  };
  const now = Math.floor((window.now ?? Date.now()) / 1000) * 1000;
  let complete: boolean;
  if (window.since === undefined) {
    const created = `<=${isoSecond(now)}`;
    complete = drain(created, page(created, 1)) === "done";
  } else {
    let capped = false;
    // Newer half first, so runs arrive newest first; whole seconds, since `created` ranges are inclusive.
    // Only `limit` stops the walk: a single second GitHub cannot list in full is noted and older windows still read.
    const visit = (from: number, to: number): "done" | "limit" => {
      const created = `${isoSecond(from)}..${isoSecond(to)}`;
      const first = page(created, 1);
      if (first.total > GITHUB_FILTERED_RESULT_CAP && to > from) {
        const middle = from + Math.floor((to - from) / 2000) * 1000;
        return visit(middle + 1000, to) === "limit" ? "limit" : visit(from, middle);
      }
      const drained = drain(created, first);
      if (drained === "cap") capped = true;
      return drained === "limit" ? "limit" : "done";
    };
    complete = now < window.since || (visit(window.since, now) === "done" && !capped);
  }
  const runs = [...seen.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
  return { runs, complete };
}

/** How long the export waits for GitHub's rate limit to reset, how often per call, and the pause for a secondary limit. */
const RATE_LIMIT_WAIT = { maxWaitMs: 3_700_000, attempts: 3, secondaryWaitMs: 60_000 };

const failureText = (failure: unknown): string => {
  const stderr: unknown = typeof failure === "object" && failure !== null ? Reflect.get(failure, "stderr") : undefined;
  return `${typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : ""}\n${failure instanceof Error ? failure.message : String(failure)}`;
};

/**
 * `runRead` for the export's many reads: when GitHub reports a rate limit, wait until the core limit
 * resets (as `gh api rate_limit` reports it, at most `maxWaitMs`) and read again, so a long backfill
 * pauses instead of discarding what it read. When the core limit is not exhausted (a secondary limit),
 * wait `secondaryWaitMs` per attempt so far instead. Every other failure is thrown as before.
 */
export function readWaitingOnRateLimit(args: string[]): string {
  for (let attempt = 1; ; attempt++) {
    try {
      return runRead("gh", args);
    } catch (error) {
      if (attempt >= RATE_LIMIT_WAIT.attempts || !/rate limit/i.test(failureText(error))) throw error;
      const core = JSON.parse(runRead("gh", ["api", "rate_limit", "--jq", "{remaining: .resources.core.remaining, reset: .resources.core.reset}"])) as { remaining?: unknown; reset?: unknown };
      const untilReset = typeof core.reset === "number" ? core.reset * 1000 - Date.now() + 1000 : 0;
      const waitMs = core.remaining === 0 && untilReset > 0 ? Math.min(RATE_LIMIT_WAIT.maxWaitMs, untilReset) : RATE_LIMIT_WAIT.secondaryWaitMs * attempt;
      writeAllSync(2, `ci timings: GitHub rate limit reached; waiting ${Math.ceil(waitMs / 1000)}s for it to reset.\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}

/** Whether a failed `gh api` call means the resource is gone (expired or deleted), not that the read failed. */
export function goneFromGitHub(failure: unknown): boolean {
  return /\bHTTP 4(?:04|10)\b/.test(failureText(failure));
}

/** Turbo cache counts from one job's log; null when GitHub no longer serves the log. A rate limit is waited out; any other failure stops the export. */
function jobTurbo(repo: string, jobId: number): TurboCounts | null {
  let text: string;
  try {
    text = readWaitingOnRateLimit(["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${jobId}/logs`]);
  } catch (error) {
    if (goneFromGitHub(error)) return null;
    throw error;
  }
  return turboCounts(parseJobLog(text));
}

/**
 * The listed attempt's jobs, always by attempt number: jobs carried over from earlier attempts keep
 * their timestamps out, and a re-run started during a long backfill cannot swap its jobs in.
 */
function attemptJobs(repo: string, run: ListedRun): ExportJobInput[] {
  return readWaitingOnRateLimit(["api", "--paginate", `repos/${repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`, "--jq", `.jobs[] | {${JOB_FIELDS}, createdAt: .created_at}`])
    .split("\n").filter(Boolean).map(line => JSON.parse(line) as ExportJobInput);
}

/** Already-stored finished attempts read from `--known <file>`, keyed by `<id>:<attempt>`. */
export interface KnownRuns {
  readonly repo: string | null;
  readonly workflow: string | null;
  readonly gate: string | null | undefined;
  readonly keys: ReadonlySet<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNonNegInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const hasTurboCounts = (value: unknown): boolean => isRecord(value) && isNonNegInt(value.hit) && isNonNegInt(value.miss) && isNonNegInt(value.bypass);

function addKnownRunItem(item: unknown, source: string, turboCache: boolean, keys: Set<string>): void {
  assert(
    isRecord(item) && Number.isSafeInteger(item.id) && (item.id as number) > 0 && Number.isSafeInteger(item.attempt) && (item.attempt as number) >= 1,
    `--known file '${source}' contains a run without positive numeric id and attempt.`,
  );
  if ("status" in item && item.status !== undefined) {
    assert(typeof item.status === "string", `--known file '${source}' contains a run with a non-string status.`);
    if (item.status !== "completed") return;
  }
  if ("conclusion" in item && item.conclusion !== undefined) {
    assert(item.conclusion === null || typeof item.conclusion === "string", `--known file '${source}' contains a run with an invalid conclusion.`);
    if (item.conclusion === null || item.conclusion === "") return;
  }
  if ("turbo" in item && item.turbo !== undefined) {
    assert(item.turbo === null || hasTurboCounts(item.turbo), `--known file '${source}' contains a run with an invalid turbo field.`);
  }
  // Under --turbo-cache, an explicit `turbo` property (including `null` for runs with no jobs or expired logs) means logs were already checked; an omitted property means they were not.
  if (turboCache && (!("turbo" in item) || item.turbo === undefined)) return;
  keys.add(`${item.id}:${item.attempt}`);
}

function readKnownMetadata(value: Record<string, unknown>, source: string): { repo: string | null; workflow: string | null; gate: string | null | undefined; turboCache: boolean | undefined } {
  assert(value.repo === undefined || value.repo === null || typeof value.repo === "string", `--known file '${source}' has a non-string repo field.`);
  assert(value.workflow === undefined || value.workflow === null || typeof value.workflow === "string", `--known file '${source}' has a non-string workflow field.`);
  assert(value.gate === undefined || value.gate === null || typeof value.gate === "string", `--known file '${source}' has a non-string gate field.`);
  assert(value.turboCache === undefined || typeof value.turboCache === "boolean", `--known file '${source}' has a non-boolean turboCache field.`);
  return {
    repo: typeof value.repo === "string" ? value.repo : null,
    workflow: typeof value.workflow === "string" ? value.workflow : null,
    gate: "gate" in value && value.gate !== undefined ? (value.gate as string | null) : undefined,
    turboCache: typeof value.turboCache === "boolean" ? value.turboCache : undefined,
  };
}

function parseKnownJsonl(text: string, source: string, turboCache: boolean): KnownRuns {
  const endedWithNewline = /\r?\n$/.test(text);
  const rawLines = text.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const keys = new Set<string>();
  let repo: string | null = null;
  let workflow: string | null = null;
  let gate: string | null | undefined = undefined;
  let validRecords = 0;
  const mergeMeta = (record: Record<string, unknown>) => {
    const meta = readKnownMetadata(record, source);
    if (meta.repo !== null) {
      assert(repo === null || repo === meta.repo, `--known file '${source}' mixes repositories '${repo}' and '${meta.repo}'.`);
      repo = meta.repo;
    }
    if (meta.workflow !== null) {
      assert(workflow === null || workflow === meta.workflow, `--known file '${source}' mixes workflows '${workflow}' and '${meta.workflow}'.`);
      workflow = meta.workflow;
    }
    if (meta.gate !== undefined) {
      assert(gate === undefined || gate === meta.gate, `--known file '${source}' mixes gates ${JSON.stringify(gate)} and ${JSON.stringify(meta.gate)}.`);
      gate = meta.gate;
    }
  };
  for (let index = 0; index < rawLines.length; index++) {
    const line = rawLines[index]!;
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // Tolerate a truncated trailing line (no newline) from an interrupted `--jsonl` stream once prior records parsed.
      if (!endedWithNewline && index === rawLines.length - 1 && validRecords > 0) break;
      throw new Error(`--known file '${source}' is not valid JSON.`);
    }
    assert(isRecord(record) && (record.type === "run" || record.type === "summary"), `--known file '${source}' is not valid JSON or ci timings JSONL.`);
    validRecords++;
    mergeMeta(record);
    if (record.type === "run") addKnownRunItem(record.run, source, turboCache, keys);
  }
  assert(validRecords > 0, `--known file '${source}' is not valid JSON.`);
  return { repo, workflow, gate, keys };
}

/**
 * Parse a `--known` file: empty (zero known runs), a JSON array of `{id, attempt}`
 * records, an object with a `runs` array (such as a previous `ci timings --json`
 * export or caller run store), or `--jsonl` output (tolerating a truncated final
 * line from an interrupted run). Runs without a conclusion (or with a
 * non-completed status) are not skipped; under `--turbo-cache`, only runs with a
 * `turbo` property (including `null` for runs whose logs were already checked)
 * are skipped.
 */
export function parseKnownRuns(text: string, source: string, turboCache: boolean): KnownRuns {
  if (!text.trim()) return { repo: null, workflow: null, gate: undefined, keys: new Set<string>() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return parseKnownJsonl(text, source, turboCache);
  }
  if (isRecord(parsed) && (parsed.type === "run" || parsed.type === "summary")) {
    return parseKnownJsonl(text, source, turboCache);
  }
  let repo: string | null = null;
  let workflow: string | null = null;
  let gate: string | null | undefined = undefined;
  let exportTurboCache: boolean | undefined = undefined;
  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed.runs)) {
    const meta = readKnownMetadata(parsed, source);
    repo = meta.repo;
    workflow = meta.workflow;
    gate = meta.gate;
    exportTurboCache = meta.turboCache;
    items = parsed.runs;
  } else {
    throw new Error(`--known file '${source}' must be a JSON array of runs, an object with a 'runs' array, or ci timings JSONL.`);
  }
  const keys = new Set<string>();
  const skipForTurbo = turboCache && exportTurboCache === false;
  for (const item of items) {
    if (skipForTurbo) {
      // Still validate run records so malformed files fail fast, but do not skip them under --turbo-cache.
      addKnownRunItem(item, source, false, new Set<string>());
      continue;
    }
    addKnownRunItem(item, source, turboCache, keys);
  }
  return { repo, workflow, gate, keys };
}

function readKnownRuns(filePath: string, turboCache: boolean): KnownRuns {
  const read = readRegularFile(filePath);
  if (read.status === "missing") throw new Error(`--known file not found: '${filePath}'.`);
  if (read.status === "irregular") throw new Error(`--known path is not a regular file: '${filePath}'.`);
  return parseKnownRuns(read.contents, filePath, turboCache);
}

export interface BufferedRunItem {
  readonly run: ListedRun;
  readonly jobs: ExportJobInput[];
  readonly executed: ExecutedJob[];
}

export type JsonlStreamState =
  | { readonly status: "buffering"; readonly pending: readonly BufferedRunItem[]; readonly sawExecutedJobs: boolean }
  | { readonly status: "streaming"; readonly gate: "notRequired" | "awaiting" | "confirmed"; readonly sawExecutedJobs: boolean };

export type JsonlStreamEvent =
  | { readonly type: "fetched"; readonly item: BufferedRunItem; readonly hasGate: boolean }
  | { readonly type: "eof" };

/**
 * Pure state machine for `--jsonl` streaming: while `--gate` has not yet been
 * confirmed (and no known runs were skipped), fetched runs buffer so a mistyped
 * gate fails before emitting stdout or reading job logs; once confirmed (or at
 * EOF when no job ran), buffered runs flush in order and subsequent runs stream.
 */
export function jsonlStreamTransition(
  state: JsonlStreamState,
  event: JsonlStreamEvent,
): { readonly state: JsonlStreamState; readonly flush: readonly BufferedRunItem[]; readonly gateMissing: boolean } {
  if (event.type === "fetched") {
    const hasExecuted = event.item.executed.length > 0;
    if (state.status === "streaming") {
      const gate = state.gate === "awaiting" && event.hasGate ? "confirmed" : state.gate;
      return {
        state: { status: "streaming", gate, sawExecutedJobs: state.sawExecutedJobs || hasExecuted },
        flush: [event.item],
        gateMissing: false,
      };
    }
    const sawExecutedJobs = state.sawExecutedJobs || hasExecuted;
    if (event.hasGate) {
      return {
        state: { status: "streaming", gate: "confirmed", sawExecutedJobs },
        flush: [...state.pending, event.item],
        gateMissing: false,
      };
    }
    return {
      state: { status: "buffering", pending: [...state.pending, event.item], sawExecutedJobs },
      flush: [],
      gateMissing: false,
    };
  }
  if (state.status === "buffering") {
    if (state.sawExecutedJobs) return { state, flush: [], gateMissing: true };
    return { state: { status: "streaming", gate: "notRequired", sawExecutedJobs: false }, flush: state.pending, gateMissing: false };
  }
  return { state, flush: [], gateMissing: state.gate === "awaiting" && state.sawExecutedJobs };
}

function ciTimingsExport(args: { workflow?: string; branch?: string; event?: string; gate?: string; since?: string; limit?: string; turboCache: boolean; knownFile?: string; jsonl: boolean }): number {
  assert(args.workflow !== undefined, "--json needs --workflow: the export describes one workflow.");
  const since = args.since === undefined ? undefined : parseSinceDate(args.since);
  const count = since === undefined ? integer(args.limit, "--limit", 100, 1, GITHUB_FILTERED_RESULT_CAP) : integer(args.limit, "--limit", 20_000, 1, 20_000);
  const known = args.knownFile === undefined ? undefined : readKnownRuns(args.knownFile, args.turboCache);
  const repo = repository().nameWithOwner;
  if (known) {
    assert(known.repo === null || known.repo === repo, `--known file describes '${known.repo}', not '${repo}'.`);
    assert(known.workflow === null || known.workflow === args.workflow, `--known file describes workflow '${known.workflow}', not '${args.workflow}'.`);
    const expectedGate = args.gate ?? null;
    assert(known.gate === undefined || known.gate === expectedGate, `--known file used gate ${JSON.stringify(known.gate)}, not ${JSON.stringify(expectedGate)}.`);
  }
  const listed = listCompletedRuns(repo, { workflow: args.workflow, branch: args.branch, event: args.event }, { since, limit: count }, <T,>(readArgs: string[]) => JSON.parse(readWaitingOnRateLimit(readArgs)) as T);
  const toFetch = known ? listed.runs.filter(run => !known.keys.has(`${run.id}:${run.attempt}`)) : listed.runs;
  const skipped = listed.runs.length - toFetch.length;
  const header = {
    schemaVersion: 1,
    repo,
    workflow: args.workflow,
    branch: args.branch ?? null,
    event: args.event ?? null,
    gate: args.gate ?? null,
    since: args.since ?? null,
    limit: count,
    turboCache: args.turboCache,
    listed: listed.runs.length,
    skipped,
    complete: listed.complete,
  };
  const reportMissingGate = () => {
    if (args.gate === undefined) return;
    if (skipped > 0) {
      writeAllSync(2, `ci timings: none of the ${toFetch.length} fetched run(s) had a job named '${args.gate}' (${skipped} known run(s) skipped).\n`);
      return;
    }
    throw new Error(`No run had a job named '${args.gate}'; --gate takes the gate job's name exactly as the run lists it (ci timings --run <id>).`);
  };
  if (args.jsonl) {
    const entries: ExportedRunEntry[] = [];
    const emitRun = (item: BufferedRunItem) => {
      const input: ExportRunInput = args.turboCache
        ? { ...item.run, jobs: item.jobs, turbo: Object.fromEntries(item.executed.map(job => [job.id, jobTurbo(repo, job.id)])) }
        : { ...item.run, jobs: item.jobs };
      const entry = exportRun(input, { gate: args.gate, turboCache: args.turboCache });
      entries.push(entry);
      writeAllSync(1, `${JSON.stringify({ type: "run", repo, workflow: args.workflow, gate: args.gate ?? null, run: entry.record })}\n`);
    };
    let state: JsonlStreamState =
      args.gate === undefined
        ? { status: "streaming", gate: "notRequired", sawExecutedJobs: false }
        : skipped > 0
          ? { status: "streaming", gate: "awaiting", sawExecutedJobs: false }
          : { status: "buffering", pending: [], sawExecutedJobs: false };
    for (const run of toFetch) {
      const runJobs = attemptJobs(repo, run);
      const executed = executedJobs(runJobs);
      const hasGate = args.gate !== undefined && executed.some(job => job.name === args.gate);
      const step = jsonlStreamTransition(state, { type: "fetched", item: { run, jobs: runJobs, executed }, hasGate });
      state = step.state;
      for (const item of step.flush) emitRun(item);
    }
    const end = jsonlStreamTransition(state, { type: "eof" });
    if (end.gateMissing) reportMissingGate();
    for (const item of end.flush) emitRun(item);
    const summary = summarizeExportedRuns(entries, { turboCache: args.turboCache });
    writeAllSync(1, `${JSON.stringify({ type: "summary", ...header, summary })}\n`);
    return 0;
  }
  const withJobs = toFetch.map((run): ExportRunInput => ({ ...run, jobs: attemptJobs(repo, run) }));
  // Checked before any log read, the slow part of a backfill.
  if (
    args.gate !== undefined &&
    withJobs.some(run => executedJobs(run.jobs).length > 0) &&
    !withJobs.some(run => executedJobs(run.jobs).some(job => job.name === args.gate))
  ) {
    reportMissingGate();
  }
  const runs = !args.turboCache ? withJobs : withJobs.map((run): ExportRunInput => {
    // The same rule `exportRuns` reports Turbo counts by, so no log is read only to be dropped.
    return { ...run, turbo: Object.fromEntries(executedJobs(run.jobs).map(job => [job.id, jobTurbo(repo, job.id)])) };
  });
  const report = exportRuns(runs, { gate: args.gate, turboCache: args.turboCache });
  output({ ...header, ...report });
  return 0;
}

/** Run one `ci timings` mode and print its JSON report. */
export function ciTimingsCommand(argv: string[], invoked = process.cwd()): number {
  const args = [...argv];
  if (args.includes("--help") || args.includes("-h")) { writeAllSync(1, `${CI_TIMINGS_USAGE}\n`); return 0; }
  const exportJson = flag(args, "--json"), turboCache = flag(args, "--turbo-cache"), jsonl = flag(args, "--jsonl");
  const run = option(args, "--run"), job = option(args, "--job");
  const workflow = option(args, "--workflow"), branch = option(args, "--branch"), event = option(args, "--event"), gate = option(args, "--gate");
  const limit = option(args, "--limit"), threshold = option(args, "--threshold"), minSeconds = option(args, "--min-seconds"), top = option(args, "--top"), since = option(args, "--since"), known = option(args, "--known");
  assert(!args.length, `Unexpected ci timings argument '${args[0]}'.\n\n${CI_TIMINGS_USAGE}`);
  assert(!(run && job), "Pass --run or --job, not both.");
  assert(exportJson || (since === undefined && !turboCache && known === undefined && !jsonl), "--since, --turbo-cache, --known, and --jsonl belong to --json.");
  if (exportJson) {
    assert(run === undefined && job === undefined && threshold === undefined && minSeconds === undefined && top === undefined, "--json takes only --workflow, --since, --limit, --branch, --event, --gate, --turbo-cache, --known, and --jsonl.");
    const knownFile = known === undefined ? undefined : path.resolve(invoked, known);
    return ciTimingsExport({ workflow, branch, event, gate, since, limit, turboCache, knownFile, jsonl });
  }
  const summaryOnly = [workflow, branch, event, gate, limit, threshold];
  // Every argument is checked before the first GitHub read.
  if (run !== undefined) {
    assert(summaryOnly.every(value => value === undefined) && top === undefined, "--run takes only --min-seconds.");
    const runId = id(run, "--run");
    const floor = integer(minSeconds, "--min-seconds", 10, 0, 86_400);
    const repo = repository().nameWithOwner;
    const { createdAt } = json<{ createdAt: string }>(["api", `repos/${repo}/actions/runs/${runId}`, "--jq", "{createdAt: .created_at}"]);
    output({ repo, run: Number(runId), jobs: runSteps(createdAt, jobs(repo, runId, true), floor) });
    return 0;
  }
  if (job !== undefined) {
    assert(summaryOnly.every(value => value === undefined) && minSeconds === undefined, "--job takes only --top.");
    const jobId = id(job, "--job");
    const count = integer(top, "--top", 25, 1, 10_000);
    const repo = repository().nameWithOwner;
    // Bun and Turbo color their output; gh refuses to print escape sequences unless told they are expected.
    const log = parseJobLog(runRead("gh", ["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${jobId}/logs`]));
    const misses = log.tasks.filter(task => task.cache !== "hit").map(task => task.task);
    output({ repo, job: Number(jobId), tasks: { total: log.tasks.length, cached: log.tasks.length - misses.length, executed: misses }, files: log.files.slice(0, count), fileCount: log.files.length, casesWithoutDuration: log.casesWithoutDuration });
    return 0;
  }
  assert(minSeconds === undefined && top === undefined, "--min-seconds belongs to --run and --top to --job.");
  const thresholdMinutes = Number(threshold ?? 2);
  assert(Number.isFinite(thresholdMinutes) && thresholdMinutes > 0, "--threshold must be a positive number of minutes.");
  const count = integer(limit, "--limit", 50, 1, 200);
  const repo = repository().nameWithOwner;
  const runs = listRuns(repo, { workflow, branch, event }, count)
    .map(item => ({ ...item, jobs: item.attempt > 1 ? [] : jobs(repo, item.id, false) }));
  const summary = summarizeRuns(runs, { gate, thresholdMinutes });
  assert(summary.runs > 0 || summary.excluded.missingGate === 0, `No run had a job named '${gate}'; --gate takes the gate job's name exactly as the run lists it (ci timings --run <id>).`);
  output({ repo, workflow: workflow ?? null, branch: branch ?? null, event: event ?? null, gate: gate ?? null, ...summary });
  return 0;
}
