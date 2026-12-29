import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync, type StdioOptions } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, parseConfig } from "../config";
import { branchErrors } from "./branch";
import { binaryPaths, evaluateGate, signatureAccepted } from "./checks";
import { parseGroup } from "../commands/group";
import { checkoutRoot, timeoutOptions } from "./core";
import { normalizeGitRemoteUrl } from "./branchRefs";

const cli = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture(config: Record<string, unknown> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "workflow-tests-")); directories.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", AGENT_TOOL_CONFIG: "", GITHUB_BASE_REF: "" };
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}, stdio: StdioOptions = "pipe") => spawnSync(process.execPath, [cli, ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 15000, stdio });
  git(["init", "-b", "main"]); git(["config", "user.name", "Test"]); git(["config", "user.email", "test@example.com"]); git(["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, ...config }));
  writeFileSync(path.join(root, "tracked"), "baseline\n"); git(["add", "."]); git(["commit", "-m", "chore: initialize"]);
  return { root, env, git, run };
}
function hooksFixture() {
  const f = fixture({ hooks: { files: [{ source: "scripts/git/hooks/pre-push", target: "pre-push", executable: true }] } });
  mkdirSync(path.join(f.root, "scripts/git/hooks"), { recursive: true }); writeFileSync(path.join(f.root, "scripts/git/hooks/pre-push"), "#!/bin/sh\nexit 0\n"); f.git(["add", "."]); f.git(["commit", "-m", "chore: add hook"]); return f;
}

test("Git ref rules compose with branch policy and optional length cap", () => {
  for (const name of ["feat/foo..bar", "feat/topic.lock", "feat/a@{b}", "@{-1}", "feat/trailing.", "feat//double", "-f"]) expect(branchErrors(name, DEFAULT_CONFIG).length).toBeGreaterThan(0);
  for (const name of ["feat/name", "chore/a/b", "main"]) expect(branchErrors(name, DEFAULT_CONFIG)).toEqual([]);
  const config = parseConfig(JSON.stringify({ schemaVersion: 1, branch: { maxLength: null, types: ["cleanup"], exempt: ["staging"] } }));
  expect(branchErrors("cleanup/" + "a".repeat(120), config)).toEqual([]); expect(branchErrors("staging", config)).toEqual([]); expect(branchErrors("feat/name", config).length).toBe(1);
});
test("malformed workflow policies fail", () => {
  for (const policy of [{ branch: { maxLength: 0 } }, { commits: { signatures: "signed-ish" } }, { hooks: { files: [{ source: "../hook", target: "pre-push", executable: true }] } }, { binaries: { allow: ["../secret"] } }]) expect(() => parseConfig(JSON.stringify({ schemaVersion: 1, ...policy }))).toThrow();
});
test("signature presence and verification are separate", () => {
  for (const status of ["G", "U", "E", "X", "Y", "R"]) expect(signatureAccepted(status, "present")).toBe(true);
  for (const status of ["N", "B", "", "?"]) expect(signatureAccepted(status, "present")).toBe(false);
  expect(signatureAccepted("E", "verified")).toBe(false); expect(signatureAccepted("G", "verified")).toBe(true);
});
test("binary rename parsing preserves unusual filenames", () => {
  expect(binaryPaths("-\t-\t\0old\0new\tfile\n.png\0\n2\t1\ttext\0")).toEqual(["new\tfile\n.png"]);
  expect(() => binaryPaths("-\t-\t\0old\0")).toThrow();
});
test("aggregate gate enforces exact conditional success/skip and missing-job rules", () => {
  expect(evaluateGate({}).ok).toBe(false); expect(evaluateGate({ a: { result: "success" } }, { required: ["b"] }).ok).toBe(false);
  for (const result of ["failure", "cancelled", "pending", "skipped"]) expect(evaluateGate({ a: { result } }).ok).toBe(false);
  const policy = { required: ["changes"], conditional: [{ job: "native", source: "changes", output: "native" }] };
  expect(evaluateGate({ changes: { result: "success", outputs: { native: "false" } }, native: { result: "skipped" } }, policy).ok).toBe(true);
  expect(evaluateGate({ changes: { result: "success", outputs: { native: "true" } }, native: { result: "skipped" } }, policy).ok).toBe(false);
  expect(evaluateGate({ changes: { result: "success", outputs: { native: false } }, native: { result: "skipped" } }, policy).ok).toBe(false);
});
test("detached branch checking requires explicit names", () => {
  const f = fixture(); f.git(["checkout", "--detach"]);
  expect(f.run(["branch", "check", "feat/good"]).status).toBe(0); expect(f.run(["branch", "check"]).status).toBe(1); expect(f.run(["branch", "check", "feat/foo..bar"]).status).toBe(1);
});
test("branch creation pins remote base and avoids local upstream settings", () => {
  const f = fixture(); const remote = path.join(f.root, "remote.git");
  f.git(["init", "--bare", remote]); f.git(["remote", "add", "origin", remote]); f.git(["push", "origin", "main"]); f.git(["config", "branch.autoSetupMerge", "always"]);
  writeFileSync(path.join(f.root, ".git/info/exclude"), "remote.git/\n");
  const result = f.run(["branch", "create", "chore/task", "--base", "main"]); expect(result.status).toBe(0);
  // stdout carries only the JSON result, and Git's progress stays off stderr.
  expect(JSON.parse(result.stdout).branch).toBe("chore/task"); expect(result.stderr).toBe("");
  expect(f.git(["branch", "--show-current"])).toBe("chore/task");
  expect(spawnSync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], { cwd: f.root, env: f.env }).status).not.toBe(0);
  expect(f.run(["branch", "create", "chore/task", "--base", "main"]).status).toBe(1);
  writeFileSync(path.join(f.root, "user-edit"), "keep"); expect(f.run(["branch", "create", "chore/another", "--base", "main"]).status).toBe(1); expect(readFileSync(path.join(f.root, "user-edit"), "utf8")).toBe("keep");
}, 20_000);
test("push runs normal hooks and detects hook-created commits", () => {
  const f = fixture(); const remote = path.join(f.root, "remote.git"); f.git(["init", "--bare", remote]); f.git(["remote", "add", "origin", remote]); writeFileSync(path.join(f.root, ".git/info/exclude"), "remote.git/\n"); f.git(["switch", "-c", "chore/push"]);
  const bin = path.join(f.root, ".git/bin"); mkdirSync(bin); writeFileSync(path.join(bin, "gh"), `#!${process.execPath}\nconsole.log(JSON.stringify({nameWithOwner:'o/r',defaultBranchRef:{name:'main'}}));\n`); chmodSync(path.join(bin, "gh"), 0o755);
  const start = f.git(["rev-parse", "HEAD"]); writeFileSync(path.join(f.root, ".git/hooks/pre-push"), "#!/bin/sh\ngit -c core.hooksPath=/dev/null commit --allow-empty -m 'chore: changed by hook'\n"); chmodSync(path.join(f.root, ".git/hooks/pre-push"), 0o755);
  const result = f.run(["branch", "push", start], { PATH: bin + path.delimiter + process.env.PATH }); expect(result.status).toBe(1); expect(result.stderr).toContain("Push changed local or remote HEAD"); expect(f.git(["rev-parse", "HEAD"])).not.toBe(start);
});
test("commit checking rejects unsigned commits, trailers and invalid revisions", () => {
  const f = fixture({ commits: { signatures: "present" } }); expect(f.run(["commits", "check", "--range", "HEAD"]).status).toBe(1); expect(f.run(["commits", "check", "--range", "missing"]).status).toBe(1); expect(f.run(["commits", "check", "--range", "HEAD", "--exclude", "HEAD"]).status).toBe(0);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1 })); f.git(["add", "."]); f.git(["commit", "-m", "chore: adjust\n\nCo-authored-by: Someone <a@example.com>"]); expect(f.run(["commits", "check", "--range", "HEAD^..HEAD"]).status).toBe(1);
});
test("binary checks read the allowlist from the commit a change starts from", () => {
  const f = fixture(); const allowIcon = JSON.stringify({ schemaVersion: 1, binaries: { allow: ["icon.png"] } });
  writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 1, 2, 3])); f.git(["add", "icon.png"]);
  // Neither a working-tree nor a staged allowlist approves: the index is judged by HEAD's committed one.
  writeFileSync(path.join(f.root, "agent-tool.json"), allowIcon);
  expect(f.run(["checks", "binaries", "--staged"]).status).toBe(1);
  f.git(["add", "agent-tool.json"]);
  let result = f.run(["checks", "binaries", "--staged"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, rejected: ["icon.png"], policy: { from: f.git(["rev-parse", "HEAD"]), allow: [] }, hint: expect.stringContaining("ask before adding one") });
  // Committed together, the widening and the binary are one change, judged by its base.
  f.git(["commit", "-qm", "feat: allow and add the icon"]);
  expect(f.run(["checks", "binaries", "--range", "HEAD^..HEAD"]).status).toBe(1);
  expect(f.run(["checks", "binaries", "--range", "HEAD^...HEAD"]).status).toBe(1);
  // Once the allowlist is in the base, the files it allows pass, and others do not.
  result = f.run(["checks", "binaries", "--all"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, policy: { allow: ["icon.png"] } });
  expect(JSON.parse(result.stdout).hint).toBeUndefined();
  writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 4, 5])); writeFileSync(path.join(f.root, "other.png"), Buffer.from([0, 6]));
  f.git(["add", "."]); f.git(["commit", "-qm", "feat: change the icon"]);
  result = f.run(["checks", "binaries", "--range", "HEAD^..HEAD"]);
  expect(JSON.parse(result.stdout)).toMatchObject({ binaries: ["icon.png", "other.png"], rejected: ["other.png"] });
  // A base without agent-tool.json, or with one that does not parse, allows nothing.
  f.git(["rm", "-q", "agent-tool.json"]); f.git(["commit", "-qm", "chore: drop the policy"]);
  writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 7])); f.git(["add", "."]); f.git(["commit", "-qm", "feat: icon again"]);
  expect(JSON.parse(f.run(["checks", "binaries", "--range", "HEAD^..HEAD"]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { allow: [] } });
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, binaries: { allow: ["*.png"] } })); f.git(["add", "."]); f.git(["commit", "-qm", "chore: broad policy"]);
  // The change that repairs a broken base allowlist cannot use its own repair.
  writeFileSync(path.join(f.root, "agent-tool.json"), allowIcon); writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 8])); f.git(["add", "."]); f.git(["commit", "-qm", "fix: repair the policy"]);
  expect(JSON.parse(f.run(["checks", "binaries", "--range", "HEAD^..HEAD"]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { allow: [], error: expect.stringContaining("'*.png' must name a folder") } });
  // A range whose base is ambiguous is refused rather than guessed.
  f.git(["switch", "-q", "-c", "side", "HEAD^"]); f.git(["commit", "-q", "--allow-empty", "-m", "chore: side"]); f.git(["merge", "-q", "--no-edit", "main"]);
  expect(f.run(["checks", "binaries", "--range", "HEAD^!"]).stderr).toContain("so the commit the allowlist is read from is known");
});
test("by default the allowlist comes from where HEAD meets the default branch, not from its upstream", () => {
  const f = fixture(); f.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  f.git(["switch", "-q", "-c", "feat/icon"]);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, binaries: { allow: ["icon.png"] } })); f.git(["commit", "-qam", "chore: allow the icon"]);
  // The widening was pushed earlier, so the branch's upstream already carries it.
  f.git(["branch", "-q", "pushed", "HEAD"]); f.git(["config", "branch.feat/icon.remote", "."]); f.git(["config", "branch.feat/icon.merge", "refs/heads/pushed"]);
  writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 1])); f.git(["add", "icon.png"]); f.git(["commit", "-qm", "feat: icon"]);
  const result = f.run(["checks", "binaries"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ binaries: ["icon.png"], rejected: ["icon.png"], policy: { from: f.git(["rev-parse", "main"]), allow: [] } });
  // Without any default-branch ref, nothing is allowed rather than the upstream's widening.
  f.git(["update-ref", "-d", "refs/remotes/origin/main"]); f.git(["branch", "-q", "-m", "main", "trunk"]);
  expect(JSON.parse(f.run(["checks", "binaries"]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { from: null, allow: [] } });
});
test("the default branch may be master, or only what origin/HEAD names", () => {
  const f = fixture(); f.git(["branch", "-q", "-m", "main", "master"]);
  f.git(["switch", "-q", "-c", "feat/icon"]);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, binaries: { allow: ["icon.png"] } })); f.git(["commit", "-qam", "chore: allow the icon"]);
  f.git(["branch", "-q", "pushed", "HEAD"]); f.git(["config", "branch.feat/icon.remote", "."]); f.git(["config", "branch.feat/icon.merge", "refs/heads/pushed"]);
  writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 1])); f.git(["add", "icon.png"]); f.git(["commit", "-qm", "feat: icon"]);
  const master = f.git(["rev-parse", "master"]);
  expect(JSON.parse(f.run(["checks", "binaries"]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { from: master, allow: [] } });
  // origin/HEAD names the default branch ahead of origin/main, and the PR base in CI ahead of both.
  f.git(["update-ref", "refs/remotes/origin/trunk", "master"]); f.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]); f.git(["branch", "-q", "-D", "master"]);
  f.git(["update-ref", "refs/remotes/origin/main", "pushed"]);
  expect(JSON.parse(f.run(["checks", "binaries"]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { from: master, allow: [] } });
  expect(JSON.parse(f.run(["checks", "binaries"], { GITHUB_BASE_REF: "main" }).stdout)).toMatchObject({ ok: true, policy: { from: f.git(["rev-parse", "pushed"]), allow: ["icon.png"] } });
});
test("a range is judged by the commit it starts from, a three-dot range by the merge base", () => {
  const f = fixture(); const start = f.git(["rev-parse", "HEAD"]);
  f.git(["switch", "-q", "-c", "allowing"]);
  // A setting this version does not know does not hide the allowlist.
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, future: { setting: true }, binaries: { allow: ["icon.png"] } })); f.git(["commit", "-qam", "chore: allow the icon"]);
  f.git(["switch", "-q", "-c", "adding", start]);
  writeFileSync(path.join(f.root, "icon.png"), Buffer.from([0, 1])); f.git(["add", "icon.png"]); f.git(["commit", "-qm", "feat: icon"]);
  // Diverged branches: the merge base, not the left side, holds the allowlist for A...B.
  expect(JSON.parse(f.run(["checks", "binaries", "--range", "allowing...adding"]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { from: start, allow: [] } });
  expect(JSON.parse(f.run(["checks", "binaries", "--range", "allowing..adding"]).stdout)).toMatchObject({ ok: true, policy: { from: f.git(["rev-parse", "allowing"]), allow: ["icon.png"] } });
  // One revision compares it to the working tree and reads its allowlist.
  expect(JSON.parse(f.run(["checks", "binaries", "--range", "allowing"]).stdout)).toMatchObject({ ok: true, binaries: ["icon.png"], policy: { from: f.git(["rev-parse", "allowing"]) } });
  expect(JSON.parse(f.run(["checks", "binaries", "--range", start]).stdout)).toMatchObject({ rejected: ["icon.png"], policy: { from: start } });
});
test("allowlist entries name a folder before any wildcard, or one file", () => {
  const allow = (patterns: string[]) => parseConfig(JSON.stringify({ schemaVersion: 1, binaries: { allow: patterns } })).binaries.allow;
  const accepted = ["src/skyline.jpg", "skyline.jpg", "a!.png", "assets/a!b/*.png", "assets/fonts/*/*.ttf", "docs/fidelity/**/*.png", "genesis/{avatars,photos}/*.jpg"];
  expect(allow(accepted)).toEqual(accepted);
  for (const pattern of ["*.png", "**/*.png", "**", "*", "{assets,docs}/*.png", "[a]ssets/x.png", "!x.png", "?.png", "assets//x.png", "./x.png"]) {
    expect(() => allow([pattern])).toThrow("binaries.allow");
  }
});
test("hook preview is read-only and edited installed hooks are preserved", () => {
  const f = hooksFixture(); const destination = path.join(f.root, ".git/hooks/pre-push"); expect(f.run(["hooks", "install"]).status).toBe(0); expect(existsSync(destination)).toBe(false); expect(f.run(["hooks", "install", "--apply"]).status).toBe(0); expect(f.run(["hooks", "check"]).status).toBe(0);
  writeFileSync(destination, "user edit"); expect(f.run(["hooks", "install", "--apply"]).status).toBe(1); expect(readFileSync(destination, "utf8")).toBe("user edit");
});
test("adoption backs up an unmanaged symlink without changing its target", () => {
  const f = hooksFixture(); const destination = path.join(f.root, ".git/hooks/pre-push"); const other = path.join(f.root, "external-hook"); writeFileSync(other, "user hook"); symlinkSync(other, destination); expect(f.run(["hooks", "install", "--apply"]).status).toBe(1);
  const result = f.run(["hooks", "install", "--apply", "--adopt"]); expect(result.status).toBe(0); const receipt = JSON.parse(result.stdout); expect(receipt.backups).toHaveLength(1); expect(readFileSync(receipt.backups[0], "utf8")).toBe("user hook"); expect(readFileSync(other, "utf8")).toBe("user hook");
});
test("stale owned hook removal preserves unmanaged neighbors", () => {
  const f = hooksFixture(); expect(f.run(["hooks", "install", "--apply"]).status).toBe(0); writeFileSync(path.join(f.root, ".git/hooks/pre-commit"), "other tool"); f.git(["mv", "scripts/git/hooks/pre-push", "scripts/git/hooks/commit-msg"]);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, hooks: { files: [{ source: "scripts/git/hooks/commit-msg", target: "commit-msg", executable: true }] } })); expect(f.run(["hooks", "install", "--apply"]).status).toBe(0); expect(existsSync(path.join(f.root, ".git/hooks/pre-push"))).toBe(false); expect(readFileSync(path.join(f.root, ".git/hooks/pre-commit"), "utf8")).toBe("other tool");
});
test("hooks refuse tracked source destinations and override inherited global paths", () => {
  const f = hooksFixture(); f.git(["config", "core.hooksPath", "scripts/git/hooks"]); expect(f.run(["hooks", "install", "--apply"]).status).toBe(1); f.git(["config", "--unset", "core.hooksPath"]);
  const globalFile = path.join(f.root, "global-config"); writeFileSync(globalFile, "[core]\n hooksPath = /shared/global/hooks\n"); const result = f.run(["hooks", "install", "--apply"], { GIT_CONFIG_GLOBAL: globalFile }); expect(result.status).toBe(0); expect(JSON.parse(result.stdout).destination).toBe(realpathSync(path.join(f.root, ".git/hooks")));
});
test("groups reject invalid plans and retain source-bound timing history", () => {
  expect(() => parseGroup('{"label":"a","steps":[]}')).toThrow(); const f = fixture(); const plan = path.join(f.root, "plan.json"); writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "first", command: [process.execPath, "-e", "console.log('checked')"] }] })); expect(f.run(["run-group", plan]).status).toBe(0);
  const record = JSON.parse(f.run(["runs", "list", "--head", f.git(["rev-parse", "HEAD"])]).stdout).runs[0]; expect(record.status).toBe("passed"); expect(record.before).toEqual(record.after); expect(record.steps[0].receipt.log).toBeString();
});
test("source changes invalidate zero-exit validation and stop later steps", () => {
  const f = fixture(); const plan = path.join(f.root, "plan.json"); writeFileSync(plan, JSON.stringify({ label: "verify", steps: [{ label: "changes-source", command: [process.execPath, "-e", "require('fs').writeFileSync('tracked','changed')"] }, { label: "later", command: ["false"] }] })); expect(f.run(["run-group", plan]).status).toBe(1); const record = JSON.parse(f.run(["runs", "list"]).stdout).runs[0]; expect(record.status).toBe("failed"); expect(record.steps[1].status).toBe("pending"); expect(record.error).toContain("Source state changed");
});

