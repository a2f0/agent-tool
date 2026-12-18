import { randomUUID } from "node:crypto";
import { type AgentToolConfig, isValidReviewModel, loadConfig } from "./config";
import { type PrContext, resolveReviewContext, run } from "./git/prContext";
import {
  createReviewLedgerWriter,
  detectRequestedBy,
  REVIEW_LEDGER_SCHEMA_VERSION,
  type ReviewEffortSource,
  resolveRepoSlug,
} from "./review/ledger";
import {
  createReviewLifecycle,
  lifecycleOutcome,
  type ReviewLifecycleEvent,
  type ReviewLifecycleState,
  reviewLifecycleTransition,
} from "./review/lifecycle";
import { withPinnedReviewInput } from "./review/pinnedReviewInput";
import { DEFAULT_AGY_EFFORT, resolveReviewEffort, type ReviewEffort } from "./review/reviewEffort";
import {
  AGY_ACCESS_NOTE,
  buildReviewPrompt,
  buildUntrustedDiffEnvelope,
  CLAUDE_ACCESS_NOTE,
  CODEX_ACCESS_NOTE,
  OPENCODE_ACCESS_NOTE,
  type ReviewPromptParams,
} from "./review/reviewPrompt";
import { currentReviewInterruptSignal, handlePendingSignals } from "./review/reviewerProcess";
import {
  MAX_REVIEW_ATTEMPTS,
  type ReviewOutcome,
  type ReviewSpawnOptions,
  writeReviewReceipt,
} from "./review/runReview";
import { type OffloadDiffBuilder, spawnAgyReview } from "./review/solicitAgyReview";
import { spawnClaudeReview } from "./review/solicitClaudeCodeReview";
import { spawnCodexReview } from "./review/solicitCodexReview";
import { spawnOpencodeReview } from "./review/solicitOpencodeReview";
import { assertReviewerEnabled, type ReviewerName } from "./userConfig";

export interface HarnessReviewOptions extends ReviewSpawnOptions {
  readonly offload?: OffloadDiffBuilder;
}

export interface Harness {
  name: ReviewerName;
  executable: string;
  skillDirectory: string;
  defaultEffort: ReviewEffort;
  accessNote: string;
  configuredModel: (reviewConfig: AgentToolConfig["review"]) => string | null;
  review: (prompt: string, effort: ReviewEffort, snapshotRoot: string, options?: HarnessReviewOptions) => Promise<number>;
}

/** Harness-specific discovery and invocation stay behind this small boundary. */
export const HARNESSES: readonly Harness[] = [
  {
    name: "agy",
    executable: "agy",
    skillDirectory: ".agents/skills",
    defaultEffort: DEFAULT_AGY_EFFORT,
    accessNote: AGY_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.agyModel,
    review: (prompt, effort, snapshotRoot, options) => spawnAgyReview(prompt, effort, snapshotRoot, process.env, options?.offload, undefined, options),
  },
  {
    name: "claude",
    executable: "claude",
    skillDirectory: ".claude/skills",
    defaultEffort: "xhigh",
    accessNote: CLAUDE_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.claudeModel,
    review: (prompt, effort, snapshotRoot, options) => spawnClaudeReview(prompt, effort, snapshotRoot, process.env, options),
  },
  {
    name: "codex",
    executable: "codex",
    skillDirectory: ".agents/skills",
    defaultEffort: "high",
    accessNote: CODEX_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.codexModel,
    review: (prompt, effort, snapshotRoot, options) => spawnCodexReview(prompt, effort, snapshotRoot, process.env, options),
  },
  {
    name: "opencode",
    executable: "opencode",
    skillDirectory: ".opencode/skills",
    defaultEffort: "high",
    accessNote: OPENCODE_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.opencodeModel,
    review: (prompt, effort, snapshotRoot, options) => spawnOpencodeReview(prompt, effort, snapshotRoot, process.env, options),
  },
];

export function harnessNamed(name: string): Harness {
  const harness = HARNESSES.find(item => item.name === name);
  if (!harness) throw new Error(`Unknown harness '${name}'; choose agy, claude, codex, or opencode.`);
  return harness;
}

export interface ParsedReviewArgs {
  readonly name: string;
  readonly effort?: string;
  readonly base?: string;
  readonly model?: string;
}

