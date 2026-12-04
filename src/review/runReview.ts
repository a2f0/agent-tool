import { writeSync } from "node:fs";

import type { ReviewEffort } from "./reviewEffort";
import {
  extractReviewVerdict,
  reviewOutputProblem,
  type ReviewVerdict,
} from "./reviewOutput";

/** The environment a spawned reviewer runs with; it replaces, not extends. */
export type ReviewerEnv = Record<string, string | undefined>;

/** Closed outcome reported by a review run: either a parsed verdict or a failure status. */
export type ReviewOutcome =
  | { readonly status: "reviewed"; readonly verdict: ReviewVerdict }
  | { readonly status: "failed"; readonly exitCode: number };

/** Per-invocation overrides and outcome hook shared across review adapters. */
export interface ReviewSpawnOptions {
  readonly model?: string | null;
  readonly onOutcome?: (outcome: ReviewOutcome) => void;
}

/** Structured metadata receipt emitted on stderr after a review finishes. */
export interface ReviewReceipt {
  readonly event: "review-receipt";
  readonly reviewer: string;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly verdict: ReviewVerdict | null;
}

/** Emit one compact JSON review receipt line on stderr while keeping stdout clean. */
export function writeReviewReceipt(receipt: ReviewReceipt): void {
  writeSync(2, `${JSON.stringify(receipt)}\n`);
}

/** One reviewer-CLI run: its exit code and the review text it produced. */
interface ReviewAttempt {
  readonly exitCode: number;
  readonly review: string;
}

/**
 * Attempts per review. Two, not more: the degenerate-output failure this
 * guards — a reviewer exiting 0 having produced no verdict-signed review — is
 * stochastic and rare, so one retry converts most flakes into reviews, while
 * more would stack multi-minute runs behind a reviewer that is genuinely
 * broken.
 */
export const MAX_REVIEW_ATTEMPTS = 2;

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
): Promise<number> {
  let last: ReviewAttempt = { exitCode: 1, review: "" };
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt += 1) {
    last = await runAttempt();
    if (last.exitCode !== 0) {
      writeSync(1, last.review);
      onOutcome?.({ status: "failed", exitCode: last.exitCode });
      return last.exitCode;
    }
    const verdict = extractReviewVerdict(last.review);
    if (verdict !== null) {
      writeSync(1, last.review);
      onOutcome?.({ status: "reviewed", verdict });
      return 0;
    }
    const problem =
      reviewOutputProblem(last.review) ??
      "the reviewer did not emit a valid verdict";
    process.stderr.write(
      `${command} exited 0 but produced no usable review (attempt ${attempt}/${MAX_REVIEW_ATTEMPTS}): ${problem}\n`,
    );
  }
  writeSync(1, last.review);
  onOutcome?.({ status: "failed", exitCode: 1 });
  return 1;
}
