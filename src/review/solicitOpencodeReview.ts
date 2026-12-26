import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "../config";
import { classifyReviewerFailure } from "./failureReason";
import {
  isRecord,
  nonNegativeInt,
  nonNegativeNumber,
  parseTokenUsage,
  sumOptional,
  sumTokenUsage,
  validModelId,
} from "./modelMetadata";
import type { ReviewEffort } from "./reviewEffort";
import { reviewOutputProblem } from "./reviewOutput";
import {
  executeReviewerProcess,
  type ReviewAttempt,
  type ReviewerEnv,
  type ReviewSpawnOptions,
  type ReviewUsage,
  relayReviewWithRetry,
  requireReviewerExecutable,
} from "./runReview";
import type { ReviewerResult } from "./reviewerProcess";

/**
 * The model every opencode review runs under. Pinned so the review never
 * silently inherits whatever the ambient opencode config selects, and so the
 * fallback works when the *other* agents are out of credits but this provider
 * is not.
 */
const OPENCODE_MODEL = DEFAULT_CONFIG.review.opencodeModel;

/**
 * Name of the read-only reviewer agent defined in the inline config. A
 * distinctive name keeps a same-named agent in the user's global config from
 * being shadowed or shadowing this one; `OPENCODE_CONFIG_CONTENT` has the
 * highest precedence among the non-managed config tiers anyway.
 */
const OPENCODE_REVIEW_AGENT = "agent-tool-review";

/**
 * Map the shared effort vocabulary to a variant deepseek-v4-pro accepts.
 * The skill's levels are `low | medium | high | xhigh | max`; this model's
 * variants are `low | medium | high | max`, so `xhigh` collapses onto `max`.
 */
export function resolveOpencodeVariant(
  effort: ReviewEffort,
  variants: Record<string, string> = DEFAULT_CONFIG.review.opencodeVariants,
): string {
  return variants[effort] ?? effort;
}

/**
 * Inline opencode config (`OPENCODE_CONFIG_CONTENT`) that defines the reviewer
 * agent and its confinement. This is the hermetic substitute for opencode
 * having no per-run "safe mode": every tool is denied by default and only the
 * read-only `read`/`glob`/`grep`/`list` tools are re-allowed, and reads
 * outside its own (empty) cwd are gated by `external_directory` to the
 * snapshot alone.
 *
 * The default deny matters because opencode's built-in ruleset starts from
 * `"*": "allow"` and still loads the user's global config, so any MCP server
 * defined there would otherwise hand the reviewer its tools. Opencode appends
 * agent rules after its defaults and the last matching rule wins, so `"*"`
 * must come first here for the specific allows after it to take effect. The
 * named denies repeat the default for the tools that matter most.
 *
 * The snapshot path appears both as `mkdtempSync` wrote it and as `realpath`
 * resolves it, because on macOS the temp dir is a symlink (`/var` →
 * `/private/var`) and the model may pass either spelling; a denied spelling
 * only costs the model a retry, but both spellings allowed costs nothing.
 *
 * OpenCode 2 normalizes this `permission` map into its ordered `permissions`
 * rules, renaming `bash` to `shell` and `task` to `subagent` and keeping the
 * order, so the default deny still precedes the allows; tools it added since,
 * such as `browser`, fall under the default deny. `opencode debug agents
 * --standalone` with the review's environment shows the effective rules.
 */
export function buildOpencodeInlineConfig(snapshotRoot: string, model = OPENCODE_MODEL): string {
  const normalized = path.resolve(snapshotRoot).replaceAll("\\", "/");
  const resolved = realpathSync(snapshotRoot).replaceAll("\\", "/");
  const externalDirectory: Record<string, string> = { "*": "deny" };
  for (const root of new Set([normalized, resolved])) {
    externalDirectory[`${root}/**`] = "allow";
  }
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    agent: {
      [OPENCODE_REVIEW_AGENT]: {
        description:
          "Read-only reviewer confined to the immutable repository snapshot.",
        prompt:
          "You are a read-only code reviewer. Use only the read, glob, and grep tools; never modify files, run commands, or fetch anything.",
        model,
        permission: {
          "*": "deny",
          read: "allow",
          glob: "allow",
          grep: "allow",
          list: "allow",
          edit: "deny",
          bash: "deny",
          question: "deny",
          skill: "deny",
          task: "deny",
          webfetch: "deny",
          websearch: "deny",
          external_directory: externalDirectory,
        },
      },
    },
  });
}

