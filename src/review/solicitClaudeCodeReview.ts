import path from "node:path";
import { loadConfig } from "../config";
import { classifyReviewerFailure } from "./failureReason";
import {
  isRecord,
  nonNegativeInt,
  nonNegativeNumber,
  parseTokenUsage,
  validModelId,
} from "./modelMetadata";
import type { ReviewEffort } from "./reviewEffort";
import {
  executeReviewerProcess,
  type ReviewerEnv,
  type ReviewSpawnOptions,
  type ReviewUsage,
  relayReviewWithRetry,
  requireReviewerExecutable,
} from "./runReview";

/**
 * Tools the reviewer gets. Read-only, and deliberately not empty: the diff alone
 * does not show whether a changed line is safe, so the good findings come from
 * reading around it — an unchanged branch further up the file, the source-shape
 * baseline a file has to stay under, the callers a signature change breaks.
 *
 * `Bash` is withheld for two reasons, neither of which is reliability. A review
 * needs no shell, so every Bash call is a turn spent earning a denial (`--print`
 * denies what would need approval, hands the denial back, and carries on). And
 * the session's context is a PR diff — attacker-influenceable text on a public
 * repo — which is not something to hand a shell.
 *
 * `--safe-mode` also disables project/user instructions, skills, plugins,
 * hooks, and MCP servers so the branch cannot expand the reviewer's authority.
 * Browser integration and session persistence are disabled explicitly too.
 * `dontAsk` fails closed on unapproved access, while the absolute Read rule
 * confines file inspection to the immutable snapshot.
 */
const REVIEW_TOOLS = ["Read", "Grep", "Glob"] as const;

function absoluteClaudeReadRule(snapshotRoot: string): string {
  const normalized = path.resolve(snapshotRoot).replaceAll("\\", "/");
  return `Read(//${normalized.replace(/^\/+/, "")}/**)`;
}

/**
 * Build the `claude` argv for a non-interactive review at the given effort
 * level. The prompt goes over stdin, and `--output-format json` returns one
 * structured result object carrying the review text alongside the actual
 * model, token usage, cost, and error status.
 */
export function buildClaudeReviewArgs(
  effort: ReviewEffort,
  snapshotRoot: string,
  model?: string | null,
): string[] {
  return [
    ...(model ? ["--model", model] : []),
    "--effort",
    effort,
    "--print",
    "--output-format",
    "json",
    "--safe-mode",
    "--no-chrome",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--tools",
    REVIEW_TOOLS.join(","),
    "--allowedTools",
    absoluteClaudeReadRule(snapshotRoot),
  ];
}

interface ClaudeMetadata {
  readonly subtype: string | null;
  readonly apiErrorStatus: number | null;
  readonly actualModel: string | null;
  readonly usage?: ReviewUsage;
  readonly costUsd?: number;
}

/** Closed result of parsing `claude --print --output-format json` stdout. */
export type ClaudeJsonResult =
  | { readonly status: "unparsed" }
  | ({ readonly status: "success"; readonly review: string } & ClaudeMetadata)
  | ({ readonly status: "error"; readonly errorText: string | null } & ClaudeMetadata);

function isResultObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (value.type === "result" || typeof value.result === "string");
}

