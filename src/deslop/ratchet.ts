/**
 * The duplication ratchet behind `agent-tool deslop --baseline`: per-directory
 * counts of duplicated lines (duplicate blocks plus parametric clones, test
 * files included) compared with a committed baseline, so a hotspot cannot grow
 * without a reviewed baseline change and a cleanup can record what it removed.
 * Pure: the command scans and touches files; this module parses, compares,
 * records, and renders.
 */
import path from "node:path";
import type { DeslopDirectoryReport, DeslopFileReport } from "./scan";

/**
 * The rules the counts follow: which files the scanner reads and classifies as
 * tests, and how it finds duplicate blocks and parametric clones. Raise it with
 * any change that moves a count, so a baseline recorded under other rules is
 * re-recorded instead of compared; ratchet.test.ts pins a sample.
 */
export const DUPLICATION_COUNT_VERSION = 1;
/** Duplicated lines a directory may hold before it needs a baseline entry. */
export const DEFAULT_THRESHOLD = 100;

export interface DuplicationBaseline {
  readonly schemaVersion: 1;
  readonly countVersion: number;
  readonly threshold: number;
  readonly directories: Readonly<Record<string, number>>;
}

/** A directory over its allowance: its entry, or the threshold when it has none (`allowed: null`). */
export interface RatchetGrowth {
  readonly directory: string;
  readonly allowed: number | null;
  readonly current: number;
}

/** A recorded directory now under its entry; at or below the threshold it needs no entry at all. */
export interface RatchetSlack {
  readonly directory: string;
  readonly allowed: number;
  readonly current: number;
}

export type RatchetResult =
  | { readonly status: "recount"; readonly recordedVersion: number; readonly countVersion: number }
  | { readonly status: "grew"; readonly grew: RatchetGrowth[]; readonly slack: RatchetSlack[] }
  | { readonly status: "pass"; readonly slack: RatchetSlack[] };

/** Code-point order, so the recorded file is identical under every locale. */
function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Duplicated lines per directory, as the `dup` column of `deslop --by-dir --include-tests` shows them. */
export function duplicatedLinesByDirectory(directories: readonly DeslopDirectoryReport[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const dir of directories) {
    const lines = dir.duplicateLines + dir.parametricLines;
    if (lines > 0) counts.set(dir.directory, lines);
  }
  return counts;
}

