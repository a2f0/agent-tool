import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BranchFacts, type BranchPr, classifyBranch, type PrState, type PruneContext } from "./branchPrune";

const TIP = "a".repeat(40);
const OLD = "b".repeat(40);
const pr = (number: number, state: PrState, headRefOid = TIP): BranchPr => ({ number, state, headRefOid, url: `https://github.com/o/r/pull/${number}` });
const facts = (overrides: Partial<BranchFacts> = {}): BranchFacts => ({ name: "feat/work", oid: TIP, committedDate: null, protected: false, prs: [], prsComplete: true, ...overrides });
const context = (overrides: Partial<PruneContext> = {}): PruneContext => ({ defaultBranch: "main", exempt: ["main"], openPrBases: new Set(), conforms: () => true, ...overrides });
const never = () => { throw new Error("asked GitHub about a branch that something else decides"); };
const lookups = (overrides: { aheadBy?: () => number | null; mergedInto?: () => boolean | null } = {}) => ({ aheadBy: never, mergedInto: never, ...overrides });

test("prune deletes a branch only when a PR at its tip merged or closed and nothing merged into it", () => {
  const feature = lookups({ mergedInto: () => false });
  expect(classifyBranch(facts({ prs: [pr(2, "MERGED")] }), context(), feature)).toEqual({ action: "delete", reason: "merged", pr: pr(2, "MERGED") });
  expect(classifyBranch(facts({ prs: [pr(3, "CLOSED")] }), context(), feature)).toEqual({ action: "delete", reason: "closed", pr: pr(3, "CLOSED") });
  // A merged PR at the tip wins over an earlier closed one.
  expect(classifyBranch(facts({ prs: [pr(4, "CLOSED"), pr(3, "MERGED")] }), context(), feature)).toMatchObject({ action: "delete", reason: "merged", pr: { number: 3 } });
});

test("prune keeps shared, protected, open, moved, contained, unmerged, and unread branches", () => {
  const keep = (branch: BranchFacts, given: PruneContext = context(), asked = lookups()) => classifyBranch(branch, given, asked);
  expect(keep(facts({ name: "main", prs: [pr(1, "MERGED")] }))).toEqual({ action: "keep", reason: "default" });
  expect(keep(facts({ name: "staging", prs: [pr(1, "MERGED")] }), context({ exempt: ["main", "staging"] }))).toEqual({ action: "keep", reason: "exempt" });
  expect(keep(facts({ protected: true, prs: [pr(1, "MERGED")] }))).toEqual({ action: "keep", reason: "protected" });
  // Where policy asks for <type>/<topic>, a branch like gh-pages is no session's feature branch.
  expect(keep(facts({ name: "gh-pages", prs: [pr(1, "CLOSED")] }), context({ conforms: name => name.includes("/") }))).toEqual({ action: "keep", reason: "nonconforming" });
  expect(keep(facts({ prs: [pr(5, "OPEN"), pr(4, "CLOSED")] }))).toEqual({ action: "keep", reason: "open-pr" });
  // Deleting the base of an open PR would close that PR.
  expect(keep(facts({ prs: [pr(1, "MERGED")] }), context({ openPrBases: new Set(["feat/work"]) }))).toEqual({ action: "keep", reason: "pr-base" });
  expect(keep(facts({ prs: [pr(1, "MERGED")], prsComplete: false }))).toEqual({ action: "keep", reason: "unread" });
  // A branch that merged more than once, or that PRs merged into, is long-lived, like a staging branch nobody listed as exempt.
  expect(keep(facts({ prs: [pr(9, "MERGED"), pr(8, "MERGED", OLD)] }))).toEqual({ action: "keep", reason: "shared" });
  expect(keep(facts({ prs: [pr(9, "MERGED")] }), context(), lookups({ mergedInto: () => true }))).toEqual({ action: "keep", reason: "shared" });
  expect(keep(facts({ prs: [pr(9, "CLOSED")] }), context(), lookups({ mergedInto: () => null }))).toEqual({ action: "keep", reason: "unread" });
  // Commits pushed after the PR closed are work no PR holds.
  expect(keep(facts({ prs: [pr(6, "CLOSED", OLD)] }))).toEqual({ action: "keep", reason: "moved" });
  // A branch with no PR and nothing new may be a deploy branch updated by direct pushes.
  expect(keep(facts(), context(), lookups({ aheadBy: () => 0 }))).toEqual({ action: "keep", reason: "contained", aheadBy: 0 });
  expect(keep(facts(), context(), lookups({ aheadBy: () => 3 }))).toEqual({ action: "keep", reason: "unmerged", aheadBy: 3 });
  expect(keep(facts(), context(), lookups({ aheadBy: () => null }))).toEqual({ action: "keep", reason: "unread" });
});

