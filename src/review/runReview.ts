import { writeSync } from "node:fs";

import { MAX_BUFFER_BYTES, spawnExitCode } from "../git/prContext";
import type { ReviewerName } from "../userConfig";
import { withReviewDiagnostics } from "./diagnostics";
import { reviewExecutable } from "./executable";
import type { ReviewFailureReason } from "./failureReason";
import type { ReviewEffort } from "./reviewEffort";
import {
  extractReviewVerdict,
  reviewOutputProblem,
  type ReviewVerdict,
} from "./reviewOutput";
import {
  currentReviewInterruptSignal,
  type ReviewerEnv,
  type ReviewerResult,
  spawnReviewer,
} from "./reviewerProcess";

export type { ReviewerEnv };

/** Closed outcome reported by a review run or attempt: either a verdict or a failure reason. */
export type ReviewOutcome =
  | { readonly status: "reviewed"; readonly verdict: ReviewVerdict }
  | { readonly status: "failed"; readonly reason: ReviewFailureReason };

/** Optional token usage reported by a reviewer CLI when available. */
export interface ReviewUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
}

/** Per-attempt duration and closed outcome recorded in `finished` events. */
export interface ReviewAttemptRecord {
  readonly durationMs: number;
  readonly outcome: ReviewOutcome;
}

/** Optional model/usage metadata extracted from a reviewer attempt. */
export interface ReviewAttemptMetadata {
  readonly actualModel: string | null;
  readonly usage?: ReviewUsage;
  readonly costUsd?: number;
}

/** Per-invocation overrides and outcome/attempt hooks shared across review adapters. */
export interface ReviewSpawnOptions {
  readonly model?: string | null;
  readonly onOutcome?: (outcome: ReviewOutcome) => void;
  readonly onAttempt?: (
    attempt: ReviewAttemptRecord,
    metadata: ReviewAttemptMetadata,
  ) => void;
  readonly writeOutput?: (text: string) => void;
}

/** Structured metadata receipt emitted on stderr after a review finishes. */
export interface ReviewReceipt {
  readonly event: "review-receipt";
  readonly reviewer: string;
  readonly model: string | null;
  readonly actualModel: string | null;
  readonly effort: ReviewEffort;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly verdict: ReviewVerdict | null;
  readonly reason: ReviewFailureReason | null;
  readonly durationMs: number;
  readonly attempts: number;
}

/** Emit one compact JSON review receipt line on stderr while keeping stdout clean. */
export function writeReviewReceipt(receipt: ReviewReceipt): void {
  writeSync(2, `${JSON.stringify(receipt)}\n`);
}

/** Report a missing/unusable reviewer executable before any attempt starts. */
export function reportUnavailableReviewer(options?: ReviewSpawnOptions): void {
  options?.onOutcome?.({ status: "failed", reason: "reviewer-unavailable" });
}

/** Resolve a reviewer executable outside the repository, or report `reviewer-unavailable`. */
export function requireReviewerExecutable(
  reviewer: ReviewerName,
  label: string,
  env: ReviewerEnv,
  options?: ReviewSpawnOptions,
): string | undefined {
  const executable = reviewExecutable(reviewer, env);
  if (executable === undefined) {
    process.stderr.write(`${label} executable unavailable outside the repository.\n`);
    reportUnavailableReviewer(options);
  }
  return executable;
}

/** Run one reviewer subprocess under diagnostics capture and map its exit status. */
export async function executeReviewerProcess(
  reviewer: ReviewerName,
  executable: string,
  args: string[],
  options: {
    readonly input: string;
    readonly cwd: string;
    readonly env: ReviewerEnv;
    readonly timeoutMs: number;
  },
): Promise<{
  readonly result: ReviewerResult & { readonly stderrTail: string };
  readonly exitCode: number;
  readonly skippedSpawn: boolean;
}> {
  const result = await withReviewDiagnostics(reviewer, (fd) =>
    spawnReviewer(executable, args, {
      stderr: fd,
      input: options.input,
      maxBuffer: MAX_BUFFER_BYTES,
      timeoutMs: options.timeoutMs,
      cwd: options.cwd,
      env: options.env,
    }),
  );
  const skippedSpawn = (result.error as NodeJS.ErrnoException | undefined)?.code === "EINTR";
  return { result, exitCode: spawnExitCode(reviewer, result), skippedSpawn };
}