function githubFixture() {
  const f = fixture(); f.git(["switch", "-c", "chore/workflow"]);
  const remote = path.join(f.root, ".git/remote.git"); f.git(["init", "--bare", remote]); f.git(["remote", "add", "origin", remote]); f.git(["push", "origin", "main", "chore/workflow"]);
  const commit = f.git(["rev-parse", "HEAD"]); const bin = path.join(f.root, ".git/bin"); mkdirSync(bin);
  const stateFile = path.join(f.root, ".git/api-state.json");
  const state = { commit, remote, status: "OPEN", checks: [{ name: "test", state: "SUCCESS", workflow: "CI" }], apiHead: commit, liveBase: commit };
  const save = (override: Record<string, unknown> = {}) => writeFileSync(stateFile, JSON.stringify({ ...state, ...override })); save();
  const script = `#!${process.execPath}
import {readFileSync,appendFileSync,writeFileSync,existsSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const a=process.argv.slice(2), s=JSON.parse(readFileSync(process.env.API_STATE,'utf8'));
appendFileSync(process.env.API_STATE+'.calls',JSON.stringify(a)+'\\n');
// transient maps an argument substring to how many matching calls fail with a network timeout first;
// deleteLands makes a failing DELETE remove the ref anyway, as a response lost in transit would.
const tf=process.env.API_STATE+'.transient', pending=existsSync(tf)?JSON.parse(readFileSync(tf,'utf8')):(s.transient??{});
const failing=Object.keys(pending).find(key=>pending[key]>0&&a.some(value=>value.includes(key)));
if(failing){pending[failing]--;writeFileSync(tf,JSON.stringify(pending));if(failing==='DELETE'&&s.deleteLands)execFileSync('git',['--git-dir='+s.remote,'update-ref','-d','refs/heads/chore/workflow']);console.error('Post "https://api.github.com/graphql": dial tcp 140.82.112.6:443: i/o timeout');process.exit(1);}
const fields=a[a.indexOf('--json')+1], say=(value)=>console.log(JSON.stringify(value));
const pr={number:1,state:s.status,title:'chore: workflow',url:'https://github.com/o/r/pull/1',headRefName:'chore/workflow',headRefOid:s.apiHead,baseRefName:s.baseRefName??'main',baseRefOid:s.liveBase,isDraft:false,mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',isCrossRepository:false,mergeCommit:{oid:s.commit}};
if(a[0]==='repo')say({nameWithOwner:'o/r',defaultBranchRef:{name:s.defaultBranch??'main'},url:'file://'+s.remote,sshUrl:'file://'+s.remote});
else if(a[0]==='config')console.log('https');
else if(a[0]==='api' && a[1] && a[1].startsWith('repos/o/r/git/ref/heads/')){
 const branch=a[1].slice('repos/o/r/git/ref/heads/'.length).split('/').map(decodeURIComponent).join('/');
 try{
  const sha=execFileSync('git',['--git-dir='+s.remote,'rev-parse','--verify','--quiet','refs/heads/'+branch+'^{commit}'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  say({ref:'refs/heads/'+branch,object:{type:'commit',sha}});
 }catch{console.error('gh: Not Found (HTTP 404)');process.exit(1);}
}
else if(a[0]==='api' && a.some(value=>value.includes('/compare/'))){
 const comparePath=a.find(value=>value.includes('/compare/'))??'';
 const live=comparePath.split('/compare/')[1]?.split('...')[0]??'';
 const behind=s.behindByOid && live in s.behindByOid ? s.behindByOid[live] : (s.behindBy??0);
 say({behind_by:behind});
}
else if(a[0]==='run' && a[1]==='cancel'){appendFileSync(process.env.API_STATE+'.cancelled',a[2]+'\\n');if((s.cancelFail??[]).includes(Number(a[2]))){console.error('cannot cancel');process.exit(1);}}
else if(a[0]==='run' && a[1]==='view' && a.includes('--json'))say({status:s.viewStatus??'in_progress'});
else if(a[0]==='run' && a[1]==='list' && !a.includes('--workflow'))say(s.runs??[]);
else if(a[0]==='pr' && a[1]==='checks'){
 const file=process.env.API_STATE+'.check-index', index=existsSync(file)?Number(readFileSync(file,'utf8')):0;
 const checks=Array.isArray(s.checksByPoll)?(s.checksByPoll[Math.min(index,s.checksByPoll.length-1)]??s.checks):s.checks;
 if(Array.isArray(s.checksByPoll))writeFileSync(file,String(index+1));
 if(s.moveBaseOnCheck && index+1===s.moveBaseOnCheck.poll)execFileSync('git',['--git-dir='+s.remote,'update-ref','refs/heads/'+(s.moveBaseOnCheck.branch??'main'),s.moveBaseOnCheck.oid]);
 say(checks);
}
else if(a[0]==='pr' && fields==='headRefOid,statusCheckRollup'){
 const file=process.env.API_STATE+'.check-index', index=existsSync(file)?Number(readFileSync(file,'utf8')):0;
 const checks=Array.isArray(s.checksByPoll)?(s.checksByPoll[Math.min(index,s.checksByPoll.length-1)]??s.checks):s.checks;
 say({headRefOid:s.apiHead,statusCheckRollup:checks});
}
else if(a[0]==='pr'){
 // closeOnView closes the PR from that full view onward, to reach checks made after the first reads.
 if(s.closeOnView&&fields&&fields.startsWith('number,url,state')){const file=process.env.API_STATE+'.views',count=(existsSync(file)?Number(readFileSync(file,'utf8')):0)+1;writeFileSync(file,String(count));if(count>=s.closeOnView)pr.state='CLOSED';}
 say(pr);
}
else if(a[0]==='run'){
 const file=process.env.API_STATE+'.polls', count=existsSync(file)?Number(readFileSync(file,'utf8')):0;writeFileSync(file,String(count+1));
 say([{databaseId:42,headSha:s.commit,status:count===0?'in_progress':'completed',conclusion:'success',url:'https://example.com/run/42'}]);
}
else if(a[0]==='api' && a.some(value=>value.includes('/rules/branches/'))){for(const rule of s.rules??[])say(rule);}
else if(a[0]==='api' && a.some(value=>value.endsWith('/protection'))){if(s.protection)say(s.protection);else{console.error('HTTP '+(s.protectionStatus??404));process.exit(1);}}
else if(a[0]==='api' && a.includes('POST')){const body=JSON.parse(readFileSync(0,'utf8'));writeFileSync(process.env.API_STATE+'.reply',JSON.stringify(body));say({id:100,...body});}
else if(a[0]==='api' && a.some(value=>value.includes('/pulls/comments/')))say({pull_request_url:'https://api.github.com/repos/o/r/pulls/'+(a.some(value=>value.endsWith('/99'))?'2':'1')});
else if(a[0]==='api' && a.includes('DELETE')){appendFileSync(process.env.API_STATE+'.deleted','yes');execFileSync('git',['--git-dir='+s.remote,'update-ref','-d','refs/heads/chore/workflow']);}
else if(a[0]==='api' && a[1]==='graphql'){
 const query=a.find(value=>value.startsWith('query='));
 if(query.includes('resolveReviewThread'))say({data:{resolveReviewThread:{thread:{id:'T1',isResolved:true}}}});
 else if(query.includes('reviewThreads')){
  const comments={nodes:[{id:'C1',databaseId:11,body:'finding',url:'https://example.com',author:{login:'reviewer'}}],pageInfo:{hasNextPage:true,endCursor:'comments-next'}};
  const nodes=a.includes('cursor=threads-next')?[]:[{id:'T1',isResolved:false,isOutdated:false,path:'file',line:1,comments}];
  say({data:{repository:{pullRequest:{reviewThreads:{nodes,pageInfo:{hasNextPage:!!nodes.length,endCursor:nodes.length?'threads-next':null}}}}}});
 }else if(query.includes('... on PullRequestReviewThread'))say({data:{node:{comments:{nodes:[{id:'C2',databaseId:12,body:'reply',url:'https://example.com',author:null}],pageInfo:{hasNextPage:false,endCursor:null}}}}});
 else say({data:{repository:{pullRequest:{id:'P1',state:'OPEN',baseRefName:'main',headRefOid:s.apiHead,autoMergeRequest:null,isInMergeQueue:false}}}});
}else {console.error('unexpected gh call '+a.join(' '));process.exit(1);}
`;
  writeFileSync(path.join(bin, "gh"), script); chmodSync(path.join(bin, "gh"), 0o755);
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}, stdio: StdioOptions = "pipe") => f.run(args, { PATH: bin + path.delimiter + process.env.PATH, API_STATE: stateFile, ...extra }, stdio);
  return { ...f, run, save, stateFile, commit, bin };
}
/**
 * The write end of a pipe whose only reader already exited, as stderr is under
 * `2>&1 | jq` once jq rejects Git's progress text and quits: any write to it
 * raises SIGPIPE. Opening the FIFO's reader first lets the writer open without
 * blocking; closing the reader leaves the writer with no reader.
 */
