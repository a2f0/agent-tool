import { randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import path from "node:path";
import { type AgentToolConfig, loadConfig } from "./config";
import { type PrContext, resolveReviewContext, run } from "./git/prContext";
import { activeCooldowns, clearCooldown, type CooldownMap, isCooldownReason, loadCooldowns, recordCooldown } from "./review/cooldowns";
import type { ReviewFailureReason } from "./review/failureReason";
import {
  FALLBACK_ELIGIBLE_REASONS,
  formatAllCoolingDownError,
  isFallbackEligible,
  type ParsedReviewArgs,
  parseReviewArgs,
  resolveReviewSelection,
  type ReviewFallbackSpec,
  type SkippedCooldownCandidate,
} from "./review/fallback";
import {
  createReviewLedgerWriter,
  REVIEW_LEDGER_SCHEMA_VERSION,
  type ReviewCaller,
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
  buildOffloadedDiffContents,
  buildReviewPrompt,
  CLAUDE_ACCESS_NOTE,
  CODEX_ACCESS_NOTE,
  OPENCODE_ACCESS_NOTE,
  readReviewContextFile,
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
import type { ReviewerName } from "./userConfig";

export {
  FALLBACK_ELIGIBLE_REASONS,
  isFallbackEligible,
  parseReviewArgs,
  type ParsedReviewArgs,
  type ReviewFallbackSpec,
};

export interface HarnessReviewOptions extends ReviewSpawnOptions {
  readonly offload?: OffloadDiffBuilder;
  readonly env?: NodeJS.ProcessEnv;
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
    review: (prompt, effort, snapshotRoot, options) => spawnAgyReview(prompt, effort, snapshotRoot, options?.env ?? process.env, options?.offload, undefined, options),
  },
  {
    name: "claude",
    executable: "claude",
    skillDirectory: ".claude/skills",
    defaultEffort: "xhigh",
    accessNote: CLAUDE_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.claudeModel,
    review: (prompt, effort, snapshotRoot, options) => spawnClaudeReview(prompt, effort, snapshotRoot, options?.env ?? process.env, options),
  },
  {
    name: "codex",
    executable: "codex",
    skillDirectory: ".agents/skills",
    defaultEffort: "high",
    accessNote: CODEX_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.codexModel,
    review: (prompt, effort, snapshotRoot, options) => spawnCodexReview(prompt, effort, snapshotRoot, options?.env ?? process.env, options),
  },
  {
    name: "opencode",
    executable: "opencode",
    skillDirectory: ".opencode/skills",
    defaultEffort: "high",
    accessNote: OPENCODE_ACCESS_NOTE,
    configuredModel: reviewConfig => reviewConfig.opencodeModel,
    review: (prompt, effort, snapshotRoot, options) => spawnOpencodeReview(prompt, effort, snapshotRoot, options?.env ?? process.env, options),
  },
];

export function harnessNamed(name: string, harnesses: readonly Harness[] = HARNESSES): Harness {
  const harness = harnesses.find(item => item.name === name);
  if (!harness) throw new Error(`Unknown harness '${name}'; choose agy, claude, codex, or opencode.`);
  return harness;
}

export interface ReviewCommandOptions {
  readonly fallback?: ReviewFallbackSpec;
  readonly exclude?: readonly ReviewerName[];
  readonly ignoreCooldown?: boolean;
  readonly contextFile?: string;
  readonly sinceReview?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly harnesses?: readonly Harness[];
}

type PinnedInput = Parameters<Parameters<typeof withPinnedReviewInput>[2]>[0];

function recordStartedEvent(params: {
  readonly ledger: ReturnType<typeof createReviewLedgerWriter>;
  readonly machineId: string | null;
  readonly id: string;
  readonly startedAt: string;
  readonly repoSlug: string | null;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly reviewer: ReviewerName;
  readonly model: string | null;
  readonly effort: ReviewEffort;
  readonly effortSource: ReviewEffortSource;
  readonly input: PinnedInput;
  readonly timeoutMs: number;
  readonly requestedBy: ReviewCaller | null;
}): void {
  const { ledger, machineId, id, startedAt, repoSlug, branch, prNumber, reviewer, model, effort, effortSource, input, timeoutMs, requestedBy } = params;
  if (machineId === null) return;
  ledger.write({
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    id,
    event: "started",
    at: startedAt,
    source: "live",
    repo: repoSlug,
    branch,
    prNumber,
    reviewer,
    requestedModel: model,
    effort,
    effortSource,
    baseCommit: input.baseCommit,
    headCommit: input.headCommit,
    diffBytes: Buffer.byteLength(input.diff, "utf8"),
    changedFiles: input.changedFiles,
    timeoutMs,
    maxAttempts: MAX_REVIEW_ATTEMPTS,
    requestedBy,
    agentToolVersion: ledger.agentToolVersion,
    machineId,
  });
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
  readonly env: NodeJS.ProcessEnv;
  readonly warnCooldown: (message: string) => void;
}): void {
  const { ledger, machineId, id, state, reviewer, model, effort, baseCommit, headCommit, env, warnCooldown } = params;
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
  if (finalOutcome.status === "reviewed") clearCooldown(reviewer, { env, warn: warnCooldown });
  else if (isCooldownReason(finalOutcome.reason)) recordCooldown(reviewer, finalOutcome.reason, { env, warn: warnCooldown });
}

