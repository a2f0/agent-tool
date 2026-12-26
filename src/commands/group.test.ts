import { expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { groupTransition, parseRunGroupArgs, type GroupEvent, type GroupRecord } from "./group";
import { FULL_FAILURE_LIMITS, RUN_NESTED_ENV } from "./output";
import type { RunReceipt } from "./run";

const cli = path.resolve(import.meta.dir, "../index.ts");

function cleanRunEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env[RUN_NESTED_ENV];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function initRepo(prefix = "group-tests-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const env = cleanRunEnv();
  for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "chore: initialize"]]) {
    execFileSync("git", args, { cwd: root, env });
  }
  return { root, env };
}

function cleanupStepLogs(record: { steps?: { receipt?: { log?: string } | null }[] }) {
  for (const step of record.steps ?? []) {
    if (step.receipt?.log) rmSync(path.dirname(step.receipt.log), { recursive: true, force: true });
  }
}

const source = { headOid: "a".repeat(40), treeOid: "b".repeat(40), branch: "main", fingerprint: "f" };
const passed: RunReceipt = { status: "passed", label: "a", exitCode: 0, signal: null, durationMs: 1, outputBytes: 0, log: "/log" };
const failed: RunReceipt = { ...passed, status: "failed", exitCode: 1 };
const start = (): GroupRecord => ({ schemaVersion: 1, id: "id", label: "verify", startedAt: "t0", endedAt: null, durationMs: 0, status: "running", before: source, after: null, steps: [{ label: "a", status: "pending", receipt: null }, { label: "b", status: "pending", receipt: null }], error: null });
const apply = (events: GroupEvent[], record = start()) => events.reduce(groupTransition, record);
const finish = (passed: boolean): GroupEvent => ({ type: "finished", passed, endedAt: "t1", durationMs: 5 });

test("run-group steps move pending -> running -> passed or failed, and the group finishes once", () => {
  const record = apply([{ type: "stepStarted", index: 0 }, { type: "stepFinished", index: 0, receipt: passed }, { type: "stepStarted", index: 1 }, { type: "stepFinished", index: 1, receipt: failed }, finish(false), { type: "settled", after: source }]);
  expect(record.steps.map(step => [step.status, step.receipt?.exitCode ?? null])).toEqual([["passed", 0], ["failed", 1]]);
  expect([record.status, record.endedAt, record.durationMs, record.after]).toEqual(["failed", "t1", 5, source]);
  // Key order is the saved and printed report's JSON order.
  expect(Object.keys(record)).toEqual(["schemaVersion", "id", "label", "startedAt", "endedAt", "durationMs", "status", "before", "after", "steps", "error"]);
  expect(Object.keys(record.steps[0]!)).toEqual(["label", "status", "receipt"]);
});

test("run-group events outside their state are ignored", () => {
  const running = apply([{ type: "stepStarted", index: 0 }]);
  // A step finishes only while running, and starts only from pending.
  expect(apply([{ type: "stepFinished", index: 1, receipt: passed }], running)).toBe(running);
  expect(apply([{ type: "stepStarted", index: 0 }], running)).toBe(running);
  expect(apply([{ type: "stepStarted", index: 7 }], running)).toBe(running);
  const done = apply([{ type: "stepFinished", index: 0, receipt: passed }, finish(true), { type: "settled", after: source }], running);
  // A finished group changes no more, apart from its one final source read.
  for (const event of [{ type: "stepStarted", index: 1 }, { type: "stepFinished", index: 0, receipt: failed }, { type: "failed", error: "late" }, { type: "interrupted", signal: "SIGTERM" }, finish(false), { type: "settled", after: { ...source, fingerprint: "g" } }, { type: "settleFailed", error: "late" }] satisfies GroupEvent[]) expect(groupTransition(done, event)).toBe(done);
  expect(groupTransition(running, { type: "settled", after: source })).toBe(running);
});