function pipeWithoutReader(directory: string): number {
  const fifo = path.join(directory, "stderr-without-reader");
  execFileSync("mkfifo", [fifo]);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  const writer = openSync(fifo, constants.O_WRONLY);
  closeSync(reader);
  return writer;
}

test("CI waiter does not pass no-check races, duplicate pending jobs, or head drift", () => {
  const f = githubFixture(); f.save({ checks: [] }); let result = f.run(["pr", "checks", "--wait", "--timeout", "0"]); expect(result.status).toBe(1); expect(result.stderr).toContain("Timed out waiting");
  f.save({ checks: [{ name: "test", workflow: "CI", state: "SUCCESS" }, { name: "test", workflow: "CI", state: "PENDING" }] }); result = f.run(["pr", "checks"]); expect(result.status).toBe(1); expect(JSON.parse(result.stdout).waiting).toBe(true);
  f.save({ apiHead: "a".repeat(40) }); result = f.run(["pr", "checks"]); expect(result.status).toBe(1); expect(result.stderr).toContain("HEAD changed");
  f.save(); expect(f.run(["pr", "checks", "--wait"]).status).toBe(0);
}, 30_000);
const strictFreshness = (root: string) => writeFileSync(path.join(root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, merge: { requireStrictBaseFreshness: true } }));
test("with strict base freshness the CI waiter stops once the head falls behind its live base, unless --allow-behind", () => {
  const f = githubFixture(); strictFreshness(f.root); f.save({ checks: [{ name: "test", workflow: "CI", state: "PENDING" }], behindBy: 2 });
  let result = f.run(["pr", "checks", "--wait", "--timeout", "60"]); expect(result.status).toBe(1);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ ok: false, waiting: false, behind: true, base: { branch: "main", liveOid: f.commit, behindBy: 2, behind: true } });
  expect(report.reason).toContain(`pr cancel-runs --head ${f.commit}`);
  result = f.run(["pr", "checks", "--allow-behind"]); expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ waiting: true, behind: true });
}, 30_000);
test("by default a head behind its base keeps waiting and passes on green checks, reporting behind", () => {
  const f = githubFixture(); f.save({ checks: [{ name: "test", workflow: "CI", state: "PENDING" }], behindBy: 2 });
  let result = f.run(["pr", "checks", "--wait", "--timeout", "0"]); expect(result.status).toBe(1);
  expect(result.stderr).toContain("Timed out waiting"); expect(result.stderr).toContain('"behind":true');
  f.save({ behindBy: 2 }); result = f.run(["pr", "checks", "--wait"]); expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ ok: true, behind: true, base: { branch: "main", behindBy: 2, behind: true } }); expect(report.reason).toBeNull();
}, 30_000);
test("with strict base freshness green checks on a head behind its base pass only with --allow-behind", () => {
  const f = githubFixture(); strictFreshness(f.root); f.save({ behindBy: 1 });
  expect(f.run(["pr", "checks"]).status).toBe(1);
  expect(f.run(["pr", "checks", "--allow-behind"]).status).toBe(0);
  f.save({ behindBy: 0 }); const result = f.run(["pr", "checks", "--wait"]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, behind: false, base: { behindBy: 0 } });
}, 30_000);
test("CI waiter refuses a closed PR seen by its post-check PR view", () => {
  const f = githubFixture(); f.save({ closeOnView: 1 });
  let result = f.run(["pr", "checks", "--allow-behind"]); expect(result.status).toBe(1);
  expect(readFileSync(f.stateFile + ".views", "utf8")).toBe("1");
  expect(result.stderr).toContain("state changed");

  // Across a multi-tick wait, a PR closed on a later poll fails on that tick's single view.
  const f2 = githubFixture();
  f2.save({ closeOnView: 2, checksByPoll: [[{ name: "test", workflow: "CI", state: "PENDING" }], [{ name: "test", workflow: "CI", state: "SUCCESS" }]] });
  result = f2.run(["pr", "checks", "--wait", "--timeout", "10", "--interval", "1"]);
  expect(result.status).toBe(1);
  expect(readFileSync(f2.stateFile + ".views", "utf8")).toBe("2");
  expect(result.stderr).toContain("state changed");
}, 20_000);
test("CI waiter compares a retargeted PR with its new base", () => {
  const f = githubFixture(); f.git(["push", "origin", "main:refs/heads/release"]);
  f.save({ baseRefName: "release", behindBy: 4 });
  const result = f.run(["pr", "checks", "--wait"]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ behind: true, base: { branch: "release", behindBy: 4 } });
  expect(readFileSync(f.stateFile + ".calls", "utf8")).toContain(`/compare/${f.commit}...${f.commit}`);
});
test("pr cancel-runs refuses a full page of runs rather than report a partial cancel", () => {
  const f = githubFixture(); const old = "b".repeat(40);
  f.save({ runs: Array.from({ length: 1000 }, (_, id) => ({ databaseId: id, status: "completed", headSha: old, headBranch: "chore/workflow", workflowName: "CI", event: "push", url: "u" })) });
  const result = f.run(["pr", "cancel-runs", "--head", old]); expect(result.status).toBe(1);
  expect(result.stderr).toContain("1000 or more workflow runs");
  expect(existsSync(f.stateFile + ".cancelled")).toBe(false);
});
test("a CI wait compares once per live base OID rather than once per poll", () => {
  const f = githubFixture(); f.save({ checks: [{ name: "test", workflow: "CI", state: "PENDING" }] });
  expect(f.run(["pr", "checks", "--wait", "--timeout", "1", "--interval", "1"]).status).toBe(1);
  const calls = readFileSync(f.stateFile + ".calls", "utf8").split("\n");
  expect(calls.filter(line => line.includes("statusCheckRollup")).length).toBeGreaterThan(1);
  expect(calls.filter(line => line.includes("/compare/"))).toHaveLength(1);
}, 20_000);
test("pr checks --wait deduplicates gh calls, skips per-tick base checks without stopBehind, and avoids git ls-remote", () => {
  const realGit = Bun.which("git")!;
  const withGitSpy = (f: ReturnType<typeof githubFixture>) => {
    const spyBin = path.join(f.root, ".git/spy-bin");
    const gitCalls = path.join(f.root, ".git/git-calls.log");
    mkdirSync(spyBin);
    writeFileSync(path.join(spyBin, "git"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(gitCalls)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
    chmodSync(path.join(spyBin, "git"), 0o755);
    return {
      run: (args: string[]) => f.run(args, { PATH: `${f.bin}${path.delimiter}${spyBin}${path.delimiter}${process.env.PATH}` }),
      ghCalls: () => readFileSync(f.stateFile + ".calls", "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]),
      gitCalls: () => existsSync(gitCalls) ? readFileSync(gitCalls, "utf8").trim().split("\n").filter(Boolean) : [],
    };
  };

  // Without strict base freshness (!stopBehind): 2 pending ticks then 1 passing tick.
  // Pending ticks only run checkSnapshot (3 gh calls each); live base is read once when checks settle.
  const f1 = githubFixture();
  f1.save({
    checksByPoll: [
      [{ name: "test", workflow: "CI", state: "PENDING" }],
      [{ name: "test", workflow: "CI", state: "PENDING" }],
      [{ name: "test", workflow: "CI", state: "SUCCESS" }],
    ],
  });
  const spy1 = withGitSpy(f1);
  const res1 = spy1.run(["pr", "checks", "--wait", "--head", f1.commit, "--timeout", "30", "--interval", "1"]);
  expect(res1.status).toBe(0);
  expect(JSON.parse(res1.stdout)).toMatchObject({ ok: true, waiting: false, behind: false, base: { branch: "main", liveOid: f1.commit, behindBy: 0, behind: false } });
  const gh1 = spy1.ghCalls();
  expect(gh1.filter(c => c[0] === "repo")).toHaveLength(1);
  expect(gh1.filter(c => c[0] === "config")).toHaveLength(0);
  expect(gh1.filter(c => c[0] === "pr" && c[1] === "view" && c.includes("headRefOid,statusCheckRollup"))).toHaveLength(3);
  expect(gh1.filter(c => c[0] === "pr" && c[1] === "checks")).toHaveLength(3);
  expect(gh1.filter(c => c[0] === "pr" && c[1] === "view" && (c[c.indexOf("--json") + 1] ?? "").startsWith("number,url,state"))).toHaveLength(3);
  expect(gh1.filter(c => c[0] === "api" && c[1]?.includes("/git/ref/heads/"))).toHaveLength(1);
  expect(gh1.filter(c => c[0] === "api" && c[1]?.includes("/compare/"))).toHaveLength(1);
  // 2 init (repo view, current-branch pr view) + 3*3 checkSnapshot + 1 git/ref + 1 compare = 13 total gh calls.
  expect(gh1).toHaveLength(13);
  expect(spy1.gitCalls().filter(line => line.includes("ls-remote"))).toHaveLength(0);

  // With strict base freshness (stopBehind): checks base on every tick via REST API (still zero SSH ls-remote),
  // caches /compare/ while live base OID is unchanged, and stops immediately when base moves on tick 3.
  const f2 = githubFixture();
  strictFreshness(f2.root);
  const moved = f2.git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "chore: base advanced"]);
  f2.git(["push", "origin", `${moved}:refs/heads/moved-tmp`]);
  f2.save({
    checksByPoll: [
      [{ name: "test", workflow: "CI", state: "PENDING" }],
      [{ name: "test", workflow: "CI", state: "PENDING" }],
      [{ name: "test", workflow: "CI", state: "PENDING" }],
    ],
    moveBaseOnCheck: { poll: 3, branch: "main", oid: moved },
    behindByOid: { [f2.commit]: 0, [moved]: 1 },
  });
  const spy2 = withGitSpy(f2);
  const res2 = spy2.run(["pr", "checks", "--wait", "--head", f2.commit, "--timeout", "30", "--interval", "1"]);
  expect(res2.status).toBe(1);
  expect(JSON.parse(res2.stdout)).toMatchObject({ ok: false, waiting: false, behind: true, base: { branch: "main", liveOid: moved, behindBy: 1, behind: true } });
  const gh2 = spy2.ghCalls();
  expect(gh2.filter(c => c[0] === "repo")).toHaveLength(1);
  expect(gh2.filter(c => c[0] === "config")).toHaveLength(0);
  expect(gh2.filter(c => c[0] === "pr" && c[1] === "view" && (c[c.indexOf("--json") + 1] ?? "").startsWith("number,url,state"))).toHaveLength(3);
  expect(gh2.filter(c => c[0] === "api" && c[1]?.includes("/git/ref/heads/"))).toHaveLength(3);
  // Tick 1 compares original commit (cached on tick 2); tick 3 compares moved base -> 2 compare calls total.
  expect(gh2.filter(c => c[0] === "api" && c[1]?.includes("/compare/"))).toHaveLength(2);
  // 2 init + 3*3 checkSnapshot + 3 git/ref + 2 compare = 16 total gh calls.
  expect(gh2).toHaveLength(16);
  expect(spy2.gitCalls().filter(line => line.includes("ls-remote"))).toHaveLength(0);

  // If the post-deadline base lookup fails transiently on timeout, the pending-check snapshot is preserved.
  const f3 = githubFixture();
  f3.save({
    checks: [{ name: "test", workflow: "CI", state: "PENDING" }],
    transient: { "/git/ref/heads/": 5 },
  });
  const res3 = f3.run(["pr", "checks", "--wait", "--head", f3.commit, "--timeout", "0"]);
  expect(res3.status).toBe(1);
  expect(res3.stderr).toContain("Timed out waiting:");
  expect(res3.stderr).toContain("CI check 'test' has not passed");
  expect(res3.stderr).not.toContain("i/o timeout");
}, 30_000);
test("pr cancel-runs cancels a head's unfinished runs on the PR branch only", () => {
  const f = githubFixture(); const old = "b".repeat(40);
  const run = (id: number, extra: Record<string, unknown> = {}) => ({ databaseId: id, status: "in_progress", headSha: old, headBranch: "chore/workflow", workflowName: "CI", event: "pull_request", url: `https://example.com/run/${id}`, ...extra });
  f.save({ runs: [run(1), run(2, { status: "queued" }), run(3, { status: "completed" }), run(4, { headBranch: "main" }), run(5, { headSha: "c".repeat(40) }), run(6)], cancelFail: [6], viewStatus: "completed" });
  let result = f.run(["pr", "cancel-runs", "--head", old]); expect(result.status).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.runs.map((r: { id: number; outcome: string }) => [r.id, r.outcome])).toEqual([[1, "cancelled"], [2, "cancelled"], [6, "finished"]]);
  expect(readFileSync(f.stateFile + ".cancelled", "utf8").trim().split("\n")).toEqual(["1", "2", "6"]);
  f.save({ runs: [run(6)], cancelFail: [6], viewStatus: "in_progress" });
  result = f.run(["pr", "cancel-runs", "--head", old]); expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).runs[0]).toMatchObject({ id: 6, outcome: "failed", error: "cannot cancel" });
  expect(f.run(["pr", "cancel-runs"]).stderr).toContain("Usage: pr cancel-runs");
}, 20_000);
test("pr cancel-runs keeps the current head's CI unless that head is behind its base", () => {
  const f = githubFixture();
  f.save({ runs: [{ databaseId: 7, status: "in_progress", headSha: f.commit, headBranch: "chore/workflow", workflowName: "CI", event: "push", url: "u" }] });
  let result = f.run(["pr", "cancel-runs", "--head", f.commit]); expect(result.status).toBe(1);
  expect(result.stderr).toContain("contains its live base");
  f.save({ runs: [{ databaseId: 7, status: "in_progress", headSha: f.commit, headBranch: "chore/workflow", workflowName: "CI", event: "push", url: "u" }], behindBy: 3 });
  // Without the strict policy a head behind its base still merges, so its CI stays.
  result = f.run(["pr", "cancel-runs", "--head", f.commit]); expect(result.status).toBe(1);
  expect(result.stderr).toContain("without merge.requireStrictBaseFreshness it merges"); expect(existsSync(f.stateFile + ".cancelled")).toBe(false);
  strictFreshness(f.root);
  result = f.run(["pr", "cancel-runs", "--head", f.commit]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ base: { behindBy: 3 }, runs: [{ id: 7, outcome: "cancelled" }] });
}, 30_000);
test("CI wait timeout prefers --timeout, then the caller's default, then 900 seconds", () => {
  expect(timeoutOptions([])).toEqual({ timeoutMs: 900_000, intervalMs: 10_000 });
  expect(timeoutOptions([], 1800)).toEqual({ timeoutMs: 1_800_000, intervalMs: 10_000 });
  expect(timeoutOptions(["--timeout", "5", "--interval", "2"], 1800)).toEqual({ timeoutMs: 5000, intervalMs: 2000 });
  expect(timeoutOptions(["--timeout", "0"], 1800).timeoutMs).toBe(0);
  expect(() => timeoutOptions(["--timeout", "86401"], 1800)).toThrow("Timeout must be");
});
test("pr checks --wait takes its default timeout from merge.checksTimeoutSeconds", () => {
  const f = githubFixture(); f.save({ checks: [{ name: "test", workflow: "CI", state: "PENDING" }] });
  // A zero policy wait makes one observation, so the plain command times out at once instead of after 900 seconds.
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, merge: { checksTimeoutSeconds: 0 } }));
  let result = f.run(["pr", "checks", "--wait"]); expect(result.status).toBe(1); expect(result.stderr).toContain("Timed out waiting");
  // The command-line flag still wins over a long policy wait.
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, merge: { checksTimeoutSeconds: 86400 } }));
  result = f.run(["pr", "checks", "--wait", "--timeout", "0"]); expect(result.status).toBe(1); expect(result.stderr).toContain("Timed out waiting");
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, merge: { checksTimeoutSeconds: 1.5 } }));
  result = f.run(["pr", "checks", "--wait", "--timeout", "0"]); expect(result.status).toBe(1); expect(result.stderr).toContain("merge.checksTimeoutSeconds");
}, 20_000);
test("preflight checks exact base/HEAD and preserves dirty user edits", () => {
  const f = githubFixture(); let result = f.run(["pr", "preflight", f.commit, "main", f.commit]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ baseOid: f.commit, liveBaseOid: f.commit, baseMoved: false, strictBaseFreshness: false });
  const moved = f.git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "chore: base moved"]); f.git(["push", "origin", `${moved}:refs/heads/main`]);
  // By default a base that moved since review is acceptable when the head still contains the reviewed base.
  result = f.run(["pr", "preflight", f.commit, "main", f.commit]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ baseOid: f.commit, liveBaseOid: moved, baseMoved: true });
  result = f.run(["pr", "preflight", f.commit, "main", moved]); expect(result.status).toBe(1); expect(result.stderr).toContain("Reviewed HEAD does not include the reviewed base");
  // The strict policy, read from outside the checkout so it stays clean, still requires the live base.
  const strict = path.join(f.root, ".git/strict.json"); writeFileSync(strict, JSON.stringify({ schemaVersion: 1, merge: { requireStrictBaseFreshness: true } }));
  result = f.run(["pr", "preflight", f.commit, "main", f.commit], { AGENT_TOOL_CONFIG: strict }); expect(result.status).toBe(1); expect(result.stderr).toContain("Live base differs");
  result = f.run(["pr", "preflight", f.commit, "main", "a".repeat(40)]); expect(result.status).toBe(1);
  writeFileSync(path.join(f.root, "user-edit"), "keep"); result = f.run(["pr", "preflight", f.commit, "main", f.commit]); expect(result.status).toBe(1); expect(readFileSync(path.join(f.root, "user-edit"), "utf8")).toBe("keep");
}, 30_000);
test("review listing paginates nested comments and resolution rejects foreign threads", () => {
  const f = githubFixture(); const result = f.run(["pr", "threads", "list"]); expect(result.status).toBe(0); const threads = JSON.parse(result.stdout).threads; expect(threads).toHaveLength(1); expect(threads[0].comments.nodes.map((comment: { databaseId: number }) => comment.databaseId)).toEqual([11, 12]);
  const invalid = f.run(["pr", "threads", "resolve", "foreign"]); expect(invalid.status).toBe(1); expect(invalid.stderr).toContain("does not belong");
});
test("cleanup previews without changes, then deletes only exact shipped refs through REST", () => {
  const f = githubFixture(); f.save({ status: "MERGED" });
  expect(f.run(["repo", "cleanup", "1", f.commit]).status).toBe(0); expect(f.git(["branch", "--show-current"])).toBe("chore/workflow"); expect(existsSync(f.stateFile + ".deleted")).toBe(false);
  const result = f.run(["repo", "cleanup", "1", f.commit, "--apply"]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).completed).toEqual(["updated-default", "deleted-local-branch", "deleted-remote-branch"]); expect(result.stderr).toBe("");
  expect(f.git(["branch", "--show-current"])).toBe("main"); expect(f.git(["branch", "--list", "chore/workflow"])).toBe(""); expect(existsSync(f.stateFile + ".deleted")).toBe(true);
  const again = f.run(["repo", "cleanup", "1", f.commit, "--apply"]);
  expect(again.status).toBe(0); expect(JSON.parse(again.stdout).completed).toEqual(["updated-default"]);
}, 30_000);
test("pr checks --wait retries a transient GitHub failure rather than ending the wait", () => {
  const f = githubFixture(); f.save({ transient: { statusCheckRollup: 1 } });
  const result = f.run(["pr", "checks", "--wait", "--timeout", "60"]); expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, waiting: false });
  expect(readFileSync(f.stateFile + ".calls", "utf8").split("\n").filter(line => line.includes("statusCheckRollup"))).toHaveLength(2);
}, 30_000);
test("cleanup resends a transiently failed remote delete only after rechecking the merge and the ref", () => {
  for (const lands of [true, false]) {
    const f = githubFixture(); f.save({ status: "MERGED", transient: { DELETE: 1 }, deleteLands: lands });
    const result = f.run(["repo", "cleanup", "1", f.commit, "--apply"]); expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).completed).toEqual(["updated-default", "deleted-local-branch", "deleted-remote-branch"]);
    const calls = readFileSync(f.stateFile + ".calls", "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]);
    const firstDelete = calls.findIndex(call => call.includes("DELETE"));
    // A delete that landed in transit is not sent again; one that did not is resent once.
    expect(calls.filter(call => call.includes("DELETE"))).toHaveLength(lands ? 1 : 2);
    expect(calls.slice(firstDelete + 1).some(call => call[0] === "pr" && call[1] === "view")).toBe(true);
    expect(f.git(["ls-remote", "--heads", "origin", "chore/workflow"])).toBe("");
  }
}, 40_000);
test("cleanup prunes a squash-merged local branch after GitHub deleted the remote", () => {
  const f = githubFixture();
  writeFileSync(path.join(f.root, "tracked"), "shipped change\n"); f.git(["commit", "-am", "feat: shipped change"]);
  const shipped = f.git(["rev-parse", "HEAD"]); f.git(["push", "origin", "chore/workflow"]);
  f.git(["switch", "main"]); f.git(["merge", "--squash", "chore/workflow"]); f.git(["commit", "-m", "feat: shipped change (#1)"]);
  const merge = f.git(["rev-parse", "HEAD"]); f.git(["push", "origin", "main", ":chore/workflow"]);
  expect(spawnSync("git", ["merge-base", "--is-ancestor", shipped, merge], { cwd: f.root, env: f.env }).status).toBe(1);
  f.git(["switch", "chore/workflow"]); f.save({ status: "MERGED", apiHead: shipped, commit: merge, liveBase: merge });
  const result = f.run(["repo", "cleanup", "1", shipped, "--apply"]);
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout).completed).toEqual(["updated-default", "deleted-local-branch"]);
  expect(f.git(["branch", "--show-current"])).toBe("main"); expect(f.git(["rev-parse", "HEAD"])).toBe(merge);
  expect(f.git(["branch", "--list", "chore/workflow"])).toBe(""); expect(f.git(["status", "--porcelain"])).toBe("");
  expect(existsSync(f.stateFile + ".deleted")).toBe(false);
}, 20_000);
test("normalizeGitRemoteUrl matches SSH, SSH-over-443, HTTPS, and local paths while separating distinct repos", () => {
  const canonical = "host:github.com/a2f0/agent-tool";
  for (const url of [
    "git@github.com:a2f0/agent-tool.git",
    "git@github.com:A2F0/Agent-Tool",
    "git@ssh.github.com:a2f0/agent-tool.git",
    "ssh://git@github.com/a2f0/agent-tool.git",
    "ssh://git@ssh.github.com:443/A2F0/Agent-Tool.git",
    "https://github.com/a2f0/agent-tool",
    "https://github.com/a2f0/agent-tool.git",
    "https://github.com/A2F0/Agent-Tool/",
    "https://user@github.com/a2f0/agent-tool.git",
  ]) expect(normalizeGitRemoteUrl(url)).toBe(canonical);
  for (const distinct of [
    "git@github.com:fork-owner/agent-tool.git",
    "git@gitlab.com:a2f0/agent-tool.git",
    "git@github-work:a2f0/agent-tool.git",
  ]) expect(normalizeGitRemoteUrl(distinct)).not.toBe(canonical);
  expect(normalizeGitRemoteUrl("https://host:8443/o/r")).not.toBe(normalizeGitRemoteUrl("https://host:3000/o/r"));
  expect(normalizeGitRemoteUrl("https://host:443/o/r")).toBe(normalizeGitRemoteUrl("ssh://git@host:22/o/r.git"));
  const f = fixture();
  const bare = path.join(f.root, ".git/bare.git"); f.git(["init", "--bare", bare]);
  expect(normalizeGitRemoteUrl(`file://${bare}`, f.root)).toBe(normalizeGitRemoteUrl(bare, f.root));
  expect(normalizeGitRemoteUrl(path.relative(f.root, bare), f.root)).toBe(normalizeGitRemoteUrl(bare, f.root));
  expect(normalizeGitRemoteUrl(path.join(f.root, ".git/other.git"), f.root)).not.toBe(normalizeGitRemoteUrl(bare, f.root));
  expect(normalizeGitRemoteUrl("")).toBeNull();
  expect(normalizeGitRemoteUrl("https://github.com/")).toBeNull();
});
test("cleanup syncs matching default tracking refs and prunes stale feature tracking refs without touching unrelated remotes", () => {
  for (const remoteAlreadyDeleted of [false, true]) {
    const f = githubFixture();
    const base = f.git(["rev-parse", "main"]);
    f.git(["branch", "--set-upstream-to=origin/main", "main"]);
    writeFileSync(path.join(f.root, "tracked"), "shipped change\n"); f.git(["commit", "-am", "feat: shipped change"]);
    const shipped = f.git(["rev-parse", "HEAD"]);
    f.git(["push", "origin", "chore/workflow"]);
    // Simulate a separate unrelated remote (e.g. a fork) with its own refs at base and shipped.
    const fork = path.join(f.root, ".git/fork.git"); f.git(["init", "--bare", fork]);
    f.git(["remote", "add", "fork", fork]); f.git(["push", "fork", "main", "chore/workflow"]);
    // Simulate a GitHub-side squash merge advancing refs/heads/main on origin without a local fetch,
    // and optionally GitHub auto-deleting refs/heads/chore/workflow while local refs/remotes/origin/chore/workflow remains.
    const merge = f.git(["commit-tree", `${shipped}^{tree}`, "-p", base, "-m", "feat: shipped change (#1)"]);
    const bareRemote = path.join(f.root, ".git/remote.git");
    execFileSync("git", ["--git-dir=" + bareRemote, "fetch", "--quiet", f.root, `${merge}:refs/heads/main`], { env: f.env });
    if (remoteAlreadyDeleted) execFileSync("git", ["--git-dir=" + bareRemote, "update-ref", "-d", "refs/heads/chore/workflow"], { env: f.env });
    // Precondition: local origin/main is still behind the server merge and origin/chore/workflow still exists locally.
    expect(f.git(["rev-parse", "refs/remotes/origin/main"])).toBe(base);
    expect(f.git(["rev-parse", "refs/remotes/origin/chore/workflow"])).toBe(shipped);

    f.save({ status: "MERGED", apiHead: shipped, commit: merge, liveBase: merge });
    const result = f.run(["repo", "cleanup", "1", shipped, "--apply"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).completed).toEqual(remoteAlreadyDeleted ? ["updated-default", "deleted-local-branch"] : ["updated-default", "deleted-local-branch", "deleted-remote-branch"]);
    expect(f.git(["branch", "--show-current"])).toBe("main");
    expect(f.git(["rev-parse", "HEAD"])).toBe(merge);
    // Remote-tracking origin/main advanced to merge, so main is not ahead of origin/main.
    expect(f.git(["rev-parse", "refs/remotes/origin/main"])).toBe(merge);
    expect(f.git(["rev-list", "--count", "origin/main..main"])).toBe("0");
    expect(f.git(["status", "-sb"])).toBe("## main...origin/main");
    // Stale origin/chore/workflow tracking ref was pruned in both REST-delete and GitHub-auto-deleted paths.
    expect(spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/chore/workflow"], { cwd: f.root, env: f.env }).status).toBe(1);
    // Unrelated fork remote tracking refs were left untouched.
    expect(f.git(["rev-parse", "refs/remotes/fork/main"])).toBe(base);
    expect(f.git(["rev-parse", "refs/remotes/fork/chore/workflow"])).toBe(shipped);
  }
}, 40_000);
test("cleanup updates default tracking ref when local default branch is created without upstream and creates it when upstream is configured", () => {
  // Case 1: local main absent (`--no-track` creation), existing refs/remotes/origin/main still advances.
  const f1 = githubFixture();
  const base1 = f1.git(["rev-parse", "main"]);
  const merge1 = f1.git(["commit-tree", "HEAD^{tree}", "-p", base1, "-m", "feat: merged (#1)"]);
  execFileSync("git", ["--git-dir=" + path.join(f1.root, ".git/remote.git"), "fetch", "--quiet", f1.root, `${merge1}:refs/heads/main`], { env: f1.env });
  f1.git(["branch", "-D", "main"]);
  f1.save({ status: "MERGED", commit: merge1, liveBase: merge1 });
  expect(f1.run(["repo", "cleanup", "1", f1.commit, "--apply"]).status).toBe(0);
  expect(f1.git(["rev-parse", "refs/heads/main"])).toBe(merge1);
  expect(f1.git(["rev-parse", "refs/remotes/origin/main"])).toBe(merge1);

  // Case 2: branch.main tracks origin/main, but refs/remotes/origin/main was absent; cleanup creates it at merge.
  const f2 = githubFixture();
  const base2 = f2.git(["rev-parse", "main"]);
  f2.git(["config", "branch.main.remote", "origin"]);
  f2.git(["config", "branch.main.merge", "refs/heads/main"]);
  f2.git(["update-ref", "-d", "refs/remotes/origin/main"]);
  const merge2 = f2.git(["commit-tree", "HEAD^{tree}", "-p", base2, "-m", "feat: merged (#1)"]);
  execFileSync("git", ["--git-dir=" + path.join(f2.root, ".git/remote.git"), "fetch", "--quiet", f2.root, `${merge2}:refs/heads/main`], { env: f2.env });
  f2.save({ status: "MERGED", commit: merge2, liveBase: merge2 });
  expect(f2.run(["repo", "cleanup", "1", f2.commit, "--apply"]).status).toBe(0);
  expect(f2.git(["rev-parse", "refs/remotes/origin/main"])).toBe(merge2);
  expect(f2.git(["status", "-sb"])).toBe("## main...origin/main");

  // Case 3: a concurrent ref lock on tracking refs never aborts cleanup after local/GitHub updates succeed.
  const f3 = githubFixture();
  const base3 = f3.git(["rev-parse", "main"]);
  const merge3 = f3.git(["commit-tree", "HEAD^{tree}", "-p", base3, "-m", "feat: merged (#1)"]);
  execFileSync("git", ["--git-dir=" + path.join(f3.root, ".git/remote.git"), "fetch", "--quiet", f3.root, `${merge3}:refs/heads/main`], { env: f3.env });
  mkdirSync(path.join(f3.root, ".git/refs/remotes/origin/chore"), { recursive: true });
  writeFileSync(path.join(f3.root, ".git/refs/remotes/origin/main.lock"), "");
  writeFileSync(path.join(f3.root, ".git/refs/remotes/origin/chore/workflow.lock"), "");
  f3.save({ status: "MERGED", commit: merge3, liveBase: merge3 });
  const locked = f3.run(["repo", "cleanup", "1", f3.commit, "--apply"]);
  expect(locked.status).toBe(0);
  expect(JSON.parse(locked.stdout).completed).toEqual(["updated-default", "deleted-local-branch", "deleted-remote-branch"]);
  expect(f3.git(["rev-parse", "refs/heads/main"])).toBe(merge3);
  expect(f3.git(["branch", "--list", "chore/workflow"])).toBe("");
}, 40_000);
test("cleanup preserves a shipped branch checked out in another worktree", () => {
  const f = githubFixture(); f.save({ status: "MERGED" }); f.git(["switch", "main"]);
  const linked = path.join(f.root, ".git/linked"); f.git(["worktree", "add", linked, "chore/workflow"]);
  const result = f.run(["repo", "cleanup", "1", f.commit, "--apply"]);
  expect(result.status).toBe(1); expect(JSON.parse(result.stdout).completed).toEqual(["updated-default"]);
  // The JSON error carries Git's own reason rather than only its exit status.
  expect(JSON.parse(result.stdout).error).toMatch(/^git branch failed \(1\): .*cannot delete branch 'chore\/workflow'/is);
  expect(f.git(["rev-parse", "refs/heads/chore/workflow"])).toBe(f.commit);
  expect(existsSync(f.stateFile + ".deleted")).toBe(false);
  expect(execFileSync("git", ["branch", "--show-current"], { cwd: linked, env: f.env, encoding: "utf8" }).trim()).toBe("chore/workflow");
}, 20_000);
test("cleanup refuses a merged PR whose head is an exempt shared branch", () => {
  const f = githubFixture(); f.save({ status: "MERGED" });
  writeFileSync(path.join(f.root, ".git/info/exclude"), "agent-tool.json\n");
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, branch: { exempt: ["main", "chore/workflow"] } }));
  for (const args of [[], ["--apply"]]) {
    const result = f.run(["repo", "cleanup", "1", f.commit, ...args]);
    expect(result.status).toBe(1); expect(result.stderr).toContain("Refusing to delete exempt branch chore/workflow");
  }
  expect(f.git(["rev-parse", "refs/heads/chore/workflow"])).toBe(f.commit); expect(existsSync(f.stateFile + ".deleted")).toBe(false);
});
test("cleanup keeps branches on request and rejects unmerged or moved HEAD", () => {
  const f = githubFixture(); expect(f.run(["repo", "cleanup", "1", f.commit, "--apply"]).status).toBe(1); f.save({ status: "MERGED" });
  expect(f.run(["repo", "cleanup", "1", f.commit, "--apply", "--keep-branch"]).status).toBe(0); expect(f.git(["rev-parse", "refs/heads/chore/workflow"])).toBe(f.commit); expect(existsSync(f.stateFile + ".deleted")).toBe(false);
  f.git(["switch", "chore/workflow"]); f.git(["commit", "--allow-empty", "-m", "chore: additional work"]); expect(f.run(["repo", "cleanup", "1", f.commit, "--apply"]).status).toBe(1);
}, 20_000);
test("cleanup and branch creation finish when the caller's stderr pipe has no reader", () => {
  const f = githubFixture();
  writeFileSync(path.join(f.root, "tracked"), "shipped change\n"); f.git(["commit", "-am", "feat: shipped change"]);
  const shipped = f.git(["rev-parse", "HEAD"]); f.git(["push", "origin", "chore/workflow", `${shipped}:refs/heads/main`]);
  // Local main stays behind the merge, so cleanup must switch, fast-forward, and delete.
  f.save({ status: "MERGED", apiHead: shipped, commit: shipped, liveBase: shipped });
  const stderr = pipeWithoutReader(path.join(f.root, ".git"));
  try {
    const cleanup = f.run(["repo", "cleanup", "1", shipped, "--apply"], {}, ["ignore", "pipe", stderr]);
    expect(JSON.parse(cleanup.stdout)).toMatchObject({ applied: true, completed: ["updated-default", "deleted-local-branch", "deleted-remote-branch"], branch: "main", headOid: shipped });
    expect(cleanup.status).toBe(0);
    expect(f.git(["rev-parse", "refs/heads/main"])).toBe(shipped); expect(f.git(["branch", "--list", "chore/workflow"])).toBe("");
    const create = f.run(["branch", "create", "chore/next", "--base", "main"], {}, ["ignore", "pipe", stderr]);
    expect(JSON.parse(create.stdout)).toMatchObject({ branch: "chore/next", headOid: shipped });
    expect(create.status).toBe(0); expect(f.git(["branch", "--show-current"])).toBe("chore/next");
  } finally { closeSync(stderr); }
}, 30_000);