const cli = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** A fake `gh` answering from a bare remote and a state file of PRs keyed by head branch. */
const GH = `#!${process.execPath}
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const a=process.argv.slice(2), file=process.env.API_STATE, s=JSON.parse(readFileSync(file,'utf8'));
appendFileSync(file+'.calls',JSON.stringify(a)+'\\n');
const say=value=>console.log(JSON.stringify(value)), remote=(...args)=>execFileSync('git',['--git-dir='+s.remote,...args],{encoding:'utf8'}).trim();
const all=()=>Object.entries(s.prs).flatMap(([head,prs])=>prs.map(pr=>({...pr,head})));
if(a[0]==='repo')say({nameWithOwner:'o/r',defaultBranchRef:{name:'main'},url:'file://'+s.remote,sshUrl:'file://'+s.remote});
else if(a[0]==='config')console.log('https');
else if(a[0]==='api'&&a[1]==='graphql'){
  const query=a.find(value=>value.startsWith('query='));
  // Pages of two, so every list with more than two entries takes several reads.
  const page=list=>{const at=Number((a.find(value=>value.startsWith('cursor='))??'cursor=0').slice(7)), more=at+2<list.length;return {nodes:list.slice(at,at+2),pageInfo:{hasNextPage:more,endCursor:more?String(at+2):null}};};
  if(query.includes('pullRequests(states:OPEN'))say({data:{repository:{pullRequests:page(s.openBases.map(baseRefName=>({baseRefName})))}}});
  else if(query.includes('ref(qualifiedName')){const base=a.find(value=>value.startsWith('base=')).slice(5);say({data:{repository:{ref:{branchProtectionRule:s.classic.includes(base)?{pattern:base}:null,refUpdateRule:s.hiddenClassic.includes(base)?{allowsDeletions:false}:null,rules:{nodes:s.deletionRule.includes(base)?[{type:'DELETION'}]:[],pageInfo:{hasNextPage:false}}},pullRequests:{totalCount:s.mergedInto[base]??0}}}});}
  else if(query.includes('pullRequests(baseRefName'))say({data:{repository:{pullRequests:{totalCount:s.mergedInto[a.find(value=>value.startsWith('base=')).slice(5)]??0}}}});
  else{
    // stale reports a branch at an older commit than it has, as a scan that raced a push would; ghosts are branches already deleted.
    const listed=remote('for-each-ref','refs/heads','--format=%(refname:lstrip=2) %(objectname) %(committerdate:iso-strict)').split('\\n').filter(Boolean).map(line=>line.split(' '));
    const refs=[...listed,...s.ghosts.map(([name,oid])=>[name,oid,null])].sort((x,y)=>x[0]<y[0]?-1:1).map(([name,oid,committedDate])=>{
      const prs=(s.prs[name]??[]).map(({fork,...pr})=>({...pr,url:'https://github.com/o/r/pull/'+pr.number,isCrossRepository:!!fork})).reverse();
      // hiddenClassic is classic protection as a token without admin rights sees it; manyRules is a rule list with more pages.
      return {name,branchProtectionRule:s.classic.includes(name)?{pattern:name}:null,refUpdateRule:s.hiddenClassic.includes(name)?{allowsDeletions:false}:null,
        rules:{nodes:s.deletionRule.includes(name)?[{type:'DELETION'}]:[],pageInfo:{hasNextPage:s.manyRules.includes(name)}},
        target:s.targetless.includes(name)?null:{oid:s.stale[name]??oid,committedDate},associatedPullRequests:{totalCount:prs.length+(s.truncated.includes(name)?1:0),nodes:prs}};
    });
    say({data:{repository:{deleteBranchOnMerge:false,defaultBranchRef:{name:'main',target:{oid:remote('rev-parse','refs/heads/main')}},refs:page(refs)}}});
  }
}
else if(a[0]==='api'&&a.some(value=>value.includes('/compare/'))){
  const [base,head]=a.find(value=>value.includes('/compare/')).split('/compare/')[1].split('?')[0].split('...');
  if(s.unrelated.includes(head)){console.error('gh: No common ancestor between main and '+head+'. (HTTP 404)');process.exit(1);}
  if(s.denied){console.error('gh: Bad credentials (HTTP 401)');process.exit(1);}
  say({ahead_by:Number(remote('rev-list','--count',base+'..'+head))});
}
else if(a[0]==='api'&&a.includes('DELETE')){
  const name=decodeURIComponent(a.find(value=>value.includes('/git/refs/heads/')).split('/git/refs/heads/')[1]);
  if(s.undeletable.includes(name)){console.error('gh: Cannot delete this protected branch (HTTP 422)');process.exit(1);}
  // A DELETE lost in transit, during which someone opens a PR into the branch.
  if(s.lostDelete===name){s.lostDelete=null;s.prs[name+'^base']=[{number:12,state:'OPEN',headRefOid:'c'.repeat(40)}];writeFileSync(file,JSON.stringify(s));console.error('Delete "https://api.github.com/repos/o/r/git/refs": dial tcp 140.82.112.6:443: i/o timeout');process.exit(1);}
  appendFileSync(file+'.deleted',name+'\\n');remote('update-ref','-d','refs/heads/'+name);
}
else if(a[0]==='pr'&&a[1]==='list'&&a.includes('--base')){
  // lateBase: a PR into the branch opens after the first look at its open PRs.
  const base=a[a.indexOf('--base')+1];
  if(s.lateBase===base){s.lateBaseCalls=(s.lateBaseCalls??0)+1;writeFileSync(file,JSON.stringify(s));if(s.lateBaseCalls>1){say([{number:13}]);process.exit(0);}}
  say(s.prs[base+'^base']??[]);
}
else if(a[0]==='pr'&&a[1]==='list'){const head=a[a.indexOf('--head')+1], open=a[a.indexOf('--state')+1]==='open';
  // movedOnCheck: someone pushes to the branch while prune checks it for open PRs.
  if(open&&s.movedOnCheck===head){remote('update-ref','refs/heads/'+head,remote('rev-parse','refs/heads/main'));}say((s.prs[head]??[]).filter(pr=>!open||pr.state==='OPEN'||(s.lagging&&pr.state==='CLOSED')).map(({fork,...pr})=>({...pr,url:'https://github.com/o/r/pull/'+pr.number,isCrossRepository:!!fork})));}
else if(a[0]==='pr'&&a[1]==='close'){
  // closeFails: 'lands' closes it and still reports an error, as a lost response would; 'fails' only errors.
  const target=all().find(pr=>pr.number===Number(a[2]));
  if(s.closeFails!=='fails'&&!s.reopened){s.prs[target.head].find(pr=>pr.number===target.number).state='CLOSED';writeFileSync(file,JSON.stringify(s));writeFileSync(file+'.comment',a[a.indexOf('--comment')+1]);}
  // reopened: someone reopens the PR as soon as it closes.
  if(s.reopened)writeFileSync(file+'.comment',a[a.indexOf('--comment')+1]);
  if(s.closeFails){console.error('GraphQL: Something went wrong while executing your query (closePullRequest)');process.exit(1);}
}
else if(a[0]==='pr'&&a[1]==='view'){const target=all().find(pr=>pr.number===Number(a[2]));say({state:target.state,headRefOid:target.headRefOid});}
else{console.error('unexpected gh call '+a.join(' '));process.exit(1);}
`;

function pruneFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "branch-prune-")); directories.push(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", AGENT_TOOL_CONFIG: "" };
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "-b", "main"]); git(["config", "user.name", "Test"]); git(["config", "user.email", "test@example.com"]); git(["config", "commit.gpgsign", "false"]);
  writeFileSync(path.join(root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1 }));
  writeFileSync(path.join(root, "tracked"), "baseline\n"); git(["add", "."]); git(["commit", "-m", "chore: initialize"]);
  const remote = path.join(root, ".git/remote.git"); git(["init", "--bare", remote]); git(["remote", "add", "origin", remote]); git(["push", "-q", "origin", "main"]);
  const bin = path.join(root, ".git/bin"); mkdirSync(bin); writeFileSync(path.join(bin, "gh"), GH); chmodSync(path.join(bin, "gh"), 0o755);
  const stateFile = path.join(root, ".git/api-state.json");
  /** PRs by head branch (`<branch>^base` lists open PRs into it), and what else GitHub reports. */
  const save = (
    prs: Record<string, Array<{ number: number; state: string; headRefOid: string; fork?: boolean }>>,
    more: { openBases?: string[]; mergedInto?: Record<string, number>; stale?: Record<string, string>; ghosts?: string[][]; unrelated?: string[]; undeletable?: string[]; classic?: string[]; deletionRule?: string[]; truncated?: string[]; targetless?: string[]; lostDelete?: string; closeFails?: "lands" | "fails"; denied?: boolean; lagging?: boolean; hiddenClassic?: string[]; manyRules?: string[]; reopened?: boolean; movedOnCheck?: string; lateBase?: string } = {},
  ) => writeFileSync(stateFile, JSON.stringify({ remote, prs, openBases: [], mergedInto: {}, stale: {}, ghosts: [], unrelated: [], undeletable: [], classic: [], deletionRule: [], truncated: [], targetless: [], hiddenClassic: [], manyRules: [], ...more }));
  save({});
  /** Commit on a new branch from main, push it, and return to main. */
  const branch = (name: string, commits = 1) => {
    git(["switch", "-q", "-c", name, "main"]);
    for (let index = 0; index < commits; index++) git(["commit", "-q", "--allow-empty", "-m", `feat: ${name} ${index}`]);
    git(["push", "-q", "origin", name]); const oid = git(["rev-parse", "HEAD"]); git(["switch", "-q", "main"]); return oid;
  };
  const remoteHeads = () => git(["ls-remote", "--heads", "origin"]).split("\n").filter(Boolean).map(line => line.split("\trefs/heads/")[1]).sort();
  const run = (args: string[], cwd = root) => spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, PATH: bin + path.delimiter + process.env.PATH, API_STATE: stateFile }, encoding: "utf8", timeout: 20_000 });
  return { root, git, save, branch, remoteHeads, run, stateFile };
}

