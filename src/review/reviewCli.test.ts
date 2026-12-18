import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseReviewArgs, review } from "../harnesses";

const cli =
  process.env["AGENT_TOOL_TEST_CLI"] ?? path.resolve(import.meta.dir, "../index.ts");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function parseReceipt(stderr: string): Record<string, unknown> | null {
  for (const line of stderr.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.event === "review-receipt") return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

function createReviewFixture(config?: Record<string, unknown>) {
  const root = mkdtempSync(path.join(tmpdir(), "agent-tool-review-cli-"));
  roots.push(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const temp = path.join(root, "tmp");
  for (const dir of [repo, bin, temp]) mkdirSync(dir);
  const env = {
    ...process.env,
    TMPDIR: temp,
    PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    AGENT_TOOL_CONFIG: "",
    AGENT_TOOL_REVIEW_BASE_OID: "",
    AGENT_TOOL_REVIEW_BASE_REF: "",
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: repo, env, encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  if (config) {
    writeFileSync(path.join(repo, "agent-tool.json"), `${JSON.stringify(config, null, 2)}\n`);
  }
  writeFileSync(path.join(repo, "AGENTS.md"), "BASE AGENTS\n");
  writeFileSync(path.join(repo, "REVIEW.md"), "BASE REVIEW\n");
  writeFileSync(path.join(repo, "file.txt"), "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: base");
  const baseCommit = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "feat/change");
  writeFileSync(path.join(repo, "file.txt"), "changed\n");
  git("add", "file.txt");
  git("commit", "-q", "-m", "feat: change");
  const headCommit = git("rev-parse", "HEAD");
  return { root, repo, bin, temp, env, baseCommit, headCommit, git };
}

describe("parseReviewArgs", () => {
  test("accepts effort, --base, and --model in any order", () => {
    expect(parseReviewArgs(["agy", "medium", "--base", "main", "--model", "claude-sonnet-5-5"])).toEqual({
      name: "agy",
      effort: "medium",
      base: "main",
      model: "claude-sonnet-5-5",
    });
    expect(parseReviewArgs(["opencode", "--model", "openai/gpt-5.5", "--base", "main", "low"])).toEqual({
      name: "opencode",
      effort: "low",
      base: "main",
      model: "openai/gpt-5.5",
    });
    expect(parseReviewArgs(["claude", "--base", "main", "high", "--model", "claude-opus-4-6"])).toEqual({
      name: "claude",
      effort: "high",
      base: "main",
      model: "claude-opus-4-6",
    });
  });

  test("rejects missing, duplicate, or flag-like --model and --base values", () => {
    for (const bad of [
      [],
      ["--model", "foo"],
      ["agy", "--model"],
      ["agy", "--model", "--base"],
      ["agy", "--model", "-m"],
      ["agy", "--model", "a", "--model", "b"],
      ["claude", "--base"],
      ["claude", "--base", "-invalid"],
      ["claude", "--base", "main", "--base", "other"],
      ["codex", "high", "low"],
      ["codex", "--unknown"],
    ]) {
      expect(() => parseReviewArgs(bad)).toThrow();
    }
  });
});

describe("review --model validation and stderr review-receipt", () => {
  test("validates --model before creating a snapshot or spawning the reviewer", async () => {
    const setup = createReviewFixture();
    const spawnedMarker = path.join(setup.root, "spawned");
    for (const tool of ["agy", "claude", "codex", "opencode"]) {
      const stub = path.join(setup.bin, tool);
      writeFileSync(stub, `#!/bin/sh\ntouch ${JSON.stringify(spawnedMarker)}\n`);
      chmodSync(stub, 0o755);
    }

    // Exercise both direct programmatic validation and real CLI invocations with isolated PATH and TMPDIR.
    await expect(review(setup.repo, "agy", "high", "main", "claude sonnet")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "claude", "high", "main", "-flag")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "codex", "high", "main", "")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "opencode", "high", "main", "no-provider")).rejects.toThrow("Invalid --model");
    await expect(review(setup.repo, "opencode", "high", "main", "deepseek/deepseek-v4-pro#max")).rejects.toThrow("Invalid --model");

    for (const argv of [
      ["review", "agy", "high", "--base", "main", "--model", "claude sonnet"],
      ["review", "claude", "high", "--base", "main", "--model", "-flag"],
      ["review", "opencode", "high", "--base", "main", "--model", "no-provider"],
      ["review", "opencode", "high", "--base", "main", "--model", "deepseek/deepseek-v4-pro#max"],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...argv], {
        cwd: setup.repo,
        env: setup.env,
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(result.status).toBe(1);
      expect(parseReceipt(result.stderr)).toBeNull();
    }

    expect(existsSync(spawnedMarker)).toBe(false);
    expect(readdirSync(setup.temp)).toEqual([]);
  }, 60_000);

  test("refuses a reviewer the user config disables before snapshotting or spawning it", () => {
    const setup = createReviewFixture();
    const spawnedMarker = path.join(setup.root, "spawned");
    for (const tool of ["codex", "opencode"]) {
      writeFileSync(path.join(setup.bin, tool), `#!/bin/sh\ntouch ${JSON.stringify(spawnedMarker)}\n`, { mode: 0o755 });
    }
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Claude notes\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const userConfig = path.join(setup.root, "user-config.json");
    writeFileSync(userConfig, JSON.stringify({ schemaVersion: 1, review: { disabled: ["codex", "opencode"] } }));
    const env = { ...setup.env, AGENT_TOOL_USER_CONFIG: userConfig };
    const cliRun = (...argv: string[]) =>
      spawnSync(process.execPath, [cli, ...argv], { cwd: setup.repo, env, encoding: "utf8", timeout: 15_000 });

    for (const argv of [
      ["review", "codex", "--base", "main"],
      ["review", "opencode", "high", "--base", "main", "--model", "openai/gpt-5.5"],
      // Legacy actions obey the same setting.
      ["solicitCodexReview"],
      ["solicitOpencodeReview"],
    ]) {
      const result = cliRun(...argv);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`is disabled in ${userConfig} (review.disabled); enabled reviewers: agy, claude.`);
      expect(parseReceipt(result.stderr)).toBeNull();
    }
    expect(existsSync(spawnedMarker)).toBe(false);
    expect(readdirSync(setup.temp)).toEqual([]);

    // A relative path names a file in the invoking directory, not the repository root review moves to.
    const nested = path.join(setup.repo, "nested");
    mkdirSync(nested);
    const relative = spawnSync(process.execPath, [cli, "review", "codex", "--base", "main"], {
      cwd: nested,
      env: { ...env, AGENT_TOOL_USER_CONFIG: path.relative(nested, userConfig) },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(relative.status).toBe(1);
    // The invoking directory comes back with symlinks resolved, as macOS's /var is.
    expect(relative.stderr).toContain(`is disabled in ${realpathSync(userConfig)} (review.disabled)`);

    const enabled = cliRun("review", "claude", "--base", "main");
    expect(enabled.status).toBe(0);
    expect(parseReceipt(enabled.stderr)?.verdict).toBe("CLEAN");
  }, 60_000);

  test("overrides configured models per invocation without mutating agent-tool.json and emits stderr receipt", () => {
    const initialConfig = {
      schemaVersion: 1,
      review: {
        agyModel: "gemini-configured",
        claudeModel: "claude-configured",
        codexModel: "codex-configured",
        opencodeModel: "deepseek/configured",
      },
    };
    const setup = createReviewFixture(initialConfig);
    const configBefore = readFileSync(path.join(setup.repo, "agent-tool.json"), "utf8");
    const argvFile = path.join(setup.root, "argv");
    const configEnvFile = path.join(setup.root, "opencode-config");
    const q = (value: string) => JSON.stringify(value);

    writeFileSync(
      path.join(setup.bin, "agy"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"Agy notes\\n**VERDICT: MINOR.**\\n"}}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Claude notes\\nVERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "codex"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--output-last-message" ]; then shift; printf 'Codex notes\\nVERDICT: **MAJOR**\\n' > "$1"; exit 0; fi\n  shift\ndone\nexit 92\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(setup.bin, "opencode"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s' "$*" > ${q(argvFile)}\nprintf '%s' "$OPENCODE_CONFIG_CONTENT" > ${q(configEnvFile)}\nprintf 'OpenCode notes\\n\`VERDICT: CLEAN\`\\n'\n`,
      { mode: 0o755 },
    );

    const cases: [string, string, string, string, string, string][] = [
      ["agy", "medium", "claude-sonnet-5-5", "--model claude-sonnet-5-5", "Agy notes\n**VERDICT: MINOR.**\n", "MINOR"],
      ["claude", "high", "claude-opus-4-6", "--model claude-opus-4-6", "Claude notes\nVERDICT: CLEAN\n", "CLEAN"],
      ["codex", "low", "gpt-5.4-codex", "--model gpt-5.4-codex", "Codex notes\nVERDICT: **MAJOR**\n", "MAJOR"],
      ["opencode", "high", "openai/gpt-5.5", "--model openai/gpt-5.5#high", "OpenCode notes\n`VERDICT: CLEAN`\n", "CLEAN"],
    ];

    for (const [harness, effort, model, expectedArg, expectedStdout, expectedVerdict] of cases) {
      const result = spawnSync(
        process.execPath,
        [cli, "review", harness, "--model", model, effort, "--base", "main"],
        { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(expectedStdout);
      expect(readFileSync(argvFile, "utf8")).toContain(expectedArg);
      if (harness === "opencode") {
        const inline = JSON.parse(readFileSync(configEnvFile, "utf8")) as {
          agent: Record<string, { model: string }>;
        };
        expect(inline.agent["agent-tool-review"]?.model).toBe(model);
      }
      expect(parseReceipt(result.stderr)).toEqual({
        event: "review-receipt",
        reviewer: harness,
        model,
        actualModel: null,
        effort,
        baseCommit: setup.baseCommit,
        headCommit: setup.headCommit,
        verdict: expectedVerdict,
        reason: null,
        durationMs: expect.any(Number),
        attempts: 1,
      });
    }

    // Config file on disk is untouched and still applies when --model is omitted.
    expect(readFileSync(path.join(setup.repo, "agent-tool.json"), "utf8")).toBe(configBefore);
    const defaultRun = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(defaultRun.status).toBe(0);
    expect(readFileSync(argvFile, "utf8")).toContain("--model claude-configured");
    expect(parseReceipt(defaultRun.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: "claude-configured",
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: "CLEAN",
      reason: null,
      durationMs: expect.any(Number),
      attempts: 1,
    });
  }, 60_000);

  test("emits verdict: null and failure reason in review-receipt on failure, exhausted retries, and HEAD drift", () => {
    const setup = createReviewFixture();
    writeFileSync(
      path.join(setup.bin, "claude"),
      "#!/bin/sh\ncat > /dev/null\nprintf 'Credit balance too low\\n'\nexit 2\n",
      { mode: 0o755 },
    );
    const failed = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(failed.status).toBe(2);
    expect(failed.stdout).toBe("Credit balance too low\n");
    expect(parseReceipt(failed.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: null,
      reason: "quota",
      durationMs: expect.any(Number),
      attempts: 1,
    });

    // Exit 0 twice with no verdict exhausts retries, exits 1, and emits degenerate-output.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"I will review this diff.\\n"}'\nexit 0\n`,
      { mode: 0o755 },
    );
    const exhausted = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(exhausted.status).toBe(1);
    expect(exhausted.stdout).toBe("I will review this diff.\n");
    expect(exhausted.stderr).toContain("attempt 2/2");
    expect(parseReceipt(exhausted.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: null,
      reason: "degenerate-output",
      durationMs: expect.any(Number),
      attempts: 2,
    });

    // If HEAD moves during review, fail loudly and emit a head-moved receipt.
    writeFileSync(
      path.join(setup.bin, "claude"),
      `#!/bin/sh\ncat > /dev/null\ngit -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false -C ${JSON.stringify(setup.repo)} commit --allow-empty -qm 'chore: drift'\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"VERDICT: CLEAN\\n"}'\n`,
      { mode: 0o755 },
    );
    const drifted = spawnSync(
      process.execPath,
      [cli, "review", "claude", "--base", "main"],
      { cwd: setup.repo, env: setup.env, encoding: "utf8", timeout: 15_000 },
    );
    expect(drifted.status).toBe(1);
    expect(drifted.stderr).toContain("HEAD changed during review");
    expect(parseReceipt(drifted.stderr)).toEqual({
      event: "review-receipt",
      reviewer: "claude",
      model: null,
      actualModel: null,
      effort: "xhigh",
      baseCommit: setup.baseCommit,
      headCommit: setup.headCommit,
      verdict: null,
      reason: "head-moved",
      durationMs: expect.any(Number),
      attempts: 1,
    });
  }, 60_000);
});