/**
 * Build the OpenCode 2 `opencode run` argv for a non-interactive review. The
 * prompt goes over stdin (opencode reads stdin when no message positional is
 * given), so a large diff never hits argv limits, and the variant rides in the
 * model as `provider/model#variant`, OpenCode 2's replacement for `--variant`.
 *
 * `--standalone` is what keeps the confinement in force. By default `run`
 * attaches to the shared background service, a server started earlier with its
 * own environment and the user's global config, which never sees the inline
 * config below: the reviewer agent would not exist there, or would not be
 * confined. A standalone server is a private child that inherits this run's
 * environment and working directory and exits with it. It also stands in for
 * OpenCode 1's `--pure`: plugins load only from config, and the empty config
 * directory with project config off leaves none to load. `--archived` keeps
 * review sessions out of the user's session lists. Opencode has no per-run
 * flag for permissions, and `--auto` would only *add* authority, never remove it.
 */
export function buildOpencodeReviewArgs(variant: string, model = OPENCODE_MODEL): string[] {
  return [
    "run",
    "--model",
    `${model}#${variant}`,
    "--agent",
    OPENCODE_REVIEW_AGENT,
    "--format",
    "json",
    "--standalone",
    "--archived",
  ];
}

export interface OpencodeJsonEvents {
  readonly parsedAnyEvent: boolean;
  readonly review: string;
  readonly actualModel: string | null;
  readonly usage?: ReviewUsage;
  readonly costUsd?: number;
  readonly error: string | null;
  readonly apiErrorStatus: number | null;
  readonly recoveredAfterError?: boolean;
}

function combineProviderModel(provider: unknown, model: unknown): string | null {
  if (typeof provider !== "string" || typeof model !== "string") return null;
  const p = provider.trim();
  const m = model.trim();
  if (p.length === 0 || m.length === 0) return null;
  return validModelId("opencode", `${p}/${m}`);
}

function extractOpencodeModel(container: Record<string, unknown>): string | null {
  const direct = validModelId("opencode", container.model);
  if (direct !== null) return direct;
  if (isRecord(container.model)) {
    const nested = combineProviderModel(
      container.model.providerID ?? container.model.providerId,
      container.model.modelID ?? container.model.modelId,
    );
    if (nested !== null) return nested;
  }
  return combineProviderModel(
    container.providerID ?? container.providerId,
    container.modelID ?? container.modelId,
  );
}

function extractOpencodeError(parsed: Record<string, unknown>): {
  readonly message: string | null;
  readonly apiErrorStatus: number | null;
} {
  const err = parsed.error;
  if (typeof err === "string" && err.trim().length > 0) {
    return { message: err.trim(), apiErrorStatus: null };
  }
  if (isRecord(err)) {
    const data = isRecord(err.data) ? err.data : null;
    const apiErrorStatus =
      nonNegativeInt(
        data?.statusCode ?? data?.status ?? err.statusCode ?? err.status,
      ) ?? null;
    const name =
      typeof err.name === "string" && err.name.trim().length > 0
        ? err.name.trim()
        : null;
    const detail =
      (data && typeof data.message === "string" && data.message.trim().length > 0
        ? data.message.trim()
        : null) ??
      (typeof err.message === "string" && err.message.trim().length > 0
        ? err.message.trim()
        : null);
    const message = detail
      ? name && !detail.includes(name)
        ? `${name}: ${detail}`
        : detail
      : name;
    return { message, apiErrorStatus };
  }
  if (typeof parsed.message === "string" && parsed.message.trim().length > 0) {
    return { message: parsed.message.trim(), apiErrorStatus: null };
  }
  return { message: null, apiErrorStatus: null };
}

function joinTextParts(parts: Iterable<string>): string {
  let review = "";
  for (const chunk of parts) {
    if (chunk.length === 0) continue;
    if (review.length > 0 && !review.endsWith("\n") && !chunk.startsWith("\n")) {
      review += "\n";
    }
    review += chunk;
  }
  return review;
}

/**
 * Parse `opencode run --format json` NDJSON events from stdout into review text,
 * verified model metadata, summed step token usage/cost, and structured errors.
 * Non-JSON lines are ignored so diagnostic noise cannot hide real events.
 */
