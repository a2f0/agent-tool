import { isValidReviewModel } from "../config";
import {
  assertReviewerEnabled,
  isReviewerName,
  loadUserConfig,
  orderedEnabledReviewers,
  REVIEWERS,
  type ReviewerName,
  type UserConfig,
} from "../userConfig";
import {
  activeCooldowns,
  loadCooldowns,
  type ReviewerCooldown,
} from "./cooldowns";
import type { ReviewFailureReason } from "./failureReason";
import { detectCallers, detectRequestedBy, type ReviewCaller } from "./ledger";
import { isReviewEffort, resolveReviewEffort } from "./reviewEffort";

/** Failure reasons eligible to fall back to another reviewer on the same pinned snapshot. */
export const FALLBACK_ELIGIBLE_REASONS: ReadonlySet<ReviewFailureReason> = new Set([
  "quota",
  "auth",
  "reviewer-unavailable",
  "service-error",
]);

export function isFallbackEligible(reason: ReviewFailureReason): boolean {
  return FALLBACK_ELIGIBLE_REASONS.has(reason);
}

export type ReviewFallbackSpec = "auto" | readonly ReviewerName[];

export interface ParsedReviewArgs {
  readonly name: string;
  readonly effort?: string;
  readonly base?: string;
  readonly model?: string;
  readonly fallback?: ReviewFallbackSpec;
  readonly exclude?: readonly ReviewerName[];
  readonly ignoreCooldown?: boolean;
  readonly contextFile?: string;
  readonly sinceReview?: string;
}

export interface SkippedCooldownCandidate {
  readonly reviewer: ReviewerName;
  readonly cooldown: ReviewerCooldown;
}

export interface ResolvedReviewSelection {
  readonly mode: "auto" | "explicit" | "explicit-fallback";
  readonly candidates: readonly ReviewerName[];
  readonly ignoreCooldown: boolean;
  readonly requestedBy: ReviewCaller | null;
}

function validateDistinctReviewers(
  items: readonly string[],
  flag: "--fallback" | "--exclude",
): ReviewerName[] {
  if (items.length === 0) {
    throw new Error(
      `${flag} requires a non-empty list of reviewers (${REVIEWERS.join(", ")}).`,
    );
  }
  const seen = new Set<ReviewerName>();
  const validated: ReviewerName[] = [];
  for (const raw of items) {
    const token = raw.trim();
    if (!isReviewerName(token)) {
      throw new Error(
        `Invalid reviewer '${token}' in ${flag}; choose from ${REVIEWERS.join(", ")}.`,
      );
    }
    if (seen.has(token)) {
      throw new Error(`Duplicate reviewer '${token}' in ${flag}.`);
    }
    seen.add(token);
    validated.push(token);
  }
  return validated;
}

function parseReviewerList(raw: string, flag: "--fallback" | "--exclude"): ReviewerName[] {
  if (raw.trim().length === 0) {
    throw new Error(
      `${flag} requires a non-empty comma-separated list of reviewers (${REVIEWERS.join(", ")}).`,
    );
  }
  return validateDistinctReviewers(raw.split(","), flag);
}

function validateOptionCombinations(
  name: string,
  model: string | undefined,
  fallback: ReviewFallbackSpec | undefined,
  exclude: readonly ReviewerName[] | undefined,
): void {
  if (name === "auto" && fallback !== undefined) {
    throw new Error("--fallback cannot be combined with 'review auto'.");
  }
  if (model !== undefined && (name === "auto" || fallback !== undefined)) {
    throw new Error(
      "--model cannot be used with 'review auto' or '--fallback' because model IDs are harness-specific.",
    );
  }
  if (name !== "auto") {
    if (Array.isArray(fallback) && (fallback as readonly string[]).includes(name)) {
      throw new Error(`--fallback cannot include the primary reviewer '${name}'.`);
    }
    if (exclude && (exclude as readonly string[]).includes(name)) {
      throw new Error(`--exclude cannot include the primary reviewer '${name}'.`);
    }
  }
  if (Array.isArray(fallback) && exclude) {
    for (const reviewer of fallback) {
      if (exclude.includes(reviewer)) {
        throw new Error(`Reviewer '${reviewer}' cannot appear in both --fallback and --exclude.`);
      }
    }
  }
}

