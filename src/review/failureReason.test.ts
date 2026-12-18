import { describe, expect, test } from "bun:test";
import type { ReviewerName } from "../userConfig";
import { classifyReviewerFailure } from "./failureReason";

function errno(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

describe("classifyReviewerFailure", () => {
  test("prioritizes structural runtime failures ahead of text matching", () => {
    expect(
      classifyReviewerFailure(
        "claude",
        { interrupted: true, error: errno("ETIMEDOUT") },
        { stderrText: "Credit balance too low" },
      ),
    ).toBe("interrupted");
    expect(
      classifyReviewerFailure("codex", { error: errno("EINTR") }),
    ).toBe("interrupted");
    expect(
      classifyReviewerFailure(
        "agy",
        { error: errno("ETIMEDOUT", "agy timed out after 600000 ms") },
        { stderrText: "HTTP 401 Unauthorized" },
      ),
    ).toBe("timeout");
    expect(
      classifyReviewerFailure("claude", { error: errno("ENOBUFS") }),
    ).toBe("output-limit");
    for (const code of ["ENOENT", "EACCES", "ENOTDIR"]) {
      expect(classifyReviewerFailure("opencode", { error: errno(code) })).toBe(
        "reviewer-unavailable",
      );
    }
  });

  test("classifies redacted quota and billing errors across all four adapters", () => {
    const cases: readonly [ReviewerName, string][] = [
      ["claude", "Credit balance is too low to access the API."],
      ["claude", "You've hit your limit · resets 5pm (UTC)"],
      ["codex", "ERROR: usage_limit_reached — You have hit your usage limit."],
      ["agy", "rpc error: code = ResourceExhausted desc = RESOURCE_EXHAUSTED: quota exceeded"],
      ["opencode", "Provider error: insufficient balance for model deepseek/deepseek-v4-pro"],
    ];
    for (const [reviewer, sample] of cases) {
      expect(classifyReviewerFailure(reviewer, {}, { stderrText: sample })).toBe("quota");
    }
  });

  test("classifies redacted authentication errors across all four adapters", () => {
    const cases: readonly [ReviewerName, string][] = [
      ["claude", "OAuth token has expired. Please run `claude login`."],
      ["claude", "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\"}}"],
      ["codex", "Error: refresh_token_reused; run `codex login` again."],
      ["agy", "UNAUTHENTICATED: not signed in to Antigravity"],
      ["opencode", "Error: Missing API key for provider deepseek (HTTP 401 Unauthorized)"],
    ];
    for (const [reviewer, sample] of cases) {
      expect(classifyReviewerFailure(reviewer, {}, { stderrText: sample })).toBe("auth");
    }
  });

  test("classifies context limits, output limits, invalid requests, and service errors", () => {
    expect(
      classifyReviewerFailure("claude", {}, { stderrText: "prompt is too long: 245000 tokens > 200000 maximum" }),
    ).toBe("context-limit");
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: "context_length_exceeded: maximum context length reached" }),
    ).toBe("context-limit");
    expect(
      classifyReviewerFailure("agy", {}, { structuredError: "Response exceeded max_output_tokens" }),
    ).toBe("output-limit");
    expect(
      classifyReviewerFailure("agy", {}, { structuredError: "invalid model: unknown-model" }),
    ).toBe("invalid-request");
    expect(
      classifyReviewerFailure("agy", {}, { stderrText: "unsupported effort 'max' for selected model" }),
    ).toBe("invalid-request");
    expect(
      classifyReviewerFailure("claude", {}, { stderrText: "HTTP 529 overloaded_error: Overloaded" }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: "rate_limit_exceeded" }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("claude", {}, { stderrText: "rate_limit_error" }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("agy", {}, { stderrText: "service_unavailable" }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("opencode", {}, { stderrText: "internal_server_error" }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("opencode", {}, { stderrText: "fetch failed: ECONNRESET" }),
    ).toBe("service-error");
    // Bare mentions of "usage limit" or "plan limit" without reached/exceeded stay reviewer-exit.
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: "Note: check usage limit docs\nfatal crash" }),
    ).toBe("reviewer-exit");
  });

  test("prefers structuredError over stderr and stdout, strips ANSI codes, and falls back to reviewer-exit", () => {
    expect(
      classifyReviewerFailure(
        "agy",
        {},
        { structuredError: "invalid model", stderrText: "HTTP 503 Service Unavailable" },
      ),
    ).toBe("invalid-request");
    expect(
      classifyReviewerFailure("claude", {}, { stdoutText: "\x1b[31mCredit balance too low\x1b[0m\n" }),
    ).toBe("quota");
    // Earlier recovered line does not beat a trailing final failure in the tail,
    // while rule priority (quota over HTTP 429) holds within the same line.
    expect(
      classifyReviewerFailure("claude", {}, { stderrText: "warn: token expired, retrying\nHTTP 503 Service Unavailable\n" }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: "insufficient_quota (HTTP 429)\n" }),
    ).toBe("quota");
    // Long review prose on stdout is not misclassified as an error when an unrelated crash occurs.
    expect(
      classifyReviewerFailure(
        "opencode",
        {},
        { stdoutText: "## Review\n\n- **Minor**: handle unauthorized and rate limit errors cleanly.\n" },
      ),
    ).toBe("reviewer-exit");
    // Structured API error status acts as fallback when error text is generic, while quota text wins over 429.
    expect(
      classifyReviewerFailure("claude", {}, { structuredError: "Request failed", apiErrorStatus: 401 }),
    ).toBe("auth");
    expect(
      classifyReviewerFailure("claude", {}, { structuredError: "Request failed", apiErrorStatus: 413 }),
    ).toBe("context-limit");
    expect(
      classifyReviewerFailure("claude", {}, { structuredError: "Request failed", apiErrorStatus: 529 }),
    ).toBe("service-error");
    expect(
      classifyReviewerFailure("claude", {}, { structuredError: "quota exceeded", apiErrorStatus: 429 }),
    ).toBe("quota");
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: "unexpected panic at worker.rs:42" }),
    ).toBe("reviewer-exit");
    // A prefix beyond the trailing error window (such as transcript commentary before an
    // unrelated crash) must not misclassify the failure as quota or auth.
    const commentaryThenCrash = [
      "Discussing plan limit, usage limit, and unauthorized handling in the PR diff.",
      ...Array.from({ length: 25 }, (_, i) => `step ${i}: reading source file`),
      "fatal: unexpected worker crash (code 137)",
    ].join("\n");
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: commentaryThenCrash }),
    ).toBe("reviewer-exit");
    const hugeDiffPrefix = `Credit balance too low\n${"x".repeat(4096)}\nunexpected crash\n`;
    expect(
      classifyReviewerFailure("codex", {}, { stderrText: hugeDiffPrefix }),
    ).toBe("reviewer-exit");
  });
});
