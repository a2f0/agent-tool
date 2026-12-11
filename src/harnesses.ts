import { type AgentToolConfig, isValidReviewModel, loadConfig } from "./config";
import { type PrContext, resolveReviewContext, run } from "./git/prContext";
import { withPinnedReviewInput } from "./review/pinnedReviewInput";
import { DEFAULT_AGY_EFFORT, resolveReviewEffort, type ReviewEffort } from "./review/reviewEffort";
import { AGY_ACCESS_NOTE, buildReviewPrompt, buildUntrustedDiffEnvelope, CLAUDE_ACCESS_NOTE, CODEX_ACCESS_NOTE, OPENCODE_ACCESS_NOTE, type ReviewPromptParams } from "./review/reviewPrompt";
import { type ReviewOutcome, type ReviewReceipt, type ReviewSpawnOptions, writeReviewReceipt } from "./review/runReview";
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
  let receipt: ReviewReceipt | null = null;
  const exitCode = await withPinnedReviewInput(rootDir, context, async input => {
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
    const captured: { outcome: ReviewOutcome } = { outcome: { status: "failed", exitCode: 1 } };
    const code = await harness.review(buildReviewPrompt(promptParams), effort, input.snapshotRoot, {
      offload,
      model: effectiveModel,
      onOutcome: value => { captured.outcome = value; },
    });
    if (run("git", ["-C", rootDir, "rev-parse", "HEAD"]) !== input.headCommit) {
      throw new Error("HEAD changed during review; review the new commit again.");
    }
    receipt = {
      event: "review-receipt",
      reviewer: harness.name,
      model: effectiveModel,
      effort,
      baseCommit: input.baseCommit,
      headCommit: input.headCommit,
      verdict: captured.outcome.status === "reviewed" ? captured.outcome.verdict : null,
    };
    return code;
  });
  if (receipt !== null) writeReviewReceipt(receipt);
  return exitCode;
}
