import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

import { assertNoLinks, readRegularFile } from "../system/files";
import { REVIEWERS, type ReviewerName } from "../userConfig";
import { REVIEW_FAILURE_REASONS, type ReviewFailureReason } from "./failureReason";
import {
  REVIEW_CALLERS,
  REVIEW_LEDGER_SCHEMA_VERSION,
  parseRepoSlug,
  type ReviewCaller,
  type ReviewCarriedEvent,
  type ReviewEffortSource,
  type ReviewEventSource,
  type ReviewFinishedEvent,
  type ReviewLedgerEvent,
  type ReviewStartedEvent,
  reviewLedgerDir,
} from "./ledger";
import {
  isRecord,
  nonNegativeInt,
  nonNegativeNumber,
  parseTokenUsage,
} from "./modelMetadata";
import { REVIEW_EFFORT_LEVELS, type ReviewEffort } from "./reviewEffort";
import { REVIEW_VERDICTS, type ReviewVerdict } from "./reviewOutput";
import {
  MAX_REVIEW_ATTEMPTS,
  type ReviewAttemptRecord,
  type ReviewOutcome,
  type ReviewUsage,
} from "./runReview";

/** Grace period beyond `timeoutMs * maxAttempts` before an unfinished `started` event is derived as abandoned. */
export const ABANDONED_GRACE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_EVENT_BYTES = 1024 * 1024;
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export interface SkippedLedgerFile {
  readonly file: string;
  readonly reason: string;
}

export type ReviewRecordStatus = "reviewed" | "failed" | "abandoned" | "in-progress";

interface ReviewRecordBase {
  readonly id: string;
  readonly source: ReviewEventSource;
  readonly startedAt: string;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly reviewer: ReviewerName;
  readonly requestedModel: string | null;
  readonly effort: ReviewEffort;
  readonly effortSource: ReviewEffortSource | null;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly diffBytes: number | null;
  readonly changedFiles: number | null;
  readonly timeoutMs: number | null;
  readonly maxAttempts: number | null;
  readonly requestedBy: ReviewCaller | null;
  readonly agentToolVersion: string | null;
  readonly machineId: string | null;
}

export type ReviewRecord =
  | (ReviewRecordBase & {
      readonly status: "reviewed";
      readonly finishedAt: string;
      readonly actualModel: string | null;
      readonly durationMs: number;
      readonly attempts: readonly ReviewAttemptRecord[];
      readonly verdict: ReviewVerdict;
      readonly reason: null;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    })
  | (ReviewRecordBase & {
      readonly status: "failed";
      readonly finishedAt: string;
      readonly actualModel: string | null;
      readonly durationMs: number;
      readonly attempts: readonly ReviewAttemptRecord[];
      readonly verdict: null;
      readonly reason: ReviewFailureReason;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    })
  | (ReviewRecordBase & {
      readonly status: "abandoned" | "in-progress";
      readonly finishedAt: null;
      readonly actualModel: null;
      readonly durationMs: null;
      readonly attempts: readonly [];
      readonly verdict: null;
      readonly reason: null;
    });

export interface ReviewLedgerSnapshot {
  readonly dir: string;
  readonly reviews: readonly ReviewRecord[];
  readonly carried: readonly ReviewCarriedEvent[];
  readonly skipped: readonly SkippedLedgerFile[];
}

function isOneOf<T extends string>(values: readonly T[], candidate: unknown): candidate is T {
  return typeof candidate === "string" && values.some((item) => item === candidate);
}

function optionalString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  throw new Error(`Invalid '${field}'.`);
}

function optionalNonNegativeInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  const parsed = nonNegativeInt(value);
  if (parsed === undefined) throw new Error(`Invalid '${field}'.`);
  return parsed;
}

function optionalRepo(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const slug = parseRepoSlug(value);
    if (slug !== null) return slug;
  }
  throw new Error("Invalid 'repo'.");
}

function requireOid(value: unknown, field: string): string {
  if (typeof value === "string" && OID_PATTERN.test(value)) return value.toLowerCase();
  throw new Error(`Invalid '${field}'.`);
}