test("branch prune previews, then deletes only branches whose PR merged or closed at their tip", () => {
  const f = pruneFixture();
  const merged = f.branch("feat/merged"), closed = f.branch("feat/closed"), open = f.branch("feat/open"), base = f.branch("feat/base");
  const moved = f.branch("feat/moved", 2), integration = f.branch("feat/integration"), unrelated = f.branch("feat/unrelated");
  f.branch("feat/unmerged");
  f.git(["push", "-q", "origin", "main:refs/heads/production"]);
  f.save({
    "feat/merged": [{ number: 1, state: "MERGED", headRefOid: merged }],
    "feat/closed": [{ number: 2, state: "CLOSED", headRefOid: closed }],
    "feat/open": [{ number: 3, state: "OPEN", headRefOid: open }],
    "feat/base": [{ number: 4, state: "MERGED", headRefOid: base }],
    "feat/moved": [{ number: 5, state: "CLOSED", headRefOid: f.git(["rev-parse", `${moved}^`]) }],
    "feat/integration": [{ number: 6, state: "MERGED", headRefOid: integration }],
  }, { openBases: ["feat/base"], mergedInto: { "feat/integration": 2 }, unrelated: [unrelated] });
  const preview = f.run(["branch", "prune"]);
  expect(preview.status).toBe(0);
  const report = JSON.parse(preview.stdout);
  expect(report).toMatchObject({ repo: "o/r", defaultBranch: "main", deleteBranchOnMerge: false, applied: false });
  const reasons = (entries: Array<{ name: string; reason: string }>) => Object.fromEntries(entries.map(branch => [branch.name, branch.reason]));
  expect(reasons(report.prune)).toEqual({ "feat/closed": "closed", "feat/merged": "merged" });
  // A comparison GitHub refuses (unrelated histories) leaves that branch unread rather than failing the scan.
  expect(reasons(report.keep)).toEqual({
    main: "default", "feat/open": "open-pr", "feat/base": "pr-base", "feat/integration": "shared", "feat/moved": "moved",
    production: "contained", "feat/unmerged": "unmerged", "feat/unrelated": "unread",
  });
  expect(report.keep.find((branch: { name: string }) => branch.name === "feat/unmerged").aheadBy).toBe(1);
  expect(existsSync(f.stateFile + ".deleted")).toBe(false);

  const applied = f.run(["branch", "prune", "--apply"]);
  expect(applied.status).toBe(0);
  expect(JSON.parse(applied.stdout).results).toEqual([{ name: "feat/closed", outcome: "deleted" }, { name: "feat/merged", outcome: "deleted" }]);
  expect(f.remoteHeads()).toEqual(["feat/base", "feat/integration", "feat/moved", "feat/open", "feat/unmerged", "feat/unrelated", "main", "production"]);
  for (const pruned of ["feat/closed", "feat/merged"]) {
    expect(f.git(["for-each-ref", `refs/remotes/origin/${pruned}`])).toBe("");
  }
}, 40_000);

test("branch prune skips a branch that moved or vanished after the scan and reports one it cannot delete", () => {
  const f = pruneFixture();
  const raced = f.branch("feat/raced", 2), locked = f.branch("feat/locked");
  const scanned = f.git(["rev-parse", `${raced}^`]);
  f.save({
    "feat/raced": [{ number: 1, state: "MERGED", headRefOid: scanned }],
    "feat/gone": [{ number: 2, state: "CLOSED", headRefOid: OLD }],
    "feat/locked": [{ number: 3, state: "MERGED", headRefOid: locked }],
  }, { stale: { "feat/raced": scanned }, ghosts: [["feat/gone", OLD]], undeletable: ["feat/locked"] });
  const result = f.run(["branch", "prune", "--apply"]);
  expect(result.status).toBe(1);
  const results = JSON.parse(result.stdout).results as Array<{ name: string; outcome: string; error?: string }>;
  expect(results.map(({ name, outcome }) => ({ name, outcome }))).toEqual([
    { name: "feat/gone", outcome: "absent" }, { name: "feat/locked", outcome: "failed" }, { name: "feat/raced", outcome: "moved" },
  ]);
  expect(results[1]!.error).toContain("HTTP 422");
  expect(f.remoteHeads()).toEqual(["feat/locked", "feat/raced", "main"]);
}, 40_000);

