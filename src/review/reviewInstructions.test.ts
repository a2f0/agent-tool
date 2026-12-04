import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readReviewInstructions } from "./reviewPrompt";

const repoDir = mkdtempSync(path.join(tmpdir(), "agent-tool-policy-"));

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
}

git("init", "--quiet", "--initial-branch=main");
git("config", "user.name", "Agent Tool Test");
git("config", "user.email", "agent-tool@example.com");
git("config", "commit.gpgsign", "false");

writeFileSync(path.join(repoDir, "README.md"), "empty policy\n");
git("add", "README.md");
git("commit", "--quiet", "-m", "no policy");
const emptyPolicyCommit = git("rev-parse", "HEAD");

writeFileSync(path.join(repoDir, "AGENTS.md"), "TRUSTED BASE POLICY\n");
git("add", "AGENTS.md");
git("commit", "--quiet", "-m", "base agents policy");
const agentsOnlyCommit = git("rev-parse", "HEAD");

writeFileSync(path.join(repoDir, "REVIEW.md"), "BASE REVIEW RULES\n");
git("add", "REVIEW.md");
git("commit", "--quiet", "-m", "both policies");
const bothPoliciesCommit = git("rev-parse", "HEAD");

writeFileSync(path.join(repoDir, "REVIEW.md"), "   \n\t\n");
git("add", "REVIEW.md");
git("commit", "--quiet", "-m", "blank review policy");
const blankReviewCommit = git("rev-parse", "HEAD");

writeFileSync(path.join(repoDir, "REVIEW.md"), "BASE REVIEW RULES\n");
git("rm", "--quiet", "AGENTS.md");
git("add", "REVIEW.md");
git("commit", "--quiet", "-m", "review only policy");
const reviewOnlyCommit = git("rev-parse", "HEAD");

writeFileSync(path.join(repoDir, "AGENTS.md"), "BRANCH POLICY\n");
writeFileSync(path.join(repoDir, "REVIEW.md"), "BRANCH OVERRIDE\n");
git("add", "AGENTS.md", "REVIEW.md");
git("commit", "--quiet", "-m", "branch policy");

afterAll(() => {
  rmSync(repoDir, { recursive: true, force: true });
});

describe("readReviewInstructions", () => {
  test("reads policy from the base commit, not the reviewed branch", () => {
    expect(readReviewInstructions(repoDir, agentsOnlyCommit)).toBe(
      "TRUSTED BASE POLICY\n",
    );
  });

  test("returns REVIEW.md unchanged when only REVIEW.md exists in base", () => {
    expect(readReviewInstructions(repoDir, reviewOnlyCommit)).toBe(
      "BASE REVIEW RULES\n",
    );
  });

  test("layers AGENTS.md followed by REVIEW.md when both exist in base", () => {
    expect(readReviewInstructions(repoDir, bothPoliciesCommit)).toBe(
      "### AGENTS.md\nTRUSTED BASE POLICY\n\n### REVIEW.md\nBASE REVIEW RULES\n",
    );
  });

  test("ignores a blank REVIEW.md instead of suppressing AGENTS.md", () => {
    expect(readReviewInstructions(repoDir, blankReviewCommit)).toBe(
      "TRUSTED BASE POLICY\n",
    );
  });

  test("returns empty string when neither file exists in base", () => {
    expect(readReviewInstructions(repoDir, emptyPolicyCommit)).toBe("");
  });
});
