import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../config";
import { classifyReviewerFailure } from "./failureReason";
import { isRecord, parseTokenUsage, validModelId } from "./modelMetadata";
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
 * Antigravity CLI silently truncates a single `stream-json` user message past
 * ~190 KB, which would drop the trailing `## Instructions` and `VERDICT:` line
 * on large diffs. Keep the JSON-encoded `stream-json` user payload safely below
 * that ceiling and offload larger untrusted diffs to a read-only file allowed
 * through `read_file`.
 */
export const AGY_MAX_INLINE_PAYLOAD_BYTES = 150_000;

/** Producer of an offloaded prompt + untrusted diff file content when the inline payload is too large. */
export type OffloadDiffBuilder = (diffFile: string) => {
  readonly prompt: string;
  readonly diffContents: string;
};

/** Encode one `stream-json` user turn line for `agy --input-format stream-json`. */
export function encodeAgyStreamUserMessage(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

/**
 * Session-only Antigravity CLI (`--settings`) JSON confining the review to the
 * immutable snapshot (and, for oversized diffs, the single read-only diff file).
 * `Deny > Ask > Allow`, so denying commands, file writes, URLs, and MCP tools
 * overrides any broader allow rule in the user's global
 * `~/.gemini/antigravity-cli/settings.json`. Leaving `agentMode` empty and
 * `toolPermission` at `request-review` turns off `auto` mode and makes every
 * unlisted action (such as reading files outside the snapshot) fall back to
 * headless auto-deny (https://antigravity.google/docs/cli/headless#permissions-in-headless-mode),
 * while explicit `read_file` rules grant read access under both resolved and
 * symlinked temp spellings
 * (https://antigravity.google/docs/permissions#supported-cli-actions-and-matching-rules).
 */
export function buildAgyReviewSettings(
  snapshotRoot: string,
  extraReadFiles: readonly string[] = [],
): string {
  const candidates = [snapshotRoot, ...extraReadFiles].flatMap((entry) => {
    const normalized = path.resolve(entry).replaceAll("\\", "/");
    try {
      const resolved = realpathSync(entry).replaceAll("\\", "/");
      return [normalized, resolved];
    } catch {
      return [normalized];
    }
  });
  const allow = [...new Set(candidates)].map((target) => `read_file(${target})`);
  return JSON.stringify({
    agentMode: "",
    toolPermission: "request-review",
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    permissions: {
      allow,
      deny: [
        "command(*)",
        "unsandboxed(*)",
        "write_file(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
        "mcp(*)",
      ],
    },
  });
}

/**
 * Build the `agy` argv for a non-interactive review. Stream JSON on stdin and
 * stdout avoids argv length limits on large diffs while returning one machine-
 * readable terminal `result` event instead of TUI output.
 */
export function buildAgyReviewArgs(
  effort: ReviewEffort,
  snapshotRoot: string,
  model?: string | null,
  extraReadFiles: readonly string[] = [],
): string[] {
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    ...(model ? ["--model", model] : []),
    "--effort",
    effort,
    "--settings",
    buildAgyReviewSettings(snapshotRoot, extraReadFiles),
  ];
}

/**
 * Extract the terminal `result` event from `agy --output-format stream-json`
 * NDJSON output. Non-JSON lines are ignored so diagnostic noise cannot hide a
 * real result event; a missing or non-SUCCESS terminal result yields an empty
 * review and optional error message so the caller fails or retries cleanly.
 */
export function extractAgyStreamResult(stdout: string): {
  readonly status: string | null;
  readonly review: string;
  readonly error: string | null;
  readonly actualModel: string | null;
  readonly usage?: ReviewUsage;
} {
  let found: {
    status: string | null;
    review: string;
    error: string | null;
    actualModel: string | null;
    usage?: ReviewUsage;
  } = {
    status: null,
    review: "",
    error: null,
    actualModel: null,
  };
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.event === "init") {
      const nested = isRecord(parsed.init) ? parsed.init : null;
      const initModel =
        validModelId("agy", parsed.model) ??
        (nested ? validModelId("agy", nested.model) : null);
      if (initModel !== null) found = { ...found, actualModel: initModel };
      continue;
    }
    if (parsed.event !== "result") continue;
    const result = parsed.result;
    if (!isRecord(result)) continue;
    const status = typeof result.status === "string" ? result.status : null;
    const response = typeof result.response === "string" ? result.response : "";
    const error = typeof result.error === "string" ? result.error : null;
    const model =
      validModelId("agy", result.model) ??
      validModelId("agy", parsed.model) ??
      found.actualModel;
    const usage = parseTokenUsage(result.usage) ?? found.usage;
    found = {
      status,
      review: status === "SUCCESS" ? response : "",
      error,
      actualModel: model,
      ...(usage !== undefined ? { usage } : {}),
    };
  }
  return found;
}

/** Largest user settings file read for its default model; agy's own file is a few hundred bytes. */
const AGY_SETTINGS_MAX_BYTES = 256 * 1024;

/**
 * The default model in the user's Antigravity CLI settings
 * (`$HOME/.gemini/antigravity-cli/settings.json`, key `model`), which `agy`
 * runs when no `--model` is passed and then leaves out of its `init` event.
 * Only a regular file (not a link to one) of at most 256 KiB is read, and only
 * a name `validModelId` accepts is returned; anything else, including a missing `HOME`, yields null.
 */