export function extractOpencodeJsonEvents(stdout: string): OpencodeJsonEvents {
  let parsedAnyEvent = false;
  let actualModel: string | null = null;
  let usage: ReviewUsage | undefined;
  let costUsd: number | undefined;
  let error: string | null = null;
  let apiErrorStatus: number | null = null;
  const textParts = new Map<string, string>();
  const postErrorTextParts = new Map<string, string>();
  let anonIndex = 0;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
    parsedAnyEvent = true;

    const part = isRecord(parsed.part) ? parsed.part : null;
    const foundModel =
      extractOpencodeModel(parsed) ?? (part ? extractOpencodeModel(part) : null);
    if (foundModel !== null) actualModel = foundModel;

    if (parsed.type === "text") {
      const text =
        typeof part?.text === "string"
          ? part.text
          : typeof parsed.text === "string"
            ? parsed.text
            : null;
      if (text !== null) {
        const key =
          typeof part?.id === "string" && part.id.length > 0
            ? part.id
            : `anon-${anonIndex++}`;
        textParts.set(key, text);
        if (error !== null) postErrorTextParts.set(key, text);
      }
      continue;
    }

    if (parsed.type === "step_finish" || part?.type === "step-finish") {
      const stepUsage = parseTokenUsage(
        part?.tokens ?? part?.usage ?? parsed.tokens ?? parsed.usage,
      );
      if (stepUsage !== undefined) usage = sumTokenUsage(usage, stepUsage);
      const stepCost = nonNegativeNumber(
        part?.cost ?? parsed.cost ?? parsed.total_cost_usd,
      );
      if (stepCost !== undefined) costUsd = sumOptional(costUsd, stepCost);
      continue;
    }

    if (parsed.type === "error") {
      const extracted = extractOpencodeError(parsed);
      if (extracted.apiErrorStatus !== null) {
        apiErrorStatus = extracted.apiErrorStatus;
      }
      // Every structured `error` event must populate `error` so exit-0 error streams fail without retry.
      error =
        extracted.message ??
        (extracted.apiErrorStatus !== null
          ? `OpenCode error (HTTP ${extracted.apiErrorStatus})`
          : "OpenCode reported an error event");
      postErrorTextParts.clear();
    }
  }

  const review = joinTextParts(textParts.values());
  const recoveredAfterError =
    error !== null &&
    postErrorTextParts.size > 0 &&
    reviewOutputProblem(joinTextParts(postErrorTextParts.values())) === null;

  return {
    parsedAnyEvent,
    review,
    actualModel,
    ...(usage !== undefined ? { usage } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    error,
    apiErrorStatus,
    ...(recoveredAfterError ? { recoveredAfterError: true } : {}),
  };
}