/** Parse CLI arguments following `review`, accepting effort, `--base`, and `--model` in any order. */
export function parseReviewArgs(argv: readonly string[]): ParsedReviewArgs {
  const args = [...argv];
  const name = args.shift();
  if (!name || name.startsWith("-")) {
    throw new Error("Usage: agent-tool review <agy|claude|codex|opencode> [effort] [--base <local-ref>] [--model <id>]");
  }
  let effort: string | undefined;
  let base: string | undefined;
  let model: string | undefined;
  while (args.length) {
    const value = args.shift()!;
    if (value === "--base") {
      if (base !== undefined || !args[0] || args[0].startsWith("-")) {
        throw new Error("--base requires one local ref.");
      }
      base = args.shift();
    } else if (value === "--model") {
      if (model !== undefined || !args[0] || args[0].startsWith("-")) {
        throw new Error("--model requires one model id.");
      }
      model = args.shift();
    } else {
      if (effort !== undefined || value.startsWith("-")) {
        throw new Error(`Unexpected review argument '${value}'.`);
      }
      effort = value;
    }
  }
  return { name, effort, base, model };
}

function finalizeReviewRun(params: {
  readonly ledger: ReturnType<typeof createReviewLedgerWriter>;
  readonly machineId: string | null;
  readonly id: string;
  readonly state: ReviewLifecycleState;
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly baseCommit: string;
  readonly headCommit: string;
}): void {
  const { ledger, machineId, id, state, reviewer, model, effort, baseCommit, headCommit } = params;
  const finalOutcome = lifecycleOutcome(state);
  if (finalOutcome === null || (state.status !== "reviewed" && state.status !== "failed")) {
    return;
  }
  if (machineId !== null) {
    ledger.write({
      schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
      id,
      event: "finished",
      at: state.finishedAt,
      source: "live",
      durationMs: state.durationMs,
      attempts: state.attempts,
      actualModel: state.actualModel,
      outcome: finalOutcome,
      ...(state.usage !== undefined ? { usage: state.usage } : {}),
      ...(state.costUsd !== undefined ? { costUsd: state.costUsd } : {}),
    });
  }
  writeReviewReceipt({
    event: "review-receipt",
    reviewer,
    model,
    actualModel: state.actualModel,
    effort,
    baseCommit,
    headCommit,
    verdict: finalOutcome.status === "reviewed" ? finalOutcome.verdict : null,
    reason: finalOutcome.status === "failed" ? finalOutcome.reason : null,
    durationMs: state.durationMs,
    attempts: state.attempts.length,
  });
}