function findResultObject(parsed: unknown): Record<string, unknown> | null {
  if (isResultObject(parsed)) return parsed;
  if (Array.isArray(parsed)) {
    for (let i = parsed.length - 1; i >= 0; i -= 1) {
      if (isResultObject(parsed[i])) return parsed[i] as Record<string, unknown>;
    }
  }
  return null;
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  try {
    const found = findResultObject(JSON.parse(trimmed));
    if (found !== null) return found;
  } catch {
    // Fall back to scanning trailing lines in case non-JSON noise preceded the JSON result.
  }
  const lines = trimmed.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{") && !line.startsWith("[")) continue;
    try {
      const found = findResultObject(JSON.parse(line));
      if (found !== null) return found;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Select the primary model from Claude's `modelUsage` map. When multiple models
 * ran (e.g., a helper model beside the reviewer), pick the one with the largest
 * cost, breaking ties by output tokens, input tokens, then ascending key order.
 */
function primaryClaudeModel(modelUsage: unknown): string | null {
  if (!isRecord(modelUsage)) return null;
  let bestModel: string | null = null;
  let bestScore: readonly [number, number, number] = [-1, -1, -1];
  for (const key of Object.keys(modelUsage).sort()) {
    const entry = modelUsage[key];
    if (!isRecord(entry)) continue;
    const candidate =
      validModelId("claude", entry.canonicalModel) ?? validModelId("claude", key);
    if (candidate === null) continue;
    const score: readonly [number, number, number] = [
      nonNegativeNumber(entry.costUSD) ?? -1,
      nonNegativeInt(entry.outputTokens) ?? -1,
      nonNegativeInt(entry.inputTokens) ?? -1,
    ];
    const better =
      bestModel === null ||
      score[0] > bestScore[0] ||
      (score[0] === bestScore[0] && score[1] > bestScore[1]) ||
      (score[0] === bestScore[0] && score[1] === bestScore[1] && score[2] > bestScore[2]);
    if (better) {
      bestModel = candidate;
      bestScore = score;
    }
  }
  return bestModel;
}

function extractErrorText(parsed: Record<string, unknown>, subtype: string | null): string | null {
  if (typeof parsed.result === "string" && parsed.result.trim().length > 0) {
    return parsed.result.trim();
  }
  if (Array.isArray(parsed.errors)) {
    const messages = parsed.errors
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    if (messages.length > 0) return messages.join("\n");
  }
  return subtype;
}

/**
 * Parse `claude --print --output-format json` stdout into review text and
 * verified model/usage metadata. Non-JSON output yields `{ status: "unparsed" }`
 * so callers treat a plain-text crash cleanly and retry malformed exit-0 output.
 */
export function extractClaudeJsonResult(stdout: string): ClaudeJsonResult {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) return { status: "unparsed" };
  const subtype = typeof parsed.subtype === "string" ? parsed.subtype : null;
  const isError =
    parsed.is_error === true || (subtype !== null && subtype !== "success");
  const apiErrorStatus = nonNegativeInt(parsed.api_error_status) ?? null;
  const actualModel =
    primaryClaudeModel(parsed.modelUsage) ?? validModelId("claude", parsed.model);
  const usage = parseTokenUsage(parsed.usage);
  const costUsd = nonNegativeNumber(parsed.total_cost_usd);
  const meta: ClaudeMetadata = {
    subtype,
    apiErrorStatus,
    actualModel,
    ...(usage !== undefined ? { usage } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
  if (isError) {
    return { status: "error", errorText: extractErrorText(parsed, subtype), ...meta };
  }
  return {
    status: "success",
    review: typeof parsed.result === "string" ? parsed.result : "",
    ...meta,
  };
}

function previewStdout(stdout: string): string {
  const firstLine = stdout.trim().split("\n", 1)[0] ?? "";
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}...` : firstLine;
}

/**
 * Run `claude` over an already-built review prompt and relay whatever it says.
 *
 * Returns nonzero both when the CLI fails outright and when it exits 0 having
 * produced something that is not a review — after one retry of the latter, since
 * that failure is stochastic — so a caller's fallback chain treats a degenerate
 * review the same as a crashed one.
 */
export async function spawnClaudeReview(
  prompt: string,
  effort: ReviewEffort,
  snapshotRoot: string,
  env: ReviewerEnv = process.env,
  options?: ReviewSpawnOptions,
): Promise<number> {
  const executable = requireReviewerExecutable("claude", "Claude", env, options);
  if (executable === undefined) return 1;
  const reviewConfig = loadConfig().review;
  const model = options?.model !== undefined ? options.model : reviewConfig.claudeModel;
  return await relayReviewWithRetry(
    "claude",
    async () => {
      // Captured rather than inherited: a review has to be read to be judged, and
      // `claude` exits 0 whether it reviewed the diff or merely said it would.
      // `--print --output-format json` emits one final result object.
      const { result, exitCode, skippedSpawn } = await executeReviewerProcess(
        "claude",
        executable,
        buildClaudeReviewArgs(effort, snapshotRoot, model),
        {
          input: prompt,
          timeoutMs: reviewConfig.timeoutMs,
          cwd: snapshotRoot,
          // Passed explicitly so `claude` resolves against this PATH rather than
          // the one the runtime snapshotted at startup.
          env,
        },
      );
      const parsed = extractClaudeJsonResult(result.stdout ?? "");
      const metaFields =
        parsed.status === "unparsed"
          ? { actualModel: null }
          : {
              actualModel: parsed.actualModel,
              ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
              ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
            };
      if (exitCode !== 0) {
        const relayed =
          parsed.status === "error"
            ? parsed.errorText
              ? `${parsed.errorText}\n`
              : ""
            : parsed.status === "success"
              ? parsed.review
              : result.stdout ?? "";
        return {
          exitCode,
          review: relayed,
          ...metaFields,
          ...(skippedSpawn ? { skippedSpawn: true } : {}),
          failureReason: classifyReviewerFailure("claude", result, {
            structuredError: parsed.status === "error" ? parsed.errorText : null,
            stderrText: result.stderrTail,
            stdoutText: parsed.status === "unparsed" ? result.stdout : undefined,
            apiErrorStatus: parsed.status === "unparsed" ? null : parsed.apiErrorStatus,
            subtype: parsed.status === "unparsed" ? null : parsed.subtype,
          }),
        };
      }
      if (parsed.status === "error") {
        return {
          exitCode: 1,
          review: parsed.errorText ? `${parsed.errorText}\n` : "",
          ...metaFields,
          failureReason: classifyReviewerFailure("claude", result, {
            structuredError: parsed.errorText,
            stderrText: result.stderrTail,
            apiErrorStatus: parsed.apiErrorStatus,
            subtype: parsed.subtype,
          }),
        };
      }
      if (parsed.status === "unparsed") {
        const raw = result.stdout ?? "";
        if (raw.trim().length > 0) {
          process.stderr.write(
            `claude review warning: expected JSON output on stdout, got non-JSON (began: ${previewStdout(raw)})\n`,
          );
        }
        return { exitCode: 0, review: "", actualModel: null };
      }
      return { exitCode: 0, review: parsed.review, ...metaFields };
    },
    options?.onOutcome,
    options?.onAttempt,
    options?.writeOutput,
  );
}
