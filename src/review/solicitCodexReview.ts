import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../config";
import { classifyReviewerFailure } from "./failureReason";
import {
  isRecord,
  parseTokenUsage,
  sumTokenUsage,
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
 * Build the `codex exec` argv. `exec`, not `review`: `codex review` writes its
 * own prompt, so it carries no verdict line to gate on and interleaves its
 * findings with an investigative transcript. `exec` takes this repo's prompt —
 * the same verdict-gated one Claude reviews under — reading it from stdin
 * (`-`) to dodge argv limits. A custom permission profile denies the host
 * filesystem by default and exposes only the immutable review snapshot plus
 * Codex's minimal runtime paths. The effort is pinned so the review never
 * silently inherits `~/.codex/config.toml`, and the final message is written
 * alone to `lastMessageFile`, so what gets relayed is the review, not the
 * transcript.
 *
 * `--ignore-user-config` keeps the session hermetic. The sandbox confines only
 * model-generated shell commands, so MCP servers configured in
 * `~/.codex/config.toml` would still load and could mutate external state on
 * behalf of that attacker-influenceable diff — and `-c mcp_servers={}` cannot
 * remove them, since table overrides merge instead of replacing (verified
 * against codex 0.145: `codex mcp list` is unchanged under that override).
 * Ignoring the user config drops those servers wholesale; auth still works,
 * and everything the review needs is pinned explicitly right here.
 * `--disable plugins/hooks/apps` closes the remaining gaps: plugin-provided
 * MCP servers, trusted hooks, and app connectors all live outside
 * `config.toml`, so ignoring the config alone would leave them active. Hosted
 * web search is disabled separately because it is not governed by the sandbox
 * network permission.
 * Codex also runs ephemerally from a temporary non-repository cwd so
 * branch-controlled AGENTS.md files are not injected into its prompt. Model
 * commands inherit no host environment, and strict config validation makes an
 * unsupported permission profile fail closed.
 */
export function buildCodexReviewArgs(
  effort: ReviewEffort,
  lastMessageFile: string,
  snapshotRoot: string,
  codexRuntimeRoot: string,
  model?: string | null,
): string[] {
  const readableRoots = [...new Set([codexRuntimeRoot, snapshotRoot])];
  const filesystemPermissions = [
    '":root"="deny"',
    '":minimal"="read"',
    ...readableRoots.map((root) => `${JSON.stringify(root)}="read"`),
  ];
  return [
    "exec",
    ...(model ? ["--model", model] : []),
    "--ignore-user-config",
    "--ignore-rules",
    "--strict-config",
    "--ephemeral",
    "--disable",
    "plugins",
    "--disable",
    "hooks",
    "--disable",
    "apps",
    "--skip-git-repo-check",
    "-c",
    `model_reasoning_effort="${effort}"`,
    "-c",
    'web_search="disabled"',
    "-c",
    'default_permissions="review-snapshot"',
    "-c",
    `permissions.review-snapshot.filesystem={${filesystemPermissions.join(",")}}`,
    "-c",
    "permissions.review-snapshot.network.enabled=false",
    "-c",
    'shell_environment_policy.inherit="none"',
    "--color",
    "never",
    "--json",
    "--output-last-message",
    lastMessageFile,
    "-",
  ];
}

/**
 * Parse `codex exec --json` JSONL events from stdout for verified model,
 * accumulated token usage, and structured error text without altering how the
 * review itself is read from `--output-last-message`.
 */
export function extractCodexJsonEvents(stdout: string): {
  readonly actualModel: string | null;
  readonly usage?: ReviewUsage;
  readonly error: string | null;
} {
  let actualModel: string | null = null;
  let usage: ReviewUsage | undefined;
  let error: string | null = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const model = validModelId("codex", parsed.model);
    if (model !== null) actualModel = model;
    const rawUsage = parseTokenUsage(parsed.usage);
    if (rawUsage !== undefined) {
      // OpenAI/Codex reports `input_tokens` inclusive of `cached_input_tokens`; normalize to
      // uncached input tokens so `inputTokens` matches Claude's ledger semantics.
      const normalizedUsage: ReviewUsage =
        rawUsage.inputTokens !== undefined && rawUsage.cacheReadTokens !== undefined
          ? {
              ...rawUsage,
              inputTokens: Math.max(0, rawUsage.inputTokens - rawUsage.cacheReadTokens),
            }
          : rawUsage;
      usage = sumTokenUsage(usage, normalizedUsage);
    }
    if (parsed.type === "error" || parsed.type === "turn.failed") {
      const nested = isRecord(parsed.error) ? parsed.error : null;
      const message =
        typeof parsed.message === "string"
          ? parsed.message
          : nested && typeof nested.message === "string"
            ? nested.message
            : null;
      if (message && message.trim().length > 0) error = message.trim();
    }
  }
  return {
    actualModel,
    ...(usage !== undefined ? { usage } : {}),
    error,
  };
}

