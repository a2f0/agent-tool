import type { ReviewerName } from "../userConfig";
import type { ReviewCarriedEvent } from "./ledger";
import type { ReviewRecord } from "./readLedger";
import type { ReviewEffort } from "./reviewEffort";
import type { ReviewVerdict } from "./reviewOutput";

export interface ReviewFilters {
  readonly repo?: string;
  readonly branch?: string;
  readonly head?: string;
  readonly since?: string;
}

export interface ReviewGroupStats {
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly runs: number;
  readonly liveRuns: number;
  readonly backfillRuns: number;
  readonly reviewed: number;
  readonly failed: number;
  readonly abandoned: number;
  readonly inProgress: number;
  readonly blocking: number;
  readonly blockingRate: number | null;
  readonly durationCount: number;
  readonly p50DurationMs: number | null;
  readonly p90DurationMs: number | null;
  readonly maxDurationMs: number | null;
  readonly totalCostUsd: number | null;
  readonly failuresByReason: Record<string, number>;
}

export interface BranchRoundStats {
  readonly repo: string | null;
  readonly branch: string;
  readonly rounds: number;
  readonly runs: number;
  readonly reviewedRuns: number;
  readonly failedRuns: number;
  readonly abandonedRuns: number;
  readonly carriedCount: number;
  readonly finalHead: string | null;
  readonly finalVerdict: ReviewVerdict | null;
  readonly totalDurationMs: number;
}

export interface ReviewStatsReport {
  readonly includeBackfillDurations: boolean;
  readonly totals: {
    readonly runs: number;
    readonly liveRuns: number;
    readonly backfillRuns: number;
    readonly reviewed: number;
    readonly failed: number;
    readonly abandoned: number;
    readonly inProgress: number;
    readonly blocking: number;
    readonly blockingRate: number | null;
    readonly carried: number;
    readonly totalCostUsd: number | null;
  };
  readonly groups: readonly ReviewGroupStats[];
  readonly failuresByReason: Record<string, number>;
  readonly rounds: {
    readonly branches: number;
    readonly totalRounds: number;
    readonly totalRuns: number;
    readonly avgRoundsPerBranch: number | null;
    readonly maxRoundsPerBranch: number | null;
    readonly avgRunsPerBranch: number | null;
    readonly byBranch: readonly BranchRoundStats[];
  };
}

const VERDICT_SEVERITY: Record<ReviewVerdict, number> = {
  BLOCKER: 4,
  MAJOR: 3,
  MINOR: 2,
  SUGGESTION: 1,
  CLEAN: 0,
};

/** Return the highest-severity verdict among `verdicts`, or `null` when empty. */
export function mostSevereVerdict(verdicts: readonly ReviewVerdict[]): ReviewVerdict | null {
  let worst: ReviewVerdict | null = null;
  for (const verdict of verdicts) {
    if (worst === null || VERDICT_SEVERITY[verdict] > VERDICT_SEVERITY[worst]) {
      worst = verdict;
    }
  }
  return worst;
}

