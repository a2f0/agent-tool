import { isValidReviewModel } from "../config";
import type { ReviewerName } from "../userConfig";
import type { ReviewUsage } from "./runReview";

const MAX_MODEL_ID_LENGTH = 128;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a CLI-reported model identifier so untrusted prose never enters the ledger. */
export function validModelId(reviewer: ReviewerName, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MODEL_ID_LENGTH) return null;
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

/** Normalize CLI token-usage objects across snake_case and camelCase spellings. */
export function parseTokenUsage(raw: unknown): ReviewUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = nonNegativeInt(raw.input_tokens ?? raw.inputTokens);
  const outputTokens = nonNegativeInt(raw.output_tokens ?? raw.outputTokens);
  const cacheReadTokens = nonNegativeInt(
    raw.cache_read_input_tokens ?? raw.cache_read_tokens ?? raw.cached_input_tokens ?? raw.cacheReadTokens,
  );
  const cacheCreationTokens = nonNegativeInt(
    raw.cache_creation_input_tokens ?? raw.cache_creation_tokens ?? raw.cacheCreationTokens,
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
