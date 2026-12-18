import { isolatedGit } from "../system/checkouts";
import { REVIEWERS, type ReviewerName } from "../userConfig";
import { REVIEW_FAILURE_REASONS, type ReviewFailureReason } from "./failureReason";
import { reviewLedgerDir, type ReviewCarriedEvent } from "./ledger";
import { isRecord, nonNegativeInt } from "./modelMetadata";
import {
  readReviewLedger,
  type ReviewRecord,
  type ReviewRecordStatus,
} from "./readLedger";
import { REVIEW_EFFORT_LEVELS, type ReviewEffort } from "./reviewEffort";
import { REVIEW_VERDICTS, type ReviewVerdict } from "./reviewOutput";
import { formatReviewDuration, mostSevereVerdict, orderedReviewedHeads } from "./stats";

export const PR_REVIEW_SUMMARY_SCHEMA_VERSION = 1 as const;
const MAX_PR_BODY_CHARS = 65_536;
const MARKER_PREFIX = "<!-- agent-tool:reviews ";
const MARKER_V1_PREFIX = "<!-- agent-tool:reviews v1 ";
const MARKER_SUFFIX = " -->";
const SUMMARY_LINE_PREFIX = "Reviewed by ";
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const STATUSES: readonly ReviewRecordStatus[] = [
  "reviewed",
  "failed",
  "abandoned",
  "in-progress",
];

export interface PrReviewSummaryRun {
  readonly id: string;
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly headCommit: string;
  readonly status: ReviewRecordStatus;
  readonly verdict: ReviewVerdict | null;
  readonly reason: ReviewFailureReason | null;
  readonly durationMs: number | null;
  readonly startedAt: string;
}

export interface PrReviewSummaryReviewer {
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly runs: number;
}

export interface PrReviewSummaryPayload {
  readonly schemaVersion: typeof PR_REVIEW_SUMMARY_SCHEMA_VERSION;
  readonly rounds: number;
  readonly runs: number;
  readonly reviewedRuns: number;
  readonly failedRuns: number;
  readonly abandonedRuns: number;
  readonly carried: number;
  readonly carriedHeads: readonly string[];
  readonly finalHead: string | null;
  readonly finalVerdict: ReviewVerdict | null;
  readonly totalDurationMs: number;
  readonly reviewers: readonly PrReviewSummaryReviewer[];
  readonly entries: readonly PrReviewSummaryRun[];
}

export type ParsedPrReviewSummary =
  | { readonly status: "absent" }
  | {
      readonly status: "valid";
      readonly payload: PrReviewSummaryPayload;
      readonly summaryLine: string | null;
      readonly blockStart: number;
      readonly blockEnd: number;
    }
  | {
      readonly status: "invalid";
      readonly error: string;
      readonly blockStart: number;
      readonly blockEnd: number;
    };

export type UpsertPrReviewSummaryResult =
  | {
      readonly status: "updated";
      readonly body: string;
      readonly changed: boolean;
      readonly payload: PrReviewSummaryPayload;
    }
  | {
      readonly status: "unchanged";
      readonly body: string;
      readonly changed: false;
      readonly payload: PrReviewSummaryPayload | null;
      readonly warning?: string;
    };

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && values.some((item) => item === value);
}

function plural(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

/** Escape characters that can break or terminate an HTML comment inside valid JSON. */
export function serializeCommentJson(payload: PrReviewSummaryPayload): string {
  return JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/--/g, "\\u002d\\u002d");
}