/** Parse CLI arguments following `review`, accepting effort and options in any order. */
export function parseReviewArgs(argv: readonly string[]): ParsedReviewArgs {
  const args = [...argv];
  const name = args.shift();
  if (!name || name.startsWith("-")) {
    throw new Error(
      "Usage: agent-tool review <auto|agy|claude|codex|opencode> [effort] [--base <local-ref>] [--model <id>] [--fallback [r1,r2]] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <commit>]",
    );
  }
  let effort: string | undefined;
  let base: string | undefined;
  let model: string | undefined;
  let fallback: ReviewFallbackSpec | undefined;
  let exclude: ReviewerName[] | undefined;
  let ignoreCooldown = false;
  let contextFile: string | undefined;
  let sinceReview: string | undefined;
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
    } else if (value === "--fallback") {
      if (fallback !== undefined) throw new Error("Duplicate --fallback.");
      if (args.length === 0 || args[0]!.startsWith("-") || (effort === undefined && isReviewEffort(args[0]!))) {
        fallback = "auto";
      } else {
        fallback = parseReviewerList(args.shift()!, "--fallback");
      }
    } else if (value === "--exclude") {
      if (exclude !== undefined) throw new Error("Duplicate --exclude.");
      if (args.length === 0 || args[0]!.startsWith("-")) {
        throw new Error("--exclude requires a comma-separated list of reviewers.");
      }
      exclude = parseReviewerList(args.shift()!, "--exclude");
    } else if (value === "--ignore-cooldown") {
      if (ignoreCooldown) throw new Error("Duplicate --ignore-cooldown.");
      ignoreCooldown = true;
    } else if (value === "--context-file") {
      if (contextFile !== undefined) throw new Error("Duplicate --context-file.");
      if (!args[0] || args[0].startsWith("-")) {
        throw new Error("--context-file requires one file path.");
      }
      contextFile = args.shift();
    } else if (value === "--since-review") {
      if (sinceReview !== undefined) throw new Error("Duplicate --since-review.");
      if (!args[0] || args[0].startsWith("-")) {
        throw new Error("--since-review requires one commit ref or OID.");
      }
      sinceReview = args.shift();
    } else {
      if (effort !== undefined || value.startsWith("-")) {
        throw new Error(`Unexpected review argument '${value}'.`);
      }
      effort = value;
    }
  }
  validateOptionCombinations(name, model, fallback, exclude);
  return {
    name,
    effort,
    base,
    model,
    ...(fallback !== undefined ? { fallback } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(ignoreCooldown ? { ignoreCooldown: true } : {}),
    ...(contextFile !== undefined ? { contextFile } : {}),
    ...(sinceReview !== undefined ? { sinceReview } : {}),
  };
}

/** Format the error thrown when every eligible `review auto` candidate is cooling down. */
export function formatAllCoolingDownError(skipped: readonly SkippedCooldownCandidate[]): string {
  const details = skipped
    .map(({ reviewer, cooldown }) => `  - ${reviewer}: ${cooldown.reason} (until ${cooldown.until})`)
    .join("\n");
  return `All eligible reviewers for 'review auto' are in active cooldown:\n${details}\nPass --ignore-cooldown to try them anyway, or name a reviewer explicitly.`;
}