test("a failure ends the running step without a receipt and keeps later steps pending", () => {
  const record = apply([{ type: "stepStarted", index: 0 }, { type: "failed", error: "ENOENT" }, finish(false)]);
  expect(record.steps.map(step => [step.status, step.receipt])).toEqual([["failed", null], ["pending", null]]);
  expect([record.status, record.error]).toEqual(["failed", "ENOENT"]);
  // A failed final source read fails a passed group, keeping an earlier error.
  expect(apply([finish(true), { type: "settleFailed", error: "unreadable" }])).toMatchObject({ status: "failed", error: "unreadable", after: null });
  expect(apply([{ type: "failed", error: "first" }, finish(false), { type: "settleFailed", error: "second" }]).error).toBe("first");
});

test("an interrupted group lets its running step finish and never passes", () => {
  const record = apply([{ type: "stepStarted", index: 0 }, { type: "interrupted", signal: "SIGTERM" }, { type: "stepFinished", index: 0, receipt: passed }, { type: "interrupted", signal: "SIGINT" }, finish(true)]);
  expect(record.steps.map(step => step.status)).toEqual(["passed", "pending"]);
  // The first signal is the one recorded, and an earlier error is kept.
  expect([record.status, record.error]).toEqual(["failed", "Interrupted by SIGTERM."]);
  expect(apply([{ type: "failed", error: "ENOENT" }, { type: "interrupted", signal: "SIGTERM" }, finish(false)]).error).toBe("ENOENT");
  expect(apply([{ type: "interrupted", signal: "SIGTERM" }, { type: "failed", error: "drift" }, finish(false)]).error).toBe("Interrupted by SIGTERM.");
});