/** An explicit local base enables review without GitHub or network access. */
export async function review(
  rootDir: string,
  name: string,
  effortArg?: string,
  base?: string,
  modelOverride?: string,
): Promise<number> {
  const harness = harnessNamed(name);
  assertReviewerEnabled(harness.name);
  const effortSource: ReviewEffortSource =
    effortArg !== undefined && effortArg.trim().length > 0 ? "cli" : "default";
  const effort = resolveReviewEffort(effortArg, harness.defaultEffort);
  if (modelOverride !== undefined && !isValidReviewModel(harness.name, modelOverride)) {
    const detail =
      harness.name === "opencode"
        ? "expected provider/model with no spaces, leading '-', or '#'"
        : "must be a non-empty token without whitespace or leading '-'";
    throw new Error(`Invalid --model '${modelOverride}' for ${harness.name} (${detail}).`);
  }
  const reviewConfig = loadConfig(rootDir).review;
  const effectiveModel = modelOverride ?? harness.configuredModel(reviewConfig);
  const context: PrContext = base === undefined ? resolveReviewContext() : {
    branch: run("git", ["-C", rootDir, "rev-parse", "--abbrev-ref", "HEAD"]),
    repo: rootDir,
    prNumber: "",
    title: "",
    baseRef: run("git", ["-C", rootDir, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]),
  };
  const repoSlug = resolveRepoSlug(rootDir, base === undefined ? context.repo : null);
  const branch = context.branch && context.branch !== "HEAD" ? context.branch : null;
  const parsedPr = context.prNumber ? Number.parseInt(context.prNumber, 10) : Number.NaN;
  const prNumber = Number.isSafeInteger(parsedPr) && parsedPr > 0 ? parsedPr : null;
  const ledger = createReviewLedgerWriter();

  return await withPinnedReviewInput(rootDir, context, async input => {
    const promptParams: ReviewPromptParams = {
      context,
      diff: input.diff,
      reviewInstructions: input.reviewInstructions,
      accessNote: harness.accessNote,
      repositoryRoot: input.snapshotRoot,
      generatedFiles: input.generatedFiles,
    };
    const offload: OffloadDiffBuilder = diffFile => {
      const diffContents = buildUntrustedDiffEnvelope(input.diff);
      return {
        prompt: buildReviewPrompt({
          ...promptParams,
          offloadedDiff: { path: diffFile, bytes: Buffer.byteLength(diffContents, "utf8") },
        }),
        diffContents,
      };
    };

    const id = randomUUID();
    const startedAt = new Date().toISOString();
    const startedMono = performance.now();
    let state = reviewLifecycleTransition(createReviewLifecycle(id), {
      type: "start",
      at: startedAt,
    });
    const machineId = ledger.machineId();
    if (machineId !== null) {
      ledger.write({
        schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
        id,
        event: "started",
        at: startedAt,
        source: "live",
        repo: repoSlug,
        branch,
        prNumber,
        reviewer: harness.name,
        requestedModel: effectiveModel,
        effort,
        effortSource,
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
        diffBytes: Buffer.byteLength(input.diff, "utf8"),
        changedFiles: input.changedFiles,
        timeoutMs: reviewConfig.timeoutMs,
        maxAttempts: MAX_REVIEW_ATTEMPTS,
        requestedBy: detectRequestedBy(),
        agentToolVersion: ledger.agentToolVersion,
        machineId,
      });
    }

    let capturedOutcome: ReviewOutcome = { status: "failed", reason: "internal" };
    type RunResult =
      | { readonly kind: "completed"; readonly code: number; readonly outcome: ReviewOutcome }
      | { readonly kind: "head-moved" }
      | { readonly kind: "interrupted"; readonly code: number }
      | { readonly kind: "error"; readonly error: unknown };

    let runResult: RunResult;
    try {
      const code = await harness.review(buildReviewPrompt(promptParams), effort, input.snapshotRoot, {
        offload,
        model: effectiveModel,
        onAttempt: (attempt, meta) => {
          state = reviewLifecycleTransition(state, {
            type: "attemptFinished",
            attempt,
            actualModel: meta.actualModel,
            usage: meta.usage,
            costUsd: meta.costUsd,
          });
        },
        onOutcome: value => {
          capturedOutcome = value;
        },
      });
      await handlePendingSignals();
      if (currentReviewInterruptSignal() !== null) {
        runResult = { kind: "interrupted", code };
      } else {
        const currentHead = run("git", ["-C", rootDir, "rev-parse", "HEAD"]);
        await handlePendingSignals();
        if (currentReviewInterruptSignal() !== null) {
          runResult = { kind: "interrupted", code };
        } else if (currentHead !== input.headCommit) {
          runResult = { kind: "head-moved" };
        } else {
          runResult = { kind: "completed", code, outcome: capturedOutcome };
        }
      }
    } catch (error) {
      await handlePendingSignals();
      runResult = currentReviewInterruptSignal() !== null
        ? { kind: "interrupted", code: 1 }
        : { kind: "error", error };
    }

    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Math.round(performance.now() - startedMono));
    const terminalEvent: ReviewLifecycleEvent =
      runResult.kind === "interrupted"
        ? { type: "interrupt", at: finishedAt, durationMs }
        : runResult.kind === "error"
          ? { type: "internalError", at: finishedAt, durationMs }
          : runResult.kind === "head-moved"
            ? { type: "headMoved", at: finishedAt, durationMs }
            : { type: "complete", at: finishedAt, durationMs, outcome: runResult.outcome };

    state = reviewLifecycleTransition(state, terminalEvent);
    finalizeReviewRun({
      ledger,
      machineId,
      id,
      state,
      reviewer: harness.name,
      model: effectiveModel,
      effort,
      baseCommit: input.baseCommit,
      headCommit: input.headCommit,
    });

    if (runResult.kind === "error") throw runResult.error;
    if (runResult.kind === "head-moved") {
      throw new Error("HEAD changed during review; review the new commit again.");
    }
    return runResult.code;
  });
}

/** Legacy action wrappers routed through `review()` so every path records telemetry and receipts. */
export function solicitClaudeCodeReview(rootDir: string, effortArg?: string): Promise<number> {
  return review(rootDir, "claude", effortArg);
}

export function solicitCodexReview(rootDir: string, effortArg?: string): Promise<number> {
  return review(rootDir, "codex", effortArg);
}

export function solicitOpencodeReview(rootDir: string, effortArg?: string): Promise<number> {
  return review(rootDir, "opencode", effortArg);
}
