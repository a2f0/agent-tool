import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  ReviewAttemptMetadata,
  ReviewAttemptRecord,
  ReviewerEnv,
  ReviewOutcome,
} from "./runReview";
import {
  extractOpencodeJsonEvents,
  spawnOpencodeReview,
} from "./solicitOpencodeReview";

/**
 * Exercise the real spawn path against a stub `opencode` that behaves like the
 * real `opencode run`: TUI noise on stderr, the final message on stdout, and
 * stdin carrying the prompt. The stub also records its cwd and the confinement
 * environment, so the tests pin down that the reviewer runs *outside* the
 * snapshot with the inline config and empty config dir in place.
 */
const stubDir = mkdtempSync(path.join(tmpdir(), "agent-tool-opencode-stub-"));

// The stub shells out to `cat`, so the system paths have to stay reachable.
// They are also where a real `opencode` is *not* installed, which is what lets
// the missing-CLI case below be genuine rather than staged.
const SYSTEM_PATH = ["/bin", "/usr/bin"].join(path.delimiter);

/** An environment that finds the stub `opencode`. */
const stubEnv: ReviewerEnv = {
  PATH: [stubDir, SYSTEM_PATH].join(path.delimiter),
};

/** An environment with no `opencode` on it at all. */
const bareEnv: ReviewerEnv = { PATH: SYSTEM_PATH };

const cwdPath = path.join(stubDir, "cwd");
const configPath = path.join(stubDir, "config-content");
const configDirPath = path.join(stubDir, "config-dir");
const argvPath = path.join(stubDir, "argv");
const isolationPath = path.join(stubDir, "isolation");