function count(value: unknown, context: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${context} must be an integer of at least ${minimum}.`);
  }
  return value;
}

function isDirectoryKey(key: string): boolean {
  if (key === ".") return true;
  return key.length > 0 && !key.includes("\\") && !key.includes("\0")
    && key.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

/** Parses a baseline file, refusing unknown fields and malformed entries. */
export function parseBaseline(text: string): DuplicationBaseline {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("The baseline is not valid JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("The baseline must be a JSON object.");
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["schemaVersion", "countVersion", "threshold", "directories"].includes(key)) throw new Error(`The baseline has an unknown field ${key}.`);
  }
  if (record.schemaVersion !== 1) throw new Error("The baseline's schemaVersion must be 1.");
  const countVersion = count(record.countVersion, "countVersion", 1);
  const threshold = count(record.threshold, "threshold", 0);
  const entries = record.directories;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) throw new Error("The baseline's directories must be an object.");
  const directories: Record<string, number> = {};
  for (const [directory, lines] of Object.entries(entries)) {
    if (!isDirectoryKey(directory)) throw new Error(`The baseline names ${JSON.stringify(directory)}, which is not a repository-relative directory.`);
    directories[directory] = count(lines, `directories[${JSON.stringify(directory)}]`, 0);
  }
  return { schemaVersion: 1, countVersion, threshold, directories };
}

/** The baseline for these counts: every directory over the threshold, at its current count. */
export function recordBaseline(counts: ReadonlyMap<string, number>, threshold: number): DuplicationBaseline {
  const directories: Record<string, number> = {};
  for (const directory of [...counts.keys()].sort(byCodePoint)) {
    const lines = counts.get(directory)!;
    if (lines > threshold) directories[directory] = lines;
  }
  return { schemaVersion: 1, countVersion: DUPLICATION_COUNT_VERSION, threshold, directories };
}

/** Stable text for a baseline: fixed field order, directories in code-point order, trailing newline. */
export function formatBaseline(baseline: DuplicationBaseline): string {
  const directories = Object.fromEntries(Object.entries(baseline.directories).sort(([a], [b]) => byCodePoint(a, b)));
  return `${JSON.stringify({ schemaVersion: 1, countVersion: baseline.countVersion, threshold: baseline.threshold, directories }, null, 2)}\n`;
}

/**
 * Compares current counts with a baseline. A directory grows when it passes its
 * entry or, without one, the threshold. Fewer lines than recorded are slack: it
 * passes, and the next `--apply` records the lower count.
 */
export function compareBaseline(baseline: DuplicationBaseline, counts: ReadonlyMap<string, number>): RatchetResult {
  if (baseline.countVersion !== DUPLICATION_COUNT_VERSION) {
    return { status: "recount", recordedVersion: baseline.countVersion, countVersion: DUPLICATION_COUNT_VERSION };
  }
  const grew: RatchetGrowth[] = [];
  for (const [directory, current] of counts) {
    const allowed = Object.hasOwn(baseline.directories, directory) ? baseline.directories[directory]! : null;
    if (current > (allowed ?? baseline.threshold)) grew.push({ directory, allowed, current });
  }
  const slack: RatchetSlack[] = [];
  for (const [directory, allowed] of Object.entries(baseline.directories)) {
    const current = counts.get(directory) ?? 0;
    if (current < allowed || (current === allowed && current <= baseline.threshold)) slack.push({ directory, allowed, current });
  }
  grew.sort((a, b) => b.current - (b.allowed ?? baseline.threshold) - (a.current - (a.allowed ?? baseline.threshold)) || byCodePoint(a.directory, b.directory));
  slack.sort((a, b) => byCodePoint(a.directory, b.directory));
  return grew.length > 0 ? { status: "grew", grew, slack } : { status: "pass", slack };
}

/** How recording changes a baseline: entries added or raised need a reason in review. */
export interface RecordedChange {
  readonly directory: string;
  readonly before: number | null;
  readonly after: number | null;
}

/** Whether recording starts over: no earlier baseline, or one counted under other rules. */
export function startsOver(before: DuplicationBaseline | undefined): boolean {
  return before?.countVersion !== DUPLICATION_COUNT_VERSION;
}

export function recordedChanges(before: DuplicationBaseline | undefined, after: DuplicationBaseline): RecordedChange[] {
  const old = before && !startsOver(before) ? before.directories : {};
  const changes: RecordedChange[] = [];
  for (const directory of new Set([...Object.keys(old), ...Object.keys(after.directories)])) {
    const was = Object.hasOwn(old, directory) ? old[directory]! : null;
    const now = Object.hasOwn(after.directories, directory) ? after.directories[directory]! : null;
    if (was !== now) changes.push({ directory, before: was, after: now });
  }
  return changes.sort((a, b) => byCodePoint(a.directory, b.directory));
}

/** The files in a directory that carry its duplicated lines, largest first, with their peers. */
export function duplicatedFiles(files: readonly DeslopFileReport[], directory: string): string[] {
  const lines: { readonly count: number; readonly text: string }[] = [];
  for (const file of files) {
    if (path.posix.dirname(file.path) !== directory) continue;
    for (const signal of file.signals) {
      if (signal.kind !== "duplicate-block" && signal.kind !== "parametric-clone") continue;
      const peers = signal.details?.length ? ` with ${signal.details.join(", ")}` : "";
      lines.push({ count: signal.count, text: `${file.path}: ${signal.kind} ${signal.count} lines${peers}` });
    }
  }
  return lines.sort((a, b) => b.count - a.count || byCodePoint(a.text, b.text)).slice(0, 5).map(line => line.text);
}

function describeSlack(item: RatchetSlack, threshold: number): string {
  return item.current <= threshold
    ? `${item.directory}: ${item.current} duplicated lines, at or under the ${threshold}-line threshold; its entry of ${item.allowed} can go`
    : `${item.directory}: ${item.current} duplicated lines, under its entry of ${item.allowed}`;
}

/** Human-readable check report. `apply` is the command that records the baseline. */
export function renderCheck(file: string, baseline: DuplicationBaseline, result: RatchetResult, files: readonly DeslopFileReport[], apply: string): string {
  if (result.status === "recount") {
    return [
      `${file} was recorded with duplication count version ${result.recordedVersion}, but this agent-tool counts with version ${result.countVersion}.`,
      `Re-record it with \`${apply}\` and review the new counts.`,
    ].join("\n");
  }
  const out: string[] = [];
  const recorded = Object.keys(baseline.directories).length;
  if (result.status === "grew") {
    out.push(`Duplicated lines grew in ${result.grew.length} ${result.grew.length === 1 ? "directory" : "directories"} (${file}):`);
    for (const item of result.grew) {
      out.push(item.allowed === null
        ? `  ${item.directory}: ${item.current} duplicated lines, over the ${baseline.threshold}-line threshold for a directory without an entry`
        : `  ${item.directory}: ${item.allowed} -> ${item.current} duplicated lines (+${item.current - item.allowed})`);
      out.push(...duplicatedFiles(files, item.directory).map(line => `    ${line}`));
    }
    out.push(
      "Reuse the code the new lines repeat, or record the growth with",
      `\`${apply}\` and give the reason in review.`,
    );
  } else {
    out.push(`No directory's duplicated lines grew (${recorded} recorded over the ${baseline.threshold}-line threshold in ${file}).`);
  }
  if (result.slack.length > 0) {
    const lines = result.slack.reduce((total, item) => total + item.allowed - item.current, 0);
    out.push(
      `${result.slack.length} recorded ${result.slack.length === 1 ? "directory is" : "directories are"} under the baseline by ${lines} lines in all; \`${apply}\` records the lower counts:`,
      ...result.slack.map(item => `  ${describeSlack(item, baseline.threshold)}`),
    );
  }
  return out.join("\n");
}

/** Human-readable report of a recorded baseline; a fresh one is reviewed whole, so its entries are not listed. */
export function renderRecord(file: string, baseline: DuplicationBaseline, changes: readonly RecordedChange[], fresh: boolean): string {
  const recorded = Object.keys(baseline.directories).length;
  const summary = `Recorded ${recorded} ${recorded === 1 ? "directory" : "directories"} over the ${baseline.threshold}-line threshold in ${file}`;
  if (fresh) return `${summary}, a new baseline under count version ${baseline.countVersion}.`;
  const out = [`${summary}.`];
  const raised = changes.filter(change => change.after !== null && (change.before === null || change.after > change.before));
  const lowered = changes.length - raised.length;
  if (raised.length > 0) {
    out.push(`${raised.length} ${raised.length === 1 ? "entry rose" : "entries rose"}; give the reason in review:`);
    for (const change of raised) {
      out.push(change.before === null ? `  ${change.directory}: new entry of ${change.after}` : `  ${change.directory}: ${change.before} -> ${change.after}`);
    }
  }
  if (lowered > 0) out.push(`${lowered} ${lowered === 1 ? "entry fell or was removed" : "entries fell or were removed"}.`);
  if (changes.length === 0) out.push("No entry changed.");
  return out.join("\n");
}