test("branch abandon closes the open PR with its reason, deletes both refs, and returns to main", () => {
  const f = pruneFixture();
  const work = f.branch("fix/duplicate"); f.git(["switch", "-q", "fix/duplicate"]);
  f.save({ "fix/duplicate": [{ number: 7, state: "OPEN", headRefOid: work }] });
  // Closing a PR needs a reason for the people who find it later.
  const unexplained = f.run(["branch", "abandon", "fix/duplicate", work, "--apply"]);
  expect(unexplained.status).toBe(1); expect(unexplained.stderr).toContain("Closing PR #7 needs --body-file");
  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded by #8, which shipped the same fix.\n");
  const preview = f.run(["branch", "abandon", "fix/duplicate", work, "--body-file", ".git/reason.md"]);
  expect(preview.status).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ closePr: { number: 7 }, remoteBranch: "delete", localBranch: "delete", switchToDefault: true, applied: false });
  expect(f.git(["branch", "--show-current"])).toBe("fix/duplicate"); expect(existsSync(f.stateFile + ".comment")).toBe(false);

  const applied = f.run(["branch", "abandon", "fix/duplicate", work, "--body-file", ".git/reason.md", "--apply"]);
  expect(applied.status).toBe(0);
  expect(JSON.parse(applied.stdout).completed).toEqual(["updated-default", "closed-pr", "deleted-remote-branch", "deleted-local-branch"]);
  expect(readFileSync(f.stateFile + ".comment", "utf8")).toBe("Superseded by #8, which shipped the same fix.");
  expect(f.git(["branch", "--show-current"])).toBe("main"); expect(f.git(["branch", "--list", "fix/duplicate"])).toBe("");
  expect(f.git(["for-each-ref", "refs/remotes/origin/fix/duplicate"])).toBe("");
  expect(f.remoteHeads()).toEqual(["main"]);
}, 40_000);

test("branch abandon deletes a pushed branch that never had a PR, and refuses moved or merged heads", () => {
  const f = pruneFixture();
  const work = f.branch("fix/never-opened");
  const stale = f.git(["rev-parse", "main"]);
  const moved = f.run(["branch", "abandon", "fix/never-opened", stale, "--apply"]);
  expect(moved.status).toBe(1); expect(moved.stderr).toContain("inspect it before abandoning"); expect(f.remoteHeads()).toEqual(["fix/never-opened", "main"]);
  f.save({ "fix/never-opened": [{ number: 9, state: "MERGED", headRefOid: work }] });
  const merged = f.run(["branch", "abandon", "fix/never-opened", work, "--apply"]);
  expect(merged.status).toBe(1); expect(merged.stderr).toContain("repo cleanup");
  f.save({});
  const applied = f.run(["branch", "abandon", "fix/never-opened", work, "--apply"]);
  expect(applied.status).toBe(0);
  // The checkout stays on main; the local branch, not checked out, goes too.
  expect(JSON.parse(applied.stdout)).toMatchObject({ closePr: null, switchToDefault: false, completed: ["deleted-remote-branch", "deleted-local-branch"] });
  expect(f.remoteHeads()).toEqual(["main"]); expect(f.git(["branch", "--list", "fix/never-opened"])).toBe("");
  for (const name of ["main", "-x"]) expect(f.run(["branch", "abandon", name, work, "--apply"]).status).toBe(1);
}, 40_000);