/** Build a canonical validated payload from review runs and carried head commits. */
export function buildPrReviewSummaryPayload(
  entries: readonly PrReviewSummaryRun[],
  carriedHeads: readonly string[] = [],
): PrReviewSummaryPayload {
  const sortedEntries = [...entries].sort(
    (a, b) =>
      Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
      a.startedAt.localeCompare(b.startedAt) ||
      a.id.localeCompare(b.id),
  );
  const uniqueCarried = [
    ...new Set(carriedHeads.map((head) => head.toLowerCase())),
  ].sort();

  const reviewedHeads = orderedReviewedHeads(sortedEntries);
  const finalHead = reviewedHeads.at(-1) ?? null;
  const finalVerdicts = finalHead
    ? sortedEntries
        .filter((e) => e.status === "reviewed" && e.headCommit === finalHead && e.verdict !== null)
        .map((e) => e.verdict!)
    : [];

  const reviewerMap = new Map<string, PrReviewSummaryReviewer & { count: number }>();
  let reviewedRuns = 0;
  let failedRuns = 0;
  let abandonedRuns = 0;
  let totalDurationMs = 0;

  for (const entry of sortedEntries) {
    if (entry.status === "reviewed") reviewedRuns += 1;
    else if (entry.status === "failed") failedRuns += 1;
    else if (entry.status === "abandoned") abandonedRuns += 1;
    if (entry.durationMs !== null) totalDurationMs += entry.durationMs;

    const key = `${entry.reviewer}\0${entry.model ?? ""}\0${entry.effort}`;
    const existing = reviewerMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      reviewerMap.set(key, {
        reviewer: entry.reviewer,
        model: entry.model,
        effort: entry.effort,
        runs: 1,
        count: 1,
      });
    }
  }

  const reviewers: PrReviewSummaryReviewer[] = [...reviewerMap.values()]
    .map(({ reviewer, model, effort, count }) => ({ reviewer, model, effort, runs: count }))
    .sort(
      (a, b) =>
        b.runs - a.runs ||
        a.reviewer.localeCompare(b.reviewer) ||
        (a.model ?? "").localeCompare(b.model ?? "") ||
        a.effort.localeCompare(b.effort),
    );

  return {
    schemaVersion: PR_REVIEW_SUMMARY_SCHEMA_VERSION,
    rounds: reviewedHeads.length,
    runs: sortedEntries.length,
    reviewedRuns,
    failedRuns,
    abandonedRuns,
    carried: uniqueCarried.length,
    carriedHeads: uniqueCarried,
    finalHead,
    finalVerdict: mostSevereVerdict(finalVerdicts),
    totalDurationMs,
    reviewers,
    entries: sortedEntries,
  };
}

/** Render the concise human-readable summary line for a payload. */
export function formatPrReviewSummaryLine(payload: PrReviewSummaryPayload): string {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const r of payload.reviewers) {
    const label = `${r.reviewer} (${r.effort})`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  const who = labels.length > 0 ? labels.join(", ") : "agent-tool";
  const runsDetail =
    payload.carried > 0
      ? `${plural(payload.runs, "run")}, ${payload.carried} carried`
      : plural(payload.runs, "run");
  const verdictPart =
    payload.finalHead && payload.finalVerdict
      ? `final verdict ${payload.finalVerdict} on ${payload.finalHead.slice(0, 7)}`
      : "no verdict";
  return `${SUMMARY_LINE_PREFIX}${who}: ${plural(payload.rounds, "round")} (${runsDetail}), ${verdictPart}, ${formatReviewDuration(payload.totalDurationMs)} total.`;
}

/** Render the two-line summary + HTML comment block. */
export function formatPrReviewSummaryBlock(
  payload: PrReviewSummaryPayload,
  newline = "\n",
): string {
  return `${formatPrReviewSummaryLine(payload)}${newline}${MARKER_V1_PREFIX}${serializeCommentJson(payload)}${MARKER_SUFFIX}`;
}