test("private source release plans require explicit opt-in and pin the scoped registry", () => {
  const f = fixture(); const bin = path.join(f.root, ".git/bin"); mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), `#!${process.execPath}\nif(!process.argv.includes('--@owner:registry=https://registry.npmjs.org'))process.exit(8);console.log(JSON.stringify({versions:['1.0.0'],'dist-tags':{latest:'1.0.0'}}));\n`); chmodSync(path.join(bin, "npm"), 0o755);
  const manifest = path.join(f.root, "package.json"); writeFileSync(manifest, JSON.stringify({ name: "@owner/package", version: "1.0.1", private: true }));
  const env = { PATH: bin + path.delimiter + process.env.PATH, GITHUB_OUTPUT: path.join(f.root, ".git/output") };
  expect(f.run(["release", "plan", manifest], env).status).toBe(1);
  const result = f.run(["release", "plan", manifest, "--allow-private-source", "--github-output"], env); expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ publish: true, privateSource: true }); expect(readFileSync(env.GITHUB_OUTPUT, "utf8")).toBe("publish=true\n");
});
test("hook installation uses the common Git directory from a linked worktree", () => {
  const f = hooksFixture(); const linked = path.join(f.root, ".git/linked"); f.git(["worktree", "add", "-b", "chore/linked", linked]);
  const result = spawnSync(process.execPath, [cli, "hooks", "install", "--apply"], { cwd: linked, env: f.env, encoding: "utf8" }); if (result.status !== 0) throw new Error(result.stderr); expect(result.status).toBe(0); expect(JSON.parse(result.stdout).destination).toBe(realpathSync(path.join(f.root, ".git/hooks")));
});