test("branch abandon refuses a base of open PRs and keeps a local branch with more work or in another worktree", () => {
  const f = pruneFixture();
  const stacked = f.branch("feat/stacked");
  f.save({ "feat/stacked^base": [{ number: 11, state: "OPEN", headRefOid: OLD }] });
  const refused = f.run(["branch", "abandon", "feat/stacked", stacked, "--apply"]);
  expect(refused.status).toBe(1); expect(refused.stderr).toContain("base of open PR #11");
  expect(f.remoteHeads()).toEqual(["feat/stacked", "main"]);

  f.save({});
  const ahead = f.branch("feat/ahead");
  f.git(["switch", "-q", "feat/ahead"]); f.git(["commit", "-q", "--allow-empty", "-m", "feat: not pushed"]); f.git(["switch", "-q", "main"]);
  // A moved branch is kept whatever holds it, so the plan names no worktree.
  f.git(["worktree", "add", "-q", path.join(f.root, ".git/ahead"), "feat/ahead"]);
  const kept = f.run(["branch", "abandon", "feat/ahead", ahead, "--apply"]);
  expect(kept.status).toBe(0);
  expect(JSON.parse(kept.stdout)).toMatchObject({ localBranch: "moved", completed: ["deleted-remote-branch"] });
  expect(JSON.parse(kept.stdout).worktree).toBeUndefined();
  expect(f.git(["branch", "--list", "feat/ahead"])).not.toBe("");

  const linked = path.join(f.root, ".git/linked");
  f.git(["worktree", "add", "-q", linked, "feat/stacked"]);
  const elsewhere = f.run(["branch", "abandon", "feat/stacked", stacked, "--apply"]);
  expect(elsewhere.status).toBe(0);
  expect(JSON.parse(elsewhere.stdout)).toMatchObject({ localBranch: "elsewhere", worktree: realpathSync(linked), completed: ["deleted-remote-branch"] });
  expect(f.git(["rev-parse", "refs/heads/feat/stacked"])).toBe(stacked);
  expect(f.remoteHeads()).toEqual(["main"]);
}, 40_000);

test("branch prune keeps branches GitHub protects, reports partly, or policy does not name, and ignores fork PRs", () => {
  const f = pruneFixture();
  const merged = (name: string, number: number) => [{ number, state: "MERGED", headRefOid: f.branch(name) }];
  const prs = {
    "feat/classic": merged("feat/classic", 1), "feat/ruleset": merged("feat/ruleset", 2), "feat/many": merged("feat/many", 3),
    "feat/blank": merged("feat/blank", 4), "deploy": merged("deploy", 5), "feat/hidden": merged("feat/hidden", 7), "feat/ruled": merged("feat/ruled", 8),
    "feat/forked": [{ number: 6, state: "MERGED", headRefOid: f.branch("feat/forked"), fork: true }],
  };
  f.save(prs, { classic: ["feat/classic"], deletionRule: ["feat/ruleset"], truncated: ["feat/many"], targetless: ["feat/blank"], hiddenClassic: ["feat/hidden"], manyRules: ["feat/ruled"] });
  // Policy asks for <type>/<topic>, so `deploy` is nobody's feature branch.
  writeFileSync(path.join(f.root, "agent-tool.json"), JSON.stringify({ schemaVersion: 1, branch: { types: ["feat"], exempt: ["main"] } }));
  const preview = f.run(["branch", "prune"]);
  expect(preview.status).toBe(0);
  const report = JSON.parse(preview.stdout);
  expect(report.prune).toEqual([]);
  expect(Object.fromEntries(report.keep.map((branch: { name: string; reason: string }) => [branch.name, branch.reason]))).toEqual({
    main: "default", deploy: "nonconforming", "feat/blank": "unread", "feat/classic": "protected", "feat/ruleset": "protected", "feat/many": "unread",
    "feat/hidden": "protected", "feat/ruled": "protected",
    // A PR from a fork is not this branch's PR, so the branch holds commits on no PR.
    "feat/forked": "unmerged",
  });
}, 40_000);

test("branch prune refuses to delete a branch an open PR now targets, even when resending a lost delete", () => {
  const f = pruneFixture();
  const lost = f.branch("feat/lost"), late = f.branch("feat/late");
  // A PR into feat/late opened after the scan, which reads open bases once.
  f.save({ "feat/lost": [{ number: 1, state: "MERGED", headRefOid: lost }], "feat/late": [{ number: 2, state: "CLOSED", headRefOid: late }], "feat/late^base": [{ number: 9, state: "OPEN", headRefOid: OLD }] }, { lostDelete: "feat/lost" });
  const result = f.run(["branch", "prune", "--apply"]);
  expect(result.status).toBe(1);
  const results = JSON.parse(result.stdout).results as Array<{ name: string; outcome: string; error?: string }>;
  expect(results.map(({ name, outcome }) => ({ name, outcome }))).toEqual([{ name: "feat/late", outcome: "failed" }, { name: "feat/lost", outcome: "failed" }]);
  expect(results[0]!.error).toContain("Open PR #9 would close with feat/late");
  expect(results[1]!.error).toContain("Open PR #12 would close with feat/lost");
  expect(f.remoteHeads()).toEqual(["feat/late", "feat/lost", "main"]);
}, 40_000);

