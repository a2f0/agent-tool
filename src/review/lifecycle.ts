import type { ReviewFailureReason } from "./failureReason";
import type { ReviewVerdict } from "./reviewOutput";
import type {
  ReviewAttemptRecord,
  ReviewOutcome,
  ReviewUsage,
} from "./runReview";

/**
 * Closed lifecycle state of one review execution. Events that do not apply to
 * the current phase return the same state unchanged, and terminal states
 * (`reviewed`, `failed`) never transition further.
 */
export type ReviewLifecycleState =
  | {
      readonly status: "idle";
      readonly id: string;
      readonly attempts: readonly ReviewAttemptRecord[];
      readonly actualModel: string | null;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    }
  | {
      readonly status: "running";
      readonly id: string;
      readonly startedAt: string;
      readonly attempts: readonly ReviewAttemptRecord[];
      readonly actualModel: string | null;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    }
  | {
      readonly status: "reviewed";
      readonly id: string;
      readonly startedAt: string;
      readonly finishedAt: string;
      readonly durationMs: number;
      readonly attempts: readonly ReviewAttemptRecord[];
      readonly actualModel: string | null;
      readonly verdict: ReviewVerdict;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    }
  | {
      readonly status: "failed";
      readonly id: string;
      readonly startedAt: string;
      readonly finishedAt: string;
      readonly durationMs: number;
      readonly attempts: readonly ReviewAttemptRecord[];
      readonly actualModel: string | null;
      readonly reason: ReviewFailureReason;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    };

export type ReviewLifecycleEvent =
  | { readonly type: "start"; readonly at: string }
  | {
      readonly type: "attemptFinished";
      readonly attempt: ReviewAttemptRecord;
      readonly actualModel?: string | null;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    }
  | {
      readonly type: "complete";
      readonly at: string;
      readonly durationMs: number;
      readonly outcome: ReviewOutcome;
      readonly actualModel?: string | null;
      readonly usage?: ReviewUsage;
      readonly costUsd?: number;
    }
  | {
      readonly type: "headMoved";
      readonly at: string;
      readonly durationMs: number;
    }
  | {
      readonly type: "interrupt";
      readonly at: string;
      readonly durationMs: number;
    }
  | {
      readonly type: "internalError";
      readonly at: string;
      readonly durationMs: number;
    };

export function createReviewLifecycle(id: string): ReviewLifecycleState {
  return { status: "idle", id, attempts: [], actualModel: null };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled review lifecycle event: ${JSON.stringify(value)}`);
}

function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

function mergeUsage(
  current: ReviewUsage | undefined,
  next: ReviewUsage | undefined,
): ReviewUsage | undefined {
  if (current === undefined) return next;
  if (next === undefined) return current;
  const inputTokens = sumOptional(current.inputTokens, next.inputTokens);
  const outputTokens = sumOptional(current.outputTokens, next.outputTokens);
  const cacheReadTokens = sumOptional(current.cacheReadTokens, next.cacheReadTokens);
  const cacheCreationTokens = sumOptional(current.cacheCreationTokens, next.cacheCreationTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  };
}

function optionalUsageFields(
  usage: ReviewUsage | undefined,
  costUsd: number | undefined,
): { readonly usage?: ReviewUsage; readonly costUsd?: number } {
  return {
    ...(usage !== undefined ? { usage } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/**
 * Pure transition function for a review run. `start` moves `idle` -> `running`,
 * `attemptFinished` appends attempts while `running`, and `complete`,
 * `headMoved`, `interrupt`, or `internalError` seal the run into a terminal
 * `reviewed` or `failed` state while preserving recorded attempts.
 */
export function reviewLifecycleTransition(
  state: ReviewLifecycleState,
  event: ReviewLifecycleEvent,
): ReviewLifecycleState {
  switch (event.type) {
    case "start":
      if (state.status !== "idle") return state;
      return {
        status: "running",
        id: state.id,
        startedAt: event.at,
        attempts: state.attempts,
        actualModel: state.actualModel,
        ...optionalUsageFields(state.usage, state.costUsd),
      };
    case "attemptFinished": {
      if (state.status !== "running") return state;
      const actualModel = event.actualModel ?? state.actualModel;
      const usage = mergeUsage(state.usage, event.usage);
      const costUsd = sumOptional(state.costUsd, event.costUsd);
      return {
        status: "running",
        id: state.id,
        startedAt: state.startedAt,
        attempts: [...state.attempts, event.attempt],
        actualModel,
        ...optionalUsageFields(usage, costUsd),
      };
    }
    case "complete": {
      if (state.status !== "running") return state;
      const actualModel = event.actualModel ?? state.actualModel;
      const usage = mergeUsage(state.usage, event.usage);
      const costUsd = sumOptional(state.costUsd, event.costUsd);
      const durationMs = Math.max(0, Math.round(event.durationMs));
      if (event.outcome.status === "reviewed") {
        return {
          status: "reviewed",
          id: state.id,
          startedAt: state.startedAt,
          finishedAt: event.at,
          durationMs,
          attempts: state.attempts,
          actualModel,
          verdict: event.outcome.verdict,
          ...optionalUsageFields(usage, costUsd),
        };
      }
      return {
        status: "failed",
        id: state.id,
        startedAt: state.startedAt,
        finishedAt: event.at,
        durationMs,
        attempts: state.attempts,
        actualModel,
        reason: event.outcome.reason,
        ...optionalUsageFields(usage, costUsd),
      };
    }
    case "headMoved":
      if (state.status !== "running") return state;
      return {
        status: "failed",
        id: state.id,
        startedAt: state.startedAt,
        finishedAt: event.at,
        durationMs: Math.max(0, Math.round(event.durationMs)),
        attempts: state.attempts,
        actualModel: state.actualModel,
        reason: "head-moved",
        ...optionalUsageFields(state.usage, state.costUsd),
      };
    case "interrupt":
      if (state.status !== "running") return state;
      return {
        status: "failed",
        id: state.id,
        startedAt: state.startedAt,
        finishedAt: event.at,
        durationMs: Math.max(0, Math.round(event.durationMs)),
        attempts: state.attempts,
        actualModel: state.actualModel,
        reason: "interrupted",
        ...optionalUsageFields(state.usage, state.costUsd),
      };
    case "internalError":
      if (state.status !== "running") return state;
      return {
        status: "failed",
        id: state.id,
        startedAt: state.startedAt,
        finishedAt: event.at,
        durationMs: Math.max(0, Math.round(event.durationMs)),
        attempts: state.attempts,
        actualModel: state.actualModel,
        reason: "internal",
        ...optionalUsageFields(state.usage, state.costUsd),
      };
    default:
      return assertNever(event);
  }
}

/** Closed `ReviewOutcome` for a terminal lifecycle state, or null while non-terminal. */
export function lifecycleOutcome(state: ReviewLifecycleState): ReviewOutcome | null {
  if (state.status === "reviewed") {
    return { status: "reviewed", verdict: state.verdict };
  }
  if (state.status === "failed") {
    return { status: "failed", reason: state.reason };
  }
  return null;
}