/** Format a millisecond duration compactly without minute-rollover artifacts (`1m60s`). */
export function formatReviewDuration(ms: number | null): string {
  if (ms === null) return "n/a";
  if (ms < 1000) return `${ms}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const rem = totalSeconds % 60;
  return `${minutes}m${String(rem).padStart(2, "0")}s`;
}

export function isBlockingVerdict(verdict: ReviewVerdict | null): boolean {
  return verdict === "BLOCKER" || verdict === "MAJOR";
}

export function filterReviews(
  reviews: readonly ReviewRecord[],
  filters: ReviewFilters,
): ReviewRecord[] {
  const sinceMs = filters.since ? Date.parse(filters.since) : undefined;
  const repo = filters.repo?.toLowerCase();
  const head = filters.head?.toLowerCase();
  return reviews.filter((review) => {
    if (repo && review.repo?.toLowerCase() !== repo) return false;
    if (filters.branch && review.branch !== filters.branch) return false;
    if (head && review.headCommit.toLowerCase() !== head) return false;
    if (sinceMs !== undefined && Date.parse(review.startedAt) < sinceMs) return false;
    return true;
  });
}

export function filterCarried(
  carried: readonly ReviewCarriedEvent[],
  filters: ReviewFilters,
): ReviewCarriedEvent[] {
  const sinceMs = filters.since ? Date.parse(filters.since) : undefined;
  const repo = filters.repo?.toLowerCase();
  const head = filters.head?.toLowerCase();
  return carried.filter((entry) => {
    if (repo && entry.repo?.toLowerCase() !== repo) return false;
    if (filters.branch && entry.branch !== filters.branch) return false;
    if (
      head &&
      entry.head.toLowerCase() !== head &&
      entry.reviewedHead.toLowerCase() !== head
    ) {
      return false;
    }
    if (sinceMs !== undefined && Date.parse(entry.at) < sinceMs) return false;
    return true;
  });
}

/** Nearest-rank percentile over a sorted non-empty ascending numeric array. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

function roundNumber(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sortCounts(counts: Map<string, number>): Record<string, number> {
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

/**
 * Derive deterministic 1-based round numbers per distinct reviewed `headCommit`:
 * ordered by earliest `startedAt` among `reviewed` outcomes for that commit,
 * tie-broken by `id`. Failed runs, second reviewers on the same head, and
 * `carried` heads do not add rounds.
 */
export function orderedReviewedHeads(
  reviews: readonly {
    readonly status: ReviewRecord["status"];
    readonly headCommit: string;
    readonly startedAt: string;
    readonly id: string;
  }[],
): string[] {
  const firstByHead = new Map<string, { ms: number; at: string; id: string }>();
  for (const review of reviews) {
    if (review.status !== "reviewed") continue;
    const ms = Date.parse(review.startedAt);
    const prev = firstByHead.get(review.headCommit);
    if (
      prev === undefined ||
      ms < prev.ms ||
      (ms === prev.ms && review.startedAt < prev.at) ||
      (ms === prev.ms && review.startedAt === prev.at && review.id < prev.id)
    ) {
      firstByHead.set(review.headCommit, { ms, at: review.startedAt, id: review.id });
    }
  }
  return [...firstByHead.entries()]
    .sort(
      (a, b) =>
        a[1].ms - b[1].ms ||
        a[1].at.localeCompare(b[1].at) ||
        a[1].id.localeCompare(b[1].id),
    )
    .map(([head]) => head);
}

function computeBranchRounds(
  reviews: readonly ReviewRecord[],
  carried: readonly ReviewCarriedEvent[],
  includeBackfillDurations: boolean,
): BranchRoundStats[] {
  const byKey = new Map<
    string,
    { repo: string | null; branch: string; reviews: ReviewRecord[]; carried: number }
  >();
  for (const review of reviews) {
    if (!review.branch) continue;
    const key = `${review.repo?.toLowerCase() ?? ""}\0${review.branch}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { repo: review.repo, branch: review.branch, reviews: [], carried: 0 };
      byKey.set(key, bucket);
    }
    bucket.reviews.push(review);
  }
  for (const entry of carried) {
    if (!entry.branch) continue;
    const key = `${entry.repo?.toLowerCase() ?? ""}\0${entry.branch}`;
    const bucket = byKey.get(key);
    if (bucket) bucket.carried += 1;
  }

  const results: BranchRoundStats[] = [];
  for (const bucket of byKey.values()) {
    const heads = orderedReviewedHeads(bucket.reviews);
    const finalHead = heads.at(-1) ?? null;
    const finalVerdicts = finalHead
      ? bucket.reviews
          .filter(
            (r): r is Extract<ReviewRecord, { status: "reviewed" }> =>
              r.status === "reviewed" && r.headCommit === finalHead,
          )
          .map((r) => r.verdict)
      : [];
    const totalDurationMs = bucket.reviews.reduce(
      (sum, r) =>
        sum +
        (r.durationMs !== null && (r.source === "live" || includeBackfillDurations)
          ? r.durationMs
          : 0),
      0,
    );
    results.push({
      repo: bucket.repo,
      branch: bucket.branch,
      rounds: heads.length,
      runs: bucket.reviews.length,
      reviewedRuns: bucket.reviews.filter((r) => r.status === "reviewed").length,
      failedRuns: bucket.reviews.filter((r) => r.status === "failed").length,
      abandonedRuns: bucket.reviews.filter((r) => r.status === "abandoned").length,
      carriedCount: bucket.carried,
      finalHead,
      finalVerdict: mostSevereVerdict(finalVerdicts),
      totalDurationMs,
    });
  }
  results.sort(
    (a, b) =>
      b.rounds - a.rounds ||
      b.runs - a.runs ||
      (a.repo ?? "").localeCompare(b.repo ?? "") ||
      a.branch.localeCompare(b.branch),
  );
  return results;
}

