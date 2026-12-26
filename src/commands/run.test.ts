import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FULL_FAILURE_LIMITS, RUN_NESTED_ENV } from "./output";

const cli = path.resolve(import.meta.dir, "../index.ts");
const temporary: string[] = [];
afterEach(() => { for (const file of temporary.splice(0)) rmSync(file, { recursive: true, force: true }); });
function cleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env[RUN_NESTED_ENV];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}
function runWithEnv(env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15000, env, maxBuffer: 4 * 1024 * 1024 });
  if (result.stdout.startsWith("{")) {
    const receipt = JSON.parse(result.stdout.split("\n")[0]);
    if (receipt.log?.includes("agent-tool-run-")) temporary.push(path.dirname(receipt.log));
  }
  return result;
}
function run(...args: string[]) {
  return runWithEnv(process.env, ...args);
}
function command(source: string, ...options: string[]) {
  return run("run", ...options, "--", process.execPath, "-e", source);
}

test("large stdout and stderr remain complete in private logs, with a compact success receipt", () => {
  const result = command('process.stdout.write("x".repeat(8 * 1024 * 1024)); process.stderr.write("warning retained\\n");', "--label", "suite");
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout.length).toBeLessThan(500);
  const receipt = JSON.parse(result.stdout);
  expect(receipt).toMatchObject({ status: "passed", label: "suite", exitCode: 0, signal: null, outputBytes: 8 * 1024 * 1024 + 17 });
  expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
  expect(readFileSync(receipt.log, "utf8")).toBe("x".repeat(8 * 1024 * 1024) + "warning retained\n");
  expect(statSync(receipt.log).mode & 0o777).toBe(0o600);
  expect(statSync(path.dirname(receipt.log)).mode & 0o777).toBe(0o700);
});

test("failures preserve exit status and show bounded, terminal-safe stderr diagnostics", () => {
  const result = command('process.stdout.write("x".repeat(2 * 1024 * 1024)); process.stderr.write("\\n\\x1b[31mfailure detail\\x1b[0m\\nlast line\\n"); process.exitCode = 23;', "--max-bytes", "100", "--tail-lines", "2");
  expect(result.status).toBe(23);
  expect(JSON.parse(result.stdout).exitCode).toBe(23);
  expect(result.stderr).toContain("failure detail\nlast line");
  expect(result.stderr).not.toContain("\x1b");
  expect(result.stderr).not.toContain("xxxxx");
  expect(result.stderr.length).toBeLessThan(400);
});

test("one enormous line, binary text and log inspection remain bounded", () => {
  const result = command('process.stderr.write(Buffer.alloc(1024 * 1024, 255)); process.exitCode = 4;', "--max-bytes", "120");
  expect(result.status).toBe(4);
  expect(Buffer.byteLength(result.stderr.split("\n").slice(1).join("\n"))).toBeLessThanOrEqual(121);
  const receipt = JSON.parse(result.stdout);
  const inspected = run("logs", receipt.log, "--max-bytes", "99", "--tail-lines", "1");
  expect(inspected.status).toBe(0);
  expect(JSON.parse(inspected.stdout.split("\n")[0]).truncated).toBe(true);
  expect(Buffer.byteLength(inspected.stdout.split("\n").slice(1).join("\n"))).toBeLessThanOrEqual(100);
});

test("argv is literal and the selected directory, environment and stdin are inherited", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "agent-tool-command-test-")); temporary.push(cwd);
  const source = 'console.log(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),env:process.env.COMPACT_TEST,input:require("node:fs").readFileSync(0,"utf8")}))';
  const literal = "$(touch unintended) spaces ; *";
  const result = spawnSync(process.execPath, [cli, "--repo", cwd, "run", "--", process.execPath, "-e", source, literal], { encoding: "utf8", input: "input bytes", env: { ...process.env, COMPACT_TEST: "inherited" } });
  expect(result.status).toBe(0);
  const receipt = JSON.parse(result.stdout); temporary.push(path.dirname(receipt.log));
  expect(JSON.parse(readFileSync(receipt.log, "utf8"))).toEqual({ args: [literal], cwd: realpathSync(cwd), env: "inherited", input: "input bytes" });
  expect(existsSync(path.join(cwd, "unintended"))).toBe(false);
});