type CandidateRunResult =
  | { readonly kind: "completed"; readonly code: number; readonly outcome: ReviewOutcome; readonly output: string }
  | { readonly kind: "head-moved"; readonly output: string }
  | { readonly kind: "interrupted"; readonly code: number; readonly output: string }
  | { readonly kind: "error"; readonly error: unknown; readonly output: string };

async function executeCandidate(params: {
  readonly rootDir: string;
  readonly harness: Harness;
  readonly effort: ReviewEffort;
  readonly model: string | null;
  readonly promptParams: ReviewPromptParams;
  readonly input: PinnedInput;
  readonly env: NodeJS.ProcessEnv;
  readonly onAttempt: NonNullable<ReviewSpawnOptions["onAttempt"]>;
}): Promise<CandidateRunResult> {
  const { rootDir, harness, effort, model, promptParams, input, env, onAttempt } = params;
  const offload: OffloadDiffBuilder = diffFile => {
    const diffContents = buildOffloadedDiffContents(input.diff, input.sinceReview);
    return {
      prompt: buildReviewPrompt({
        ...promptParams,
        offloadedDiff: { path: diffFile, bytes: Buffer.byteLength(diffContents, "utf8") },
      }),
      diffContents,
    };
  };
  let capturedOutcome: ReviewOutcome = { status: "failed", reason: "internal" };
  let capturedOutput = "";
  try {
    const code = await harness.review(buildReviewPrompt(promptParams), effort, input.snapshotRoot, {
      offload,
      env,
      model,
      writeOutput: text => { capturedOutput += text; },
      onAttempt,
      onOutcome: value => { capturedOutcome = value; },
    });
    await handlePendingSignals();
    if (currentReviewInterruptSignal() !== null) return { kind: "interrupted", code, output: capturedOutput };
    const currentHead = run("git", ["-C", rootDir, "rev-parse", "HEAD"]);
    await handlePendingSignals();
    if (currentReviewInterruptSignal() !== null) return { kind: "interrupted", code, output: capturedOutput };
    if (currentHead !== input.headCommit) return { kind: "head-moved", output: capturedOutput };
    return { kind: "completed", code, outcome: capturedOutcome, output: capturedOutput };
  } catch (error) {
    await handlePendingSignals();
    return currentReviewInterruptSignal() !== null
      ? { kind: "interrupted", code: 1, output: capturedOutput }
      : { kind: "error", error, output: capturedOutput };
  }
}

