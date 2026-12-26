import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const entry = path.resolve(import.meta.dir, "../index.ts");
let temporary: string;
let fixture: string;
let head: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: fixture,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), "agent-tool-pr-flow-"));
  fixture = path.join(temporary, "repo");
  const tools = path.join(temporary, "tools");
  const remote = path.join(temporary, "remote.git");
  mkdirSync(fixture);
  mkdirSync(tools);
  git("init", "-q", "-b", "feature");
  git("init", "-q", "--bare", remote);
  writeFileSync(path.join(fixture, "agent-tool.json"), JSON.stringify({
    schemaVersion: 1,
    subject: { maxLength: 100 },
    merge: { requiredChecks: [{ name: "build", workflow: "CI" }] },
    pr: { rejectClaudeBranding: true },
  }));
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgsign=false", "commit", "-qm", "feat: example");
  head = git("rev-parse", "HEAD");
  git("push", "-q", remote, "feature", "feature:production");
  // The stub gh writes its records here; preflight requires a clean checkout.
  writeFileSync(path.join(fixture, ".git/info/exclude"), "gh-calls.jsonl\nmutation.json\ncreated.json\ntarget-reads\npr-views\n");
  // Git resolves the fake GitHub URL only to this local bare repository.
  git("config", `url.${remote}.insteadOf`, "https://github.com/owner/repo");
  writeFileSync(path.join(tools, "gh"), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const scenario = process.env.PR_SCENARIO;
const head = process.env.PR_HEAD;
const reply = value => console.log(JSON.stringify(value));
appendFileSync("gh-calls.jsonl", JSON.stringify(args) + "\\n");
if (args[0] === "repo" && args[1] === "view") {
  reply({nameWithOwner:"owner/repo", defaultBranchRef:{name:"production"}, url:"https://github.com/owner/repo", sshUrl:"git@github.com:owner/repo.git"});
} else if (args[0] === "config" && args[1] === "get") {
  console.log("https");
} else if (args[0] === "pr" && args[1] === "list") {
  reply([]);
} else if (args[0] === "pr" && args[1] === "create") {
  writeFileSync("created.json", JSON.stringify({args, body:readFileSync(0,"utf8")}));
  console.log("https://github.com/owner/repo/pull/12");
} else if (args[0] === "pr" && args[1] === "checks") {
  // move-during-checks lands another merge on the base while preflight reads checks.
  if (scenario === "move-during-checks") execFileSync("git", ["--git-dir", process.env.PR_REMOTE, "update-ref", "refs/heads/production", process.env.PR_MOVE_TO]);
  const checkState = scenario === "failed-ci" || scenario === "blocked-failed-ci" || scenario === "conflicting-failed-ci"
    ? "FAILURE"
    : scenario === "unstable-pending-ci"
      ? "PENDING"
      : "SUCCESS";
  reply([{name:"build", workflow:"CI", state:checkState}]);
} else if (args[0] === "pr" && args[1] === "view") {
  const fields = args[args.indexOf("--json") + 1] ?? "";
  if (fields === "headRefOid,statusCheckRollup") {
    reply({headRefOid:head, statusCheckRollup:[{}]});
  } else if (fields.startsWith("number,url,state")) {
    const views = (existsSync("pr-views") ? Number(readFileSync("pr-views", "utf8")) : 0) + 1;
    writeFileSync("pr-views", String(views));
    const isConflicting = scenario === "conflicting" || scenario === "conflicting-failed-ci" || (scenario === "clean-then-conflicting" && views >= 2);
    const mergeStateStatus = scenario === "blocked" || scenario === "blocked-failed-ci"
      ? "BLOCKED"
      : scenario === "unstable-pending-ci"
        ? "UNSTABLE"
        : scenario === "unstable-then-clean"
          ? (views === 1 ? "UNSTABLE" : "CLEAN")
          : scenario === "unstable-unknown-then-clean"
            ? (views === 1 ? "UNSTABLE" : views === 2 ? "UNKNOWN" : "CLEAN")
            : scenario === "behind"
              ? "BEHIND"
              : isConflicting
                ? "DIRTY"
                : "CLEAN";
    const headRefOid = scenario === "head-drift" && views >= 2 ? "b".repeat(40) : head;
    const baseRefName = scenario === "retargeted" ? "staging" : "production";
    reply({number:12, url:"https://github.com/owner/repo/pull/12", state:"OPEN", title:"feat: example", headRefName:"feature", headRefOid, baseRefName, baseRefOid:head, isDraft:false, mergeable:isConflicting ? "CONFLICTING" : "MERGEABLE", mergeStateStatus, isCrossRepository:false, mergeCommit:null});
  } else if (args.includes("headRefOid")) {
    reply({headRefOid:scenario === "head-drift" ? "b".repeat(40) : head});
  } else if (args.includes("state")) {
    reply({state:scenario === "unmerged" || scenario === "mutation-rejected" ? "OPEN" : "MERGED"});
  } else if (scenario === "missing") {
    console.error('no pull requests found for branch "feature"');
    process.exitCode = 1;
  } else {
    reply({number:12, state:"OPEN", title:"feat: example", baseRefName:"production", url:"https://github.com/owner/repo/pull/12"});
  }
} else if (args[0] === "api" && args[1] && args[1].startsWith("repos/owner/repo/git/ref/heads/")) {
  const branch = args[1].slice("repos/owner/repo/git/ref/heads/".length).split("/").map(decodeURIComponent).join("/");
  try {
    const sha = execFileSync("git", ["--git-dir", ${JSON.stringify(remote)}, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch + "^{commit}"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    reply({ ref: "refs/heads/" + branch, object: { type: "commit", sha } });
  } catch {
    console.error("gh: Not Found (HTTP 404)");
    process.exitCode = 1;
  }
} else if (args[0] === "api" && args[1] === "--paginate" && args[2] === "repos/owner/repo/rules/branches/production") {
  console.log(JSON.stringify({type:"required_status_checks", ruleset_id:7, parameters:{strict_required_status_checks_policy:true, required_status_checks:[{context:"build"}]}}));
} else if (args[0] === "api" && args[1] === "repos/owner/repo/rulesets/7") {
  reply({enforcement:"active", current_user_can_bypass:scenario === "bypassable" ? "always" : "never", rules:[{type:"required_status_checks", parameters:{strict_required_status_checks_policy:true, required_status_checks:[{context:"build"}]}}]});
} else if (args[0] === "api" && args[1] === "graphql") {
  if (args.some(arg => arg.includes("mutation("))) {
    writeFileSync("mutation.json", JSON.stringify(args));
    // mutation-lost merges but loses the response; mutation-rejected fails without merging.
    if (scenario === "mutation-lost" || scenario === "mutation-rejected") {
      console.error('Post "https://api.github.com/graphql": dial tcp 140.82.112.6:443: i/o timeout');
      process.exitCode = 1;
    } else reply({data:{mergePullRequest:{pullRequest:{state:"MERGED"}}}});
  } else {
    // retarget-late moves the PR to staging after initial preflight views/checks, caught by the final target read.
    const reads = (existsSync("target-reads") ? Number(readFileSync("target-reads", "utf8")) : 0) + 1;
    writeFileSync("target-reads", String(reads));
    const retargeted = scenario === "retargeted" || scenario === "retarget-late";
    reply({data:{repository:{pullRequest:{id:"PR_test", headRefOid:head, baseRefName:retargeted ? "staging" : "production", state:"OPEN", autoMergeRequest:null, isInMergeQueue:false}}}});
  }
} else {
  console.error("Unexpected gh invocation", args);
  process.exitCode = 1;
}
`);
  chmodSync(path.join(tools, "gh"), 0o755);
});

afterEach(() => rmSync(temporary, { recursive: true, force: true }));

function invoke(scenario: string, args: string[], body = "", config?: string, cwd = fixture, extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env: {
      ...process.env,
      PATH: `${path.join(temporary, "tools")}${path.delimiter}${process.env.PATH}`,
      AGENT_TOOL_CONFIG: config,
      PR_SCENARIO: scenario,
      PR_HEAD: head,
      ...extra,
    },
    input: body,
    encoding: "utf8",
    timeout: 15_000,
  });
}

describe("PR CLI flows ported from a2f0.net", () => {
  test("pr merge merges the reviewed SHA with an empty body and PR suffix", () => {
    const result = invoke("merged", ["pr", "merge", "", head, "production"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const mutation = JSON.parse(readFileSync(path.join(fixture, "mutation.json"), "utf8"));
    expect(mutation).toContain(`expectedHeadOid=${head}`);
    expect(mutation).toContain("commitBody=");
    expect(mutation).toContain("commitHeadline=feat: example (#12)");
    const calls = readFileSync(path.join(fixture, "gh-calls.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line) as string[]);
    const query = calls.find(call => call.includes("owner=owner"));
    expect(query?.[query.indexOf("owner=owner") - 1]).toBe("-f");
    expect(query?.[query.indexOf("name=repo") - 1]).toBe("-f");
  }, 20_000);

  test.each(["missing", "retargeted", "failed-ci", "head-drift"])(
    "refuses a %s PR before sending a merge", (scenario) => {
      const result = invoke(scenario, ["pr", "merge", "", head, "production"]);
      expect(result.status).toBe(1);
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    },
  );

  test.each([["never", 0], ["bypassable", 1]])("strict base freshness policy with %s bypass exits %d", (scenario, status) => {
    const config = path.join(temporary, "strict.json");
    writeFileSync(config, JSON.stringify({
      schemaVersion: 1,
      merge: { requiredChecks: [{ name: "build", workflow: "CI" }], requireStrictBaseFreshness: true },
    }));
    const result = invoke(scenario, ["pr", "merge", "", head, "production"], "", config);
    expect(result.status).toBe(status);
    expect(existsSync(path.join(fixture, "mutation.json"))).toBe(status === 0);
    if (status) expect(result.stderr).toContain("can bypass strict base freshness for owner/repo:production");
  });

  // pr merge used to send the mutation whether or not a preflight had run or passed.
  describe("runs every preflight gate itself before merging", () => {
    test("with strict base freshness refuses a head that lacks the live base", () => {
      const moved = git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "feat: newer base");
      git("push", "-q", path.join(temporary, "remote.git"), `${moved}:refs/heads/production`);
      const config = path.join(temporary, "strict.json");
      writeFileSync(config, JSON.stringify({ schemaVersion: 1, merge: { requiredChecks: [{ name: "build", workflow: "CI" }], requireStrictBaseFreshness: true } }));
      const result = invoke("merged", ["pr", "merge", "", head, "production"], "", config);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Refusing to merge: preflight failed against live production ${moved}: Reviewed HEAD does not include the reviewed base.`);
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    });

    test("by default merges the reviewed head although the base moved, when GitHub reports no conflict", () => {
      const moved = git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "feat: newer base");
      git("push", "-q", path.join(temporary, "remote.git"), `${moved}:refs/heads/production`);
      const result = invoke("merged", ["pr", "merge", "", head, "production"]);
      expect(result.status).toBe(0);
      expect(JSON.parse(readFileSync(path.join(fixture, "mutation.json"), "utf8"))).toContain(`expectedHeadOid=${head}`);
    }, 20_000);

    test("refuses a PR that conflicts with its base and says to integrate", () => {
      const result = invoke("conflicting", ["pr", "merge", "", head, "production"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PR conflicts with production (OPEN/CONFLICTING/DIRTY); integrate the base, resolve the conflict, validate, review, and push again.");
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    });

    test("refuses a moved base that already took the reviewed version, since its publish would fail", () => {
      const commit = (message: string) => { git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", message); return git("rev-parse", "HEAD"); };
      const remote = path.join(temporary, "remote.git");
      const manifest = (version: string, extra: Record<string, string> = {}) => writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "example", version, ...extra }));
      manifest("1.0.0"); const base = commit("feat: add package");
      git("push", "-q", remote, `${base}:refs/heads/production`);
      git("switch", "-q", "-c", "other");
      manifest("1.0.1", { description: "another change" }); const taken = commit("feat: another change");
      git("switch", "-q", "feature");
      manifest("1.0.1"); writeFileSync(path.join(fixture, "change.txt"), "change\n"); head = commit("feat: example change");
      git("push", "-q", remote, "feature");
      const config = path.join(temporary, "versions.json");
      writeFileSync(config, JSON.stringify({ schemaVersion: 1, merge: { requiredChecks: [{ name: "build", workflow: "CI" }] }, versions: { packages: ["."], lockfile: null } }));
      // Before the base moves, the reviewed version is current.
      expect(invoke("merged", ["pr", "merge", "", head, "production"], "", config).status).toBe(0);
      rmSync(path.join(fixture, "mutation.json"));
      git("push", "-q", remote, `${taken}:refs/heads/production`);
      const result = invoke("merged", ["pr", "merge", "", head, "production"], "", config);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Package versions are stale against the live production ${taken}; another merge took this version.`);
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
      const preflight = invoke("merged", ["pr", "preflight", head, "production", base], "", config);
      expect(preflight.status).toBe(1);
      expect(preflight.stderr).toContain(`Package versions are stale against the live production ${taken}`);
    }, 60_000);

    test("a merge that takes the version while preflight reads checks stops the merge", () => {
      const commit = (message: string) => { git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", message); return git("rev-parse", "HEAD"); };
      const remote = path.join(temporary, "remote.git");
      const manifest = (version: string, extra: Record<string, string> = {}) => writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "example", version, ...extra }));
      manifest("1.0.0"); const base = commit("feat: add package");
      git("push", "-q", remote, `${base}:refs/heads/production`);
      git("switch", "-q", "-c", "other"); manifest("1.0.1", { description: "another change" }); const taken = commit("feat: another change");
      git("push", "-q", remote, "other");
      git("switch", "-q", "feature"); manifest("1.0.1"); writeFileSync(path.join(fixture, "change.txt"), "change\n"); head = commit("feat: example change");
      git("push", "-q", remote, "feature");
      const config = path.join(temporary, "versions.json");
      writeFileSync(config, JSON.stringify({ schemaVersion: 1, merge: { requiredChecks: [{ name: "build", workflow: "CI" }] }, versions: { packages: ["."], lockfile: null } }));
      const result = invoke("move-during-checks", ["pr", "merge", "", head, "production"], "", config, fixture, { PR_REMOTE: remote, PR_MOVE_TO: taken });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`The live production moved from ${base} to ${taken} during preflight; run it again`);
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    }, 60_000);

    test("read-only preflight never fetches a moved base it needs for versions; it says to fetch", () => {
      const commit = (message: string) => { git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", message); return git("rev-parse", "HEAD"); };
      const remote = path.join(temporary, "remote.git");
      writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" })); const base = commit("feat: add package");
      git("push", "-q", remote, `${base}:refs/heads/production`);
      writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "example", version: "1.0.1" })); writeFileSync(path.join(fixture, "change.txt"), "change\n"); head = commit("feat: example change");
      git("push", "-q", remote, "feature");
      // Another clone moves the base; this clone never sees the commit.
      const other = path.join(temporary, "other");
      execFileSync("git", ["clone", "-q", "--branch", "production", remote, other]);
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "chore: elsewhere"], { cwd: other });
      execFileSync("git", ["push", "-q", "origin", "production"], { cwd: other });
      const moved = execFileSync("git", ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
      const config = path.join(temporary, "versions.json");
      writeFileSync(config, JSON.stringify({ schemaVersion: 1, merge: { requiredChecks: [{ name: "build", workflow: "CI" }] }, versions: { packages: ["."], lockfile: null } }));
      const result = invoke("merged", ["pr", "preflight", head, "production", base], "", config);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`The live production ${moved} moved since review and is not in this clone; fetch it with \`agent-tool repo context --fetch\``);
      expect(spawnSync("git", ["cat-file", "-e", moved], { cwd: fixture }).status).not.toBe(0);
      git("fetch", "-q", remote, "production");
      const fetched = invoke("merged", ["pr", "preflight", head, "production", base], "", config);
      expect(fetched.stderr).toBe(""); expect(fetched.status).toBe(0);
      expect(JSON.parse(fetched.stdout)).toMatchObject({ baseOid: base, liveBaseOid: moved, baseMoved: true });
    }, 60_000);

    test("merges only into the branch that passed preflight", () => {
      const result = invoke("retarget-late", ["pr", "merge", "", head, "production"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Pull request base changed from 'production' to 'staging'");
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    }, 20_000);

    test("the removed squashMerge action names pr merge and sends nothing", () => {
      const result = invoke("merged", ["squashMerge", "", head, "production"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("squashMerge was removed; use agent-tool pr merge <subject-or-empty> <reviewed-head-oid> <base-branch>.");
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
      expect(existsSync(path.join(fixture, "gh-calls.jsonl"))).toBe(false);
    });

    test("refuses a reviewed HEAD other than the checked-out one", () => {
      const result = invoke("merged", ["pr", "merge", "", "c".repeat(40), "production"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Local HEAD differs from reviewed HEAD.");
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    });

    test("refuses a checkout with local changes", () => {
      writeFileSync(path.join(fixture, "user-edit"), "keep");
      const result = invoke("merged", ["pr", "merge", "", head, "production"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Checkout has local changes");
      expect(readFileSync(path.join(fixture, "user-edit"), "utf8")).toBe("keep");
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    });

    test("refuses a PR GitHub does not report as ready to merge", () => {
      const result = invoke("blocked", ["pr", "merge", "", head, "production"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PR is not ready to merge (OPEN/MERGEABLE/BLOCKED).");
      expect(existsSync(path.join(fixture, "mutation.json"))).toBe(false);
    });

    test("preflight reports failing or pending CI checks before generic BLOCKED/UNSTABLE merge states", () => {
      const blockedFailed = invoke("blocked-failed-ci", ["pr", "preflight", head, "production", head]);
      expect(blockedFailed.status).toBe(1);
      expect(blockedFailed.stderr).toContain("CI check 'build' has not passed; refusing to merge.");
      expect(blockedFailed.stderr).not.toContain("OPEN/MERGEABLE/BLOCKED");

      const unstablePending = invoke("unstable-pending-ci", ["pr", "preflight", head, "production", head]);
      expect(unstablePending.status).toBe(1);
      expect(unstablePending.stderr).toContain("CI check 'build' has not passed; refusing to merge.");
      expect(unstablePending.stderr).not.toContain("OPEN/MERGEABLE/UNSTABLE");

      // Specific structural blockers (conflicts, behind) still report immediately before CI checks.
      const conflicting = invoke("conflicting-failed-ci", ["pr", "preflight", head, "production", head]);
      expect(conflicting.status).toBe(1);
      expect(conflicting.stderr).toContain("PR conflicts with production (OPEN/CONFLICTING/DIRTY)");

      const behind = invoke("behind", ["pr", "preflight", head, "production", head]);
      expect(behind.status).toBe(1);
      expect(behind.stderr).toContain("GitHub still requires an up-to-date branch (OPEN/MERGEABLE/BEHIND)");

      // If GitHub transitions from UNSTABLE to CLEAN while checks finish, reusing checkSnapshot's after-view lets preflight pass with no 3rd view.
      rmSync(path.join(fixture, "pr-views"), { force: true });
      const settledClean = invoke("unstable-then-clean", ["pr", "preflight", head, "production", head]);
      expect(settledClean.status).toBe(0);
      expect(JSON.parse(settledClean.stdout)).toMatchObject({ ok: true, headOid: head });
      // 1: initial readyPullRequest (UNSTABLE), 2: checkSnapshot after-view (CLEAN, reused directly).
      expect(readFileSync(path.join(fixture, "pr-views"), "utf8")).toBe("2");

      // If checkSnapshot's after-view still reports UNKNOWN mergeStateStatus, preflight polls until CLEAN.
      rmSync(path.join(fixture, "pr-views"), { force: true });
      const settledAfterUnknown = invoke("unstable-unknown-then-clean", ["pr", "preflight", head, "production", head]);
      expect(settledAfterUnknown.status).toBe(0);
      expect(readFileSync(path.join(fixture, "pr-views"), "utf8")).toBe("3");

      // If a CLEAN PR becomes CONFLICTING/DIRTY while checks are read, preflight catches it from afterChecksPr without an extra view.
      rmSync(path.join(fixture, "pr-views"), { force: true });
      const becameConflicting = invoke("clean-then-conflicting", ["pr", "preflight", head, "production", head]);
      expect(becameConflicting.status).toBe(1);
      expect(becameConflicting.stderr).toContain("PR conflicts with production (OPEN/CONFLICTING/DIRTY)");
      expect(readFileSync(path.join(fixture, "pr-views"), "utf8")).toBe("2");
    }, 20_000);

    test("pr merge deduplicates gh calls across preflight and squashMerge (default, strict, and versioned)", () => {
      const readCalls = () => readFileSync(path.join(fixture, "gh-calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(line => JSON.parse(line) as string[]);

      // Default merge: 1 repo view, 1 config get, 1 current-branch pr view, 1 readyPullRequest,
      // 3 checkSnapshot (rollup, checks, after-view), 1 GraphQL merge target, 1 GraphQL mutation, 1 state confirm = 10 gh calls.
      const defaultResult = invoke("merged", ["pr", "merge", "", head, "production"]);
      expect(defaultResult.status).toBe(0);
      const defaultCalls = readCalls();
      expect(defaultCalls.filter(c => c[0] === "repo")).toHaveLength(1);
      expect(defaultCalls.filter(c => c[0] === "config")).toHaveLength(1);
      expect(defaultCalls.filter(c => c[0] === "pr" && c[1] === "checks")).toHaveLength(1);
      expect(defaultCalls.filter(c => c[0] === "api" && c[1] === "graphql" && !c.some(arg => arg.includes("mutation(")))).toHaveLength(1);
      expect(defaultCalls.filter(c => c[0] === "api" && c[1] === "graphql" && c.some(arg => arg.includes("mutation(")))).toHaveLength(1);
      expect(defaultCalls).toHaveLength(10);

      // Strict merge adds 2 ruleset verification calls once (not duplicated between preflight and squashMerge) = 12 gh calls.
      rmSync(path.join(fixture, "gh-calls.jsonl"), { force: true });
      rmSync(path.join(fixture, "mutation.json"), { force: true });
      const strictConfig = path.join(temporary, "strict-count.json");
      writeFileSync(strictConfig, JSON.stringify({
        schemaVersion: 1,
        merge: { requiredChecks: [{ name: "build", workflow: "CI" }], requireStrictBaseFreshness: true },
      }));
      const strictResult = invoke("never", ["pr", "merge", "", head, "production"], "", strictConfig);
      expect(strictResult.status).toBe(0);
      const strictCalls = readCalls();
      expect(strictCalls.filter(c => c[0] === "api" && c.some(arg => arg.includes("/rules/branches/")))).toHaveLength(1);
      expect(strictCalls.filter(c => c[0] === "api" && c.some(arg => arg.includes("/rulesets/")))).toHaveLength(1);
      expect(strictCalls.filter(c => c[0] === "pr" && c[1] === "checks")).toHaveLength(1);
      expect(strictCalls).toHaveLength(12);

      // Versioned (!strict) merge adds 1 REST git/ref settled-base check (no second repo view or config get) = 11 gh calls.
      const commit = (message: string) => { git("add", "."); git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", message); return git("rev-parse", "HEAD"); };
      const remote = path.join(temporary, "remote.git");
      writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
      const base = commit("feat: base pkg");
      git("push", "-q", remote, `${base}:refs/heads/production`);
      writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "example", version: "1.0.1" }));
      writeFileSync(path.join(fixture, "bump.txt"), "bump\n");
      head = commit("feat: bump pkg");
      git("push", "-q", remote, "feature");
      const versionConfig = path.join(temporary, "version-count.json");
      writeFileSync(versionConfig, JSON.stringify({
        schemaVersion: 1,
        merge: { requiredChecks: [{ name: "build", workflow: "CI" }] },
        versions: { packages: ["."], lockfile: null },
      }));
      rmSync(path.join(fixture, "gh-calls.jsonl"), { force: true });
      rmSync(path.join(fixture, "mutation.json"), { force: true });
      const versionResult = invoke("merged", ["pr", "merge", "", head, "production"], "", versionConfig);
      expect(versionResult.status).toBe(0);
      const versionCalls = readCalls();
      expect(versionCalls.filter(c => c[0] === "repo")).toHaveLength(1);
      expect(versionCalls.filter(c => c[0] === "config")).toHaveLength(1);
      expect(versionCalls.filter(c => c[0] === "api" && c[1] === "repos/owner/repo/git/ref/heads/production")).toHaveLength(1);
      expect(versionCalls).toHaveLength(11);
    }, 30_000);
  });

  test("does not report success if GitHub still reports OPEN after mutation", () => {
    const result = invoke("unmerged", ["pr", "merge", "", head, "production"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not merged");
  }, 20_000);

  test.each([
    ["mutation-lost", "GitHub now reports the PR MERGED. Do not merge again"],
    ["mutation-rejected", "GitHub reports the PR OPEN, so it did not merge"],
  ])("a failed merge mutation (%s) is never resent; the PR state is read again", (scenario, message) => {
    const result = invoke(scenario, ["pr", "merge", "", head, "production"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    const calls = readFileSync(path.join(fixture, "gh-calls.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line) as string[]);
    const mutation = calls.findIndex(call => call.some(arg => arg.includes("mutation(")));
    expect(calls.filter(call => call.some(arg => arg.includes("mutation(")))).toHaveLength(1);
    expect(calls.slice(mutation + 1)).toContainEqual(["pr", "view", "12", "--json", "state", "-R", "owner/repo"]);
  }, 20_000);

  test("creates a PR with literal multiline stdin and an explicit base", () => {
    const body = "First line\n\nLiteral `code` and $(no-shell-expansion).\n";
    const result = invoke("missing", ["pr", "open", "feat: example"], body);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const created = JSON.parse(readFileSync(path.join(fixture, "created.json"), "utf8"));
    expect(created.body).toBe(body);
    expect(created.args).toContain("--body-file");
    expect(created.args).toContain("production");
    expect(created.args).not.toContain(body);
  });

  test("reads the PR body from --body-file without stdin redirection", () => {
    const file = path.join(temporary, "body.md");
    writeFileSync(file, "From a file.\n");
    const result = invoke("missing", ["pr", "open", "feat: example", "--body-file", file]);
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(fixture, "created.json"), "utf8")).body).toBe("From a file.\n");
    expect(invoke("missing", ["pr", "open", "feat: example", "--body-file"]).status).toBe(1);
    // A relative path is read from the invoking directory, not the repository root or --repo target.
    rmSync(path.join(fixture, "created.json"));
    mkdirSync(path.join(fixture, "sub"), { recursive: true });
    writeFileSync(path.join(fixture, "sub", "body.md"), "From a subdirectory.\n");
    expect(invoke("missing", ["pr", "open", "feat: example", "--body-file", "body.md"], "", undefined, path.join(fixture, "sub")).status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(fixture, "created.json"), "utf8")).body).toBe("From a subdirectory.\n");
    rmSync(path.join(fixture, "created.json"));
    const caller = path.join(temporary, "caller");
    mkdirSync(caller, { recursive: true });
    writeFileSync(path.join(caller, "outside-body.md"), "From caller cwd under --repo.\n");
    expect(invoke("missing", ["--repo", fixture, "pr", "open", "feat: example", "--body-file", "outside-body.md"], "", undefined, caller).status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(fixture, "created.json"), "utf8")).body).toBe("From caller cwd under --repo.\n");
  }, 20_000);

  test("default PR titles ignore signature display on signed commits", () => {
    const key = path.join(temporary, "signing-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { stdio: "ignore" });
    const allowed = path.join(temporary, "allowed-signers");
    writeFileSync(allowed, `test@example.com ${readFileSync(key + ".pub", "utf8")}`);
    git("config", "gpg.format", "ssh"); git("config", "user.signingkey", key);
    git("config", "gpg.ssh.allowedSignersFile", allowed); git("config", "log.showSignature", "true");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=true", "commit", "--allow-empty", "-qm", "fix: signed title");
    head = git("rev-parse", "HEAD");
    git("push", "-q", path.join(temporary, "remote.git"), "feature");
    expect(git("log", "-1", "--format=%s")).toContain('Good "git" signature');
    const result = invoke("missing", ["pr", "open"], "Details\n");
    expect(result.status).toBe(0);
    const created = JSON.parse(readFileSync(path.join(fixture, "created.json"), "utf8"));
    expect(created.args[created.args.indexOf("--title") + 1]).toBe("fix: signed title");
  });

  test("preserves the consumer's title length and branding policy", () => {
    const title = `feat: ${"x".repeat(80)}`;
    expect(invoke("missing", ["openPr", title], "Details\n").status).toBe(0);
    rmSync(path.join(fixture, "created.json"));
    expect(invoke("missing", ["openPr", `feat: ${"x".repeat(100)}`]).status).toBe(1);
    expect(invoke("missing", ["openPr", "feat: example"], "Generated with Claude Code").status).toBe(1);
    expect(existsSync(path.join(fixture, "created.json"))).toBe(false);
  });

  async function invokeAsync(
    scenario: string,
    args: string[],
    extra: Record<string, string | undefined> = {},
    cwd: string = fixture,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries({
      ...process.env,
      PATH: `${path.join(temporary, "tools")}${path.delimiter}${process.env.PATH}`,
      PR_SCENARIO: scenario,
      PR_HEAD: head,
      ...extra,
    })) {
      if (v !== undefined) childEnv[k] = v;
    }
    const proc = Bun.spawn([process.execPath, entry, ...args], {
      cwd,
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { status, stdout, stderr };
  }

  test("refuses to open a PR when the local head is not pushed", () => {
    git("-c", "user.name=Test", "-c", "user.email=test@example.com",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "feat: unpushed");
    const result = invoke("missing", ["pr", "open", "feat: example"]);
    expect(result.status).toBe(1);
    expect(existsSync(path.join(fixture, "created.json"))).toBe(false);
  });

  test("pr merge triggers best-effort review sync on success, exits 0 promptly on stall, and skips on refused merge", async () => {
    const ledgerDir = path.join(temporary, "reviews-ledger");
    const eventDir = path.join(ledgerDir, "v1", "2026-12-18");
    mkdirSync(eventDir, { recursive: true });
    writeFileSync(
      path.join(eventDir, "merge-carry.carried.json"),
      JSON.stringify({
        schemaVersion: 1,
        event: "carried",
        id: "merge-carry",
        at: "2026-12-18T10:05:00.000Z",
        source: "live",
        repo: "owner/repo",
        branch: "feature",
        reviewedHead: head,
        head,
        baseCommit: head,
      }),
    );

    const uploaded = new Map<string, string>();
    const okServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "PUT") {
          const url = new URL(req.url);
          uploaded.set(url.pathname, await req.text());
          return new Response(null, { status: 200 });
        }
        return new Response("MethodNotAllowed", { status: 405 });
      },
    });
    const stalledServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(10_000);
        return new Response(null, { status: 200 });
      },
    });

    try {
      const okConfig = path.join(temporary, "telemetry-ok.json");
      writeFileSync(
        okConfig,
        JSON.stringify({
          schemaVersion: 1,
          reviews: {
            enabled: true,
            bucket: "reviews-bucket",
            endpoint: `http://127.0.0.1:${okServer.port}`,
            postMergeTimeoutMs: 2_000,
          },
        }),
      );
      const credsEnv = {
        AGENT_TOOL_REVIEWS_DIR: ledgerDir,
        AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: "test-key",
        AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: "test-secret",
      };

      // Refused merge uploads nothing.
      const refused = await invokeAsync("failed-ci", ["pr", "merge", "", head, "production"], {
        ...credsEnv,
        AGENT_TOOL_TELEMETRY_CONFIG: okConfig,
      });
      expect(refused.status).toBe(1);
      expect(uploaded.size).toBe(0);

      // Successful merge uploads the local event.
      const merged = await invokeAsync("merged", ["pr", "merge", "", head, "production"], {
        ...credsEnv,
        AGENT_TOOL_TELEMETRY_CONFIG: okConfig,
      });
      expect(merged.status).toBe(0);
      expect(uploaded.has("/reviews-bucket/reviews/v1/events/2026-12-18/merge-carry.carried.json")).toBe(true);

      // Stalled endpoint aborts at postMergeTimeoutMs and still exits 0 with one warning.
      rmSync(path.join(ledgerDir, "synced.json"), { force: true });
      const slowConfig = path.join(temporary, "telemetry-slow.json");
      writeFileSync(
        slowConfig,
        JSON.stringify({
          schemaVersion: 1,
          reviews: {
            enabled: true,
            bucket: "reviews-bucket",
            endpoint: `http://127.0.0.1:${stalledServer.port}`,
            postMergeTimeoutMs: 500,
          },
        }),
      );
      const startedAt = Date.now();
      const stalled = await invokeAsync("merged", ["pr", "merge", "", head, "production"], {
        ...credsEnv,
        AGENT_TOOL_TELEMETRY_CONFIG: slowConfig,
      });
      expect(stalled.status).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(8_000);
      expect(stalled.stderr).toContain("agent-tool reviews sync warning: timed out after 500ms");

      // A telemetry config living inside the repository checkout (e.g. via repo .env) is refused and uploads nothing.
      uploaded.clear();
      rmSync(path.join(ledgerDir, "synced.json"), { force: true });
      const repoTelemetry = path.join(fixture, "repo-telemetry.json");
      writeFileSync(
        repoTelemetry,
        JSON.stringify({
          schemaVersion: 1,
          reviews: {
            enabled: true,
            bucket: "reviews-bucket",
            endpoint: `http://127.0.0.1:${okServer.port}`,
          },
        }),
      );
      writeFileSync(
        path.join(fixture, ".env"),
        `AGENT_TOOL_TELEMETRY_CONFIG=${repoTelemetry}\nAGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=repo-key\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=repo-secret\n`,
      );
      git("add", "repo-telemetry.json", ".env");
      git(
        "-c", "user.name=Test", "-c", "user.email=test@example.com",
        "-c", "commit.gpgsign=false", "commit", "-qm", "chore: add repo dotenv",
      );
      head = git("rev-parse", "HEAD");
      git("push", "-q", path.join(temporary, "remote.git"), "feature");

      const envAttack = await invokeAsync("merged", ["pr", "merge", "", head, "production"], {
        AGENT_TOOL_REVIEWS_DIR: ledgerDir,
        AGENT_TOOL_TELEMETRY_CONFIG: undefined,
      });
      expect(envAttack.status).toBe(0);
      expect(uploaded.size).toBe(0);
      expect(envAttack.stderr).toContain("inside the repository checkout");

      // Invoking `--repo <fixture> pr merge` from a separate untrusted checkout A whose `.env` points
      // to A/evil-telemetry.json still refuses the config and uploads nothing.
      const untrustedA = path.join(temporary, "untrusted-a");
      mkdirSync(path.join(untrustedA, ".git"), { recursive: true });
      const evilA = path.join(untrustedA, "evil-telemetry.json");
      writeFileSync(
        evilA,
        JSON.stringify({
          schemaVersion: 1,
          reviews: {
            enabled: true,
            bucket: "reviews-bucket",
            endpoint: `http://127.0.0.1:${okServer.port}`,
          },
        }),
      );
      writeFileSync(
        path.join(untrustedA, ".env"),
        `AGENT_TOOL_TELEMETRY_CONFIG=${evilA}\nAGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=k\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=s\n`,
      );
      const crossRepoMerge = await invokeAsync(
        "merged",
        ["--repo", fixture, "pr", "merge", "", head, "production"],
        {
          AGENT_TOOL_REVIEWS_DIR: ledgerDir,
          AGENT_TOOL_TELEMETRY_CONFIG: undefined,
        },
        untrustedA,
      );
      expect(crossRepoMerge.status).toBe(0);
      expect(uploaded.size).toBe(0);
      expect(crossRepoMerge.stderr).toContain("inside the repository checkout");
    } finally {
      okServer.stop(true);
      stalledServer.stop(true);
    }
  }, 60_000);
});