test("subject checks enforce configured style while preserving generated Git subjects", () => {
  const f = fixture({ subject: { lowercaseInitial: true, rejectTerminalPeriod: true, ignoreGenerated: true }, commits: { subjects: true } });
  for (const [subject, expected] of [["fix: Uppercase", 1], ["fix: lower.", 1], ["Merge branch 'main'", 0]] as const) {
    f.git(["commit", "--allow-empty", "-m", subject]); expect(f.run(["commits", "check", "--range", "HEAD^..HEAD"]).status).toBe(expected);
  }
});

test("unconfigured branch names remain compatible while explicit policy is enforced", () => {
  const f = fixture(); expect(f.run(["branch", "check", "codex/ABC-123"]).status).toBe(0);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, branch: { maxLength: null } })); expect(f.run(["branch", "check", "codex/ABC-123"]).status).toBe(1);
});
test("pre-push branch checks validate destinations and skip deletion/tag tuples", () => {
  const f = fixture({ branch: { types: ["feat"], maxLength: null } }); const commit = f.git(["rev-parse", "HEAD"]); const zero = "0".repeat(40);
  const run = (input: string) => spawnSync(process.execPath, [cli, "branch", "check", "--pre-push"], { cwd: f.root, env: f.env, encoding: "utf8", input });
  expect(run(`refs/heads/local ${commit} refs/heads/feat/good ${zero}\n`).status).toBe(0);
  expect(run(`refs/heads/local ${commit} refs/heads/feat/foo..bar ${zero}\n`).status).toBe(1);
  expect(run(`(delete) ${zero} refs/heads/old-legacy ${commit}\nrefs/tags/v1 ${commit} refs/tags/v1 ${zero}\n`).status).toBe(0);
  expect(run("malformed\n").status).toBe(1);
});
test("signalled group steps finalize a failure receipt instead of killing the coordinator", () => {
  const f = fixture(); const plan = path.join(f.root, "plan.json"); writeFileSync(plan, JSON.stringify({ label: "signal", steps: [{ label: "terminated", command: [process.execPath, "-e", "process.kill(process.pid,'SIGTERM')"] }] }));
  const result = f.run(["run-group", plan]); expect(result.signal).toBeNull(); expect(result.status).toBe(143); const receipt = JSON.parse(result.stdout); expect(receipt.status).toBe("failed"); expect(receipt.steps[0].receipt.signal).toBe("SIGTERM");
});
test("empty hook policy removes owned hooks without touching user hooks", () => {
  const f = hooksFixture(); expect(f.run(["hooks", "install", "--apply"]).status).toBe(0); writeFileSync(path.join(f.root, ".git/hooks/pre-commit"), "user hook"); writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, hooks: { files: [] } }));
  expect(f.run(["hooks", "install", "--apply"]).status).toBe(0); expect(existsSync(path.join(f.root, ".git/hooks/pre-push"))).toBe(false); expect(readFileSync(path.join(f.root, ".git/hooks/pre-commit"), "utf8")).toBe("user hook");
});
test("optional neutral checks pass while required skipped and neutral checks fail immediately instead of waiting", () => {
  const f = githubFixture();
  // Non-required NEUTRAL passes.
  f.save({ checks: [{ name: "test", state: "NEUTRAL", workflow: "CI" }] });
  let result = f.run(["pr", "checks", "--wait", "--timeout", "0"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, waiting: false });
  // Required checks accept SUCCESS only, and fail immediately on SKIPPED or NEUTRAL.
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, merge: { requiredChecks: [{ name: "test", workflow: "CI" }] } }));
  for (const state of ["SKIPPED", "NEUTRAL"] as const) {
    f.save({ checks: [{ name: "test", state, workflow: "CI" }] });
    result = f.run(["pr", "checks", "--wait", "--timeout", "0"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, waiting: false });
  }
  // A non-required NEUTRAL alongside a PENDING required check keeps waiting, and passes once required succeeds.
  f.save({ checks: [{ name: "test", state: "PENDING", workflow: "CI" }, { name: "bot", state: "NEUTRAL", workflow: "" }] });
  result = f.run(["pr", "checks"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, waiting: true });
  f.save({ checks: [{ name: "test", state: "SUCCESS", workflow: "CI" }, { name: "bot", state: "NEUTRAL", workflow: "" }] });
  result = f.run(["pr", "checks", "--wait", "--timeout", "0"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, waiting: false });
}, 30_000);
test("toolchain diagnostics read pinned numeric mise versions", () => {
  const f = fixture(); writeFileSync(path.join(f.root, ".mise.toml"), `[tools]\nbun = "${Bun.version}"\n`);
  const result = f.run(["toolchain", "check"], { PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH }); expect(result.status).toBe(0); expect(JSON.parse(result.stdout).tools[0].actual).toBe(Bun.version);
});