test("a step whose runner cannot start is reported failed, not still running", () => {
  const root = mkdtempSync(path.join(tmpdir(), "group-tests-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "chore: initialize"]]) execFileSync("git", args, { cwd: root, env });
    const plan = path.join(tmpdir(), `group-plan-${path.basename(root)}.json`);
    writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "first", command: ["true"] }, { label: "second", command: ["true"] }] }));
    try {
      // The runner's private log cannot be created, so the step's command never starts.
      const result = spawnSync(process.execPath, [path.resolve(import.meta.dir, "../index.ts"), "run-group", plan], { cwd: root, env: { ...env, TMPDIR: path.join(root, "missing") }, encoding: "utf8", timeout: 15000 });
      expect(result.status).toBe(1);
      const record = JSON.parse(result.stdout);
      expect([record.status, record.steps.map((step: { status: string }) => step.status), record.steps[0].receipt]).toEqual(["failed", ["failed", "pending"], null]);
      expect(record.error).toContain("ENOENT");
    } finally { rmSync(plan, { force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

/**
 * Starts a two-step run-group in a fresh repository and sends it SIGTERM once the first step has
 * written `ready`; the second step only writes `second`. With `gitCalls`, every git call after
 * `ready` sleeps and is counted, and the signal waits for that many calls, so it lands inside a
 * chosen synchronous source read.
 */
async function interruptGroup(step: (ready: string) => string, options: { gitCalls?: number } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "group-tests-"));
  const scratch = mkdtempSync(path.join(tmpdir(), "group-interrupt-"));
  try {
    const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "chore: initialize"]]) execFileSync("git", args, { cwd: root, env });
    const ready = path.join(scratch, "ready"), second = path.join(scratch, "second"), calls = path.join(scratch, "calls"), plan = path.join(scratch, "plan.json");
    if (options.gitCalls) {
      const bin = path.join(scratch, "bin"); mkdirSync(bin);
      writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ -f ${JSON.stringify(ready)} ]; then echo x >> ${JSON.stringify(calls)}; sleep 0.3; fi\nexec ${JSON.stringify(Bun.which("git")!)} "$@"\n`, { mode: 0o755 });
      env["PATH"] = `${bin}${path.delimiter}${env["PATH"]}`;
    }
    writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "first", command: [process.execPath, "-e", step(ready)] }, { label: "second", command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(second)}, "yes")`] }] }));
    const child = spawn(process.execPath, [path.resolve(import.meta.dir, "../index.ts"), "run-group", plan], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", chunk => stdout += chunk);
    const closed = new Promise<NodeJS.Signals | null>(resolve => child.once("close", (_code, signal) => resolve(signal)));
    const called = () => existsSync(calls) ? readFileSync(calls, "utf8").split("\n").length - 1 : 0;
    try {
      const deadline = Date.now() + 15_000;
      while (!(existsSync(ready) && called() >= (options.gitCalls ?? 0)) && Date.now() < deadline) await Bun.sleep(10);
      expect([existsSync(ready), called() >= (options.gitCalls ?? 0)]).toEqual([true, true]);
      child.kill("SIGTERM");
      const signal = await closed;
      const printed = JSON.parse(stdout);
      const saved = JSON.parse(readFileSync(printed.report, "utf8"));
      for (const receipt of saved.steps.map((item: { receipt: { log: string } | null }) => item.receipt)) if (receipt) rmSync(path.dirname(receipt.log), { recursive: true, force: true });
      return { signal, printed, saved, secondRan: existsSync(second) };
    } finally { child.kill("SIGKILL"); }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

test("an interrupted group saves a finished, failed report before it exits on the signal", async () => {
  const { signal, printed, saved, secondRan } = await interruptGroup(ready => `require("fs").writeFileSync(${JSON.stringify(ready)}, "yes"); setInterval(() => {}, 1000);`);
  // Signal termination is preserved for the caller, after the report, and no further step starts.
  expect([signal, secondRan]).toEqual(["SIGTERM", false]);
  for (const record of [printed, saved]) {
    expect([record.status, record.error, typeof record.endedAt]).toEqual(["failed", "Interrupted by SIGTERM.", "string"]);
    expect(record.steps.map((step: { status: string }) => step.status)).toEqual(["failed", "pending"]);
    expect(record.steps[0].receipt.signal).toBe("SIGTERM");
  }
}, 20_000);

// Each source read makes seven git calls: after the first step (calls 1-7) and after the second (8-14).
// Settling reuses the final step's source read when no signal arrived since, so there is no third read.
for (const [phase, gitCalls, steps] of [["after a step", 2, ["passed", "pending"]], ["in the final read", 10, ["passed", "passed"]]] as const) {
  test(`a signal that arrives while the group fingerprints the source ${phase} fails the group`, async () => {
    // The first step has exited; the signal lands in a synchronous source read.
    const { signal, saved, secondRan } = await interruptGroup(ready => `require("fs").writeFileSync(${JSON.stringify(ready)}, "yes");`, { gitCalls });
    expect([signal, secondRan]).toEqual(["SIGTERM", steps[1] === "passed"]);
    expect([saved.status, saved.error, saved.steps.map((step: { status: string }) => step.status)]).toEqual(["failed", "Interrupted by SIGTERM.", steps]);
  }, 30_000);
}

test("an untracked nested repository is fingerprinted from its own HEAD, changes, and untracked files", () => {
  const root = mkdtempSync(path.join(tmpdir(), "group-nested-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
    const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" }).trim();
    git(root, ["init", "-q", "-b", "main"]); writeFileSync(path.join(root, "tracked"), "x\n"); git(root, ["add", "."]); git(root, ["commit", "-qm", "chore: initialize"]);
    const suite = path.join(root, "suite"); mkdirSync(suite);
    git(suite, ["init", "-q", "-b", "main"]); writeFileSync(path.join(suite, "case.txt"), "one\n"); git(suite, ["add", "."]); git(suite, ["commit", "-qm", "chore: suite"]);
    expect(git(root, ["ls-files", "--others", "--exclude-standard"])).toBe("suite/");
    const source = `import { sourceState } from ${JSON.stringify(path.join(import.meta.dir, "group.ts"))};
try { console.log(JSON.stringify(sourceState())); } catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
    const state = () => JSON.parse(spawnSync(process.execPath, ["-e", source], { cwd: root, env, encoding: "utf8", timeout: 15000 }).stdout) as { fingerprint?: string; error?: string };
    const first = state();
    expect(first.error).toBeUndefined();
    expect(state().fingerprint).toBe(first.fingerprint!);
    const seen = new Set([first.fingerprint]);
    const changes: [string, () => void][] = [
      ["an edit", () => writeFileSync(path.join(suite, "case.txt"), "two\n")],
      ["a second edit to the same file", () => writeFileSync(path.join(suite, "case.txt"), "three\n")],
      ["a staged edit", () => git(suite, ["add", "case.txt"])],
      ["an untracked file", () => writeFileSync(path.join(suite, "new.txt"), "new\n")],
      ["a commit", () => git(suite, ["commit", "-qam", "chore: more"])],
      ["a repository without commits", () => { const empty = path.join(suite, "empty"); mkdirSync(empty); git(empty, ["init", "-q"]); writeFileSync(path.join(empty, "draft.txt"), "draft\n"); }],
      ["an edit inside it", () => writeFileSync(path.join(suite, "empty", "draft.txt"), "edited\n")],
    ];
    for (const [label, change] of changes) {
      change();
      const { fingerprint, error } = state();
      expect({ label, error, changed: !seen.has(fingerprint) }).toEqual({ label, error: undefined, changed: true });
      seen.add(fingerprint);
    }
    // A run-group step that changes the nested repository invalidates the group.
    const plan = path.join(root, ".git", "plan.json");
    writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "touch", command: ["sh", "-c", "echo later >> suite/case.txt"] }] }));
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dir, "../index.ts"), "run-group", plan], { cwd: root, env, encoding: "utf8", timeout: 15000 });
    expect(result.status).toBe(1);
    const record = JSON.parse(result.stdout);
    expect(record.error).toBe("Source state changed during validation; results do not establish the current checkout.");
    for (const step of record.steps) if (step.receipt) rmSync(path.dirname(step.receipt.log), { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("a report that cannot be saved removes the group's signal listeners", () => {
  const root = mkdtempSync(path.join(tmpdir(), "group-tests-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENT_TOOL_CONFIG: "" };
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "chore: initialize"]]) execFileSync("git", args, { cwd: root, env });
    const runs = path.join(root, ".git", "agent-tool", "runs");
    mkdirSync(runs, { recursive: true }); chmodSync(runs, 0o500);
    const plan = path.join(root, ".git", "plan.json");
    writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "first", command: ["true"] }] }));
    const source = `import { runGroup } from ${JSON.stringify(path.join(import.meta.dir, "group.ts"))};
const count = () => ["SIGINT", "SIGTERM", "SIGHUP"].map(name => process.listenerCount(name)).join(",");
const before = count();
try { await runGroup([${JSON.stringify(plan)}]); console.log("saved"); } catch (error) { console.log(JSON.stringify({ before, after: count(), error: error.code })); }`;
    const result = spawnSync(process.execPath, ["-e", source], { cwd: root, env, encoding: "utf8", timeout: 15000 });
    expect(JSON.parse(result.stdout)).toEqual({ before: "0,0,0", after: "0,0,0", error: "EACCES" });
  } finally {
    chmodSync(path.join(root, ".git", "agent-tool", "runs"), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("a failing step that leaves untracked or modified files preserves its exit code and receipt while recording drift", () => {
  const { root, env } = initRepo();
  try {
    writeFileSync(path.join(root, "tracked.txt"), "initial\n");
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "add", "tracked.txt"], { cwd: root, env });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "chore: add tracked"], { cwd: root, env });
    const plan = path.join(root, ".git", "plan.json");
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [
        { label: "tests", command: [process.execPath, "-e", 'require("node:fs").writeFileSync("crash.log", "boom\\n"); console.error("assertion failed"); process.exit(23);'] },
        { label: "build", command: ["true"] },
      ],
    }));
    const result = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
    expect(result.status).toBe(23);
    const record = JSON.parse(result.stdout);
    try {
      expect(record.status).toBe("failed");
      expect(record.steps.map((step: { status: string }) => step.status)).toEqual(["failed", "pending"]);
      expect(record.steps[0].receipt).toMatchObject({ status: "failed", label: "tests", exitCode: 23 });
      expect(record.after.fingerprint).not.toBe(record.before.fingerprint);
      expect(record.error).toBe("Step 'tests' failed (exit 23) and changed source state during validation.");
      expect(result.stderr).toContain("assertion failed");
    } finally { cleanupStepLogs(record); }
    // A passing step that mutates source state still fails strictly with exit 1.
    rmSync(path.join(root, "crash.log"), { force: true });
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [
        { label: "dirty-pass", command: [process.execPath, "-e", 'require("node:fs").writeFileSync("tracked.txt", "dirty\\n")'] },
        { label: "build", command: ["true"] },
      ],
    }));
    const dirtyPass = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
    expect(dirtyPass.status).toBe(1);
    const passRecord = JSON.parse(dirtyPass.stdout);
    try {
      expect(passRecord.status).toBe("failed");
      expect(passRecord.steps.map((step: { status: string }) => step.status)).toEqual(["passed", "pending"]);
      expect(passRecord.error).toBe("Source state changed during validation; results do not establish the current checkout.");
    } finally { cleanupStepLogs(passRecord); }

    // A failing step whose source state then cannot be read (e.g., dirties a submodule) still preserves its exit code and receipt.
    const subSource = mkdtempSync(path.join(tmpdir(), "group-sub-"));
    try {
      const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env });
      writeFileSync(path.join(root, "tracked.txt"), "initial\n");
      git(subSource, ["init", "-q", "-b", "main"]);
      writeFileSync(path.join(subSource, "file.txt"), "clean\n");
      git(subSource, ["add", "."]);
      git(subSource, ["commit", "-qm", "chore: sub"]);
      git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "sub"]);
      git(root, ["commit", "-qm", "chore: add submodule"]);
      writeFileSync(plan, JSON.stringify({
        label: "verify",
        steps: [
          { label: "dirty-sub", command: [process.execPath, "-e", 'require("node:fs").writeFileSync("sub/file.txt", "dirty\\n"); console.error("fail-before-sub"); process.exit(23);'] },
          { label: "build", command: ["true"] },
        ],
      }));
      const unreadable = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
      expect(unreadable.status).toBe(23);
      const unreadableRecord = JSON.parse(unreadable.stdout);
      try {
        expect(unreadableRecord.status).toBe("failed");
        expect(unreadableRecord.after).toBeNull();
        expect(unreadableRecord.steps.map((step: { status: string }) => step.status)).toEqual(["failed", "pending"]);
        expect(unreadableRecord.steps[0].receipt).toMatchObject({ status: "failed", label: "dirty-sub", exitCode: 23 });
        expect(unreadableRecord.error).toBe("Step 'dirty-sub' failed (exit 23); unable to read source state: Dirty submodules cannot be fingerprinted; validate from a clean submodule state.");
        expect(unreadable.stderr).toContain("fail-before-sub");
      } finally { cleanupStepLogs(unreadableRecord); }
    } finally { rmSync(subSource, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("normal completion reuses the last step's source read instead of fingerprinting a third time", () => {
  const { root, env } = initRepo();
  const scratch = mkdtempSync(path.join(tmpdir(), "group-git-count-"));
  try {
    const ready = path.join(scratch, "ready"), calls = path.join(scratch, "calls"), bin = path.join(scratch, "bin"), plan = path.join(scratch, "plan.json");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ -f ${JSON.stringify(ready)} ]; then echo x >> ${JSON.stringify(calls)}; fi\nexec ${JSON.stringify(Bun.which("git")!)} "$@"\n`, { mode: 0o755 });
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [
        { label: "first", command: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(ready)}, "yes")`] },
        { label: "second", command: ["true"] },
      ],
    }));
    const result = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` }, encoding: "utf8", timeout: 15_000 });
    expect(result.status).toBe(0);
    const record = JSON.parse(result.stdout);
    try {
      expect(record.status).toBe("passed");
      expect(record.after).toEqual(record.before);
      // 7 git calls after step 1 + 7 after step 2 = 14 (no redundant 7-call settle read).
      const count = readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
      expect(count).toBe(14);
    } finally { cleanupStepLogs(record); }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("run-group preserves failing logs in CI, wraps in GitHub Actions groups, and respects --on-fail and caps", () => {
  expect(parseRunGroupArgs(["plan.json"])).toEqual({ planFile: "plan.json", onFail: undefined });
  expect(parseRunGroupArgs(["plan.json", "--on-fail", "full"])).toEqual({ planFile: "plan.json", onFail: "full" });
  expect(parseRunGroupArgs(["--on-fail", "tail", "plan.json"])).toEqual({ planFile: "plan.json", onFail: "tail" });
  for (const bad of [[], ["--on-fail", "bogus", "plan.json"], ["plan.json", "--on-fail", "full", "--on-fail", "tail"], ["--unknown", "plan.json"]]) {
    expect(() => parseRunGroupArgs(bad)).toThrow();
  }

  const { root } = initRepo();
  try {
    const plan = path.join(root, ".git", "plan.json");
    const noisyFail = [
      'console.error("\\x1b[31mEARLY_FAILURE_ROOT_CAUSE\\x1b[0m");',
      'for (let i = 1; i <= 120; i++) console.log("pad-line-" + i + "-" + "x".repeat(80));',
      'console.error("FINAL_TAIL_LINE");',
      'process.exit(7);',
    ].join(" ");
    writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "unit-tests", command: [process.execPath, "-e", noisyFail] }] }));

    // Local (non-CI, non-nested): compact 4 KiB / 40-line tail only; early root cause stays in log file.
    const local = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "false" }), encoding: "utf8", timeout: 15_000 });
    expect(local.status).toBe(7);
    const localRecord = JSON.parse(local.stdout);
    try {
      expect(local.stderr).toContain("FINAL_TAIL_LINE");
      expect(local.stderr).not.toContain("EARLY_FAILURE_ROOT_CAUSE");
      expect(local.stderr).not.toContain("::group::");
      expect(local.stderr).not.toContain("\x1b");
    } finally { cleanupStepLogs(localRecord); }

    // CI (without GITHUB_ACTIONS): full sanitized log emitted on stderr without ::group:: markers.
    const ci = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "true" }), encoding: "utf8", timeout: 15_000 });
    expect(ci.status).toBe(7);
    const ciRecord = JSON.parse(ci.stdout);
    try {
      expect(ci.stderr).toContain("EARLY_FAILURE_ROOT_CAUSE");
      expect(ci.stderr).toContain("FINAL_TAIL_LINE");
      expect(ci.stderr).not.toContain("::group::");
      expect(ci.stderr).not.toContain("\x1b");
    } finally { cleanupStepLogs(ciRecord); }

    // GitHub Actions: wraps failing step log in ::group:: / ::endgroup::, stdout stays valid JSON.
    const gha = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "true", GITHUB_ACTIONS: "true" }), encoding: "utf8", timeout: 15_000 });
    expect(gha.status).toBe(7);
    const ghaRecord = JSON.parse(gha.stdout);
    try {
      expect(gha.stderr).toContain("::group::Failed step log: unit-tests\n");
      expect(gha.stderr).toContain("EARLY_FAILURE_ROOT_CAUSE");
      expect(gha.stderr).toContain("FINAL_TAIL_LINE");
      expect(gha.stderr).toContain("\n::endgroup::\n");
      expect(gha.stderr).not.toContain("\x1b");
    } finally { cleanupStepLogs(ghaRecord); }

    // Explicit --on-fail overrides environment defaults both ways.
    const forcedFull = spawnSync(process.execPath, [cli, "run-group", plan, "--on-fail", "full"], { cwd: root, env: cleanRunEnv(), encoding: "utf8", timeout: 15_000 });
    const forcedFullRecord = JSON.parse(forcedFull.stdout);
    try { expect(forcedFull.stderr).toContain("EARLY_FAILURE_ROOT_CAUSE"); } finally { cleanupStepLogs(forcedFullRecord); }

    const forcedTail = spawnSync(process.execPath, [cli, "run-group", plan, "--on-fail", "tail"], { cwd: root, env: cleanRunEnv({ CI: "true", GITHUB_ACTIONS: "true" }), encoding: "utf8", timeout: 15_000 });
    const forcedTailRecord = JSON.parse(forcedTail.stdout);
    try {
      expect(forcedTail.stderr).toContain("FINAL_TAIL_LINE");
      expect(forcedTail.stderr).not.toContain("EARLY_FAILURE_ROOT_CAUSE");
      expect(forcedTail.stderr).not.toContain("::group::");
    } finally { cleanupStepLogs(forcedTailRecord); }

    // Runaway log stays bounded to FULL_FAILURE_LIMITS even in CI.
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [{ label: "runaway", command: [process.execPath, "-e", 'process.stdout.write("A".repeat(2 * 1024 * 1024) + "\\nTAIL_MARKER\\n"); process.exit(2);'] }],
    }));
    const runaway = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "true" }), encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    expect(runaway.status).toBe(2);
    const runawayRecord = JSON.parse(runaway.stdout);
    try {
      const header = JSON.parse(runaway.stderr.split("\n")[0]!);
      expect(header.truncated).toBe(true);
      expect(runaway.stderr).toContain("TAIL_MARKER");
      expect(Buffer.byteLength(runaway.stderr)).toBeLessThanOrEqual(FULL_FAILURE_LIMITS.maxBytes + 1024);
    } finally { cleanupStepLogs(runawayRecord); }

    // A step whose own output already carries GitHub Actions group markers (like `bun test`) skips the outer ::group:: wrapper.
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [{ label: "bun-tests", command: [process.execPath, "-e", 'console.log("::group::suite.test.ts\\n(fail) broken\\n::endgroup::"); process.exit(4);'] }],
    }));
    const ownGroups = spawnSync(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "true", GITHUB_ACTIONS: "true" }), encoding: "utf8", timeout: 15_000 });
    expect(ownGroups.status).toBe(4);
    const ownGroupsRecord = JSON.parse(ownGroups.stdout);
    try {
      expect(ownGroups.stderr).not.toContain("::group::Failed step log:");
      expect(ownGroups.stderr).toContain("::group::suite.test.ts");
      expect(ownGroups.stderr).toContain("(fail) broken");
      expect(ownGroups.stderr.match(/::group::/g)?.length).toBe(1);
      expect(ownGroups.stderr.match(/::endgroup::/g)?.length).toBe(1);
    } finally { cleanupStepLogs(ownGroupsRecord); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 40_000);