test("UTF-8 expansion reports truncation even when all source bytes were read", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "agent-tool-command-test-")); temporary.push(cwd);
  const file = path.join(cwd, "invalid-utf8.log");
  writeFileSync(file, Buffer.alloc(120, 255));
  const result = run("logs", file, "--max-bytes", "120");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout.split("\n")[0])).toMatchObject({ outputBytes: 120, truncated: true });
  expect(Buffer.byteLength(result.stdout.split("\n")[1])).toBe(120);
});

test("missing and non-executable commands fail with a retained diagnostic", () => {
  const missing = run("run", "--", "agent-tool-missing-command-42");
  expect(missing.status).toBe(127);
  expect(missing.stderr).toContain("Unable to start command");
  const cwd = mkdtempSync(path.join(tmpdir(), "agent-tool-command-test-")); temporary.push(cwd);
  const file = path.join(cwd, "no-execute"); writeFileSync(file, "hello", { mode: 0o600 });
  expect(run("run", "--", file).status).toBe(126);
});

test("invalid limits and absent command fail before executing", () => {
  for (const args of [["--"], ["--max-bytes", "0", "--", "true"], ["--max-bytes", "65537", "--", "true"], ["--tail-lines", "1.5", "--", "true"], ["--tail-lines", "1001", "--", "true"], ["--unknown", "--", "true"]]) {
    expect(run("run", ...args).status).toBe(1);
  }
  expect(run("logs", tmpdir()).status).toBe(1);
});

test("child signal termination stays a signal rather than success", () => {
  const result = command('process.kill(process.pid, "SIGTERM")');
  expect(result.signal).toBe("SIGTERM");
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "failed", exitCode: 143, signal: "SIGTERM" });
});