function opencodeTextNdjson(
  text: string,
  extraEvents: readonly Record<string, unknown>[] = [],
): string {
  const events: Record<string, unknown>[] = [
    {
      type: "text",
      timestamp: 1780961222100,
      sessionID: "ses_test",
      part: { id: "prt_1", type: "text", text },
    },
    ...extraEvents,
  ];
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

/**
 * Install a stub `opencode` that prints raw `stdout` (NDJSON or plain text) and
 * exits with `exitCode`.
 */
function stubOpencodeRaw(stdout: string, exitCode = 0): void {
  const payloadPath = path.join(stubDir, "payload");
  writeFileSync(payloadPath, stdout);
  const script = [
    "#!/bin/sh",
    "cat > /dev/null", // drain the prompt on stdin, as the real CLI does
    `pwd > ${JSON.stringify(cwdPath)}`,
    `printf '%s' "$OPENCODE_CONFIG_CONTENT" > ${JSON.stringify(configPath)}`,
    `printf '%s' "$OPENCODE_CONFIG_DIR" > ${JSON.stringify(configDirPath)}`,
    `printf '%s' "$*" > ${JSON.stringify(argvPath)}`,
    `printf '%s\\n' "$PWD" "\${OPENCODE_DISABLE_CLAUDE_CODE-unset}" "\${OPENCODE_DISABLE_PROJECT_CONFIG-unset}" "\${OPENCODE_CONFIG-unset}" > ${JSON.stringify(isolationPath)}`,
    "echo 'stderr noise' >&2",
    `cat ${JSON.stringify(payloadPath)}`,
    `exit ${exitCode}`,
  ].join("\n");
  const stubPath = path.join(stubDir, "opencode");
  writeFileSync(stubPath, script);
  chmodSync(stubPath, 0o755);
}

function stubOpencode(
  text: string,
  exitCode = 0,
  extraEvents: readonly Record<string, unknown>[] = [],
): void {
  stubOpencodeRaw(opencodeTextNdjson(text, extraEvents), exitCode);
}

/**
 * Install a stub `opencode` that flakes exactly once — the observed failure
 * mode: a bare intent sentence under a success exit — and reviews properly
 * when called again.
 */
function stubFlakyOpencode(review: string): void {
  const payloadPath = path.join(stubDir, "payload");
  const flakyPath = path.join(stubDir, "flaky-payload");
  const markerPath = path.join(stubDir, "flaked-once");
  rmSync(markerPath, { force: true });
  writeFileSync(payloadPath, opencodeTextNdjson(review));
  writeFileSync(
    flakyPath,
    opencodeTextNdjson("I'll review this PR diff using the project's guidelines.\n"),
  );
  const script = [
    "#!/bin/sh",
    "cat > /dev/null",
    `if [ -f ${JSON.stringify(markerPath)} ]; then`,
    `  cat ${JSON.stringify(payloadPath)}`,
    "else",
    `  touch ${JSON.stringify(markerPath)}`,
    `  cat ${JSON.stringify(flakyPath)}`,
    "fi",
  ].join("\n");
  const stubPath = path.join(stubDir, "opencode");
  writeFileSync(stubPath, script);
  chmodSync(stubPath, 0o755);
}

afterAll(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

describe("extractOpencodeJsonEvents", () => {
  test("extracts text parts, updates duplicate part ids, sums step usage/cost, and resolves model", () => {
    const stdout = [
      "non-json startup banner",
      JSON.stringify({
        type: "step_start",
        sessionID: "ses_1",
        providerID: "deepseek",
        modelID: "deepseek-v4-pro",
        part: { type: "step-start" },
      }),
      JSON.stringify({
        type: "text",
        part: { id: "prt_1", type: "text", text: "Inspecting files..." },
      }),
      JSON.stringify({
        type: "text",
        part: { id: "prt_1", type: "text", text: "Checked src/a.ts." },
      }),
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          reason: "tool-calls",
          cost: 0.004,
          tokens: { input: 1000, output: 40, reasoning: 10, cache: { read: 200, write: 50 } },
        },
      }),
      JSON.stringify({
        type: "text",
        part: { id: "prt_2", type: "text", text: "## Review\n\nVERDICT: CLEAN\n" },
      }),
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          reason: "stop",
          cost: 0.006,
          tokens: { input: 500, output: 60, cache: { read: 300, write: 0 } },
        },
      }),
    ].join("\n");

    const parsed = extractOpencodeJsonEvents(stdout);
    expect(parsed).toEqual({
      parsedAnyEvent: true,
      review: "Checked src/a.ts.\n## Review\n\nVERDICT: CLEAN\n",
      actualModel: "deepseek/deepseek-v4-pro",
      usage: {
        inputTokens: 1500,
        outputTokens: 100,
        cacheReadTokens: 500,
        cacheCreationTokens: 50,
      },
      costUsd: 0.01,
      error: null,
      apiErrorStatus: null,
    });
  });

  test("extracts structured error events and status codes, and marks plain text as unparsed", () => {
    const errorStream = JSON.stringify({
      type: "error",
      sessionID: "ses_1",
      error: {
        name: "APIError",
        data: { message: "Balance is insufficient", statusCode: 402 },
      },
    });
    expect(extractOpencodeJsonEvents(errorStream)).toEqual({
      parsedAnyEvent: true,
      review: "",
      actualModel: null,
      error: "APIError: Balance is insufficient",
      apiErrorStatus: 402,
    });

    expect(extractOpencodeJsonEvents("plain text crash\n")).toEqual({
      parsedAnyEvent: false,
      review: "",
      actualModel: null,
      error: null,
      apiErrorStatus: null,
    });

    expect(
      extractOpencodeJsonEvents(
        JSON.stringify({ type: "error", error: { data: { statusCode: 503 } } }),
      ),
    ).toEqual({
      parsedAnyEvent: true,
      review: "",
      actualModel: null,
      error: "OpenCode error (HTTP 503)",
      apiErrorStatus: 503,
    });

    expect(extractOpencodeJsonEvents(JSON.stringify({ type: "error" }))).toEqual({
      parsedAnyEvent: true,
      review: "",
      actualModel: null,
      error: "OpenCode reported an error event",
      apiErrorStatus: null,
    });
  });
});