function validateSummaryRun(raw: unknown, index: number): PrReviewSummaryRun {
  if (!isRecord(raw)) throw new Error(`Invalid entries[${index}].`);
  if (typeof raw.id !== "string" || raw.id.length === 0) {
    throw new Error(`Invalid entries[${index}].id.`);
  }
  if (!isOneOf(REVIEWERS, raw.reviewer)) throw new Error(`Invalid entries[${index}].reviewer.`);
  if (raw.model !== null && typeof raw.model !== "string") {
    throw new Error(`Invalid entries[${index}].model.`);
  }
  if (!isOneOf(REVIEW_EFFORT_LEVELS, raw.effort)) {
    throw new Error(`Invalid entries[${index}].effort.`);
  }
  if (typeof raw.headCommit !== "string" || !OID_PATTERN.test(raw.headCommit)) {
    throw new Error(`Invalid entries[${index}].headCommit.`);
  }
  if (!isOneOf(STATUSES, raw.status)) throw new Error(`Invalid entries[${index}].status.`);
  if (raw.verdict !== null && !isOneOf(REVIEW_VERDICTS, raw.verdict)) {
    throw new Error(`Invalid entries[${index}].verdict.`);
  }
  if (raw.reason !== null && !isOneOf(REVIEW_FAILURE_REASONS, raw.reason)) {
    throw new Error(`Invalid entries[${index}].reason.`);
  }
  if (raw.status === "reviewed" && (raw.verdict === null || raw.reason !== null)) {
    throw new Error(`Invalid entries[${index}]: reviewed entry requires verdict and null reason.`);
  }
  if (raw.status === "failed" && (raw.reason === null || raw.verdict !== null)) {
    throw new Error(`Invalid entries[${index}]: failed entry requires reason and null verdict.`);
  }
  if ((raw.status === "abandoned" || raw.status === "in-progress") && (raw.verdict !== null || raw.reason !== null)) {
    throw new Error(`Invalid entries[${index}]: unfinished entry must have null verdict and reason.`);
  }
  const durationMs =
    raw.durationMs === null ? null : nonNegativeInt(raw.durationMs);
  if (raw.durationMs !== null && durationMs === undefined) {
    throw new Error(`Invalid entries[${index}].durationMs.`);
  }
  if (typeof raw.startedAt !== "string" || !Number.isFinite(Date.parse(raw.startedAt))) {
    throw new Error(`Invalid entries[${index}].startedAt.`);
  }
  return {
    id: raw.id,
    reviewer: raw.reviewer,
    model: raw.model,
    effort: raw.effort,
    headCommit: raw.headCommit.toLowerCase(),
    status: raw.status,
    verdict: raw.verdict,
    reason: raw.reason,
    durationMs: durationMs ?? null,
    startedAt: raw.startedAt,
  };
}

/** Validate a decoded PR review summary JSON object against the v1 schema. */
export function validatePrReviewSummaryPayload(raw: unknown): PrReviewSummaryPayload {
  if (!isRecord(raw)) throw new Error("Review summary payload must be a JSON object.");
  if (raw.schemaVersion !== PR_REVIEW_SUMMARY_SCHEMA_VERSION) {
    throw new Error(`Unsupported review summary schemaVersion '${String(raw.schemaVersion)}'.`);
  }
  if (!Array.isArray(raw.entries)) throw new Error("Review summary 'entries' must be an array.");
  const entries = raw.entries.map((entry, index) => validateSummaryRun(entry, index));
  const seenIds = new Set<string>();
  for (const entry of entries) {
    if (seenIds.has(entry.id)) throw new Error(`Duplicate review summary entry id '${entry.id}'.`);
    seenIds.add(entry.id);
  }
  const carriedHeads: string[] = [];
  if (raw.carriedHeads !== undefined) {
    if (!Array.isArray(raw.carriedHeads)) {
      throw new Error("Review summary 'carriedHeads' must be an array.");
    }
    for (const head of raw.carriedHeads) {
      if (typeof head !== "string" || !OID_PATTERN.test(head)) {
        throw new Error("Invalid OID in 'carriedHeads'.");
      }
      carriedHeads.push(head.toLowerCase());
    }
  }
  const rounds = nonNegativeInt(raw.rounds);
  const runs = nonNegativeInt(raw.runs);
  const carried = nonNegativeInt(raw.carried);
  const totalDurationMs = nonNegativeInt(raw.totalDurationMs);
  if (
    rounds === undefined ||
    runs === undefined ||
    carried === undefined ||
    totalDurationMs === undefined
  ) {
    throw new Error("Review summary counts must be non-negative integers.");
  }
  const canonical = buildPrReviewSummaryPayload(entries, carriedHeads);
  if (
    rounds !== canonical.rounds ||
    runs !== canonical.runs ||
    carried !== canonical.carried ||
    totalDurationMs !== canonical.totalDurationMs ||
    raw.reviewedRuns !== canonical.reviewedRuns ||
    raw.failedRuns !== canonical.failedRuns ||
    raw.abandonedRuns !== canonical.abandonedRuns ||
    (raw.finalHead ?? null) !== canonical.finalHead ||
    (raw.finalVerdict ?? null) !== canonical.finalVerdict
  ) {
    throw new Error("Review summary derived fields do not match its entries.");
  }
  return canonical;
}