test("a broken stderr pipe during CI log emission does not change the saved report or exit code", async () => {
  const { root } = initRepo();
  try {
    const plan = path.join(root, ".git", "plan.json");
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [{ label: "big-fail", command: [process.execPath, "-e", 'process.stdout.write("Z".repeat(256 * 1024) + "\\n"); process.exit(17);'] }],
    }));
    const child = spawn(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "true" }), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", chunk => stdout += chunk);
    // Close our read end of stderr immediately so the 256 KiB CI log write hits EPIPE.
    child.stderr.destroy();
    const code = await new Promise<number | null>(resolve => child.once("close", status => resolve(status)));
    expect(code).toBe(17);
    const record = JSON.parse(stdout);
    try {
      expect(record.status).toBe("failed");
      expect(record.steps[0].receipt.exitCode).toBe(17);
      expect(JSON.parse(readFileSync(record.report, "utf8")).status).toBe("failed");
    } finally { cleanupStepLogs(record); }

    // A closed stdout pipe during publish still emits the failing step log to stderr in CI mode.
    writeFileSync(plan, JSON.stringify({
      label: "verify",
      steps: [{ label: "closed-out", command: [process.execPath, "-e", 'console.error("VISIBLE_WITHOUT_STDOUT"); process.exit(19);'] }],
    }));
    const closedOut = spawn(process.execPath, [cli, "run-group", plan], { cwd: root, env: cleanRunEnv({ CI: "true" }), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    closedOut.stderr.on("data", chunk => stderr += chunk);
    closedOut.stdout.destroy();
    await new Promise<void>(resolve => closedOut.once("close", () => resolve()));
    expect(stderr).toContain("VISIBLE_WITHOUT_STDOUT");
    const logLine = stderr.split("\n").find(line => line.startsWith('{"log":'));
    if (logLine) rmSync(path.dirname(JSON.parse(logLine).log), { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

test("nested run and run-group failures propagate sanitized inner logs without corrupting outer GitHub Actions groups", () => {
  const { root } = initRepo();
  try {
    const innerScript = [
      'console.error("\\x1b[31mINNER_EARLY_CAUSE\\x1b[0m");',
      'for (let i = 1; i <= 100; i++) console.log("inner-pad-" + i + "-" + "y".repeat(80));',
      'console.error("INNER_TAIL");',
      'process.exit(9);',
    ].join(" ");
    const innerPlan = path.join(root, ".git", "inner-plan.json");
    writeFileSync(innerPlan, JSON.stringify({ label: "inner", steps: [{ label: "inner-step", command: [process.execPath, "-e", innerScript] }] }));

    // Outer run-group -> nested `agent-tool run` in CI + GitHub Actions: outer stderr gets inner's early cause!
    const outerRunPlan = path.join(root, ".git", "outer-run.json");
    writeFileSync(outerRunPlan, JSON.stringify({
      label: "outer",
      steps: [{ label: "via-run", command: [process.execPath, cli, "run", "--label", "inner-run", "--", process.execPath, "-e", innerScript] }],
    }));
    const nestedRun = spawnSync(process.execPath, [cli, "run-group", outerRunPlan], { cwd: root, env: cleanRunEnv({ CI: "true", GITHUB_ACTIONS: "true" }), encoding: "utf8", timeout: 20_000 });
    expect(nestedRun.status).toBe(9);
    const nestedRunRecord = JSON.parse(nestedRun.stdout);
    try {
      expect(nestedRun.stderr).toContain("::group::Failed step log: via-run\n");
      expect(nestedRun.stderr).toContain("INNER_EARLY_CAUSE");
      expect(nestedRun.stderr).toContain("INNER_TAIL");
      expect(nestedRun.stderr.match(/::group::/g)?.length).toBe(1);
      expect(nestedRun.stderr.match(/::endgroup::/g)?.length).toBe(1);
      // Clean up inner temp log too.
      const innerReceiptLine = readFileSync(nestedRunRecord.steps[0].receipt.log, "utf8").split("\n").find(line => line.startsWith('{"status":"failed"'));
      if (innerReceiptLine) rmSync(path.dirname(JSON.parse(innerReceiptLine).log), { recursive: true, force: true });
    } finally { cleanupStepLogs(nestedRunRecord); }

    // Outer run-group -> nested `agent-tool run-group` in CI + GitHub Actions: only ONE outer ::group:: / ::endgroup:: pair!
    const outerGroupPlan = path.join(root, ".git", "outer-group.json");
    writeFileSync(outerGroupPlan, JSON.stringify({
      label: "outer",
      steps: [{ label: "via-group", command: [process.execPath, cli, "run-group", innerPlan] }],
    }));
    const nestedGroup = spawnSync(process.execPath, [cli, "run-group", outerGroupPlan], { cwd: root, env: cleanRunEnv({ CI: "true", GITHUB_ACTIONS: "true" }), encoding: "utf8", timeout: 20_000 });
    expect(nestedGroup.status).toBe(9);
    const nestedGroupRecord = JSON.parse(nestedGroup.stdout);
    try {
      expect(nestedGroup.stderr).toContain("::group::Failed step log: via-group\n");
      expect(nestedGroup.stderr).toContain("INNER_EARLY_CAUSE");
      expect(nestedGroup.stderr).toContain("INNER_TAIL");
      expect(nestedGroup.stderr.match(/::group::/g)?.length).toBe(1);
      expect(nestedGroup.stderr.match(/::endgroup::/g)?.length).toBe(1);
      // Also works locally: outer stays compact, while outer's log captures inner's early cause!
      const localNested = spawnSync(process.execPath, [cli, "run-group", outerRunPlan], { cwd: root, env: cleanRunEnv(), encoding: "utf8", timeout: 20_000 });
      expect(localNested.status).toBe(9);
      const localNestedRecord = JSON.parse(localNested.stdout);
      try {
        const outerLogText = readFileSync(localNestedRecord.steps[0].receipt.log, "utf8");
        expect(outerLogText).toContain("INNER_EARLY_CAUSE");
        expect(localNested.stderr).not.toContain("INNER_EARLY_CAUSE");
        const innerReceiptLine = outerLogText.split("\n").find(line => line.startsWith('{"status":"failed"'));
        if (innerReceiptLine) rmSync(path.dirname(JSON.parse(innerReceiptLine).log), { recursive: true, force: true });
      } finally { cleanupStepLogs(localNestedRecord); }
    } finally {
      const outerLog = readFileSync(nestedGroupRecord.steps[0].receipt.log, "utf8");
      const innerMatch = outerLog.match(/"log":\s*"([^"]+)"/);
      if (innerMatch?.[1]) rmSync(path.dirname(innerMatch[1]), { recursive: true, force: true });
      cleanupStepLogs(nestedGroupRecord);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 40_000);