test("toolchain diagnostics preserve v-prefixed major versions and reject mismatches", () => {
  const f = fixture();
  const bin = path.join(f.root, ".git/bin"); mkdirSync(bin);
  const executable = path.join(bin, "node");
  writeFileSync(path.join(f.root, ".mise.toml"), '[tools]\nnode = "24.22.1"\n');
  for (const [reported, stream, status, expectedActual, expectedStatus] of [
    ["v24.22.1", "stdout", 0, "24.22.1", 0],
    ["Node v24.22.1", "stderr", 0, "24.22.1", 0],
    ["v25.22.1", "stdout", 0, "25.22.1", 1],
    ["v24.22.1", "stdout", 1, "24.22.1", 1],
  ] as const) {
    writeFileSync(executable, `#!${process.execPath}\nprocess.${stream}.write(${JSON.stringify(reported + "\n")}); process.exit(${status});\n`);
    chmodSync(executable, 0o755);
    const result = f.run(["toolchain", "check"], { PATH: bin + path.delimiter + process.env.PATH });
    expect(result.status).toBe(expectedStatus);
    const receipt = JSON.parse(result.stdout);
    expect(receipt.tools[0].actual).toBe(expectedActual);
    expect(receipt.ok).toBe(expectedStatus === 0);
  }
});