/** One reviewer-CLI run: its exit code, review text, and optional failure/model metadata. */
export interface ReviewAttempt {
  readonly exitCode: number;
  readonly review: string;
  readonly failureReason?: ReviewFailureReason;
  readonly actualModel?: string | null;
  readonly usage?: ReviewUsage;
  readonly costUsd?: number;
  /** True when the attempt aborted before spawning a reviewer process (e.g., pre-spawn interrupt). */
  readonly skippedSpawn?: boolean;
}

/**
 * Attempts per review. Two, not more: the degenerate-output failure this
 * guards — a reviewer exiting 0 having produced no verdict-signed review — is
 * stochastic and rare, so one retry converts most flakes into reviews, while
 * more would stack multi-minute runs behind a reviewer that is genuinely
 * broken.
 */
export const MAX_REVIEW_ATTEMPTS = 2;

function attemptMetadata(attempt: ReviewAttempt): ReviewAttemptMetadata {
  return {
    actualModel: attempt.actualModel ?? null,
    ...(attempt.usage ? { usage: attempt.usage } : {}),
    ...(attempt.costUsd !== undefined ? { costUsd: attempt.costUsd } : {}),
  };
}

/**
 * Run a reviewer up to `MAX_REVIEW_ATTEMPTS` times, relay the review it
 * settles on, and map the outcome to an exit code.
 *
 * A nonzero CLI exit is returned as-is with no retry — those failures (auth,
 * credits, missing binary) are deterministic, and retrying stacks minutes on a
 * lost cause. An exit-0 run whose output fails the verdict gate is retried;
 * only the final attempt's output is relayed, so a caller never reads a
 * discarded degenerate attempt as the review.
 *
 * The relay uses writeSync, not process.stdout.write: when stdout is a pipe —
 * which is how every calling agent runs this — the async write queues, and
 * `process.exit` in index.ts drops whatever has not drained. That silently
 * truncated reviews at the 64 KiB pipe buffer, taking the trailing verdict
 * line with them while the in-memory check below still saw a complete review
 * and exited 0.
 */
export async function relayReviewWithRetry(
  command: string,
  runAttempt: () => ReviewAttempt | Promise<ReviewAttempt>,
  onOutcome?: (outcome: ReviewOutcome) => void,
  onAttempt?: ReviewSpawnOptions["onAttempt"],
  writeOutput: (text: string) => void = (text) => writeSync(1, text),
): Promise<number> {
  let last: ReviewAttempt = { exitCode: 1, review: "", failureReason: "reviewer-exit" };
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt += 1) {
    const started = performance.now();
    last = await runAttempt();
    const durationMs = Math.max(0, Math.round(performance.now() - started));
    const meta = attemptMetadata(last);
    if (last.exitCode !== 0) {
      const outcome: ReviewOutcome = {
        status: "failed",
        reason: last.failureReason ?? "reviewer-exit",
      };
      if (!last.skippedSpawn) onAttempt?.({ durationMs, outcome }, meta);
      writeOutput(last.review);
      onOutcome?.(outcome);
      return last.exitCode;
    }
    const verdict = extractReviewVerdict(last.review);
    if (verdict !== null) {
      const outcome: ReviewOutcome = { status: "reviewed", verdict };
      onAttempt?.({ durationMs, outcome }, meta);
      writeOutput(last.review);
      onOutcome?.(outcome);
      return 0;
    }
    const outcome: ReviewOutcome = { status: "failed", reason: "degenerate-output" };
    onAttempt?.({ durationMs, outcome }, meta);
    const problem =
      reviewOutputProblem(last.review) ??
      "the reviewer did not emit a valid verdict";
    process.stderr.write(
      `${command} exited 0 but produced no usable review (attempt ${attempt}/${MAX_REVIEW_ATTEMPTS}): ${problem}\n`,
    );
    if (currentReviewInterruptSignal() !== null) {
      const interrupted: ReviewOutcome = { status: "failed", reason: "interrupted" };
      writeOutput(last.review);
      onOutcome?.(interrupted);
      return 1;
    }
  }
  const exhausted: ReviewOutcome = { status: "failed", reason: "degenerate-output" };
  writeOutput(last.review);
  onOutcome?.(exhausted);
  return 1;
}