test("branch abandon treats a close that landed despite an error as closed, and reports one that did not", () => {
  const f = pruneFixture();
  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded by #8.\n");
  const landed = f.branch("fix/landed");
  f.save({ "fix/landed": [{ number: 7, state: "OPEN", headRefOid: landed }] }, { closeFails: "lands" });
  const recovered = f.run(["branch", "abandon", "fix/landed", landed, "--body-file", ".git/reason.md", "--apply"]);
  expect(recovered.status).toBe(0);
  expect(JSON.parse(recovered.stdout).completed).toEqual(["closed-pr", "deleted-remote-branch", "deleted-local-branch"]);

  const stuck = f.branch("fix/stuck");
  f.save({ "fix/stuck": [{ number: 8, state: "OPEN", headRefOid: stuck }] }, { closeFails: "fails" });
  const failed = f.run(["branch", "abandon", "fix/stuck", stuck, "--body-file", ".git/reason.md", "--apply"]);
  expect(failed.status).toBe(1);
  // The close's own error is reported, and nothing after it ran.
  expect(JSON.parse(failed.stdout)).toMatchObject({ completed: [], error: expect.stringContaining("closePullRequest") });
  expect(f.remoteHeads()).toEqual(["fix/stuck", "main"]);
}, 40_000);

test("prune deletes a branch whose name a fork's open PR shares, since deleting it leaves that PR open", () => {
  const f = pruneFixture();
  const shared = f.branch("fix/typo");
  f.save({ "fix/typo": [{ number: 1, state: "MERGED", headRefOid: shared }, { number: 2, state: "OPEN", headRefOid: OLD, fork: true }] });
  const result = f.run(["branch", "prune", "--apply"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).results).toEqual([{ name: "fix/typo", outcome: "deleted" }]);
}, 40_000);

test("branch abandon refuses protected, long-lived, doubly opened, and dirty branches before closing anything", () => {
  const f = pruneFixture();
  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded.\n");
  const abandon = (name: string, head: string) => f.run(["branch", "abandon", name, head, "--body-file", ".git/reason.md", "--apply"]);
  const guarded = f.branch("feat/guarded"), integration = f.branch("feat/integration"), twice = f.branch("feat/twice"), develop = f.branch("feat/develop");
  f.save({
    "feat/develop": [{ number: 5, state: "MERGED", headRefOid: OLD }, { number: 6, state: "MERGED", headRefOid: OLD }, { number: 7, state: "OPEN", headRefOid: develop }],
    "feat/guarded": [{ number: 1, state: "OPEN", headRefOid: guarded }],
    "feat/integration": [{ number: 2, state: "OPEN", headRefOid: integration }],
    "feat/twice": [{ number: 3, state: "OPEN", headRefOid: twice }, { number: 4, state: "OPEN", headRefOid: twice }],
  }, { deletionRule: ["feat/guarded"], mergedInto: { "feat/integration": 3 } });
  expect(abandon("feat/guarded", guarded).stderr).toContain("protected from deletion");
  expect(abandon("feat/integration", integration).stderr).toContain("long-lived branch");
  expect(abandon("feat/twice", twice).stderr).toContain("heads 2 open PRs");
  const hidden = f.branch("feat/hidden");
  f.save({ "feat/hidden": [{ number: 9, state: "OPEN", headRefOid: hidden }] }, { hiddenClassic: ["feat/hidden"] });
  // Classic protection as a token without admin rights sees it.
  expect(abandon("feat/hidden", hidden).stderr).toContain("protected from deletion");
  f.save({
    "feat/develop": [{ number: 5, state: "MERGED", headRefOid: OLD }, { number: 6, state: "MERGED", headRefOid: OLD }, { number: 7, state: "OPEN", headRefOid: develop }],
    "feat/integration": [{ number: 2, state: "OPEN", headRefOid: integration }],
  }, { mergedInto: { "feat/integration": 3 } });
  expect(abandon("feat/develop", develop).stderr).toContain("More than one PR from feat/develop merged");
  expect(existsSync(f.stateFile + ".comment")).toBe(false);

  f.save({});
  f.git(["switch", "-q", "feat/guarded"]); writeFileSync(path.join(f.root, "tracked"), "unsaved edit\n");
  const dirty = f.run(["branch", "abandon", "feat/guarded", guarded, "--apply"]);
  expect(dirty.status).toBe(1); expect(dirty.stderr).toContain("local changes");
  expect(readFileSync(path.join(f.root, "tracked"), "utf8")).toBe("unsaved edit\n");
  expect(f.remoteHeads()).toEqual(["feat/develop", "feat/guarded", "feat/hidden", "feat/integration", "feat/twice", "main"]);
}, 40_000);