interface MarkerMatch {
  readonly start: number;
  readonly end: number;
  readonly unterminated: boolean;
}

/** Find standalone `<!-- agent-tool:reviews ... -->` lines outside fenced code blocks. */
function findStandaloneMarkers(body: string): MarkerMatch[] {
  const matches: MarkerMatch[] = [];
  let offset = 0;
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    const lineStart = offset;
    const content = line.endsWith("\r") ? line.slice(0, -1) : line;
    offset += line.length + 1;
    const fenceMatch = /^(?:```+|~~~+)/.exec(content.trimStart());
    if (fenceMatch) {
      const marker = fenceMatch[0]!;
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    if (!content.startsWith(MARKER_PREFIX)) continue;
    const suffixIdx = content.indexOf(MARKER_SUFFIX, MARKER_PREFIX.length);
    if (suffixIdx === -1) {
      matches.push({ start: lineStart, end: lineStart + content.length, unterminated: true });
    } else {
      matches.push({ start: lineStart, end: lineStart + suffixIdx + MARKER_SUFFIX.length, unterminated: false });
    }
  }
  return matches;
}

/** Locate, parse, and validate an `<!-- agent-tool:reviews ... -->` block in a PR body. */
export function parsePrReviewSummary(body: string): ParsedPrReviewSummary {
  const matches = findStandaloneMarkers(body);
  if (matches.length === 0) return { status: "absent" };
  const first = matches[0]!;
  if (first.unterminated) {
    return {
      status: "invalid",
      error: "Unterminated agent-tool:reviews HTML comment.",
      blockStart: first.start,
      blockEnd: first.end,
    };
  }
  if (matches.length > 1) {
    return {
      status: "invalid",
      error: "PR body contains multiple agent-tool:reviews blocks.",
      blockStart: first.start,
      blockEnd: first.end,
    };
  }
  const firstIndex = first.start;
  const commentEnd = first.end;

  let blockStart = firstIndex;
  let summaryLine: string | null = null;
  const before = body.slice(0, firstIndex);
  const prevLineBreak = before.endsWith("\r\n")
    ? before.length - 2
    : before.endsWith("\n")
      ? before.length - 1
      : -1;
  if (prevLineBreak !== -1) {
    const lineStart = before.lastIndexOf("\n", prevLineBreak - 1) + 1;
    const candidate = before.slice(lineStart, prevLineBreak);
    if (candidate.startsWith(SUMMARY_LINE_PREFIX)) {
      blockStart = lineStart;
      summaryLine = candidate;
    }
  }

  const commentText = body.slice(firstIndex, commentEnd);
  if (!commentText.startsWith(MARKER_V1_PREFIX)) {
    return {
      status: "invalid",
      error: "Unsupported agent-tool:reviews marker version.",
      blockStart,
      blockEnd: commentEnd,
    };
  }

  const jsonText = commentText.slice(MARKER_V1_PREFIX.length, -MARKER_SUFFIX.length);
  if (jsonText.includes("--") || jsonText.includes("<") || jsonText.includes(">")) {
    return {
      status: "invalid",
      error: "Review summary comment contains unescaped HTML comment characters.",
      blockStart,
      blockEnd: commentEnd,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return {
      status: "invalid",
      error: "Malformed JSON in agent-tool:reviews comment.",
      blockStart,
      blockEnd: commentEnd,
    };
  }
  try {
    const payload = validatePrReviewSummaryPayload(raw);
    const expectedLine = formatPrReviewSummaryLine(payload);
    if (summaryLine !== null && summaryLine !== expectedLine) {
      return {
        status: "invalid",
        error: "Visible summary line does not match embedded review summary payload.",
        blockStart,
        blockEnd: commentEnd,
      };
    }
    return { status: "valid", payload, summaryLine, blockStart, blockEnd: commentEnd };
  } catch (error) {
    return {
      status: "invalid",
      error: error instanceof Error ? error.message : String(error),
      blockStart,
      blockEnd: commentEnd,
    };
  }
}

const STATUS_PRIORITY: Record<ReviewRecordStatus, number> = {
  reviewed: 3,
  failed: 2,
  abandoned: 1,
  "in-progress": 0,
};

/**
 * Union two payloads by run `id` and carried head OIDs so merging from a
 * partial multi-machine local ledger never drops entries recorded elsewhere.
 */
export function mergePrReviewSummaries(
  existing: PrReviewSummaryPayload,
  incoming: PrReviewSummaryPayload,
): PrReviewSummaryPayload {
  const byId = new Map<string, PrReviewSummaryRun>();
  for (const entry of existing.entries) byId.set(entry.id, entry);
  for (const entry of incoming.entries) {
    const prev = byId.get(entry.id);
    if (!prev || STATUS_PRIORITY[entry.status] > STATUS_PRIORITY[prev.status]) {
      byId.set(entry.id, entry);
    }
  }
  const carriedHeads = [...existing.carriedHeads, ...incoming.carriedHeads];
  return buildPrReviewSummaryPayload([...byId.values()], carriedHeads);
}

/**
 * Insert or refresh the PR review summary block in place, leaving all other
 * bytes of `body` untouched and never shrinking an existing valid block.
 */
export function upsertPrReviewSummary(
  body: string,
  incoming: PrReviewSummaryPayload | null,
): UpsertPrReviewSummaryResult {
  const parsed = parsePrReviewSummary(body);
  if (parsed.status === "invalid") {
    return {
      status: "unchanged",
      body,
      changed: false,
      payload: null,
      warning: `Existing review summary block is invalid (${parsed.error}); leaving PR body unchanged.`,
    };
  }

  if (parsed.status === "absent") {
    if (!incoming || (incoming.runs === 0 && incoming.carried === 0)) {
      return { status: "unchanged", body, changed: false, payload: null };
    }
    const newline = body.includes("\r\n") ? "\r\n" : "\n";
    const block = formatPrReviewSummaryBlock(incoming, newline);
    const separator = body.endsWith(`${newline}${newline}`)
      ? ""
      : body.endsWith(newline)
        ? newline
        : `${newline}${newline}`;
    const updated =
      body.length === 0
        ? `${block}${newline}`
        : `${body}${separator}${block}${newline}`;
    if (updated.length > MAX_PR_BODY_CHARS) {
      return {
        status: "unchanged",
        body,
        changed: false,
        payload: null,
        warning: `Appending review summary block would exceed GitHub's ${MAX_PR_BODY_CHARS}-character PR body limit; leaving PR body unchanged.`,
      };
    }
    return { status: "updated", body: updated, changed: true, payload: incoming };
  }

  const merged = incoming
    ? mergePrReviewSummaries(parsed.payload, incoming)
    : parsed.payload;
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  const replacement = formatPrReviewSummaryBlock(merged, newline);
  const currentSlice = body.slice(parsed.blockStart, parsed.blockEnd);
  if (currentSlice === replacement) {
    return { status: "unchanged", body, changed: false, payload: merged };
  }
  const updated = `${body.slice(0, parsed.blockStart)}${replacement}${body.slice(parsed.blockEnd)}`;
  if (updated.length > MAX_PR_BODY_CHARS) {
    return {
      status: "unchanged",
      body,
      changed: false,
      payload: parsed.payload,
      warning: `Updating review summary block would exceed GitHub's ${MAX_PR_BODY_CHARS}-character PR body limit; leaving PR body unchanged.`,
    };
  }
  return { status: "updated", body: updated, changed: true, payload: merged };
}