export function readAgyDefaultModel(env: ReviewerEnv): string | null {
  const home = env.HOME;
  if (!home || !path.isAbsolute(home)) return null;
  const file = path.join(home, ".gemini", "antigravity-cli", "settings.json");
  let fd: number | undefined;
  try {
    // O_NOFOLLOW refuses a link as the file itself (its parent directories may still be links, as they
    // are for a dotfiles checkout); the checks and a bounded read use one descriptor, so the file cannot
    // be swapped or grown past the limit between them.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(AGY_SETTINGS_MAX_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) read = readSync(fd, buffer, length, buffer.length - length, null);
    if (length > AGY_SETTINGS_MAX_BYTES) return null;
    const parsed: unknown = JSON.parse(buffer.subarray(0, length).toString("utf8"));
    return isRecord(parsed) ? validModelId("agy", parsed.model) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The model an agy review ran: the stream's own report (`init.model`, present
 * when `--model` is passed), else the settings default read before the run
 * (null when `--model` was passed), but only when a `SUCCESS` result shows
 * agy ran a turn. A requested model the stream does not confirm, or a run that
 * failed or ended before agy chose a model, stays unrecorded.
 */
export function resolveAgyActualModel(
  stream: { readonly actualModel: string | null; readonly status: string | null },
  settingsDefault: string | null,
): string | null {
  if (stream.actualModel !== null) return stream.actualModel;
  return stream.status === "SUCCESS" ? settingsDefault : null;
}

/**
 * Run `agy` over an already-built review prompt in an empty neutral working
 * directory (so repository-controlled `AGENTS.md`, `GEMINI.md`, hooks, MCP
 * configs, and skills never load) and relay the terminal response. When the
 * JSON-encoded user message exceeds `AGY_MAX_INLINE_PAYLOAD_BYTES` and an
 * `offload` builder is provided, the untrusted diff envelope is written to a
 * sibling read-only `diff.patch` (keeping `cwd` empty) and allowed via an
 * explicit `read_file` entry. User-global `~/.gemini/` rules, skills, hooks,
 * and plugins still load because `agy` has no `--safe-mode` flag; `--settings`
 * denies commands, writes, URLs, and MCP tools over any user-global allow rules.
 */
export async function spawnAgyReview(
  prompt: string,
  effort: ReviewEffort,
  snapshotRoot: string,
  env: ReviewerEnv = process.env,
  offload?: OffloadDiffBuilder,
  maxInlinePayloadBytes = AGY_MAX_INLINE_PAYLOAD_BYTES,
  options?: ReviewSpawnOptions,
): Promise<number> {
  const executable = requireReviewerExecutable("agy", "Antigravity CLI (`agy`)", env, options);
  if (executable === undefined) return 1;
  // Load config before creating the temp directory so a bad config never leaks it.
  const reviewConfig = loadConfig().review;
  const model = options?.model !== undefined ? options.model : reviewConfig.agyModel;
  const workDir = mkdtempSync(path.join(tmpdir(), "agent-tool-agy-"));
  const cwdDir = path.join(workDir, "cwd");
  mkdirSync(cwdDir);
  try {
    let streamInput = encodeAgyStreamUserMessage(prompt);
    const extraReadFiles: string[] = [];
    if (Buffer.byteLength(streamInput, "utf8") > maxInlinePayloadBytes) {
      if (offload) {
        const diffFile = path.join(realpathSync(workDir), "diff.patch");
        const offloaded = offload(diffFile);
        writeFileSync(diffFile, offloaded.diffContents, { mode: 0o444 });
        extraReadFiles.push(diffFile);
        streamInput = encodeAgyStreamUserMessage(offloaded.prompt);
      }
      const finalBytes = Buffer.byteLength(streamInput, "utf8");
      if (finalBytes > maxInlinePayloadBytes) {
        process.stderr.write(
          `agy review warning: stream-json payload is ${finalBytes} bytes (above ${maxInlinePayloadBytes} bytes) and may be truncated by Antigravity CLI.\n`,
        );
      }
    }
    // Read once, before the run, so an edit made during a long review is not credited to it.
    const settingsDefault = model ? null : readAgyDefaultModel(env);
    return await relayReviewWithRetry(
      "agy",
      async () => {
        const { result, exitCode, skippedSpawn } = await executeReviewerProcess(
          "agy",
          executable,
          buildAgyReviewArgs(effort, snapshotRoot, model, extraReadFiles),
          {
            input: streamInput,
            timeoutMs: reviewConfig.timeoutMs,
            // Always an empty directory, even when diff.patch is written beside it,
            // so agy never loads branch-controlled AGENTS.md, GEMINI.md, hooks, MCP, or skills.
            cwd: cwdDir,
            env,
          },
        );
        const stream = extractAgyStreamResult(result.stdout ?? "");
        const parsed = { ...stream, actualModel: resolveAgyActualModel(stream, settingsDefault) };
        const usageField = parsed.usage !== undefined ? { usage: parsed.usage } : {};
        if (exitCode !== 0) {
          if (parsed.error) process.stderr.write(`agy review error: ${parsed.error}\n`);
          return {
            exitCode,
            review: "",
            actualModel: parsed.actualModel,
            ...usageField,
            ...(skippedSpawn ? { skippedSpawn: true } : {}),
            failureReason: classifyReviewerFailure("agy", result, {
              structuredError: parsed.error,
              stderrText: result.stderrTail,
              stdoutText: parsed.status === null ? result.stdout : undefined,
            }),
          };
        }
        if (parsed.status !== null && parsed.status !== "SUCCESS") {
          if (parsed.error) process.stderr.write(`agy review error: ${parsed.error}\n`);
          return {
            exitCode: 1,
            review: "",
            actualModel: parsed.actualModel,
            ...usageField,
            failureReason: classifyReviewerFailure("agy", result, {
              structuredError: parsed.error,
              stderrText: result.stderrTail,
            }),
          };
        }
        return { exitCode: 0, review: parsed.review, actualModel: parsed.actualModel, ...usageField };
      },
      options?.onOutcome,
      options?.onAttempt,
      options?.writeOutput,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