test("branch abandon in a linked worktree stops before GitHub changes when it cannot leave the branch", () => {
  const f = pruneFixture();
  const work = f.branch("fix/linked");
  f.save({ "fix/linked": [{ number: 5, state: "OPEN", headRefOid: work }] });
  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded.\n");
  const linked = path.join(f.root, ".git/linked");
  f.git(["worktree", "add", "-q", linked, "fix/linked"]);
  // main is checked out in the main worktree, so this one cannot switch to it.
  const result = f.run(["branch", "abandon", "fix/linked", work, "--body-file", path.join(f.root, ".git/reason.md"), "--apply"], linked);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ completed: [], error: expect.stringContaining("git switch failed") });
  expect(existsSync(f.stateFile + ".comment")).toBe(false);
  expect(f.remoteHeads()).toEqual(["fix/linked", "main"]);
}, 40_000);

test("branch prune fails, rather than keeping branches unread, when a compare fails for any reason but a refusal", () => {
  const f = pruneFixture();
  f.branch("feat/no-pr");
  f.save({}, { denied: true });
  const result = f.run(["branch", "prune"]);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Bad credentials");
  expect(result.stdout).toBe("");
}, 40_000);

test("branch abandon rechecks open PRs before resending a lost delete", () => {
  const f = pruneFixture();
  const lost = f.branch("fix/lost");
  // The DELETE fails in transit while someone opens PR #12 into the branch.
  f.save({}, { lostDelete: "fix/lost" });
  const result = f.run(["branch", "abandon", "fix/lost", lost, "--apply"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ completed: [], error: expect.stringContaining("Open PR #12 would close with fix/lost") });
  expect(f.remoteHeads()).toEqual(["fix/lost", "main"]);
  expect(f.git(["rev-parse", "refs/heads/fix/lost"])).toBe(lost);
}, 40_000);

test("branch abandon deletes the branch even when GitHub still lists the PR it just closed as open", () => {
  const f = pruneFixture();
  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded by #3.\n");
  const work = f.branch("fix/lagging");
  f.save({ "fix/lagging": [{ number: 4, state: "OPEN", headRefOid: work }] }, { lagging: true });
  const result = f.run(["branch", "abandon", "fix/lagging", work, "--body-file", ".git/reason.md", "--apply"]);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).completed).toEqual(["closed-pr", "deleted-remote-branch", "deleted-local-branch"]);
  expect(f.remoteHeads()).toEqual(["main"]);
}, 40_000);

test("branch abandon refuses a head with nothing to abandon, and stops when the PR it closed is reopened", () => {
  const f = pruneFixture();
  // An unpushed branch named with a wrong head: no PR, no GitHub branch, and a local branch elsewhere.
  f.git(["switch", "-q", "-c", "fix/local"]); f.git(["commit", "-q", "--allow-empty", "-m", "fix: local only"]); f.git(["switch", "-q", "main"]);
  f.save({});
  const nothing = f.run(["branch", "abandon", "fix/local", OLD]);
  expect(nothing.status).toBe(1);
  expect(nothing.stderr).toContain("Nothing to abandon");

  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded.\n");
  const work = f.branch("fix/reopened");
  f.save({ "fix/reopened": [{ number: 6, state: "OPEN", headRefOid: work }] }, { reopened: true });
  const result = f.run(["branch", "abandon", "fix/reopened", work, "--body-file", ".git/reason.md", "--apply"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ completed: ["closed-pr"], error: expect.stringContaining("Open PR #6 would close with fix/reopened") });
  expect(f.remoteHeads()).toEqual(["fix/reopened", "main"]);
}, 40_000);

test("prune reports a branch pushed during its last checks as moved, and abandon looks for PRs into the branch again before closing", () => {
  const f = pruneFixture();
  const racing = f.branch("feat/racing");
  f.save({ "feat/racing": [{ number: 1, state: "MERGED", headRefOid: racing }] }, { movedOnCheck: "feat/racing" });
  const pruned = f.run(["branch", "prune", "--apply"]);
  expect(pruned.status).toBe(0);
  expect(JSON.parse(pruned.stdout).results).toEqual([{ name: "feat/racing", outcome: "moved" }]);
  expect(f.remoteHeads()).toEqual(["feat/racing", "main"]);

  writeFileSync(path.join(f.root, ".git/reason.md"), "Superseded.\n");
  const work = f.branch("fix/late");
  f.save({ "fix/late": [{ number: 2, state: "OPEN", headRefOid: work }] }, { lateBase: "fix/late" });
  const abandoned = f.run(["branch", "abandon", "fix/late", work, "--body-file", ".git/reason.md", "--apply"]);
  expect(abandoned.status).toBe(1);
  expect(JSON.parse(abandoned.stdout)).toMatchObject({ completed: [], error: expect.stringContaining("base of open PR #13") });
  expect(existsSync(f.stateFile + ".comment")).toBe(false);
  expect(f.remoteHeads()).toEqual(["feat/racing", "fix/late", "main"]);
}, 40_000);
