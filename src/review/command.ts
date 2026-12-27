import { writeSync } from "node:fs";
import { plainText } from "../commands/output";
import { assert, flag, oid, option, output } from "../workflows/core";
import { parseRepoSlug } from "./ledger";
import {
  hasLedgerEventsBeforeDate,
  readReviewLedger,
  type ReviewRecord,
  type SkippedLedgerFile,
} from "./readLedger";
import {
  computeReviewStats,
  filterCarried,
  filterReviews,
  formatReviewDuration,
  type ReviewFilters,
  type ReviewStatsReport,
} from "./stats";
import { syncReviews, type SyncReviewsResult } from "./sync";

const REVIEWS_HELP = `Usage: agent-tool reviews <list|stats|sync> [options]

  reviews list [--repo owner/name] [--branch name] [--head oid] [--since ISO-date] [--json]
  reviews stats [--repo owner/name] [--since ISO-date] [--include-backfill] [--json]
  reviews sync [--full] [--dry-run] [--timeout ms] [--json]
`;

export const formatDuration = formatReviewDuration;

function formatRate(blocking: number, reviewed: number): string {
  if (reviewed === 0) return "n/a";
  const pct = Math.round((blocking / reviewed) * 1000) / 10;
  return `${blocking}/${reviewed} (${pct}%)`;
}

function safeInline(value: string): string {
  return plainText(value).replace(/\n/g, " ");
}

function formatUtcTimestamp(iso: string): string {
  return `${new Date(Date.parse(iso)).toISOString().slice(0, 19)}Z`;
}