export function computeReviewStats(
  reviews: readonly ReviewRecord[],
  carried: readonly ReviewCarriedEvent[],
  options: { readonly includeBackfillDurations?: boolean } = {},
): ReviewStatsReport {
  const includeBackfillDurations = options.includeBackfillDurations ?? false;
  const totalFailures = new Map<string, number>();
  let liveRuns = 0;
  let backfillRuns = 0;
  let reviewed = 0;
  let failed = 0;
  let abandoned = 0;
  let inProgress = 0;
  let blocking = 0;
  let totalCost = 0;
  let hasCost = false;

  interface GroupAccumulator {
    reviewer: ReviewerName;
    model: string | null;
    effort: ReviewEffort;
    runs: number;
    liveRuns: number;
    backfillRuns: number;
    reviewed: number;
    failed: number;
    abandoned: number;
    inProgress: number;
    blocking: number;
    durations: number[];
    costUsd: number;
    hasCost: boolean;
    failures: Map<string, number>;
  }

  const groupMap = new Map<string, GroupAccumulator>();

  for (const review of reviews) {
    if (review.source === "live") liveRuns += 1;
    else backfillRuns += 1;
    if (review.status === "reviewed") reviewed += 1;
    else if (review.status === "failed") failed += 1;
    else if (review.status === "abandoned") abandoned += 1;
    else inProgress += 1;
    const isBlocking = review.status === "reviewed" && isBlockingVerdict(review.verdict);
    if (isBlocking) blocking += 1;
    if (review.reason !== null) {
      totalFailures.set(review.reason, (totalFailures.get(review.reason) ?? 0) + 1);
    }
    if (review.status === "reviewed" || review.status === "failed") {
      if (review.costUsd !== undefined) {
        totalCost += review.costUsd;
        hasCost = true;
      }
    }

    const groupKey = `${review.reviewer}\0${review.actualModel ?? ""}\0${review.effort}`;
    let group = groupMap.get(groupKey);
    if (!group) {
      group = {
        reviewer: review.reviewer,
        model: review.actualModel,
        effort: review.effort,
        runs: 0,
        liveRuns: 0,
        backfillRuns: 0,
        reviewed: 0,
        failed: 0,
        abandoned: 0,
        inProgress: 0,
        blocking: 0,
        durations: [],
        costUsd: 0,
        hasCost: false,
        failures: new Map(),
      };
      groupMap.set(groupKey, group);
    }
    group.runs += 1;
    if (review.source === "live") group.liveRuns += 1;
    else group.backfillRuns += 1;
    if (review.status === "reviewed") group.reviewed += 1;
    else if (review.status === "failed") group.failed += 1;
    else if (review.status === "abandoned") group.abandoned += 1;
    else group.inProgress += 1;
    if (isBlocking) group.blocking += 1;
    if (review.reason !== null) {
      group.failures.set(review.reason, (group.failures.get(review.reason) ?? 0) + 1);
    }
    if (
      review.durationMs !== null &&
      (review.source === "live" || includeBackfillDurations)
    ) {
      group.durations.push(review.durationMs);
    }
    if (review.status === "reviewed" || review.status === "failed") {
      if (review.costUsd !== undefined) {
        group.costUsd += review.costUsd;
        group.hasCost = true;
      }
    }
  }

  const groups: ReviewGroupStats[] = [...groupMap.values()]
    .map((group) => {
      const sorted = [...group.durations].sort((a, b) => a - b);
      return {
        reviewer: group.reviewer,
        model: group.model,
        effort: group.effort,
        runs: group.runs,
        liveRuns: group.liveRuns,
        backfillRuns: group.backfillRuns,
        reviewed: group.reviewed,
        failed: group.failed,
        abandoned: group.abandoned,
        inProgress: group.inProgress,
        blocking: group.blocking,
        blockingRate: group.reviewed > 0 ? roundNumber(group.blocking / group.reviewed) : null,
        durationCount: sorted.length,
        p50DurationMs: percentile(sorted, 50),
        p90DurationMs: percentile(sorted, 90),
        maxDurationMs: sorted.length > 0 ? sorted[sorted.length - 1]! : null,
        totalCostUsd: group.hasCost ? roundNumber(group.costUsd, 6) : null,
        failuresByReason: sortCounts(group.failures),
      };
    })
    .sort(
      (a, b) =>
        b.runs - a.runs ||
        a.reviewer.localeCompare(b.reviewer) ||
        (a.model ?? "").localeCompare(b.model ?? "") ||
        a.effort.localeCompare(b.effort),
    );

  const byBranch = computeBranchRounds(reviews, carried, includeBackfillDurations);
  const totalRounds = byBranch.reduce((sum, item) => sum + item.rounds, 0);
  const totalBranchRuns = byBranch.reduce((sum, item) => sum + item.runs, 0);
  const maxRoundsPerBranch =
    byBranch.length > 0 ? byBranch.reduce((max, item) => Math.max(max, item.rounds), 0) : null;

  return {
    includeBackfillDurations,
    totals: {
      runs: reviews.length,
      liveRuns,
      backfillRuns,
      reviewed,
      failed,
      abandoned,
      inProgress,
      blocking,
      blockingRate: reviewed > 0 ? roundNumber(blocking / reviewed) : null,
      carried: carried.length,
      totalCostUsd: hasCost ? roundNumber(totalCost, 6) : null,
    },
    groups,
    failuresByReason: sortCounts(totalFailures),
    rounds: {
      branches: byBranch.length,
      totalRounds,
      totalRuns: totalBranchRuns,
      avgRoundsPerBranch: byBranch.length > 0 ? roundNumber(totalRounds / byBranch.length, 2) : null,
      maxRoundsPerBranch,
      avgRunsPerBranch:
        byBranch.length > 0 ? roundNumber(totalBranchRuns / byBranch.length, 2) : null,
      byBranch,
    },
  };
}