async function runCandidateReview(params: {
  readonly rootDir: string;
  readonly harness: Harness;
  readonly effortArg: string | undefined;
  readonly effortSource: ReviewEffortSource;
  readonly modelOverride: string | undefined;
  readonly reviewConfig: AgentToolConfig["review"];
  readonly context: PrContext;
  readonly contextFileContent?: string;
  readonly input: PinnedInput;
  readonly ledger: ReturnType<typeof createReviewLedgerWriter>;
  readonly repoSlug: string | null;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly requestedBy: ReviewCaller | null;
  readonly env: NodeJS.ProcessEnv;
  readonly mayFallback: boolean;
  readonly warnCooldown: (message: string) => void;
}): Promise<CandidateRunResult> {
  const { rootDir, harness, effortArg, effortSource, modelOverride, reviewConfig, context, contextFileContent, input, ledger, repoSlug, branch, prNumber, requestedBy, env, mayFallback, warnCooldown } = params;
  const effort = resolveReviewEffort(effortArg, harness.defaultEffort);
  const model = modelOverride ?? harness.configuredModel(reviewConfig);
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const startedMono = performance.now();
  let state = reviewLifecycleTransition(createReviewLifecycle(id), { type: "start", at: startedAt });
  const machineId = ledger.machineId();
  recordStartedEvent({ ledger, machineId, id, startedAt, repoSlug, branch, prNumber, reviewer: harness.name, model, effort, effortSource, input, timeoutMs: reviewConfig.timeoutMs, requestedBy });

  const promptParams: ReviewPromptParams = {
    context,
    diff: input.diff,
    reviewInstructions: input.reviewInstructions,
    accessNote: harness.accessNote,
    repositoryRoot: input.snapshotRoot,
    generatedFiles: input.generatedFiles,
    commitSubjects: input.commitSubjects,
    totalCommits: input.totalCommits,
    ...(contextFileContent !== undefined ? { contextFileContent } : {}),
    ...(input.sinceReview !== undefined ? { sinceReview: input.sinceReview } : {}),
  };
  const runResult = await executeCandidate({
    rootDir,
    harness,
    effort,
    model,
    promptParams,
    input,
    env,
    onAttempt: (attempt, meta) => {
      state = reviewLifecycleTransition(state, {
        type: "attemptFinished",
        attempt,
        actualModel: meta.actualModel,
        usage: meta.usage,
        costUsd: meta.costUsd,
      });
    },
  });

  // Flush terminal review output before writing stderr receipts/cooldowns so a stderr
  // failure (such as EPIPE/EAGAIN) can never discard a completed review, while still
  // finalizing the ledger/receipt if stdout itself fails (e.g., EPIPE from `| head`).
  type FlushResult =
    | { readonly status: "deferred" }
    | { readonly status: "flushed" }
    | { readonly status: "failed"; readonly error: unknown };
  const canDeferOutput =
    mayFallback &&
    runResult.kind === "completed" &&
    runResult.outcome.status === "failed" &&
    isFallbackEligible(runResult.outcome.reason);
  let flushResult: FlushResult = { status: "deferred" };
  if (!canDeferOutput) {
    try {
      flushOutput(runResult.output);
      flushResult = { status: "flushed" };
    } catch (error) {
      flushResult = { status: "failed", error };
    }
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(0, Math.round(performance.now() - startedMono));
  const terminalEvent: ReviewLifecycleEvent =
    flushResult.status === "failed"
      ? { type: "internalError", at: finishedAt, durationMs }
      : runResult.kind === "interrupted"
        ? { type: "interrupt", at: finishedAt, durationMs }
        : runResult.kind === "error"
          ? { type: "internalError", at: finishedAt, durationMs }
          : runResult.kind === "head-moved"
            ? { type: "headMoved", at: finishedAt, durationMs }
            : { type: "complete", at: finishedAt, durationMs, outcome: runResult.outcome };

  state = reviewLifecycleTransition(state, terminalEvent);
  finalizeReviewRun({ ledger, machineId, id, state, reviewer: harness.name, model, effort, baseCommit: input.baseCommit, headCommit: input.headCommit, env, warnCooldown });
  if (flushResult.status === "failed") throw flushResult.error;
  return flushResult.status === "deferred" ? runResult : { ...runResult, output: "" };
}

function flushOutput(text: string): void {
  if (text.length > 0) writeSync(1, text);
}

function logSkippedCooldown(
  skipped: SkippedCooldownCandidate,
  label: "reviewer" | "fallback reviewer",
): void {
  writeSync(2, `Skipping ${label} '${skipped.reviewer}' (cooling down due to ${skipped.cooldown.reason} until ${skipped.cooldown.until}).\n`);
}

async function assertHeadStableBeforeFallback(rootDir: string, headCommit: string): Promise<"ok" | "interrupted"> {
  await handlePendingSignals();
  if (currentReviewInterruptSignal() !== null) return "interrupted";
  const currentHead = run("git", ["-C", rootDir, "rev-parse", "HEAD"]);
  await handlePendingSignals();
  if (currentReviewInterruptSignal() !== null) return "interrupted";
  if (currentHead !== headCommit) {
    throw new Error("HEAD changed during review; review the new commit again.");
  }
  return "ok";
}

interface PreviousFailure {
  readonly reviewer: ReviewerName;
  readonly reason: ReviewFailureReason;
  readonly code: number;
  readonly output: string;
}

/** An explicit local base enables review without GitHub or network access. */
export async function review(
  rootDir: string,
  name: string,
  effortArg?: string,
  base?: string,
  modelOverride?: string,
  options: ReviewCommandOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const harnesses = options.harnesses ?? HARNESSES;
  const warnedCooldownMessages = new Set<string>();
  const warnCooldown = (message: string): void => {
    if (warnedCooldownMessages.has(message)) return;
    warnedCooldownMessages.add(message);
    writeSync(2, `agent-tool review cooldowns warning: ${message}\n`);
  };
  const selection = resolveReviewSelection({
    name,
    effortArg,
    modelOverride,
    fallback: options.fallback,
    exclude: options.exclude,
    ignoreCooldown: options.ignoreCooldown,
    env,
    warnCooldown,
  });
  const candidates = selection.candidates.map(reviewer => harnessNamed(reviewer, harnesses));
  const contextFileContent =
    options.contextFile !== undefined
      ? readReviewContextFile(path.resolve(rootDir, options.contextFile))
      : undefined;
  const effortSource: ReviewEffortSource =
    effortArg !== undefined && effortArg.trim().length > 0 ? "cli" : "default";
  const reviewConfig = loadConfig(rootDir).review;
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
  const ledger = createReviewLedgerWriter(env);

  return await withPinnedReviewInput(rootDir, context, async input => {
    let previousFailure: PreviousFailure | null = null;
    let liveCooldowns: CooldownMap | null = null;
    let attemptedCount = 0;
    const skippedCoolingDown: SkippedCooldownCandidate[] = [];

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      const bypassCooldown = selection.ignoreCooldown || (selection.mode !== "auto" && index === 0);
      if (!bypassCooldown) {
        liveCooldowns ??= activeCooldowns(loadCooldowns({ env, warn: warnCooldown }));
        const active = liveCooldowns[candidate.name];
        if (active !== undefined) {
          const entry = { reviewer: candidate.name, cooldown: active };
          skippedCoolingDown.push(entry);
          logSkippedCooldown(entry, selection.mode === "auto" ? "reviewer" : "fallback reviewer");
          continue;
        }
      }
      if (previousFailure !== null) {
        let stability: "ok" | "interrupted";
        try {
          stability = await assertHeadStableBeforeFallback(rootDir, input.headCommit);
        } catch (error) {
          flushOutput(previousFailure.output);
          throw error;
        }
        if (stability === "interrupted") {
          flushOutput(previousFailure.output);
          return previousFailure.code;
        }
        writeSync(2, `Reviewer '${previousFailure.reviewer}' failed (${previousFailure.reason}); falling back to '${candidate.name}' on the same pinned snapshot.\n`);
      }

      liveCooldowns = null;
      attemptedCount += 1;
      const result = await runCandidateReview({
        rootDir, harness: candidate, effortArg, effortSource, modelOverride, reviewConfig,
        context, contextFileContent, input, ledger, repoSlug, branch, prNumber, requestedBy: selection.requestedBy, env,
        mayFallback: index + 1 < candidates.length,
        warnCooldown,
      });
      if (result.kind === "error") throw result.error;
      if (result.kind === "head-moved") {
        throw new Error("HEAD changed during review; review the new commit again.");
      }
      if (result.kind === "interrupted" || result.outcome.status === "reviewed" || !isFallbackEligible(result.outcome.reason)) {
        return result.code;
      }
      previousFailure = {
        reviewer: candidate.name,
        reason: result.outcome.reason,
        code: result.code,
        output: result.output,
      };
    }

    if (previousFailure !== null) {
      if (skippedCoolingDown.length > 0) {
        const details = skippedCoolingDown
          .map(({ reviewer, cooldown }) => `${reviewer} (${cooldown.reason} until ${cooldown.until})`)
          .join(", ");
        const prefix = attemptedCount > 1 ? "All attempted reviewers failed" : "No fallback reviewer available";
        writeSync(2, `${prefix}; skipped due to active cooldown: ${details}. Pass --ignore-cooldown to override.\n`);
      } else if (selection.mode === "explicit-fallback" && attemptedCount === 1) {
        writeSync(2, "No eligible fallback reviewers remained after applying user configuration, --exclude, and caller self-exclusion.\n");
      }
      flushOutput(previousFailure.output);
      return previousFailure.code;
    }
    if (skippedCoolingDown.length > 0) throw new Error(formatAllCoolingDownError(skippedCoolingDown));
    return 1;
  }, {
    ...(options.sinceReview !== undefined ? { sinceReview: options.sinceReview } : {}),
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