test("cancellation lets descendants finish cleanup after the direct child exits zero", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "agent-tool-command-test-")); temporary.push(cwd);
  const ready = path.join(cwd, "ready");
  const terminated = path.join(cwd, "terminated");
  const grandchild = `const fs = require("node:fs"); process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(terminated)}, "yes"); process.exit(0); }, 250)); fs.writeFileSync(${JSON.stringify(ready)}, "yes"); setInterval(() => {}, 1000);`;
  const source = `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],{stdio:"inherit"}); process.on("SIGTERM",()=>process.exit(0)); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, [cli, "run", "--", process.execPath, "-e", source], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => output += chunk);
  const closed = new Promise<NodeJS.Signals | null>(resolve => child.once("close", (_code, signal) => resolve(signal)));
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(ready)).toBe(true);
    child.kill("SIGTERM");
    expect(await closed).toBe("SIGTERM");
    expect(readFileSync(terminated, "utf8")).toBe("yes");
    const receipt = JSON.parse(output); temporary.push(path.dirname(receipt.log));
    expect(receipt.exitCode).toBe(143);
  } finally { child.kill("SIGKILL"); }
}, 10000);

test("cancellation waits out a process group that holds only an unreaped zombie", async () => {
  // The cancelled command's group is left holding one exited, unreaped member:
  // a reaper in its own group forks that member into the command's group and
  // reaps it two seconds later. Linux reports such a group as present; macOS
  // answers EPERM rather than ESRCH. That is the state a descendant leaves after
  // its parent exits, until launchd reaps it, so the wait used to throw there.
  const cwd = mkdtempSync(path.join(tmpdir(), "agent-tool-command-test-")); temporary.push(cwd);
  const ready = path.join(cwd, "ready");
  const script = [
    "import os, sys, time",
    "group, ready = os.getpgid(0), sys.argv[1]",
    "if os.fork() == 0:",
    "    os.setpgid(0, 0)",
    "    readable, writable = os.pipe()",
    "    member = os.fork()",
    "    if member == 0:",
    "        os.close(writable); os.read(readable, 1); os._exit(0)",
    "    os.setpgid(member, group)",
    "    os.close(writable)",
    "    open(ready, 'w').close()",
    "    time.sleep(2)",
    "    os.waitpid(member, 0)",
    "    os._exit(0)",
    "time.sleep(10)",
  ].join("\n");
  const child = spawn(process.execPath, [cli, "run", "--", "python3", "-I", "-c", script, ready], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; let errors = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => errors += chunk);
  const closed = new Promise<NodeJS.Signals | null>(resolve => child.once("close", (_code, signal) => resolve(signal)));
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(ready)).toBe(true);
    child.kill("SIGTERM");
    const signal = await closed;
    expect(errors).not.toContain("EPERM");
    expect(signal).toBe("SIGTERM");
    const receipt = JSON.parse(output); temporary.push(path.dirname(receipt.log));
    expect(receipt).toMatchObject({ exitCode: 143, signal: "SIGTERM" });
  } finally { child.kill("SIGKILL"); }
}, 15000);

test("run expands failure logs in CI or nested capture while staying compact locally and honoring explicit limits", () => {
  const noisy = [
    'console.error("\\x1b[31mEARLY_ERROR\\x1b[0m");',
    'for (let i = 1; i <= 100; i++) console.log("line-" + i + "-" + "z".repeat(80));',
    'console.error("END_ERROR");',
    'process.exit(5);',
  ].join(" ");

  // Local non-nested: compact 4 KiB / 40-line default tail.
  const local = runWithEnv(cleanEnv({ CI: "0" }), "run", "--", process.execPath, "-e", noisy);
  expect(local.status).toBe(5);
  expect(local.stderr).toContain("END_ERROR");
  expect(local.stderr).not.toContain("EARLY_ERROR");
  expect(JSON.parse(local.stderr.split("\n")[0]!).truncated).toBe(true);

  // CI and nested capture emit full sanitized output up to FULL_FAILURE_LIMITS.
  for (const overrides of [{ CI: "true" }, { [RUN_NESTED_ENV]: "1" }]) {
    const expanded = runWithEnv(cleanEnv(overrides), "run", "--", process.execPath, "-e", noisy);
    expect(expanded.status).toBe(5);
    expect(expanded.stderr).toContain("EARLY_ERROR");
    expect(expanded.stderr).toContain("END_ERROR");
    expect(expanded.stderr).not.toContain("\x1b");
    expect(JSON.parse(expanded.stderr.split("\n")[0]!).truncated).toBe(false);
  }

  // Explicit --max-bytes / --tail-lines always override CI and nested defaults.
  const explicit = runWithEnv(cleanEnv({ CI: "true", [RUN_NESTED_ENV]: "1" }), "run", "--tail-lines", "2", "--", process.execPath, "-e", noisy);
  expect(explicit.status).toBe(5);
  expect(explicit.stderr).toContain("END_ERROR");
  expect(explicit.stderr).not.toContain("EARLY_ERROR");
  expect(JSON.parse(explicit.stderr.split("\n")[0]!).truncated).toBe(true);

  // Runaway output in CI stays bounded to FULL_FAILURE_LIMITS.
  const runaway = runWithEnv(cleanEnv({ CI: "1" }), "run", "--", process.execPath, "-e", 'process.stdout.write("B".repeat(2 * 1024 * 1024) + "\\nLAST\\n"); process.exit(3);');
  expect(runaway.status).toBe(3);
  expect(JSON.parse(runaway.stderr.split("\n")[0]!).truncated).toBe(true);
  expect(runaway.stderr).toContain("LAST");
  expect(Buffer.byteLength(runaway.stderr)).toBeLessThanOrEqual(FULL_FAILURE_LIMITS.maxBytes + 512);

  // Child processes receive AGENT_TOOL_RUN_NESTED=1 so nested captures know they are nested.
  const marker = runWithEnv(cleanEnv(), "run", "--", process.execPath, "-e", `console.log(process.env[${JSON.stringify(RUN_NESTED_ENV)}])`);
  expect(marker.status).toBe(0);
  expect(readFileSync(JSON.parse(marker.stdout).log, "utf8").trim()).toBe("1");
}, 30_000);

test("a broken stderr pipe during CI log emission does not lose the child exit status", async () => {
  const child = spawn(process.execPath, [cli, "run", "--", process.execPath, "-e", 'process.stdout.write("Z".repeat(256 * 1024) + "\\n"); process.exit(17);'], {
    env: cleanEnv({ CI: "true" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", chunk => stdout += chunk);
  child.stderr.destroy();
  const code = await new Promise<number | null>(resolve => child.once("close", status => resolve(status)));
  expect(code).toBe(17);
  const receipt = JSON.parse(stdout);
  temporary.push(path.dirname(receipt.log));
  expect(receipt).toMatchObject({ status: "failed", exitCode: 17 });
}, 15_000);