function resolveAutoSelection(params: {
  readonly userConfig: UserConfig;
  readonly excluded: ReadonlySet<ReviewerName>;
  readonly callerReviewers: ReadonlySet<ReviewerName>;
  readonly ignoreCooldown: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly requestedBy: ReviewCaller | null;
  readonly warnCooldown?: (message: string) => void;
}): ResolvedReviewSelection {
  const { userConfig, excluded, callerReviewers, ignoreCooldown, env, requestedBy, warnCooldown } = params;
  const enabled = orderedEnabledReviewers(userConfig);
  if (enabled.length === 0) {
    throw new Error(`No reviewers are enabled in ${userConfig.path} (review.disabled).`);
  }
  const eligible = enabled.filter(r => !excluded.has(r) && !callerReviewers.has(r));
  if (eligible.length === 0) {
    const blockedByCaller = enabled.filter(r => callerReviewers.has(r) && !excluded.has(r));
    if (blockedByCaller.length > 0) {
      const excludedNote = excluded.size > 0 ? `; --exclude: ${[...excluded].join(", ")}` : "";
      const callerLabel = blockedByCaller.length === 1 ? `caller '${blockedByCaller[0]}'` : `callers '${blockedByCaller.join(", ")}'`;
      throw new Error(
        `No enabled non-self reviewers remain for 'review auto' (${callerLabel} excluded for cross-provider independence${excludedNote}; enabled in ${userConfig.path}: ${enabled.join(", ")}).`,
      );
    }
    throw new Error(
      `No enabled reviewers remain for 'review auto' after --exclude (${[...excluded].join(", ")}; enabled in ${userConfig.path}: ${enabled.join(", ")}).`,
    );
  }
  // Fail fast before taking a snapshot when every eligible candidate is already cooling down.
  if (!ignoreCooldown) {
    const cooldowns = activeCooldowns(loadCooldowns({ env, ...(warnCooldown ? { warn: warnCooldown } : {}) }));
    const skipped: SkippedCooldownCandidate[] = [];
    for (const reviewer of eligible) {
      const cooldown = cooldowns[reviewer];
      if (cooldown !== undefined) skipped.push({ reviewer, cooldown });
    }
    if (skipped.length === eligible.length) {
      throw new Error(formatAllCoolingDownError(skipped));
    }
  }
  return { mode: "auto", candidates: eligible, ignoreCooldown, requestedBy };
}

/** Validate options upfront and resolve ordered review candidates before taking a snapshot. */
export function resolveReviewSelection(params: {
  readonly name: string;
  readonly effortArg: string | undefined;
  readonly modelOverride: string | undefined;
  readonly fallback?: ReviewFallbackSpec;
  readonly exclude?: readonly ReviewerName[];
  readonly ignoreCooldown?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly warnCooldown?: (message: string) => void;
}): ResolvedReviewSelection {
  const { name, effortArg, modelOverride, env, warnCooldown } = params;
  if (effortArg !== undefined) resolveReviewEffort(effortArg, "high");
  const exclude = params.exclude !== undefined ? validateDistinctReviewers(params.exclude, "--exclude") : undefined;
  const fallback: ReviewFallbackSpec | undefined =
    params.fallback === undefined || params.fallback === "auto"
      ? params.fallback
      : validateDistinctReviewers(params.fallback, "--fallback");
  validateOptionCombinations(name, modelOverride, fallback, exclude);

  const userConfig = loadUserConfig(env);
  const requestedBy = detectRequestedBy(env);
  // Exclude every detected reviewer harness marker so nested sessions never self-review.
  const callerReviewers = new Set<ReviewerName>(detectCallers(env).filter(isReviewerName));
  const excluded = new Set<ReviewerName>(exclude ?? []);
  const ignoreCooldown = params.ignoreCooldown === true;

  if (name === "auto") {
    return resolveAutoSelection({ userConfig, excluded, callerReviewers, ignoreCooldown, env, requestedBy, warnCooldown });
  }
  if (!isReviewerName(name)) {
    throw new Error(`Unknown harness '${name}'; choose agy, claude, codex, or opencode.`);
  }
  assertReviewerEnabled(name, userConfig);
  if (modelOverride !== undefined && !isValidReviewModel(name, modelOverride)) {
    const detail =
      name === "opencode"
        ? "expected provider/model with no spaces, leading '-', or '#'"
        : "must be a non-empty token without whitespace or leading '-'";
    throw new Error(`Invalid --model '${modelOverride}' for ${name} (${detail}).`);
  }
  if (fallback === undefined) {
    return { mode: "explicit", candidates: [name], ignoreCooldown, requestedBy };
  }
  const pool =
    fallback === "auto"
      ? orderedEnabledReviewers(userConfig).filter(r => r !== name && !excluded.has(r) && !callerReviewers.has(r))
      : fallback.map(reviewer => {
          assertReviewerEnabled(reviewer, userConfig);
          return reviewer;
        });
  return {
    mode: "explicit-fallback",
    candidates: [name, ...pool],
    ignoreCooldown,
    requestedBy,
  };
}
