import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ReviewAttemptMetadata, ReviewAttemptRecord, ReviewerEnv, ReviewOutcome } from "./runReview";
import { extractClaudeJsonResult, spawnClaudeReview } from "./solicitClaudeCodeReview";

/**
 * Exercise the real spawn path against a stub `claude`, so the wiring between
 * `--output-format json`, model/usage extraction, and the verdict gate is
 * covered rather than assumed.
 */
const stubDir = mkdtempSync(path.join(tmpdir(), "agent-tool-claude-stub-"));

// The stub shells out to `cat`, so the system paths have to stay reachable.
// They are also where a real `claude` is *not* installed, which is what lets the
// missing-CLI case below be genuine rather than staged.
const SYSTEM_PATH = ["/bin", "/usr/bin"].join(path.delimiter);

/** An environment that finds the stub `claude`. */
const stubEnv: ReviewerEnv = {
  PATH: [stubDir, SYSTEM_PATH].join(path.delimiter),
};

/** An environment with no `claude` on it at all. */
const bareEnv: ReviewerEnv = { PATH: SYSTEM_PATH };
const cwdPath = path.join(stubDir, "cwd");
const argvPath = path.join(stubDir, "argv");
const countPath = path.join(stubDir, "count");

function claudeJson(
  result: string,
  extra: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result,
    ...extra,
  })}\n`;
}

/**
 * Install a stub `claude` that prints `stdout` (raw JSON or plain text) and
 * exits with `exitCode`.
 */
function stubClaudeRaw(stdout: string, exitCode = 0): void {
  const payloadPath = path.join(stubDir, "payload");
  rmSync(countPath, { force: true });
  writeFileSync(payloadPath, stdout);
  const script = [
    "#!/bin/sh",
    "cat > /dev/null", // drain the prompt on stdin, as the real CLI does
    `pwd > ${JSON.stringify(cwdPath)}`,
    `printf '%s' "$*" > ${JSON.stringify(argvPath)}`,
    `echo x >> ${JSON.stringify(countPath)}`,
    `cat ${JSON.stringify(payloadPath)}`,
    `exit ${exitCode}`,
  ].join("\n");
  const stubPath = path.join(stubDir, "claude");
  writeFileSync(stubPath, script);
  chmodSync(stubPath, 0o755);
}

function stubClaude(result: string, exitCode = 0, extra: Record<string, unknown> = {}): void {
  stubClaudeRaw(claudeJson(result, extra), exitCode);
}

/**
 * Install a stub `claude` that flakes exactly once — the observed failure mode:
 * a bare intent sentence under a success exit — and reviews properly when
 * called again.
 */
function stubFlakyClaude(review: string): void {
  const payloadPath = path.join(stubDir, "payload");
  const flakyPath = path.join(stubDir, "flaky-payload");
  const markerPath = path.join(stubDir, "flaked-once");
  rmSync(markerPath, { force: true });
  rmSync(countPath, { force: true });
  writeFileSync(payloadPath, claudeJson(review));
  writeFileSync(flakyPath, claudeJson("I'll review this PR diff using the project's guidelines.\n"));
  const script = [
    "#!/bin/sh",
    "cat > /dev/null",
    `pwd > ${JSON.stringify(cwdPath)}`,
    `echo x >> ${JSON.stringify(countPath)}`,
    `if [ -f ${JSON.stringify(markerPath)} ]; then`,
    `  cat ${JSON.stringify(payloadPath)}`,
    "else",
    `  touch ${JSON.stringify(markerPath)}`,
    `  cat ${JSON.stringify(flakyPath)}`,
    "fi",
  ].join("\n");
  const stubPath = path.join(stubDir, "claude");
  writeFileSync(stubPath, script);
  chmodSync(stubPath, 0o755);
}

afterAll(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

describe("extractClaudeJsonResult", () => {
  test("extracts review text, primary model, token usage, and cost from captured JSON output", () => {
    // Redacted payload matching `claude --print --output-format json`.
    const payload = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      api_error_status: null,
      result: "## Review\n\nLooks clean.\n\nVERDICT: CLEAN\n",
      total_cost_usd: 0.0163938,
      usage: {
        input_tokens: 2,
        output_tokens: 4,
        cache_read_input_tokens: 649,
        cache_creation_input_tokens: 2022,
      },
      modelUsage: {
        "claude-opus-5-5": {
          inputTokens: 2,
          outputTokens: 4,
          cacheReadInputTokens: 649,
          cacheCreationInputTokens: 2022,
          costUSD: 0.0163938,
          canonicalModel: "claude-opus-5-5",
        },
      },
    });

    expect(extractClaudeJsonResult(payload)).toEqual({
      status: "success",
      subtype: "success",
      apiErrorStatus: null,
      review: "## Review\n\nLooks clean.\n\nVERDICT: CLEAN\n",
      actualModel: "claude-opus-5-5",
      usage: {
        inputTokens: 2,
        outputTokens: 4,
        cacheReadTokens: 649,
        cacheCreationTokens: 2022,
      },
      costUsd: 0.0163938,
    });
  });

  test("picks the primary model from multi-key modelUsage and supports JSON array output", () => {
    const payload = JSON.stringify([
      { type: "system", subtype: "init" },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "VERDICT: CLEAN\n",
        modelUsage: {
          "claude-haiku-4-5": { inputTokens: 500, outputTokens: 20, costUSD: 0.001 },
          "claude-opus-5-5": { inputTokens: 1000, outputTokens: 300, costUSD: 0.045, canonicalModel: "claude-opus-5-5" },
        },
      },
    ]);

    const parsed = extractClaudeJsonResult(payload);
    expect(parsed.status).toBe("success");
    if (parsed.status === "success") {
      expect(parsed.actualModel).toBe("claude-opus-5-5");
      expect(parsed.review).toBe("VERDICT: CLEAN\n");
    }
  });

  test("captures structured errors (including errors[] fallback) and rejects non-JSON output", () => {
    const errorPayload = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      api_error_status: 429,
      result: "Credit balance is too low",
      total_cost_usd: 0,
    });
    expect(extractClaudeJsonResult(errorPayload)).toEqual({
      status: "error",
      subtype: "error_during_execution",
      apiErrorStatus: 429,
      errorText: "Credit balance is too low",
      actualModel: null,
      costUsd: 0,
    });

    const errorsArrayPayload = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["OAuth token has expired", "Please run claude login"],
    });
    expect(extractClaudeJsonResult(errorsArrayPayload)).toEqual({
      status: "error",
      subtype: "error_during_execution",
      apiErrorStatus: null,
      errorText: "OAuth token has expired\nPlease run claude login",
      actualModel: null,
    });

    expect(extractClaudeJsonResult("plain text without json\n")).toEqual({
      status: "unparsed",
    });
  });
});

describe("spawnClaudeReview", () => {
  test("accepts a JSON review that ends with a verdict", async () => {
    stubClaude("## Review\n\n- Minor: `a.ts:1` naming.\n\nVERDICT: MINOR\n", 0, {
      total_cost_usd: 0.025,
      usage: { input_tokens: 100, output_tokens: 50 },
      modelUsage: { "claude-opus-5-5": { inputTokens: 100, outputTokens: 50, costUSD: 0.025 } },
    });

    const attempts: { attempt: ReviewAttemptRecord; meta: ReviewAttemptMetadata }[] = [];
    expect(
      await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv, {
        onAttempt: (attempt, meta) => { attempts.push({ attempt, meta }); },
      }),
    ).toBe(0);
    expect(realpathSync(readFileSync(cwdPath, "utf8").trim())).toBe(realpathSync(stubDir));
    expect(readFileSync(argvPath, "utf8")).toContain("--output-format json");
    expect(attempts).toEqual([
      {
        attempt: { durationMs: expect.any(Number), outcome: { status: "reviewed", verdict: "MINOR" } },
        meta: {
          actualModel: "claude-opus-5-5",
          usage: { inputTokens: 100, outputTokens: 50 },
          costUsd: 0.025,
        },
      },
    ]);
  });

  test("rejects a bare intent sentence despite a success exit", async () => {
    stubClaude("I'll review this PR diff using the project's guidelines.\n");

    expect(await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv)).toBe(1);
  });

  test("recovers when the degenerate output does not repeat", async () => {
    stubFlakyClaude("## Review\n\nLooks fine.\n\nVERDICT: CLEAN\n");

    expect(await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv)).toBe(0);
    expect(existsSync(path.join(stubDir, "flaked-once"))).toBe(true);
  });

  test("rejects empty result or non-JSON stdout despite exit 0", async () => {
    stubClaude("");
    expect(await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv)).toBe(1);

    stubClaudeRaw("not json at all\n", 0);
    expect(await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv)).toBe(1);
    expect(readFileSync(countPath, "utf8").trim().split("\n")).toHaveLength(2);
  });

  test("fails without retrying when JSON reports is_error even on exit 0", async () => {
    stubClaudeRaw(
      claudeJson("Credit balance is too low", {
        is_error: true,
        subtype: "error_during_execution",
        api_error_status: 400,
      }),
      0,
    );
    const outcomes: ReviewOutcome[] = [];
    expect(
      await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(1);
    expect(readFileSync(countPath, "utf8").trim().split("\n")).toHaveLength(1);
    expect(outcomes).toEqual([{ status: "failed", reason: "quota" }]);
  });

  test("passes through a nonzero plain-text crash and relays parsed review on nonzero exit", async () => {
    stubClaudeRaw("Credit balance too low\n", 2);

    const outcomes: ReviewOutcome[] = [];
    expect(
      await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(2);
    expect(outcomes).toEqual([{ status: "failed", reason: "quota" }]);

    // If Claude printed a successful JSON review but then exited nonzero, preserve the exit code.
    stubClaude("Finished before crashing\nVERDICT: CLEAN\n", 3);
    expect(await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv)).toBe(3);
  });

  test("reports failure when the CLI is missing entirely", async () => {
    stubClaude("VERDICT: CLEAN");

    expect(await spawnClaudeReview("prompt", "xhigh", stubDir, bareEnv)).not.toBe(0);
  });

  test("passes an explicit model override ahead of agent-tool.json and reports outcome verdict", async () => {
    const configPath = path.join(stubDir, "agent-tool.json");
    writeFileSync(
      configPath,
      JSON.stringify({ schemaVersion: 1, review: { claudeModel: "claude-sonnet-4" } }),
    );
    stubClaude("## Review\n\n**VERDICT: MINOR.**\n", 0, {
      modelUsage: { "claude-opus-4-6": { inputTokens: 10, outputTokens: 5, costUSD: 0.01 } },
    });
    const previous = process.env.AGENT_TOOL_CONFIG;
    process.env.AGENT_TOOL_CONFIG = configPath;
    try {
      const outcomes: unknown[] = [];
      expect(
        await spawnClaudeReview("prompt", "xhigh", stubDir, stubEnv, {
          model: "claude-opus-4-6",
          onOutcome: (outcome) => { outcomes.push(outcome); },
        }),
      ).toBe(0);
      expect(readFileSync(argvPath, "utf8")).toContain("--model claude-opus-4-6");
      expect(outcomes).toEqual([{ status: "reviewed", verdict: "MINOR" }]);
    } finally {
      if (previous === undefined) delete process.env.AGENT_TOOL_CONFIG;
      else process.env.AGENT_TOOL_CONFIG = previous;
    }
  });
});
