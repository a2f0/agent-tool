import { describe, expect, test } from "bun:test";
import {
  createReviewLifecycle,
  lifecycleOutcome,
  reviewLifecycleTransition,
} from "./lifecycle";

describe("reviewLifecycleTransition", () => {
  test("ignores non-start events while idle and transitions idle -> running -> reviewed", () => {
    const idle = createReviewLifecycle("run-1");
    expect(lifecycleOutcome(idle)).toBeNull();
    expect(
      reviewLifecycleTransition(idle, {
        type: "attemptFinished",
        attempt: { durationMs: 10, outcome: { status: "reviewed", verdict: "CLEAN" } },
      }),
    ).toBe(idle);
    expect(
      reviewLifecycleTransition(idle, {
        type: "interrupt",
        at: "2026-12-18T12:00:00.000Z",
        durationMs: 10,
      }),
    ).toBe(idle);

    const running = reviewLifecycleTransition(idle, {
      type: "start",
      at: "2026-12-18T12:00:00.000Z",
    });
    expect(running.status).toBe("running");

    const afterRetry = reviewLifecycleTransition(running, {
      type: "attemptFinished",
      attempt: { durationMs: 1200, outcome: { status: "failed", reason: "degenerate-output" } },
      usage: { inputTokens: 400, outputTokens: 50 },
      costUsd: 0.01,
    });
    const afterSuccess = reviewLifecycleTransition(afterRetry, {
      type: "attemptFinished",
      attempt: { durationMs: 2400, outcome: { status: "reviewed", verdict: "MINOR" } },
      actualModel: "gemini-4-neon",
      usage: { inputTokens: 1000, outputTokens: 200 },
      costUsd: 0.02,
    });
    const finished = reviewLifecycleTransition(afterSuccess, {
      type: "complete",
      at: "2026-12-18T12:00:04.000Z",
      durationMs: 3600,
      outcome: { status: "reviewed", verdict: "MINOR" },
    });

    expect(finished).toEqual({
      status: "reviewed",
      id: "run-1",
      startedAt: "2026-12-18T12:00:00.000Z",
      finishedAt: "2026-12-18T12:00:04.000Z",
      durationMs: 3600,
      attempts: [
        { durationMs: 1200, outcome: { status: "failed", reason: "degenerate-output" } },
        { durationMs: 2400, outcome: { status: "reviewed", verdict: "MINOR" } },
      ],
      actualModel: "gemini-4-neon",
      verdict: "MINOR",
      usage: { inputTokens: 1400, outputTokens: 250 },
      costUsd: 0.03,
    });
    expect(lifecycleOutcome(finished)).toEqual({ status: "reviewed", verdict: "MINOR" });

    // Terminal states ignore all subsequent events.
    expect(
      reviewLifecycleTransition(finished, {
        type: "interrupt",
        at: "2026-12-18T12:00:05.000Z",
        durationMs: 5000,
      }),
    ).toBe(finished);
  });

  test("preserves prior attempt outcomes on headMoved, interrupt, and internalError", () => {
    const start = reviewLifecycleTransition(createReviewLifecycle("run-2"), {
      type: "start",
      at: "2026-12-18T12:00:00.000Z",
    });
    const withCleanAttempt = reviewLifecycleTransition(start, {
      type: "attemptFinished",
      attempt: { durationMs: 500, outcome: { status: "reviewed", verdict: "CLEAN" } },
      actualModel: "claude-opus-4-7",
    });

    const moved = reviewLifecycleTransition(withCleanAttempt, {
      type: "headMoved",
      at: "2026-12-18T12:00:01.000Z",
      durationMs: 600,
    });
    expect(moved.status).toBe("failed");
    expect(lifecycleOutcome(moved)).toEqual({ status: "failed", reason: "head-moved" });
    expect(moved.attempts).toEqual([
      { durationMs: 500, outcome: { status: "reviewed", verdict: "CLEAN" } },
    ]);
    expect(moved.actualModel).toBe("claude-opus-4-7");

    const interrupted = reviewLifecycleTransition(start, {
      type: "interrupt",
      at: "2026-12-18T12:00:01.000Z",
      durationMs: 100,
    });
    expect(lifecycleOutcome(interrupted)).toEqual({ status: "failed", reason: "interrupted" });

    const internal = reviewLifecycleTransition(start, {
      type: "internalError",
      at: "2026-12-18T12:00:01.000Z",
      durationMs: 100,
    });
    expect(lifecycleOutcome(internal)).toEqual({ status: "failed", reason: "internal" });
  });
});
