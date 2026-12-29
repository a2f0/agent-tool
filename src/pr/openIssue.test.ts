import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const entry = path.resolve(import.meta.dir, "../index.ts");
let temporary: string;
let fixture: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: fixture,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), "agent-tool-open-issue-"));
  fixture = path.join(temporary, "repo");
  const tools = path.join(temporary, "tools");
  mkdirSync(fixture);
  mkdirSync(tools);
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(fixture, "agent-tool.json"), JSON.stringify({
    schemaVersion: 1,
    pr: { rejectClaudeBranding: true },
  }));
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "chore: init");
  writeFileSync(path.join(fixture, ".git/info/exclude"), "gh-calls.jsonl\ncreated-issue.json\n");
  writeFileSync(path.join(tools, "gh"), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const scenario = process.env.ISSUE_SCENARIO ?? "ok";
const reply = value => console.log(JSON.stringify(value));
appendFileSync("gh-calls.jsonl", JSON.stringify(args) + "\\n");
if (args[0] === "repo" && args[1] === "view") {
  reply({ nameWithOwner: "owner/repo", defaultBranchRef: { name: "main" }, url: "https://github.com/owner/repo", sshUrl: "git@github.com:owner/repo.git" });
} else if (args[0] === "issue" && args[1] === "list") {
  if (scenario === "duplicate") {
    reply([{ number: 42, title: "  Fix Widget  ", url: "https://github.com/owner/repo/issues/42" }]);
  } else if (scenario === "special-duplicate") {
    reply([{ number: 43, title: '-label:bug breaks "quotes"', url: "https://github.com/owner/repo/issues/43" }]);
  } else {
    reply([{ number: 7, title: "Unrelated issue", url: "https://github.com/owner/repo/issues/7" }]);
  }
} else if (args[0] === "issue" && args[1] === "create") {
  if (scenario === "create-fails") {
    console.error("gh: HTTP 422 validation failed");
    process.exitCode = 1;
  } else {
    writeFileSync("created-issue.json", JSON.stringify({ args, body: readFileSync(0, "utf8") }));
    console.log("https://github.com/owner/repo/issues/99");
  }
} else if (args[0] === "issue" && args[1] === "view") {
  reply({
    url: "https://github.com/owner/repo/issues/99",
    number: 99,
    assignees: scenario === "unassigned" ? [] : [{ login: "octocat" }],
  });
} else {
  console.error("Unexpected gh invocation", args);
  process.exitCode = 1;
}
`);
  chmodSync(path.join(tools, "gh"), 0o755);
});

afterEach(() => rmSync(temporary, { recursive: true, force: true }));

function invoke(scenario: string, args: string[], body = "", cwd = fixture) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env: {
      ...process.env,
      PATH: `${path.join(temporary, "tools")}${path.delimiter}${process.env.PATH}`,
      AGENT_TOOL_CONFIG: undefined,
      ISSUE_SCENARIO: scenario,
    },
    input: body,
    encoding: "utf8",
    timeout: 15_000,
  });
}

describe("agent-tool issue open", () => {
  test("creates an @me-assigned issue from main with stdin body and verifies assignment", () => {
    const result = invoke("ok", ["issue", "open", "Fix widget crash"], "Observed: crash.\nExpected: no crash.\n");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      repo: "owner/repo",
      number: 99,
      url: "https://github.com/owner/repo/issues/99",
      title: "Fix widget crash",
      assignees: ["octocat"],
    });
    const created = JSON.parse(readFileSync(path.join(fixture, "created-issue.json"), "utf8"));
    expect(created.args).toEqual(["issue", "create", "-R", "owner/repo", "--title", "Fix widget crash", "--body-file", "-", "--assignee", "@me"]);
    expect(created.body).toBe("Observed: crash.\nExpected: no crash.\n");
    const calls = readFileSync(path.join(fixture, "gh-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(calls).toContainEqual(["issue", "list", "-R", "owner/repo", "--state", "open", "--search", '"Fix widget crash" in:title', "--json", "number,title,url", "--limit", "20"]);
    expect(calls).toContainEqual(["issue", "view", "https://github.com/owner/repo/issues/99", "-R", "owner/repo", "--json", "url,number,assignees"]);
  }, 20_000);

  test("reads --body-file relative to invoking cwd under --repo", () => {
    const caller = path.join(temporary, "caller");
    mkdirSync(caller);
    writeFileSync(path.join(caller, "issue.md"), "Body from caller file.\n");
    const result = invoke("ok", ["--repo", fixture, "issue", "open", "File body issue", "--body-file", "issue.md"], "", caller);
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(fixture, "created-issue.json"), "utf8")).body).toBe("Body from caller file.\n");
  }, 20_000);

  test("refuses exact case-insensitive trimmed duplicate open titles unless --allow-duplicate is passed", () => {
    const refused = invoke("duplicate", ["issue", "open", "fix widget"], "Body\n");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("#42 (https://github.com/owner/repo/issues/42)");
    expect(existsSync(path.join(fixture, "created-issue.json"))).toBe(false);

    const allowed = invoke("duplicate", ["issue", "open", "fix widget", "--allow-duplicate"], "Body\n");
    expect(allowed.status).toBe(0);
    const calls = readFileSync(path.join(fixture, "gh-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    // Second invocation skipped `gh issue list`.
    expect(calls.filter(call => call[0] === "issue" && call[1] === "list")).toHaveLength(1);
    // Titles with search qualifiers, leading dashes, or quotes are quoted safely as plain title phrases.
    const special = invoke("special-duplicate", ["issue", "open", '-label:bug breaks "quotes"'], "Body\n");
    expect(special.status).toBe(1);
    expect(special.stderr).toContain("#43 (https://github.com/owner/repo/issues/43)");
    const specialCalls = readFileSync(path.join(fixture, "gh-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(specialCalls).toContainEqual(["issue", "list", "-R", "owner/repo", "--state", "open", "--search", '"-label:bug breaks quotes" in:title', "--json", "number,title,url", "--limit", "20"]);
  }, 20_000);

  test("rejects empty or multiline titles, missing or blank body, Claude branding, and unassigned issues", () => {
    expect(invoke("ok", ["issue", "open", "   "], "Details\n").status).toBe(1);
    expect(invoke("ok", ["issue", "open", "Line one\nLine two"], "Details\n").status).toBe(1);
    const emptyBody = invoke("ok", ["issue", "open", "Missing body"], "   \n");
    expect(emptyBody.status).toBe(1);
    expect(emptyBody.stderr).toContain("Issue body is required");
    expect(invoke("ok", ["issue", "open", "Clean title"], "Generated with Claude Code").status).toBe(1);
    expect(existsSync(path.join(fixture, "created-issue.json"))).toBe(false);

    const unassigned = invoke("unassigned", ["issue", "open", "Missing assignee"], "Details\n");
    expect(unassigned.status).toBe(1);
    expect(unassigned.stderr).toContain("has no assignees");

    const failed = invoke("create-fails", ["issue", "open", "Failed create"], "Details\n");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("HTTP 422");
  }, 20_000);
});