function previewStdout(stdout: string): string {
  const firstLine = stdout.trim().split("\n", 1)[0] ?? "";
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}...` : firstLine;
}

function buildOpencodeAttempt(
  result: ReviewerResult & { readonly stderrTail: string },
  exitCode: number,
  skippedSpawn: boolean,
): ReviewAttempt {
  const events = extractOpencodeJsonEvents(result.stdout ?? "");
  const metaFields = {
    actualModel: events.actualModel,
    ...(events.usage !== undefined ? { usage: events.usage } : {}),
    ...(events.costUsd !== undefined ? { costUsd: events.costUsd } : {}),
  };
  if (exitCode !== 0) {
    if (events.error) process.stderr.write(`opencode review error: ${events.error}\n`);
    const relayed = events.parsedAnyEvent
      ? events.error
        ? `${events.error}\n`
        : events.review
      : result.stdout ?? "";
    return {
      exitCode,
      review: relayed,
      ...metaFields,
      ...(skippedSpawn ? { skippedSpawn: true } : {}),
      failureReason: classifyReviewerFailure("opencode", result, {
        structuredError: events.error,
        stderrText: result.stderrTail,
        stdoutText: events.parsedAnyEvent ? undefined : result.stdout,
        apiErrorStatus: events.apiErrorStatus,
      }),
    };
  }
  if (events.error !== null && !events.recoveredAfterError) {
    process.stderr.write(`opencode review error: ${events.error}\n`);
    return {
      exitCode: 1,
      review: "",
      ...metaFields,
      failureReason: classifyReviewerFailure("opencode", result, {
        structuredError: events.error,
        stderrText: result.stderrTail,
        apiErrorStatus: events.apiErrorStatus,
      }),
    };
  }
  if (!events.parsedAnyEvent) {
    const raw = result.stdout ?? "";
    if (raw.trim().length > 0) {
      process.stderr.write(
        `opencode review warning: expected JSON events on stdout, got non-JSON (began: ${previewStdout(raw)})\n`,
      );
    }
    return { exitCode: 0, review: "", actualModel: null };
  }
  return { exitCode: 0, review: events.review, ...metaFields };
}

/**
 * The reviewer's environment: the caller's, with the inline config and
 * OpenCode's outside configuration turned off. `directory` is the empty,
 * non-repository directory the reviewer runs in. OpenCode 2 takes a session's
 * directory from `PWD` before its working directory, and an inherited `PWD`
 * names the checkout agent-tool runs from, so `PWD` is pinned too. The same
 * directory is the config directory, which in OpenCode 2 replaces the global
 * `~/.config/opencode` (its config, plugins, and MCP servers) outright.
 * Project config and Claude Code compatibility (`~/.claude` skills, config,
 * and CLAUDE.md instructions) are off, both spellings of the project switch
 * are set because the newer one takes precedence, and an inherited
 * `OPENCODE_CONFIG`, which would load one more config file, is dropped.
 */
export function buildOpencodeReviewEnv(env: ReviewerEnv, snapshotRoot: string, directory: string, model = OPENCODE_MODEL): ReviewerEnv {
  const reviewEnv: ReviewerEnv = {
    ...env,
    PWD: directory,
    OPENCODE_CONFIG_CONTENT: buildOpencodeInlineConfig(snapshotRoot, model),
    OPENCODE_CONFIG_DIR: directory,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  };
  delete reviewEnv.OPENCODE_CONFIG;
  return reviewEnv;
}

/**
 * Run `opencode run --format json` over an already-built review prompt, parse
 * its NDJSON event stream (`text`, `step_finish`, `error`), and relay the
 * assembled review text to stdout while capturing verified model, token usage,
 * cost, and structured error metadata. Exit codes and the verdict gate behave
 * like the Claude and Codex paths: a nonzero CLI exit or structured `error`
 * event fails without retry, and an exit-0 run without a verdict-signed review
 * (or with non-JSON output) is retried once before failing.
 *
 * Stdout is captured and stderr is retained in a private file: opencode prints its session transcript — tool
 * call echo, progress lines, and the like — to stderr, and inheriting it
 * would bury the review under noise on every run. On a failed launch the
 * stderr tail is relayed so the error is still diagnosable (the Codex path
 * makes the same trade-off).
 *
 * The reviewer runs on a private standalone server from a fresh, empty,
 * non-repository directory (`buildOpencodeReviewEnv`), so nothing
 * branch-controlled loads: not the snapshot's or checkout's `AGENTS.md` or
 * `opencode.json`, and not a `.opencode/` directory. `OPENCODE_CONFIG_DIR`
 * points at that same empty directory, so no user-defined agents, commands,
 * plugins, or MCP servers from `~/.config/opencode` ride along either. That
 * directory is *config* only: opencode's credentials live in its data
 * directory (`~/.local/share/opencode/auth.json` on macOS), which
 * `OPENCODE_CONFIG_DIR` does not touch, so the provider auth the review needs
 * still resolves. Skills in `~/.agents/skills` are still discovered, but the
 * inline config denies the skill tool and every read outside the snapshot.
 */
export async function spawnOpencodeReview(
  prompt: string,
  effort: ReviewEffort,
  snapshotRoot: string,
  env: ReviewerEnv = process.env,
  options?: ReviewSpawnOptions,
): Promise<number> {
  const executable = requireReviewerExecutable("opencode", "OpenCode", env, options);
  if (executable === undefined) return 1;
  const reviewConfig = loadConfig().review;
  const model = options?.model ?? reviewConfig.opencodeModel;
  const outDir = mkdtempSync(path.join(tmpdir(), "agent-tool-opencode-"));
  try {
    return await relayReviewWithRetry(
      "opencode",
      async () => {
        const { result, exitCode, skippedSpawn } = await executeReviewerProcess(
          "opencode",
          executable,
          buildOpencodeReviewArgs(resolveOpencodeVariant(effort, reviewConfig.opencodeVariants), model),
          {
            input: prompt,
            timeoutMs: reviewConfig.timeoutMs,
            // Neutral cwd: opencode would otherwise load the snapshot's
            // branch-controlled config and instructions into the reviewer.
            cwd: outDir,
            env: buildOpencodeReviewEnv(env, snapshotRoot, outDir, model),
          },
        );
        return buildOpencodeAttempt(result, exitCode, skippedSpawn);
      },
      options?.onOutcome,
      options?.onAttempt,
      options?.writeOutput,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
