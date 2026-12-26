import { isValidReviewModel } from "../config";
import type { ReviewerName } from "../userConfig";
import type { ReviewUsage } from "./runReview";

const MAX_MODEL_ID_LENGTH = 128;

/**
 * Model names `agy` reports: CLI ids (`gemini-4-neon-low`) and the display names
 * its settings file stores (`Gemini 3 Pro (High)`). Both stay inside matrix's
 * public review-report `MODEL_PATTERN` (`/^[A-Za-z0-9._:/()[\] -]{1,120}$/`)
 * and start with a letter or digit. A name with spaces must also read as a
 * title: two to eight words, each starting with a capital letter, a digit, or
 * a bracket. That rejects lowercase prose (`not a valid model id`) and any
 * punctuation outside the pattern, though not prose written in title case; the
 * names come only from agy itself or the user's own agy settings.
 * Applies only to names agy reports; `--model` and `review.agyModel` keep
 * `REVIEW_MODEL_PATTERN`.
 */
const AGY_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/()[\]-]{0,119}$/;
const AGY_MODEL_TITLE_PATTERN = /^[A-Z0-9][A-Za-z0-9._:/()[\]-]*(?: [A-Z0-9([][A-Za-z0-9._:/()[\]-]*){1,7}$/;

/** Whether `value` is a model name `agy` may report (see the patterns above). */
export function isAgyReportedModel(value: string): boolean {
  return value.length <= 120 && (AGY_MODEL_ID_PATTERN.test(value) || AGY_MODEL_TITLE_PATTERN.test(value));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a CLI-reported model identifier so untrusted prose never enters the ledger. */
export function validModelId(reviewer: ReviewerName, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH) return null;
  if (reviewer === "agy") return isAgyReportedModel(trimmed) ? trimmed : null;
  return isValidReviewModel(reviewer, trimmed) ? trimmed : null;
}

export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Normalize CLI token-usage objects across snake_case, camelCase, and OpenCode `tokens` spellings. */
export function parseTokenUsage(raw: unknown): ReviewUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const cache = isRecord(raw.cache) ? raw.cache : null;
  const inputTokens = nonNegativeInt(raw.input_tokens ?? raw.inputTokens ?? raw.input);
  const outputTokens = nonNegativeInt(raw.output_tokens ?? raw.outputTokens ?? raw.output);
  const cacheReadTokens = nonNegativeInt(
    raw.cache_read_input_tokens ??
      raw.cache_read_tokens ??
      raw.cached_input_tokens ??
      raw.cacheReadTokens ??
      cache?.read,
  );
  const cacheCreationTokens = nonNegativeInt(
    raw.cache_creation_input_tokens ??
      raw.cache_creation_tokens ??
      raw.cacheCreationTokens ??
      cache?.write,
  );
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheCreationTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  };
}

export function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}

/** Sum optional `ReviewUsage` records across multiple turns or attempts. */
export function sumTokenUsage(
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