function toSummaryRun(record: ReviewRecord): PrReviewSummaryRun {
  return {
    id: record.id,
    reviewer: record.reviewer,
    model: record.actualModel,
    effort: record.effort,
    headCommit: record.headCommit.toLowerCase(),
    status: record.status,
    verdict: record.verdict,
    reason: record.reason,
    durationMs: record.durationMs,
    startedAt: record.startedAt,
  };
}

/** Collect commits on `headOid` not reachable from `baseOid` plus the merge base. */
export function resolveBranchCommits(
  rootDir: string,
  baseRefOrOid: string,
  headOid: string,
): { commits: Set<string>; mergeBase: string | null } {
  const commits = new Set<string>([headOid.toLowerCase()]);
  if (!baseRefOrOid) return { commits, mergeBase: null };

  const mergeBaseResult = isolatedGit(rootDir, ["merge-base", baseRefOrOid, headOid]);
  const mergeBase =
    mergeBaseResult.status === 0 && OID_PATTERN.test(mergeBaseResult.stdout.trim())
      ? mergeBaseResult.stdout.trim().toLowerCase()
      : null;

  const range = mergeBase ? `${mergeBase}..${headOid}` : `${baseRefOrOid}..${headOid}`;
  const revList = isolatedGit(rootDir, ["rev-list", range]);
  if (revList.status === 0) {
    for (const line of revList.stdout.split("\n")) {
      const trimmed = line.trim().toLowerCase();
      if (OID_PATTERN.test(trimmed)) commits.add(trimmed);
    }
  }
  return { commits, mergeBase };
}