describe("spawnOpencodeReview", () => {
  test("accepts a JSON review that ends with a verdict and forwards model/usage/cost metadata", async () => {
    stubOpencode("## Review\n\n- Minor: `a.ts:1` naming.\n\nVERDICT: MINOR\n", 0, [
      {
        type: "step_finish",
        part: {
          type: "step-finish",
          reason: "stop",
          model: "deepseek/deepseek-v4-pro",
          cost: 0.015,
          tokens: { input: 800, output: 120, cache: { read: 400, write: 25 } },
        },
      },
    ]);

    const attempts: { attempt: ReviewAttemptRecord; meta: ReviewAttemptMetadata }[] = [];
    expect(
      await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
        onAttempt: (attempt, meta) => { attempts.push({ attempt, meta }); },
      }),
    ).toBe(0);
    expect(readFileSync(argvPath, "utf8")).toContain("--format json");
    expect(attempts).toEqual([
      {
        attempt: {
          durationMs: expect.any(Number),
          outcome: { status: "reviewed", verdict: "MINOR" },
        },
        meta: {
          actualModel: "deepseek/deepseek-v4-pro",
          usage: {
            inputTokens: 800,
            outputTokens: 120,
            cacheReadTokens: 400,
            cacheCreationTokens: 25,
          },
          costUsd: 0.015,
        },
      },
    ]);
  });

  test("wires the effort level into the model's variant, xhigh collapsing onto max", async () => {
    stubOpencode("## Review\n\nAll good.\n\nVERDICT: CLEAN\n");

    expect(await spawnOpencodeReview("prompt", "xhigh", stubDir, stubEnv)).toBe(0);
    expect(readFileSync(argvPath, "utf8").trim()).toContain("--model deepseek/deepseek-v4-pro#max");

    expect(await spawnOpencodeReview("prompt", "low", stubDir, stubEnv)).toBe(0);
    expect(readFileSync(argvPath, "utf8").trim()).toContain("--model deepseek/deepseek-v4-pro#low");
  });

  test("runs on a private server with PWD and outside config pinned", async () => {
    stubOpencode("## Review\n\nAll good.\n\nVERDICT: CLEAN\n");

    const env = { ...stubEnv, PWD: "/work/checkout", OPENCODE_CONFIG: "/work/checkout/opencode.json" };
    expect(await spawnOpencodeReview("prompt", "high", stubDir, env)).toBe(0);
    expect(readFileSync(argvPath, "utf8").trim().split(" ")).toContain("--standalone");
    const [pwd, claude, project, extraConfig] = readFileSync(isolationPath, "utf8").split("\n");
    expect(pwd?.split("/").pop()).toBe(readFileSync(cwdPath, "utf8").trim().split("/").pop());
    expect([claude, project, extraConfig]).toEqual(["1", "1", "unset"]);
  });

  test("runs from a neutral cwd, not the snapshot", async () => {
    stubOpencode("## Review\n\nAll good.\n\nVERDICT: CLEAN\n");

    expect(await spawnOpencodeReview("prompt", "high", stubDir, stubEnv)).toBe(0);
    // The outDir is removed after the review, so compare basenames (immune to
    // the macOS /var vs /private/var symlink spelling) rather than realpaths.
    const cwd = readFileSync(cwdPath, "utf8").trim();
    expect(cwd.split("/").pop()?.startsWith("agent-tool-opencode-")).toBe(true);
    expect(cwd.split("/").pop()).not.toBe(stubDir.split("/").pop());
  });

  test("ships the confinement config and an empty config dir", async () => {
    stubOpencode("## Review\n\nAll good.\n\nVERDICT: CLEAN\n");

    expect(await spawnOpencodeReview("prompt", "high", stubDir, stubEnv)).toBe(0);
    const config = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(config) as {
      agent: Record<
        string,
        {
          permission: {
            edit: string;
            bash: string;
            webfetch: string;
            external_directory: Record<string, string>;
          };
        }
      >;
    };
    const permission = parsed.agent["agent-tool-review"]?.permission ?? {
      edit: "allow",
      bash: "allow",
      webfetch: "allow",
      external_directory: { "*": "allow" },
    };

    expect(permission.edit).toBe("deny");
    expect(permission.bash).toBe("deny");
    expect(permission.webfetch).toBe("deny");
    expect(permission.external_directory["*"]).toBe("deny");
    expect(config).toContain(`${stubDir}/**`);
    const configDir = readFileSync(configDirPath, "utf8");
    expect(configDir.split("/").pop()).toBe(
      readFileSync(cwdPath, "utf8").trim().split("/").pop(),
    );
  });

  test("rejects a bare intent sentence despite a success exit", async () => {
    // The regression: opencode exits 0 having only announced what it would do.
    stubOpencode("I'll review this PR diff using the project's guidelines.\n");

    expect(await spawnOpencodeReview("prompt", "high", stubDir, stubEnv)).toBe(1);
  });

  test("recovers when the degenerate output does not repeat", async () => {
    // The observed flake is stochastic; one retry should absorb it.
    stubFlakyOpencode("## Review\n\nLooks fine.\n\nVERDICT: CLEAN\n");

    expect(await spawnOpencodeReview("prompt", "high", stubDir, stubEnv)).toBe(0);
    expect(existsSync(path.join(stubDir, "flaked-once"))).toBe(true);
  });

  test("rejects empty or non-JSON output despite a success exit", async () => {
    stubOpencodeRaw("");
    expect(await spawnOpencodeReview("prompt", "high", stubDir, stubEnv)).toBe(1);

    stubOpencodeRaw("plain text without json\nVERDICT: CLEAN\n");
    expect(await spawnOpencodeReview("prompt", "high", stubDir, stubEnv)).toBe(1);
  });

  test("fails without retrying when NDJSON emits an error event even on exit 0", async () => {
    const countPath = path.join(stubDir, "err-count");
    rmSync(countPath, { force: true });
    const payload = `${JSON.stringify({
      type: "error",
      error: { name: "APIError", data: { message: "Balance is insufficient", statusCode: 402 } },
    })}\n`;
    const payloadPath = path.join(stubDir, "err-payload");
    writeFileSync(payloadPath, payload);
    const stubPath = path.join(stubDir, "opencode");
    writeFileSync(
      stubPath,
      `#!/bin/sh\ncat > /dev/null\necho x >> ${JSON.stringify(countPath)}\ncat ${JSON.stringify(payloadPath)}\nexit 0\n`,
      { mode: 0o755 },
    );
    const outcomes: ReviewOutcome[] = [];
    expect(
      await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(1);
    expect(readFileSync(countPath, "utf8").trim().split("\n")).toHaveLength(1);
    expect(outcomes).toEqual([{ status: "failed", reason: "quota" }]);

    // Status-only error event on exit 0 also fails without retrying and classifies the HTTP status.
    rmSync(countPath, { force: true });
    writeFileSync(
      payloadPath,
      `${JSON.stringify({ type: "error", error: { data: { statusCode: 503 } } })}\n`,
    );
    outcomes.length = 0;
    expect(
      await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(1);
    expect(readFileSync(countPath, "utf8").trim().split("\n")).toHaveLength(1);
    expect(outcomes).toEqual([{ status: "failed", reason: "service-error" }]);

    // Transient error followed by a recovered complete review with verdict on exit 0 succeeds.
    const recoveredPayload = [
      JSON.stringify({ type: "error", error: { name: "TransientError", data: { statusCode: 503 } } }),
      JSON.stringify({
        type: "text",
        part: { id: "prt_ok", type: "text", text: "## Review\n\nRecovered cleanly.\n\nVERDICT: CLEAN\n" },
      }),
    ].join("\n") + "\n";
    stubOpencodeRaw(recoveredPayload, 0);
    outcomes.length = 0;
    expect(
      await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(0);
    expect(outcomes).toEqual([{ status: "reviewed", verdict: "CLEAN" }]);
  });

  test("passes through a nonzero plain-text crash and classifies structured JSON errors on nonzero exit", async () => {
    stubOpencodeRaw("Credit balance too low\n", 2);
    const outcomes: ReviewOutcome[] = [];
    expect(
      await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(2);
    expect(outcomes).toEqual([{ status: "failed", reason: "quota" }]);

    stubOpencodeRaw(
      `${JSON.stringify({
        type: "error",
        error: { name: "AuthError", data: { message: "Missing API key", statusCode: 401 } },
      })}\n`,
      3,
    );
    outcomes.length = 0;
    expect(
      await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
        onOutcome: (outcome) => { outcomes.push(outcome); },
      }),
    ).toBe(3);
    expect(outcomes).toEqual([{ status: "failed", reason: "auth" }]);
  });

  test("reports failure when the CLI is missing entirely", async () => {
    stubOpencode("VERDICT: CLEAN"); // installed, but not on bareEnv's PATH

    // Missing executables may be ENOENT (1) or a runtime launch failure (127).
    expect(await spawnOpencodeReview("prompt", "high", stubDir, bareEnv)).not.toBe(0);
  });

  test("passes an explicit model override into argv and inline config ahead of agent-tool.json", async () => {
    const policyConfigPath = path.join(stubDir, "agent-tool.json");
    writeFileSync(
      policyConfigPath,
      JSON.stringify({ schemaVersion: 1, review: { opencodeModel: "deepseek/deepseek-v4-pro" } }),
    );
    stubOpencode("## Review\n\nVERDICT: **SUGGESTION**\n");
    const previous = process.env.AGENT_TOOL_CONFIG;
    process.env.AGENT_TOOL_CONFIG = policyConfigPath;
    try {
      const outcomes: unknown[] = [];
      expect(
        await spawnOpencodeReview("prompt", "high", stubDir, stubEnv, {
          model: "openai/gpt-5.5",
          onOutcome: (outcome) => { outcomes.push(outcome); },
        }),
      ).toBe(0);
      expect(readFileSync(argvPath, "utf8")).toContain("--model openai/gpt-5.5#high");
      const inline = JSON.parse(readFileSync(configPath, "utf8")) as {
        agent: Record<string, { model: string }>;
      };
      expect(inline.agent["agent-tool-review"]?.model).toBe("openai/gpt-5.5");
      expect(outcomes).toEqual([{ status: "reviewed", verdict: "SUGGESTION" }]);
    } finally {
      if (previous === undefined) delete process.env.AGENT_TOOL_CONFIG;
      else process.env.AGENT_TOOL_CONFIG = previous;
    }
  });
});