/** Content of the last-message file, or "" when codex never wrote one. */
function readLastMessage(lastMessageFile: string): string {
  try {
    return readFileSync(lastMessageFile, "utf8");
  } catch {
    return "";
  }
}

/**
 * Run `codex exec` over an already-built review prompt and relay the final
 * message it writes.
 *
 * The review is read from `--output-last-message`, not the process streams:
 * codex prints its session transcript — including a verbatim echo of the
 * prompt and diff — to stderr and the final message to stdout, and inheriting
 * either would bury the verdict in noise (the exact failure this replaces).
 * Stdout is captured and stderr is retained in a private file; on a failed
 * launch its bounded tail is relayed so the error is still diagnosable.
 * Degenerate exit-0 output is retried once via
 * the shared gate, same as the Claude path.
 */
export async function spawnCodexReview(
  prompt: string,
  effort: ReviewEffort,
  snapshotRoot: string,
  env: ReviewerEnv = process.env,
  options?: ReviewSpawnOptions,
): Promise<number> {
  const codexExecutable = requireReviewerExecutable("codex", "Codex", env, options);
  if (codexExecutable === undefined) return 1;
  const reviewConfig = loadConfig().review;
  const model = options?.model !== undefined ? options.model : reviewConfig.codexModel;
  const outDir = mkdtempSync(path.join(tmpdir(), "agent-tool-codex-"));
  const codexRuntimeRoot = path.dirname(codexExecutable);
  let attempt = 0;
  try {
    return await relayReviewWithRetry(
      "codex",
      async () => {
        // A fresh file per attempt, so a retry that crashes before writing can
        // never be read as the previous attempt's stale message.
        attempt += 1;
        const lastMessageFile = path.join(outDir, `review-${attempt}.md`);
        const { result, exitCode, skippedSpawn } = await executeReviewerProcess(
          "codex",
          codexExecutable,
          buildCodexReviewArgs(
            effort,
            lastMessageFile,
            snapshotRoot,
            codexRuntimeRoot,
            model,
          ),
          {
            input: prompt,
            timeoutMs: reviewConfig.timeoutMs,
            // Codex loads project AGENTS.md from its cwd. Keep cwd neutral and
            // grant read-only access to the reviewed repository explicitly.
            cwd: outDir,
            env,
          },
        );
        const events = extractCodexJsonEvents(result.stdout ?? "");
        const metaFields = {
          actualModel: events.actualModel,
          ...(events.usage !== undefined ? { usage: events.usage } : {}),
        };
        if (exitCode !== 0 && events.error) {
          process.stderr.write(`codex review error: ${events.error}\n`);
        }
        return {
          exitCode,
          review: readLastMessage(lastMessageFile),
          ...metaFields,
          ...(skippedSpawn ? { skippedSpawn: true } : {}),
          ...(exitCode !== 0
            ? {
                failureReason: classifyReviewerFailure("codex", result, {
                  structuredError: events.error,
                  stderrText: result.stderrTail,
                  stdoutText: events.error ? undefined : result.stdout,
                }),
              }
            : {}),
        };
      },
      options?.onOutcome,
      options?.onAttempt,
      options?.writeOutput,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