function formatListText(
  dir: string,
  reviews: readonly ReviewRecord[],
  hasRecordedReviews: boolean,
  carriedCount: number,
  skipped: readonly SkippedLedgerFile[],
): string {
  const lines: string[] = [];
  if (reviews.length === 0) {
    lines.push(
      hasRecordedReviews
        ? `No matching reviews in ${safeInline(dir)}.`
        : `No reviews recorded in ${safeInline(dir)}.`,
    );
  } else {
    for (const r of reviews) {
      const outcome =
        r.status === "reviewed"
          ? `VERDICT:${r.verdict}`
          : r.status === "failed"
            ? `FAILED:${r.reason}`
            : r.status.toUpperCase();
      const model = safeInline(r.actualModel ?? r.requestedModel ?? "-");
      const target = [r.repo ?? "(local)", safeInline(r.branch ?? "(detached)")].join(" ");
      const head = r.headCommit.slice(0, 7);
      const tag = r.source === "backfill" ? " [backfill]" : "";
      lines.push(
        `${formatUtcTimestamp(r.startedAt)}  ${r.reviewer}/${r.effort} (${model})  ${outcome}  ${formatDuration(r.durationMs)}  ${target}@${head}${tag}`,
      );
    }
  }
  if (carriedCount > 0) lines.push(`Carried reviews: ${carriedCount}`);
  if (skipped.length > 0) {
    lines.push(`Skipped malformed files (${skipped.length}):`);
    for (const item of skipped) {
      lines.push(`  ${safeInline(item.file)}: ${safeInline(item.reason)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatStatsText(
  dir: string,
  stats: ReviewStatsReport,
  skipped: readonly SkippedLedgerFile[],
): string {
  const t = stats.totals;
  const lines: string[] = [
    `Review ledger: ${safeInline(dir)}`,
    `Totals: ${t.runs} runs (${t.liveRuns} live, ${t.backfillRuns} backfill), ${t.reviewed} reviewed, ${t.failed} failed, ${t.abandoned} abandoned, ${t.inProgress} in-progress, ${t.carried} carried`,
    `Blocking: ${formatRate(t.blocking, t.reviewed)}${t.totalCostUsd !== null ? `  Cost: $${t.totalCostUsd.toFixed(4)}` : ""}`,
  ];
  if (stats.groups.length > 0) {
    lines.push("", "By reviewer / model / effort:");
    for (const g of stats.groups) {
      const model = safeInline(g.model ?? "unknown");
      const dur =
        g.durationCount > 0
          ? `p50=${formatDuration(g.p50DurationMs)} p90=${formatDuration(g.p90DurationMs)} max=${formatDuration(g.maxDurationMs)} (n=${g.durationCount})`
          : "duration=n/a";
      const cost = g.totalCostUsd !== null ? ` $${g.totalCostUsd.toFixed(4)}` : "";
      lines.push(
        `  ${g.reviewer} / ${model} / ${g.effort}: ${g.runs} runs, ${g.reviewed} reviewed, ${g.failed} failed, ${g.abandoned} abandoned, blocking ${formatRate(g.blocking, g.reviewed)}, ${dur}${cost}`,
      );
    }
  }
  const failureEntries = Object.entries(stats.failuresByReason);
  if (failureEntries.length > 0) {
    lines.push(
      "",
      `Failures by reason: ${failureEntries.map(([reason, count]) => `${reason}=${count}`).join(", ")}`,
    );
  }
  if (stats.rounds.branches > 0) {
    lines.push(
      "",
      `Rounds per branch (${stats.rounds.branches} branches): avg=${stats.rounds.avgRoundsPerBranch} rounds (${stats.rounds.avgRunsPerBranch} runs), max=${stats.rounds.maxRoundsPerBranch} rounds`,
    );
  }
  if (skipped.length > 0) {
    lines.push("", `Skipped malformed files (${skipped.length}):`);
    for (const item of skipped) {
      lines.push(`  ${safeInline(item.file)}: ${safeInline(item.reason)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function parseSince(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  assert(Number.isFinite(Date.parse(raw)), `Invalid --since timestamp '${raw}'.`);
  return raw;
}

function sinceDateFromTimestamp(since: string | undefined): string | undefined {
  if (since === undefined) return undefined;
  // Allow one calendar day of margin so events filed under a local negative-offset
  // date directory (e.g. `2026-12-17T23:30:00-05:00` == `2026-12-18T04:30:00Z`)
  // and cross-midnight started/finished pairs are never dropped; filterReviews and
  // filterCarried still enforce the exact --since timestamp.
  const dt = new Date(Date.parse(since) - 86_400_000);
  if (Number.isNaN(dt.getTime())) return undefined;
  const date = dt.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

function parseRepoFilter(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const slug = parseRepoSlug(raw);
  assert(slug !== null, `Invalid --repo '${raw}'; expected owner/name.`);
  return slug!;
}

function formatSyncText(result: SyncReviewsResult): string {
  if (result.status === "disabled") {
    return `Review sync disabled (${safeInline(result.reason)}).\n`;
  }
  const mode = [result.dryRun ? "dry-run" : null, result.full ? "full" : null]
    .filter(Boolean)
    .join(", ");
  const suffix = mode ? ` (${mode})` : "";
  const lines: string[] = [
    `Review sync${suffix}: ${result.bucket}${result.prefix ? `/${result.prefix}` : ""}`,
    `Local events: ${result.totalLocal} total, ${result.alreadySynced} already synced, ${result.pending} pending`,
  ];
  if (result.status === "synced") {
    const existing = result.alreadyRemote > 0 ? ` (${result.alreadyRemote} already on remote)` : "";
    lines.push(`Result: ${result.uploaded} uploaded, 0 failed${existing}`);
  } else if (result.status === "partial") {
    const existing = result.alreadyRemote > 0 ? `, ${result.alreadyRemote} already on remote` : "";
    const note =
      result.stopReason === "auth"
        ? " (auth failed)"
        : result.stopReason === "timeout"
          ? " (timed out)"
          : result.stopReason === "failures"
            ? " (stopped after repeated failures)"
            : "";
    lines.push(`Result: ${result.uploaded} uploaded, ${result.failed} failed${existing}${note}`);
  }
  if (result.skipped.length > 0) {
    lines.push(`Skipped local files (${result.skipped.length}):`);
    for (const item of result.skipped) {
      lines.push(`  ${safeInline(item.file)}: ${safeInline(item.reason)}`);
    }
  }
  if (result.status === "partial" && result.errors.length > 0) {
    lines.push(`Upload errors (${result.errors.length}):`);
    for (const err of result.errors) lines.push(`  ${safeInline(err)}`);
  }
  return `${lines.join("\n")}\n`;
}

const MAX_SYNC_TIMEOUT_MS = 3_600_000;

function parseTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  assert(
    /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= MAX_SYNC_TIMEOUT_MS,
    `Invalid --timeout '${raw}'; expected an integer between 1 and ${MAX_SYNC_TIMEOUT_MS} milliseconds.`,
  );
  return Number(raw);
}

/** Dispatch `agent-tool reviews <list|stats|sync>`. Runs without requiring a Git checkout. */
export function reviewsCommand(args: string[], invokedDir: string = process.cwd()): number | Promise<number> {
  const rest = [...args];
  if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
    assert(rest.length <= 1, "Unexpected arguments after --help.");
    writeSync(1, REVIEWS_HELP);
    return 0;
  }
  const action = rest.shift();
  if (rest[0] === "--help" || rest[0] === "-h") {
    assert(rest.length === 1, "Unexpected arguments after --help.");
    writeSync(1, REVIEWS_HELP);
    return 0;
  }

  if (action === "list") {
    const repo = parseRepoFilter(option(rest, "--repo"));
    const branch = option(rest, "--branch");
    const head = option(rest, "--head");
    const since = parseSince(option(rest, "--since"));
    const json = flag(rest, "--json");
    assert(rest.length === 0, `Unexpected reviews list argument '${rest[0]}'.`);
    if (head) oid(head);
    const filters: ReviewFilters = {
      ...(repo ? { repo } : {}),
      ...(branch ? { branch } : {}),
      ...(head ? { head } : {}),
      ...(since ? { since } : {}),
    };
    const sinceDate = sinceDateFromTimestamp(since);
    const snapshot = readReviewLedger(
      undefined,
      undefined,
      sinceDate !== undefined ? { sinceDate } : undefined,
    );
    const reviews = filterReviews(snapshot.reviews, filters);
    const carried = filterCarried(snapshot.carried, filters);
    if (json) {
      output({ dir: snapshot.dir, reviews, carried, skipped: snapshot.skipped });
    } else {
      const hasRecordedReviews =
        snapshot.reviews.length > 0 ||
        (sinceDate !== undefined && hasLedgerEventsBeforeDate(snapshot.dir, sinceDate));
      writeSync(
        1,
        formatListText(
          snapshot.dir,
          reviews,
          hasRecordedReviews,
          carried.length,
          snapshot.skipped,
        ),
      );
    }
    return 0;
  }

  if (action === "stats") {
    const repo = parseRepoFilter(option(rest, "--repo"));
    const since = parseSince(option(rest, "--since"));
    const includeBackfill = flag(rest, "--include-backfill");
    const json = flag(rest, "--json");
    assert(rest.length === 0, `Unexpected reviews stats argument '${rest[0]}'.`);
    const filters: ReviewFilters = {
      ...(repo ? { repo } : {}),
      ...(since ? { since } : {}),
    };
    const sinceDate = sinceDateFromTimestamp(since);
    const snapshot = readReviewLedger(
      undefined,
      undefined,
      sinceDate !== undefined ? { sinceDate } : undefined,
    );
    const reviews = filterReviews(snapshot.reviews, filters);
    const carried = filterCarried(snapshot.carried, filters);
    const stats = computeReviewStats(reviews, carried, {
      includeBackfillDurations: includeBackfill,
    });
    if (json) {
      output({ dir: snapshot.dir, ...stats, skipped: snapshot.skipped });
    } else {
      writeSync(1, formatStatsText(snapshot.dir, stats, snapshot.skipped));
    }
    return 0;
  }

  if (action === "sync") {
    const full = flag(rest, "--full");
    const dryRun = flag(rest, "--dry-run");
    const json = flag(rest, "--json");
    const timeoutMs = parseTimeoutMs(option(rest, "--timeout"));
    assert(rest.length === 0, `Unexpected reviews sync argument '${rest[0]}'.`);
    return syncReviews({
      full,
      dryRun,
      invokedDir,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }).then((result) => {
      if (json) output(result);
      else writeSync(1, formatSyncText(result));
      return result.status === "partial" ? 1 : 0;
    });
  }

  throw new Error("Usage: agent-tool reviews <list|stats|sync> [options]");
}