function parseOutcome(value: unknown, field: string): ReviewOutcome {
  if (!isRecord(value)) throw new Error(`Invalid '${field}'.`);
  if (value.status === "reviewed") {
    if (!isOneOf(REVIEW_VERDICTS, value.verdict)) throw new Error(`Invalid '${field}.verdict'.`);
    return { status: "reviewed", verdict: value.verdict };
  }
  if (value.status === "failed") {
    if (!isOneOf(REVIEW_FAILURE_REASONS, value.reason)) throw new Error(`Invalid '${field}.reason'.`);
    return { status: "failed", reason: value.reason };
  }
  throw new Error(`Invalid '${field}.status'.`);
}

function parseAttempts(value: unknown): ReviewAttemptRecord[] {
  if (!Array.isArray(value)) throw new Error("Invalid 'attempts'.");
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`Invalid 'attempts[${index}]'.`);
    const durationMs = nonNegativeInt(entry.durationMs);
    if (durationMs === undefined) throw new Error(`Invalid 'attempts[${index}].durationMs'.`);
    return { durationMs, outcome: parseOutcome(entry.outcome, `attempts[${index}].outcome`) };
  });
}

/** Validate and parse one JSON review ledger event file. */
export function parseReviewEvent(source: string): ReviewLedgerEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new Error("Malformed JSON.");
  }
  if (!isRecord(raw)) throw new Error("Event must be a JSON object.");
  if (raw.schemaVersion !== REVIEW_LEDGER_SCHEMA_VERSION) {
    throw new Error(`Unsupported schemaVersion '${String(raw.schemaVersion)}'.`);
  }
  if (typeof raw.id !== "string" || raw.id.length === 0) throw new Error("Invalid 'id'.");
  if (typeof raw.at !== "string" || !Number.isFinite(Date.parse(raw.at))) {
    throw new Error("Invalid 'at' timestamp.");
  }
  const sourceKind: ReviewEventSource =
    raw.source === "live" || raw.source === "backfill"
      ? raw.source
      : (() => {
          throw new Error("Invalid 'source'.");
        })();
  const base = {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    id: raw.id,
    at: raw.at,
    source: sourceKind,
  };

  if (raw.event === "started") {
    if (!isOneOf(REVIEWERS, raw.reviewer)) throw new Error("Invalid 'reviewer'.");
    if (!isOneOf(REVIEW_EFFORT_LEVELS, raw.effort)) throw new Error("Invalid 'effort'.");
    const effortSource =
      raw.effortSource === null || raw.effortSource === undefined
        ? null
        : raw.effortSource === "cli" || raw.effortSource === "default"
          ? raw.effortSource
          : (() => { throw new Error("Invalid 'effortSource'."); })();
    const requestedBy =
      raw.requestedBy === null || raw.requestedBy === undefined
        ? null
        : isOneOf(REVIEW_CALLERS, raw.requestedBy)
          ? raw.requestedBy
          : (() => { throw new Error("Invalid 'requestedBy'."); })();
    const prNumber = optionalNonNegativeInt(raw.prNumber, "prNumber");
    if (prNumber !== null && prNumber < 1) throw new Error("Invalid 'prNumber'.");
    const timeoutMs = optionalNonNegativeInt(raw.timeoutMs, "timeoutMs");
    const maxAttempts = optionalNonNegativeInt(raw.maxAttempts, "maxAttempts");
    if (maxAttempts !== null && maxAttempts < 1) throw new Error("Invalid 'maxAttempts'.");
    return {
      ...base,
      event: "started",
      repo: optionalRepo(raw.repo),
      branch: optionalString(raw.branch, "branch"),
      prNumber,
      reviewer: raw.reviewer,
      requestedModel: optionalString(raw.requestedModel, "requestedModel"),
      effort: raw.effort,
      effortSource,
      baseCommit: requireOid(raw.baseCommit, "baseCommit"),
      headCommit: requireOid(raw.headCommit, "headCommit"),
      diffBytes: optionalNonNegativeInt(raw.diffBytes, "diffBytes"),
      changedFiles: optionalNonNegativeInt(raw.changedFiles, "changedFiles"),
      timeoutMs,
      maxAttempts,
      requestedBy,
      agentToolVersion: optionalString(raw.agentToolVersion, "agentToolVersion"),
      machineId: optionalString(raw.machineId, "machineId"),
    };
  }

  if (raw.event === "finished") {
    const durationMs = nonNegativeInt(raw.durationMs);
    if (durationMs === undefined) throw new Error("Invalid 'durationMs'.");
    const usage = raw.usage === undefined ? undefined : parseTokenUsage(raw.usage);
    if (raw.usage !== undefined && usage === undefined) throw new Error("Invalid 'usage'.");
    const costUsd = raw.costUsd === undefined ? undefined : nonNegativeNumber(raw.costUsd);
    if (raw.costUsd !== undefined && costUsd === undefined) throw new Error("Invalid 'costUsd'.");
    return {
      ...base,
      event: "finished",
      durationMs,
      attempts: parseAttempts(raw.attempts),
      actualModel: optionalString(raw.actualModel, "actualModel"),
      outcome: parseOutcome(raw.outcome, "outcome"),
      ...(usage !== undefined ? { usage } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  }

  if (raw.event === "carried") {
    return {
      ...base,
      event: "carried",
      repo: optionalRepo(raw.repo),
      branch: optionalString(raw.branch, "branch"),
      reviewedHead: requireOid(raw.reviewedHead, "reviewedHead"),
      head: requireOid(raw.head, "head"),
      baseCommit: requireOid(raw.baseCommit, "baseCommit"),
    };
  }

  throw new Error(`Unknown event '${String(raw.event)}'.`);
}

function buildRecord(
  started: ReviewStartedEvent,
  finished: ReviewFinishedEvent | undefined,
  nowMs: number,
): ReviewRecord {
  const common: ReviewRecordBase = {
    id: started.id,
    source: started.source,
    startedAt: started.at,
    repo: started.repo,
    branch: started.branch,
    prNumber: started.prNumber,
    reviewer: started.reviewer,
    requestedModel: started.requestedModel,
    effort: started.effort,
    effortSource: started.effortSource,
    baseCommit: started.baseCommit,
    headCommit: started.headCommit,
    diffBytes: started.diffBytes,
    changedFiles: started.changedFiles,
    timeoutMs: started.timeoutMs,
    maxAttempts: started.maxAttempts,
    requestedBy: started.requestedBy,
    agentToolVersion: started.agentToolVersion,
    machineId: started.machineId,
  };
  if (finished !== undefined) {
    const metadata = {
      finishedAt: finished.at,
      actualModel: finished.actualModel,
      durationMs: finished.durationMs,
      attempts: finished.attempts,
      ...(finished.usage !== undefined ? { usage: finished.usage } : {}),
      ...(finished.costUsd !== undefined ? { costUsd: finished.costUsd } : {}),
    };
    if (finished.outcome.status === "reviewed") {
      return {
        ...common,
        ...metadata,
        status: "reviewed",
        verdict: finished.outcome.verdict,
        reason: null,
      };
    }
    return {
      ...common,
      ...metadata,
      status: "failed",
      verdict: null,
      reason: finished.outcome.reason,
    };
  }

  const budgetMs =
    (started.timeoutMs ?? DEFAULT_TIMEOUT_MS) *
      (started.maxAttempts ?? MAX_REVIEW_ATTEMPTS) +
    ABANDONED_GRACE_MS;
  const elapsedMs = nowMs - Date.parse(started.at);
  const status = elapsedMs > budgetMs ? "abandoned" : "in-progress";

  return {
    ...common,
    status,
    finishedAt: null,
    actualModel: null,
    durationMs: null,
    attempts: [],
    verdict: null,
    reason: null,
  };
}

export interface WalkedLedgerEvent {
  readonly relPath: string;
  readonly dateName: string;
  readonly fileName: string;
  readonly event: ReviewLedgerEvent;
}

export interface WalkReviewLedgerOptions {
  readonly skipRelPaths?: ReadonlySet<string>;
  readonly sinceDate?: string;
}

export interface WalkReviewLedgerResult {
  readonly entries: readonly WalkedLedgerEvent[];
  readonly skippedKnown: readonly string[];
  readonly skipped: readonly SkippedLedgerFile[];
  readonly prunedDateDirs: readonly string[];
}

export interface ReadReviewLedgerOptions {
  readonly sinceDate?: string;
}

/**
 * Walk every valid v1 event file under `dir/v1/<YYYY-MM-DD>/*.json` with
 * symlink, regular-file, size, and schema guards, returning parsed events and
 * skipped irregular/malformed entries.
 */
export function walkReviewLedgerFiles(
  dir: string,
  options: WalkReviewLedgerOptions = {},
): WalkReviewLedgerResult {
  const { skipRelPaths, sinceDate } = options;
  if (sinceDate !== undefined && !DATE_DIR_PATTERN.test(sinceDate)) {
    throw new Error(`Invalid sinceDate '${sinceDate}'; expected YYYY-MM-DD.`);
  }
  const entries: WalkedLedgerEvent[] = [];
  const skippedKnown: string[] = [];
  const skipped: SkippedLedgerFile[] = [];
  const prunedDateDirs: string[] = [];
  const v1 = path.join(dir, "v1");
  if (!existsSync(v1)) return { entries, skippedKnown, skipped, prunedDateDirs };

  let dateEntries: string[];
  try {
    assertNoLinks(dir, v1);
    if (!lstatSync(v1).isDirectory()) {
      return {
        entries,
        skippedKnown,
        skipped: [{ file: "v1", reason: "Not a directory." }],
        prunedDateDirs,
      };
    }
    dateEntries = readdirSync(v1).sort();
  } catch (error) {
    return {
      entries,
      skippedKnown,
      skipped: [{ file: "v1", reason: error instanceof Error ? error.message : String(error) }],
      prunedDateDirs,
    };
  }

  for (const dateName of dateEntries) {
    const dateRel = path.join("v1", dateName);
    const dateFull = path.join(v1, dateName);
    if (!DATE_DIR_PATTERN.test(dateName)) continue;
    if (sinceDate !== undefined && dateName < sinceDate) {
      prunedDateDirs.push(dateName);
      continue;
    }
    let files: string[];
    try {
      assertNoLinks(dir, dateFull);
      if (!lstatSync(dateFull).isDirectory()) {
        skipped.push({ file: dateRel, reason: "Expected a date directory." });
        continue;
      }
      files = readdirSync(dateFull).sort();
    } catch (error) {
      skipped.push({ file: dateRel, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }

    for (const fileName of files) {
      if (!fileName.endsWith(".json")) continue;
      const rel = path.join(dateRel, fileName);
      const full = path.join(dateFull, fileName);
      try {
        assertNoLinks(dir, full);
        const stat = lstatSync(full);
        if (!stat.isFile()) {
          skipped.push({ file: rel, reason: "Not a regular file." });
          continue;
        }
        if (skipRelPaths?.has(rel)) {
          skippedKnown.push(rel);
          continue;
        }
        if (stat.size > MAX_EVENT_BYTES) {
          skipped.push({ file: rel, reason: `Exceeds ${MAX_EVENT_BYTES} byte limit.` });
          continue;
        }
        const read = readRegularFile(full);
        if (read.status !== "file") {
          skipped.push({ file: rel, reason: "Unreadable or irregular file." });
          continue;
        }
        if (Buffer.byteLength(read.contents, "utf8") > MAX_EVENT_BYTES) {
          skipped.push({ file: rel, reason: `Exceeds ${MAX_EVENT_BYTES} byte limit.` });
          continue;
        }
        const parsed = parseReviewEvent(read.contents);
        entries.push({ relPath: rel, dateName, fileName, event: parsed });
      } catch (error) {
        skipped.push({ file: rel, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { entries, skippedKnown, skipped, prunedDateDirs };
}

function hasStartedEventInPrunedDates(
  dir: string,
  id: string,
  finished: ReviewFinishedEvent,
  prunedDateDirs: ReadonlySet<string>,
): boolean {
  if (prunedDateDirs.size === 0 || !/^[A-Za-z0-9_-]+$/.test(id)) return false;
  const finishedMs = Date.parse(finished.at);
  const estimatedStartMs = finishedMs - finished.durationMs;
  const candidateDates = new Set<string>();
  for (const ms of [estimatedStartMs, estimatedStartMs - 86_400_000, finishedMs - 86_400_000]) {
    const dt = new Date(ms);
    if (Number.isNaN(dt.getTime())) continue;
    const date = dt.toISOString().slice(0, 10);
    if (DATE_DIR_PATTERN.test(date) && prunedDateDirs.has(date)) {
      candidateDates.add(date);
    }
  }
  for (const date of candidateDates) {
    const candidate = path.join(dir, "v1", date, `${id}.started.json`);
    try {
      assertNoLinks(dir, candidate);
      const stat = lstatSync(candidate);
      if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) continue;
      const read = readRegularFile(candidate);
      if (read.status !== "file" || Buffer.byteLength(read.contents, "utf8") > MAX_EVENT_BYTES) {
        continue;
      }
      const parsed = parseReviewEvent(read.contents);
      if (parsed.event === "started" && parsed.id === id) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Whether any date directory strictly before `sinceDate` exists and contains at
 * least one `.json` event file (used only to distinguish an empty ledger from a
 * filter with zero matches without reading older files).
 */
export function hasLedgerEventsBeforeDate(dir: string, sinceDate: string): boolean {
  if (!DATE_DIR_PATTERN.test(sinceDate)) return false;
  const v1 = path.join(dir, "v1");
  if (!existsSync(v1)) return false;
  try {
    assertNoLinks(dir, v1);
    if (!lstatSync(v1).isDirectory()) return false;
    for (const dateName of readdirSync(v1)) {
      if (!DATE_DIR_PATTERN.test(dateName) || dateName >= sinceDate) continue;
      const dateFull = path.join(v1, dateName);
      try {
        assertNoLinks(dir, dateFull);
        if (!lstatSync(dateFull).isDirectory()) continue;
        if (readdirSync(dateFull).some((name) => name.endsWith(".json"))) return true;
      } catch {
        continue;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Read and pair every v1 event file under `dir` (defaulting to the active
 * review ledger directory), skipping and reporting malformed or irregular files
 * without failing the read.
 */
export function readReviewLedger(
  dir: string = reviewLedgerDir(),
  nowMs: number = Date.now(),
  options: ReadReviewLedgerOptions = {},
): ReviewLedgerSnapshot {
  const walked = walkReviewLedgerFiles(
    dir,
    options.sinceDate !== undefined ? { sinceDate: options.sinceDate } : undefined,
  );
  const prunedDateSet = new Set(walked.prunedDateDirs);
  const skipped: SkippedLedgerFile[] = [...walked.skipped];
  const startedMap = new Map<string, { event: ReviewStartedEvent; file: string }>();
  const finishedMap = new Map<string, { event: ReviewFinishedEvent; file: string }>();
  const carriedIds = new Set<string>();
  const carried: ReviewCarriedEvent[] = [];

  for (const { relPath: rel, event: parsed } of walked.entries) {
    if (parsed.event === "started") {
      if (startedMap.has(parsed.id)) {
        skipped.push({ file: rel, reason: `Duplicate started event for id '${parsed.id}'.` });
      } else {
        startedMap.set(parsed.id, { event: parsed, file: rel });
      }
    } else if (parsed.event === "finished") {
      if (finishedMap.has(parsed.id)) {
        skipped.push({ file: rel, reason: `Duplicate finished event for id '${parsed.id}'.` });
      } else {
        finishedMap.set(parsed.id, { event: parsed, file: rel });
      }
    } else if (carriedIds.has(parsed.id)) {
      skipped.push({ file: rel, reason: `Duplicate carried event for id '${parsed.id}'.` });
    } else {
      carriedIds.add(parsed.id);
      carried.push(parsed);
    }
  }

  for (const [id, entry] of finishedMap) {
    if (!startedMap.has(id) && !hasStartedEventInPrunedDates(dir, id, entry.event, prunedDateSet)) {
      skipped.push({ file: entry.file, reason: `Orphan finished event without started event '${id}'.` });
    }
  }

  const reviews: ReviewRecord[] = [];
  for (const [id, entry] of startedMap) {
    reviews.push(buildRecord(entry.event, finishedMap.get(id)?.event, nowMs));
  }
  reviews.sort(
    (a, b) =>
      Date.parse(b.startedAt) - Date.parse(a.startedAt) ||
      b.startedAt.localeCompare(a.startedAt) ||
      a.id.localeCompare(b.id),
  );
  carried.sort(
    (a, b) =>
      Date.parse(b.at) - Date.parse(a.at) ||
      b.at.localeCompare(a.at) ||
      a.id.localeCompare(b.id),
  );
  skipped.sort((a, b) => a.file.localeCompare(b.file));

  return { dir, reviews, carried, skipped };
}
