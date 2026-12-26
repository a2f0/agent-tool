import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { strict as assert } from "node:assert";

const binary = path.resolve(process.argv[2] ?? path.join(import.meta.dir, "../../dist/agent-tool"));
const temporary = mkdtempSync(path.join(tmpdir(), "agent-tool-smoke-"));
const repository = path.join(temporary, "repo");
const tools = path.join(temporary, "tools");
mkdirSync(repository); mkdirSync(tools);
// XDG_CONFIG_HOME names a directory nothing creates, so the operator's own user config never disables a reviewer here,
// and AGENT_TOOL_REVIEWS_DIR keeps smoke runs out of the developer's real review ledger.
const reviewsDir = path.join(temporary, "reviews");
const cooldownsFile = path.join(temporary, "cooldowns.json");
const env = { ...process.env, PATH: `${tools}${path.delimiter}/usr/bin${path.delimiter}/bin`, XDG_CONFIG_HOME: path.join(temporary, "config"), AGENT_TOOL_REVIEWS_DIR: reviewsDir, AGENT_TOOL_COOLDOWNS_FILE: cooldownsFile, AGENT_TOOL_USER_CONFIG: undefined, AGENT_TOOL_TELEMETRY_CONFIG: undefined, AGENT_TOOL_CONFIG: undefined, AGENT_TOOL_REVIEW_BASE_OID: undefined, AGENT_TOOL_REVIEW_BASE_REF: undefined };
function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: repository, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function run(...args: string[]) {
  return spawnSync(binary, args, { cwd: repository, env, encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024 });
}
function stub(name: string, source: string): void { const file = path.join(tools, name); writeFileSync(file, `#!/bin/sh\n${source}\n`); chmodSync(file, 0o755); }
try {
  git("init", "-q", "-b", "main"); git("config", "user.name", "Agent Tool Smoke"); git("config", "user.email", "agent-tool@example.invalid");
  writeFileSync(path.join(repository, "REVIEW.md"), "TRUSTED BASE POLICY\n");
  writeFileSync(path.join(repository, "tracked.txt"), "base\n"); git("add", "."); git("commit", "-qm", "test: base");
  git("switch", "-qc", "feature"); writeFileSync(path.join(repository, "tracked.txt"), "changed\n"); git("add", "."); git("commit", "-qm", "test: change");
  writeFileSync(path.join(repository, "untracked-secret.txt"), "DO_NOT_REVIEW_UNTRACKED\n");
  stub("gh", "echo 'unexpected GitHub dependency' >&2; exit 91");
  const prompt = path.join(tools, "prompt.txt");
  // Paths are generated temporary paths, quoted for the shell with single quotes.
  const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  stub("agy", `cat > ${q(prompt)}\nprintf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"Compiled agy review\\nVERDICT: CLEAN\\n"}}'`);
  stub("claude", `cat > ${q(prompt)}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Compiled Claude review\\nVERDICT: CLEAN\\n","modelUsage":{"claude-opus-5-5":{"inputTokens":10,"outputTokens":5,"costUSD":0.01}}}'`);
  stub("opencode", `cat > ${q(prompt)}\nprintf '%s\\n' '{"type":"text","part":{"id":"prt_1","type":"text","text":"Compiled OpenCode review\\nVERDICT: CLEAN\\n"}}' '{"type":"step_finish","part":{"type":"step-finish","reason":"stop","cost":0.01,"tokens":{"input":10,"output":5}}}'`);
  stub("codex", `cat > ${q(prompt)}\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = '--output-last-message' ]; then shift; printf 'Compiled Codex review\\nVERDICT: CLEAN\\n' > "$1"; exit 0; fi\n  shift\ndone\nexit 92`);
  assert.equal(run("--version").status, 0);
  assert.equal(run("--help").status, 0);
  const compact = run("run", "--", "/bin/sh", "-c", "printf 'standalone output\\n'; exit 7");
  assert.equal(compact.status, 7);
  const receipt = JSON.parse(compact.stdout);
  try {
    assert.equal(receipt.exitCode, 7);
    assert.match(compact.stderr, /standalone output/);
    assert.match(run("logs", receipt.log).stdout, /standalone output/);
  } finally { rmSync(path.dirname(receipt.log), { recursive: true, force: true }); }
  for (const name of ["agy", "claude", "codex", "opencode"]) {
    const result = run("review", name, "--base", "main");
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.match(result.stdout, /VERDICT: CLEAN/);
    const receiptLine = result.stderr.split("\n").find((line) => line.includes('"review-receipt"'));
    assert.ok(receiptLine, `${name}: expected review-receipt on stderr`);
    const reviewReceipt = JSON.parse(receiptLine!) as { event: string; reviewer: string; verdict: string };
    assert.equal(reviewReceipt.event, "review-receipt");
    assert.equal(reviewReceipt.reviewer, name);
    assert.equal(reviewReceipt.verdict, "CLEAN");
    const raw = readFileSync(prompt, "utf8");
    const captured = name === "agy" ? JSON.parse(raw.trim()).message.content : raw;
    assert.match(captured, /TRUSTED BASE POLICY/);
    assert.match(captured, /\+changed/);
    assert.doesNotMatch(captured, /DO_NOT_REVIEW_UNTRACKED/);
    const snapshot = /Repository root: (.+)/.exec(captured)?.[1];
    assert.ok(snapshot);
    assert.equal(existsSync(snapshot!), false, "review snapshot cleaned up");
  }
  const userConfig = path.join(temporary, "user-config.json");
  writeFileSync(userConfig, JSON.stringify({ schemaVersion: 1, review: { disabled: ["codex"] } }));
  const disabled = spawnSync(binary, ["review", "codex", "--base", "main"], { cwd: repository, env: { ...env, AGENT_TOOL_USER_CONFIG: userConfig }, encoding: "utf8", timeout: 15_000 });
  assert.equal(disabled.status, 1);
  assert.match(disabled.stderr, /Reviewer 'codex' is disabled/);
  assert.equal(run("review", "unknown", "--base", "main").status, 1);
  assert.equal(run("review", "claude", "--base").status, 1);
  assert.equal(run("review", "claude", "--base", "-invalid").status, 1);
  assert.equal(run("review", "claude", "--model").status, 1);
  assert.equal(run("review", "claude", "--model", "-bad").status, 1);
  assert.equal(run("review", "opencode", "--model", "bad-model", "--base", "main").status, 1);
  const overridden = run("review", "agy", "--model", "claude-sonnet-5-5", "--base", "main");
  assert.equal(overridden.status, 0, overridden.stderr);
  const overriddenReceipt = JSON.parse(overridden.stderr.split("\n").find((line) => line.includes('"review-receipt"'))!);
  assert.equal(overriddenReceipt.model, "claude-sonnet-5-5");
  assert.equal(run("skills", "install").status, 0);
  assert.equal(existsSync(path.join(repository, ".agents")), false);
  assert.equal(run("skills", "check").status, 1);
  assert.equal(existsSync(path.join(repository, ".agents")), false);
  assert.equal(run("skills", "install", "--apply").status, 0);
  assert.ok(existsSync(path.join(repository, ".agents/skills/ship-pr/SKILL.md")));
  assert.ok(existsSync(path.join(repository, ".claude/skills/ship-pr/SKILL.md")));
  assert.equal(readFileSync(path.join(repository, ".agents/skills/update-dependencies/SKILL.md"), "utf8"), readFileSync(path.join(repository, ".claude/skills/update-dependencies/SKILL.md"), "utf8"));
  const plan = path.join(repository, "plan.json");
  const safePlan = { format_version: "1.2", terraform_version: "1.14.0", complete: true, configuration: {}, planned_values: {} };
  writeFileSync(plan, JSON.stringify(safePlan));
  assert.equal(run("dependencies", "check-terraform-plan", plan).status, 0);
  writeFileSync(plan, JSON.stringify({ ...safePlan, resource_changes: [{ address: "module.api.aws_instance.main", mode: "managed", change: { actions: ["delete", "create"], after: { secret: "private-attribute" } } }] }));
  const unsafePlan = run("dependencies", "check-terraform-plan", plan);
  assert.equal(unsafePlan.status, 1);
  assert.equal(JSON.parse(unsafePlan.stdout).ok, false);
  assert.doesNotMatch(unsafePlan.stdout, /private-attribute/);
  writeFileSync(plan, '{"secret":"private-attribute",invalid}');
  const invalidPlan = run("dependencies", "check-terraform-plan", plan);
  assert.equal(invalidPlan.status, 1);
  assert.doesNotMatch(invalidPlan.stderr, /private-attribute/);
  assert.equal(run("skills", "check").status, 0);
  assert.equal(run("skills", "check", "--apply").status, 1);
  const skill = path.join(repository, ".agents/skills/ship-pr/SKILL.md");
  const source = readFileSync(skill, "utf8");
  writeFileSync(skill, "local edit");
  assert.equal(run("skills", "check").status, 1);
  assert.equal(readFileSync(skill, "utf8"), "local edit");
  writeFileSync(skill, source);
  assert.equal(run("init").status, 0);
  assert.equal(run("init").status, 1, "init cannot overwrite policy");
  writeFileSync(path.join(repository, "agent-tool.json"), '{"schemaVersion":2}');
  assert.equal(run("review", "claude", "--base", "main").status, 1);
  writeFileSync(path.join(repository, "agent-tool.json"), '{"schemaVersion":1}');
  mkdirSync(path.join(repository, "assets/brand"), { recursive: true });
  writeFileSync(path.join(repository, "assets/brand/logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect width="1" height="2" fill="#f00"/></svg>');
  writeFileSync(path.join(repository, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, images: { targets: { web: { dir: "public", outputs: [{ path: "icon.png", size: 48, opaque: true, layers: [{ source: "logo" }] }] } } } }));
  const images = run("images", "build");
  assert.equal(images.status, 0, images.stderr);
  assert.deepEqual(JSON.parse(images.stdout).targets[0].written, ["public/icon.png"]);
  const icon = readFileSync(path.join(repository, "public/icon.png"));
  assert.deepEqual([icon.readUInt32BE(16), icon.readUInt32BE(20), icon[25]], [48, 48, 2], "the embedded renderer writes an opaque PNG");
  assert.equal(JSON.parse(run("perf", "diff", path.join(repository, "public/icon.png"), path.join(repository, "public/icon.png")).stdout).differing, 0, "the embedded PNG decoder diffs screenshots");
  writeFileSync(path.join(repository, ".gitignore"), ".turbo\n");
  mkdirSync(path.join(repository, ".turbo"));
  writeFileSync(path.join(repository, ".turbo/cache"), "x");
  const space = run("space", "--json", "--include-busy");
  assert.equal(space.status, 0, space.stderr);
  assert.deepEqual(JSON.parse(space.stdout).repos[0].candidates.map((candidate: { path: string }) => candidate.path), [".turbo"], "disk cleanup previews without Bun");
  assert.ok(existsSync(path.join(repository, ".turbo/cache")));
  // The embedded runtime's fetch probes a local site; the server answers while the binary runs.
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response('<html lang="en"><title>Smoke Site</title><meta name="robots" content="noindex"></html>', { headers: { "content-type": "text/html", "x-robots-tag": "noindex" } }) });
  try {
    const child = Bun.spawn([binary, "seo", "probe", "--page", `127.0.0.1:${site.port}`, "/"], { cwd: repository, env: { ...env, SEO_PROBE_SCHEME: "http" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /title \(10 chars\): Smoke Site\n  description/);
    assert.match(stdout, /x-robots-tag: noindex\n/);
  } finally { site.stop(true); }
  stub("claude", `cat > /dev/null\ngit -c commit.gpgsign=false -c core.hooksPath=/dev/null -C ${q(repository)} commit --allow-empty -qm 'test: concurrent head change'\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"Complete review\\nVERDICT: CLEAN\\n"}'`);
  const drifted = run("review", "claude", "--base", "main");
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /HEAD changed during review/);
  const v1 = path.join(reviewsDir, "v1");
  const ledgerFiles = readdirSync(v1).flatMap(date => readdirSync(path.join(v1, date)).map(file => path.join(v1, date, file)));
  assert.ok(ledgerFiles.length >= 12, "review runs recorded started/finished events in the isolated ledger");
  assert.ok(ledgerFiles.some(file => file.endsWith(".finished.json") && JSON.parse(readFileSync(file, "utf8")).outcome?.reason === "head-moved"), "HEAD drift recorded a head-moved ledger event");
  console.log("Standalone executable passed reviews for all four harnesses, skill installation, image rendering, pixel diffs, disk cleanup previews, an SEO probe, cleanup, HEAD drift rejection, ledger recording, and failure handling without Bun or Node on PATH.");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