test("commit-msg checks share attribution policy while allowing human coauthors when configured", () => {
  const f = fixture({ commits: { rejectCoauthors: false, rejectClaudeAttribution: true, subjects: true, signatures: "present" } }); const file = path.join(f.root, ".git/COMMIT_EDITMSG");
  writeFileSync(file, "fix: human change\n\nCo-authored-by: Human <human@example.com>\n"); expect(f.run(["commits", "check", "--message-file", file]).status).toBe(0);
  writeFileSync(file, "fix: attributed change\n\nCo-authored-by: Claude <claude@anthropic.com>\n"); expect(f.run(["commits", "check", "--message-file", file]).status).toBe(1);
});

test("hook paths expand home and root-level policy snapshots can be copied", () => {
  const f = fixture({ hooks: { files: [{ source: "agent-tool.json", target: "policy.json", executable: false }] } });
  const normal = f.run(["hooks", "install", "--apply"]); expect(normal.status).toBe(0); expect(readFileSync(path.join(f.root, ".git/hooks/policy.json"), "utf8")).toBe(readFileSync(path.join(f.root, "agent-tool.json"), "utf8"));
  const home = path.join(f.root, ".git/home"); mkdirSync(home); f.git(["config", "core.hooksPath", "~/managed-hooks"]);
  const expanded = f.run(["hooks", "install", "--apply"], { HOME: home }); expect(expanded.status).toBe(0); expect(JSON.parse(expanded.stdout).destination).toBe(path.join(realpathSync(home), "managed-hooks")); expect(existsSync(path.join(f.root, "~"))).toBe(false);
});
test("branch push refuses a custom default even without naming policy", () => {
  const f = githubFixture(); f.save({ defaultBranch: "chore/workflow" }); const result = f.run(["branch", "push", f.commit]); expect(result.status).toBe(1); expect(result.stderr).toContain("feature branch");
});
test("thread mutations validate PR membership and use the original reply route", () => {
  const f = githubFixture(); const file = path.join(f.root, ".git/reply.txt"); const body = 'Reply with `literal` $text\nand a newline.\n'; writeFileSync(file, body);
  expect(f.run(["pr", "threads", "reply", "99", "--body-file", file]).status).toBe(1); expect(existsSync(f.stateFile + ".reply")).toBe(false);
  const result = f.run(["pr", "threads", "reply", "11", "--body-file", file]); expect(result.status).toBe(0); expect(JSON.parse(readFileSync(f.stateFile + ".reply", "utf8"))).toEqual({ body });
  const calls = readFileSync(f.stateFile + ".calls", "utf8").trim().split("\n").map(line => JSON.parse(line)); expect(calls).toContainEqual(["api", "--method", "POST", "repos/o/r/pulls/1/comments/11/replies", "--input", "-"]);
  const resolved = f.run(["pr", "threads", "resolve", "T1"]); expect(resolved.status).toBe(0); expect(JSON.parse(resolved.stdout).resolveReviewThread.thread.isResolved).toBe(true);
}, 20_000);
test("policy diagnostics combine classic and effective rules and fail unreadable protection", () => {
  const f = githubFixture(); f.save({ rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "rules-check" }] } }], protection: { required_status_checks: { contexts: ["classic-check"] } } });
  let result = f.run(["policy", "check"]); expect(result.status).toBe(1); expect(JSON.parse(result.stdout).missingConfiguredChecks.sort()).toEqual(["classic-check", "rules-check"]);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, merge: { requiredChecks: [{ name: "classic-check" }, { name: "rules-check" }] } })); expect(f.run(["policy", "check"]).status).toBe(0);
  f.save(); result = f.run(["policy", "check"]); expect(result.status).toBe(0); expect(JSON.parse(result.stdout).classicProtection).toBeNull();
  f.save({ protectionStatus: 403 }); expect(f.run(["policy", "check"]).status).toBe(1);
}, 30_000);
test("CI gate CLI parses stdin and policy files and rejects invalid schemas", () => {
  const f = fixture(); const policy = path.join(f.root, "policy.json"); writeFileSync(policy, JSON.stringify({ required: ["changes"], conditional: [{ job: "native", source: "changes", output: "native" }] }));
  const run = (needs: unknown) => spawnSync(process.execPath, [cli, "ci", "gate", "-", "--policy", policy], { cwd: f.root, env: f.env, encoding: "utf8", input: JSON.stringify(needs) });
  expect(run({ changes: { result: "success", outputs: { native: "false" } }, native: { result: "skipped" } }).status).toBe(0); expect(run({ changes: { result: "success", outputs: {} }, native: { result: "skipped" } }).status).toBe(1);
  for (const bad of [{ unknown: true }, { required: "test" }, { conditional: [{ job: "native", output: "native" }] }]) { writeFileSync(policy, JSON.stringify(bad)); expect(run({ test: { result: "success" } }).status).toBe(1); }
  expect(f.run(["ci", "gate", "--policy"]).status).toBe(1);
});
test("unscoped release plans pin only the global npm registry", () => {
  const f = fixture(); const bin = path.join(f.root, ".git/bin"); mkdirSync(bin); const npm = path.join(bin, "npm"); writeFileSync(npm, `#!${process.execPath}\nif(process.argv.some(a=>a.startsWith('--@'))||process.argv[process.argv.indexOf('--registry')+1]!=='https://registry.npmjs.org')process.exit(8);console.log(JSON.stringify({versions:'1.0.0','dist-tags':{latest:'1.0.0'}}));\n`); chmodSync(npm, 0o755); writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ name: "unscoped-package", version: "1.0.1" }));
  const result = f.run(["release", "plan", "package.json"], { PATH: bin + path.delimiter + process.env.PATH }); expect(result.status).toBe(0); expect(JSON.parse(result.stdout).publish).toBe(true);
});
test("history reports corrupt receipts without losing valid source-bound runs", () => {
  const f = fixture(); const folder = path.join(f.root, ".git/agent-tool/runs"); mkdirSync(folder, { recursive: true }); writeFileSync(path.join(folder, "bad.json"), "{bad"); writeFileSync(path.join(folder, "good.json"), JSON.stringify({ startedAt: "2026-01-01T00:00:00Z", before: { headOid: f.git(["rev-parse", "HEAD"]), branch: "main" } }));
  const result = f.run(["runs", "list"]); expect(result.status).toBe(0); const receipt = JSON.parse(result.stdout); expect(receipt.runs).toHaveLength(1); expect(receipt.skipped[0].file).toBe("bad.json");
});
test("release verify CLI stops polling GitHub Actions after workflow success and retries transient npm errors", () => {
  const f = githubFixture(); const manifest = { name: "@owner/package", version: "1.2.3" }; const packageDir = path.join(f.root, ".git/package"); mkdirSync(packageDir); writeFileSync(path.join(packageDir, "package.json"), JSON.stringify(manifest)); execFileSync("tar", ["-czf", "package.tgz", "package"], { cwd: path.join(f.root, ".git") });
  const archive = path.join(f.root, ".git/package.tgz"); const preload = path.join(f.root, ".git/fetch.ts");
  writeFileSync(preload, `import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';const archive=readFileSync(${JSON.stringify(archive)});let metadataCalls=0;globalThis.fetch=async(url)=>{if(String(url).endsWith('.tgz'))return new Response(archive);metadataCalls++;if(metadataCalls===1)return new Response(null,{status:404});if(metadataCalls===2)return new Response(null,{status:503});return Response.json({...${JSON.stringify(manifest)},gitHead:${JSON.stringify(f.commit)},dist:{tarball:'https://registry.npmjs.org/package.tgz',integrity:'sha512-'+createHash('sha512').update(archive).digest('base64')}});};`);
  const result = spawnSync(process.execPath, ["--preload", preload, cli, "release", "verify", manifest.name, manifest.version, f.commit, "--workflow", "Publish fixture", "--timeout", "10", "--interval", "1"], { cwd: f.root, env: { ...f.env, PATH: f.bin + path.delimiter + process.env.PATH, API_STATE: f.stateFile }, encoding: "utf8", timeout: 15000 }); if (result.status !== 0) throw new Error(result.stderr); expect(JSON.parse(result.stdout).ok).toBe(true); expect(Number(readFileSync(f.stateFile + ".polls", "utf8"))).toBe(2);
  const calls = readFileSync(f.stateFile + ".calls", "utf8").trim().split("\n").map(line => JSON.parse(line)); expect(calls.filter(call => call[0] === "run")).toEqual(Array(2).fill(["run", "list", "-R", "o/r", "--workflow", "Publish fixture", "--commit", f.commit, "--limit", "100", "--json", "databaseId,status,conclusion,headSha,url"]));
}, 30_000);