/** Match local ledger reviews and carries belonging to a specific repository branch/PR. */
export function collectBranchReviewSummary(options: {
  readonly repo: string;
  readonly branch: string;
  readonly commits: ReadonlySet<string>;
  readonly mergeBase?: string | null;
  readonly prNumber?: number | null;
  readonly ledgerDir?: string;
  readonly nowMs?: number;
}): PrReviewSummaryPayload | null {
  const snapshot = readReviewLedger(options.ledgerDir ?? reviewLedgerDir(), options.nowMs);
  const repoLower = options.repo.toLowerCase();
  const mergeBaseLower = options.mergeBase?.toLowerCase() ?? null;

  const matchedReviews = snapshot.reviews.filter((record) => {
    if (record.repo !== null && record.repo.toLowerCase() !== repoLower) return false;
    if (options.prNumber && record.prNumber === options.prNumber) return true;
    // On stacked branches, avoid attributing commits originally reviewed on a different branch.
    if (record.branch !== null && record.branch !== options.branch) return false;
    if (options.commits.has(record.headCommit.toLowerCase())) return true;
    if (
      mergeBaseLower &&
      record.branch === options.branch &&
      record.baseCommit.toLowerCase() === mergeBaseLower
    ) {
      return true;
    }
    return false;
  });

  const matchedCarried: ReviewCarriedEvent[] = snapshot.carried.filter((entry) => {
    if (entry.repo !== null && entry.repo.toLowerCase() !== repoLower) return false;
    if (entry.branch !== null && entry.branch !== options.branch) return false;
    return (
      options.commits.has(entry.head.toLowerCase()) ||
      options.commits.has(entry.reviewedHead.toLowerCase())
    );
  });

  if (matchedReviews.length === 0 && matchedCarried.length === 0) return null;
  return buildPrReviewSummaryPayload(
    matchedReviews.map(toSummaryRun),
    matchedCarried.map((entry) => entry.head),
  );
}
