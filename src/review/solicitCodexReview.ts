import { reviewExecutable } from "./executable";
import { loadConfig } from "../config";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  MAX_BUFFER_BYTES,
  resolveReviewContext,
  spawnExitCode,
} from "../git/prContext";
import { withPinnedReviewInput } from "./pinnedReviewInput";
import {
  DEFAULT_CODEX_EFFORT,
  type ReviewEffort,
  resolveReviewEffort,
} from "./reviewEffort";
import { buildReviewPrompt, CODEX_ACCESS_NOTE } from "./reviewPrompt";
import { type ReviewerEnv, type ReviewSpawnOptions, relayReviewWithRetry } from "./runReview";
import { withReviewDiagnostics } from "./diagnostics";
import { spawnReviewer } from "./reviewerProcess";
import { assertReviewerEnabled } from "../userConfig";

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
    "--output-last-message",
    lastMessageFile,
    "-",
  ];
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
  const codexExecutable = reviewExecutable("codex", env);
  if (codexExecutable === undefined) {
    process.stderr.write("Codex executable unavailable outside the repository.\n");
    return 1;
  }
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
        const result = await withReviewDiagnostics("codex", fd => spawnReviewer(
          codexExecutable,
          buildCodexReviewArgs(
            effort,
            lastMessageFile,
            snapshotRoot,
            codexRuntimeRoot,
            model,
          ),
          {
            stderr: fd,
            input: prompt,
            maxBuffer: MAX_BUFFER_BYTES,
            timeoutMs: reviewConfig.timeoutMs,
            // Codex loads project AGENTS.md from its cwd. Keep cwd neutral and
            // grant read-only access to the reviewed repository explicitly.
            cwd: outDir,
            env,
          },
        ));
        const exitCode = spawnExitCode("codex", result);
        return { exitCode, review: readLastMessage(lastMessageFile) };
      },
      options?.onOutcome,
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * Ask the local `codex` CLI to review the current branch's diff. Branch/PR/base
 * are derived from git + GitHub; when the branch has no PR yet the diff is
 * taken against the default branch, so a review can run before the PR is
 * opened. The effort level defaults to `high` for Codex.
 */
export function solicitCodexReview(
  rootDir: string,
  effortArg?: string,
): Promise<number> {
  assertReviewerEnabled("codex");
  const effort = resolveReviewEffort(effortArg, DEFAULT_CODEX_EFFORT);
  const context = resolveReviewContext();
  return withPinnedReviewInput(rootDir, context, (input) => {
    const prompt = buildReviewPrompt({
      context,
      diff: input.diff,
      reviewInstructions: input.reviewInstructions,
      accessNote: CODEX_ACCESS_NOTE,
      repositoryRoot: input.snapshotRoot,
      generatedFiles: input.generatedFiles,
    });

    return spawnCodexReview(prompt, effort, input.snapshotRoot);
  });
}