test("a nested checkout whose .git Git cannot open never resolves to the enclosing repository", () => {
  // A workspace keeps checkouts inside its own repository; Git skips a .git without HEAD and finds the outer one.
  const f = githubFixture(); const nested = path.join(f.root, "checkouts/inner"); mkdirSync(path.join(nested, ".git"), { recursive: true });
  expect(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: nested, env: f.env, encoding: "utf8" }).trim()).toBe(realpathSync(f.root));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: nested, env: { ...f.env, PATH: f.bin + path.delimiter + process.env.PATH, API_STATE: f.stateFile }, encoding: "utf8", timeout: 15000 });
  for (const args of [["release", "verify", "@owner/package", "1.2.3", f.commit, "--workflow", "Publish fixture", "--timeout", "0"], ["repo", "context"]]) {
    const result = run(args); expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${realpathSync(nested)} has its own .git, but Git resolved the enclosing repository ${realpathSync(f.root)}`);
  }
  expect(existsSync(f.stateFile + ".calls")).toBe(false);
  // Names that merely start with two dots are still inside the outer repository, and a dangling .git link still counts.
  const dotted = path.join(f.root, "..inner"); mkdirSync(path.join(dotted, ".git"), { recursive: true });
  expect(() => checkoutRoot(dotted)).toThrow(`${realpathSync(dotted)} has its own .git`);
  const linked = path.join(f.root, "linked"); mkdirSync(linked); symlinkSync(path.join(f.root, "missing-git-dir"), path.join(linked, ".git"));
  expect(() => checkoutRoot(linked)).toThrow(`${realpathSync(linked)} has its own .git`);
  // A readable nested checkout is its own repository.
  rmSync(path.join(nested, ".git"), { recursive: true }); execFileSync("git", ["init", "-q"], { cwd: nested, env: f.env });
  expect(checkoutRoot(nested)).toBe(realpathSync(nested));
  expect(checkoutRoot(f.root)).toBe(realpathSync(f.root));
});

test("usage errors exit non-zero, so a hidden one never reads as success", () => {
  // An agent piped `pr preflight` with missing arguments through `tail`; the command itself must still fail.
  const f = fixture();
  for (const args of [["pr", "preflight"], ["pr", "preflight", f.git(["rev-parse", "HEAD"]), "main"], ["pr", "merge"], ["pr", "merge", "", "abc", "main"], ["pr", "checks", "--bogus"], ["release", "verify"], ["repo", "cleanup"], ["versions", "check"], ["branch", "bogus"], ["bogus"]]) {
    const result = f.run(args); expect({ args, status: result.status }).toEqual({ args, status: 1 }); expect(result.stderr).not.toBe("");
  }
}, 30_000);

test("signed commit checks ignore signature display without weakening trust or message policy", () => {
  const f = fixture({ commits: { signatures: "verified", rejectCoauthors: true, rejectClaudeAttribution: true, subjects: true } });
  const key = path.join(f.root, ".git/signing-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "ignore" });
  const allowed = path.join(f.root, ".git/allowed-signers");
  writeFileSync(allowed, `test@example.com ${readFileSync(key + ".pub", "utf8")}`);
  f.git(["config", "gpg.format", "ssh"]); f.git(["config", "user.signingkey", key]);
  f.git(["config", "gpg.ssh.allowedSignersFile", allowed]); f.git(["config", "commit.gpgsign", "true"]);
  f.git(["config", "log.showSignature", "true"]);
  f.git(["commit", "--allow-empty", "-m", "fix: valid signed change"]);
  // Establish the real Git behavior that previously polluted all formatted reads.
  expect(f.git(["show", "--no-patch", "--format=%G?", "HEAD"])).toContain('Good "git" signature');
  let result = f.run(["commits", "check", "--range", "HEAD^..HEAD"]);
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout).findings).toEqual([]);
  expect(f.run(["commits", "check", "--range", "HEAD^..HEAD"], { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "log.showSignature", GIT_CONFIG_VALUE_0: "true" }).status).toBe(0);
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, commits: { signatures: "present", rejectCoauthors: true, subjects: true } }));
  expect(f.run(["commits", "check", "--range", "HEAD^..HEAD"]).status).toBe(0);
  f.git(["commit", "--allow-empty", "-m", "fix: attributed change\n\nCo-authored-by: Human <human@example.com>"]);
  result = f.run(["commits", "check", "--range", "HEAD^..HEAD"]);
  expect(result.status).toBe(1); expect(JSON.parse(result.stdout).findings[0].errors).toEqual(["Co-authored-by trailer is forbidden."]);
  f.git(["commit", "--allow-empty", "-m", "invalid subject"]);
  result = f.run(["commits", "check", "--range", "HEAD^..HEAD"]);
  expect(result.status).toBe(1); expect(JSON.parse(result.stdout).findings[0].errors).toHaveLength(1);
  f.git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fix: unsigned change"]);
  result = f.run(["commits", "check", "--range", "HEAD^..HEAD"]);
  expect(result.status).toBe(1); expect(JSON.parse(result.stdout).findings[0].errors).toEqual(["Signature does not meet 'present' policy (N)."]);
}, 20_000);

test("pr logs saves each failed Actions job log and lists external failures without one", () => {
  const f = githubFixture();
  f.save({ checks: [{ name: "test", state: "FAILURE", workflow: "CI", link: "https://github.com/o/r/actions/runs/42/job/7" }, { name: "lint", state: "SUCCESS", workflow: "CI", link: "https://github.com/o/r/actions/runs/42/job/8" }, { name: "preview", state: "FAILURE", workflow: "", link: "https://vercel.com/o/r" }] });
  const result = f.run(["pr", "logs", "--tail-lines", "5"]);
  expect(result.status).toBe(0);
  const failed = JSON.parse(result.stdout).failed;
  expect(failed.map((check: { name: string }) => check.name)).toEqual(["test", "preview"]);
  expect(failed[0]).toMatchObject({ runId: 42, jobId: 7, ok: true });
  expect(failed[0].tail).toContain("databaseId");
  expect(failed[1].log).toBeNull();
  rmSync(path.dirname(failed[0].log), { recursive: true, force: true });
  expect(readFileSync(f.stateFile + ".calls", "utf8")).toContain(JSON.stringify(["run", "view", "42", "-R", "o/r", "--job", "7", "--log-failed"]));
  expect(f.run(["pr", "logs", "--head", "a".repeat(40)]).stderr).toContain("PR HEAD differs");
});

test("dependency diff reports declared changes in every manifest and names new third-party packages", () => {
  const f = fixture();
  mkdirSync(path.join(f.root, "packages/web"), { recursive: true });
  writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ dependencies: { ms: "1.0.0", chalk: "5.0.0" } }));
  writeFileSync(path.join(f.root, "packages/web/package.json"), JSON.stringify({ devDependencies: { vite: "7.0.0" } }));
  f.git(["add", "."]); f.git(["commit", "-m", "chore: manifests"]);
  const base = f.git(["rev-parse", "HEAD"]);
  writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ dependencies: { ms: "2.0.0", "left-pad": "1.3.0" } }));
  writeFileSync(path.join(f.root, "packages/web/package.json"), JSON.stringify({ devDependencies: { vite: "7.0.0", chalk: "5.0.0", api: "workspace:*" } }));
  f.git(["commit", "-am", "chore: change dependencies"]);
  const result = f.run(["dependencies", "diff", "--base", base]);
  expect(result.status).toBe(0);
  const diff = JSON.parse(result.stdout);
  expect(diff.newPackages).toEqual(["left-pad"]);
  writeFileSync(path.join(f.root, "packages/web/package.json"), JSON.stringify({ devDependencies: { vite: "7.0.0", chalk: "5.0.0", api: "9.9.9" } }));
  f.git(["commit", "-am", "chore: take api from the registry"]);
  expect(JSON.parse(f.run(["dependencies", "diff", "--base", base]).stdout).newPackages).toEqual(["api", "left-pad"]);
  writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ dependencies: { ms: "npm:@evil/ms@2.0.0", "left-pad": "1.3.0" } }));
  f.git(["commit", "-am", "chore: alias ms"]);
  expect(JSON.parse(f.run(["dependencies", "diff", "--base", base]).stdout).newPackages).toEqual(["@evil/ms", "api", "left-pad"]);
  writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ catalog: { tool: "npm:old@1.0.0" }, dependencies: { tool: "catalog:" } }));
  f.git(["commit", "-am", "chore: catalog tool"]);
  const cataloged = f.git(["rev-parse", "HEAD"]);
  writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ catalog: { tool: "npm:new@1.0.0" }, dependencies: { tool: "catalog:" } }));
  f.git(["commit", "-am", "chore: repoint the catalog"]);
  const repointed = JSON.parse(f.run(["dependencies", "diff", "--base", cataloged]).stdout);
  expect(repointed.changed).toEqual([{ manifest: "package.json", section: "dependencies", name: "tool", from: "npm:old@1.0.0", to: "npm:new@1.0.0" }]);
  expect(repointed.newPackages).toEqual(["new"]);
  expect(diff.added).toEqual([{ manifest: "package.json", section: "dependencies", name: "left-pad", spec: "1.3.0" }, { manifest: "packages/web/package.json", section: "devDependencies", name: "api", spec: "workspace:*" }, { manifest: "packages/web/package.json", section: "devDependencies", name: "chalk", spec: "5.0.0" }]);
  expect(diff.removed).toEqual([{ manifest: "package.json", section: "dependencies", name: "chalk", spec: "5.0.0" }]);
  expect(diff.changed).toEqual([{ manifest: "package.json", section: "dependencies", name: "ms", from: "1.0.0", to: "2.0.0" }]);
  expect(f.run(["dependencies", "diff", "--base", "--output=x"]).status).toBe(1);
  const nested = spawnSync(process.execPath, [cli, "dependencies", "diff", "--base", base], { cwd: path.join(f.root, "packages/web"), env: f.env, encoding: "utf8" });
  expect(JSON.parse(nested.stdout).newPackages).toEqual(JSON.parse(f.run(["dependencies", "diff", "--base", base]).stdout).newPackages);
}, 20_000);

test("relative file arguments resolve against the caller's cwd under --repo and from subdirectories", () => {
  const f = githubFixture();
  const caller = mkdtempSync(path.join(tmpdir(), "workflow-caller-")); directories.push(caller);
  const sub = path.join(f.root, "nested/sub"); mkdirSync(sub, { recursive: true });
  const env = { ...f.env, PATH: f.bin + path.delimiter + process.env.PATH, API_STATE: f.stateFile };
  const runFrom = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 15000 });

  // --repo followed by --config (and AGENT_TOOL_CONFIG env var) resolve relative config files from caller cwd.
  writeFileSync(path.join(caller, "custom-config.json"), JSON.stringify({ schemaVersion: 1, subject: { maxLength: 42 } }));
  let result = runFrom(caller, ["--repo", f.root, "--config", "custom-config.json", "config", "show"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).subject.maxLength).toBe(42);
  result = runFrom(caller, ["--repo", f.root, "config", "show"], { AGENT_TOOL_CONFIG: "custom-config.json" });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).subject.maxLength).toBe(42);

  // pr threads reply --body-file resolves from caller cwd under --repo and from a checkout subdirectory.
  writeFileSync(path.join(caller, "reply.txt"), "Reply from caller cwd.\n");
  result = runFrom(caller, ["--repo", f.root, "pr", "threads", "reply", "11", "--body-file", "reply.txt"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(readFileSync(f.stateFile + ".reply", "utf8"))).toEqual({ body: "Reply from caller cwd.\n" });
  writeFileSync(path.join(sub, "sub-reply.txt"), "Reply from subdirectory.\n");
  result = runFrom(sub, ["pr", "threads", "reply", "11", "--body-file", "sub-reply.txt"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(readFileSync(f.stateFile + ".reply", "utf8"))).toEqual({ body: "Reply from subdirectory.\n" });

  // commits check --message-file resolves from caller cwd under --repo and from a checkout subdirectory.
  writeFileSync(path.join(caller, "msg.txt"), "feat: caller message\n");
  result = runFrom(caller, ["--repo", f.root, "commits", "check", "--message-file", "msg.txt"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, messageFile: "msg.txt" });
  writeFileSync(path.join(sub, "sub-msg.txt"), "feat: sub message\n");
  result = runFrom(sub, ["commits", "check", "--message-file", "sub-msg.txt"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, messageFile: "sub-msg.txt" });

  // ci gate <needs.json> --policy <policy.json> resolves both files from caller cwd under --repo.
  writeFileSync(path.join(caller, "needs.json"), JSON.stringify({ lint: { result: "success" } }));
  writeFileSync(path.join(caller, "gate-policy.json"), JSON.stringify({ required: ["lint"] }));
  result = runFrom(caller, ["--repo", f.root, "ci", "gate", "needs.json", "--policy", "gate-policy.json"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ok: true, errors: [] });

  // dependencies check-terraform-plan <json-file> resolves from caller cwd under --repo.
  writeFileSync(path.join(caller, "plan.json"), JSON.stringify({ format_version: "1.2", terraform_version: "1.14.0", complete: true, planned_values: {}, configuration: {}, resource_changes: [] }));
  result = runFrom(caller, ["--repo", f.root, "dependencies", "check-terraform-plan", "plan.json"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).ok).toBe(true);

  // logs <file> resolves from caller cwd under --repo.
  writeFileSync(path.join(caller, "sample.log"), "hello from caller log\n");
  result = runFrom(caller, ["--repo", f.root, "logs", "sample.log"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("hello from caller log");

  // Repeated --repo flags each resolve from caller cwd rather than chaining.
  const other = fixture({ subject: { maxLength: 55 } });
  const relA = path.relative(caller, f.root);
  const relB = path.relative(caller, other.root);
  result = runFrom(caller, ["--repo", relA, "--repo", relB, "config", "show"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).subject.maxLength).toBe(55);
}, 30_000);
