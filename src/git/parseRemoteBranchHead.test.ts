import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  cacheRepositoryUrls,
  clearRepositoryGitUrlCache,
  githubBranchHead,
  parseGitHubBranchRef,
  parseRemoteBranchHead,
  resolveRepositoryGitUrl,
} from "./prContext";

const SHA1 = "a".repeat(40);
const SHA256 = "b".repeat(64);
const originalPath = process.env.PATH;
const tempDirs: string[] = [];

afterEach(() => {
  process.env.PATH = originalPath;
  clearRepositoryGitUrlCache();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseRemoteBranchHead", () => {
  test("returns the OID of exactly the named branch", () => {
    expect(
      parseRemoteBranchHead(
        "aaa\trefs/heads/feature-2\nbbb\trefs/heads/feature\n",
        "feature",
      ),
    ).toBe("bbb");
  });

  test("returns null when the branch is absent", () => {
    expect(parseRemoteBranchHead("", "feature")).toBeNull();
    expect(
      parseRemoteBranchHead("aaa\trefs/heads/feature-2\n", "feature"),
    ).toBeNull();
  });
});

describe("parseGitHubBranchRef", () => {
  test("returns the commit SHA for an exact branch match", () => {
    expect(
      parseGitHubBranchRef(
        JSON.stringify({
          ref: "refs/heads/release/v1",
          object: { type: "commit", sha: SHA1 },
        }),
        "release/v1",
      ),
    ).toBe(SHA1);
    expect(
      parseGitHubBranchRef(
        JSON.stringify({
          ref: "refs/heads/main",
          object: { type: "commit", sha: SHA256 },
        }),
        "main",
      ),
    ).toBe(SHA256);
  });

  test("rejects prefix-matching ref arrays, mismatched refs, non-commits, and malformed JSON", () => {
    // GitHub returns an array when the exact ref does not exist but others share its prefix.
    expect(
      parseGitHubBranchRef(
        JSON.stringify([
          { ref: "refs/heads/release/v1", object: { type: "commit", sha: SHA1 } },
        ]),
        "release",
      ),
    ).toBeNull();
    expect(
      parseGitHubBranchRef(
        JSON.stringify({
          ref: "refs/tags/main",
          object: { type: "commit", sha: SHA1 },
        }),
        "main",
      ),
    ).toBeNull();
    expect(
      parseGitHubBranchRef(
        JSON.stringify({
          ref: "refs/heads/main",
          object: { type: "tag", sha: SHA1 },
        }),
        "main",
      ),
    ).toBeNull();
    expect(
      parseGitHubBranchRef(
        JSON.stringify({
          ref: "refs/heads/main",
          object: { type: "commit", sha: "not-an-oid" },
        }),
        "main",
      ),
    ).toBeNull();
    expect(parseGitHubBranchRef("{bad", "main")).toBeNull();
  });
});

describe("githubBranchHead", () => {
  test("encodes branch segments, returns null on HTTP 404, and propagates other errors", () => {
    const calls: string[][] = [];
    const oid = githubBranchHead("owner/repo", "release/v1.0+rc1", (command, args) => {
      calls.push([command, ...args]);
      return JSON.stringify({
        ref: "refs/heads/release/v1.0+rc1",
        object: { type: "commit", sha: SHA1 },
      });
    });
    expect(oid).toBe(SHA1);
    expect(calls).toEqual([
      ["gh", "api", "repos/owner/repo/git/ref/heads/release/v1.0%2Brc1"],
    ]);

    expect(
      githubBranchHead("owner/repo", "missing", () => {
        throw Object.assign(new Error("Command failed"), {
          stderr: "gh: Not Found (HTTP 404)",
        });
      }),
    ).toBeNull();

    expect(() =>
      githubBranchHead("owner/repo", "main", () => {
        throw Object.assign(new Error("Command failed"), {
          stderr: "gh: Forbidden (HTTP 403)",
        });
      }),
    ).toThrow("Command failed");

    expect(() => githubBranchHead("invalid-slug", "main")).toThrow(
      "Invalid repository slug",
    );
  });
});

describe("resolveRepositoryGitUrl memoization", () => {
  test("memoizes repo URL and git protocol lookups within a process and uses seeded URLs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "repo-url-cache-"));
    tempDirs.push(dir);
    const bin = path.join(dir, "bin");
    const callsFile = path.join(dir, "gh-calls.jsonl");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "repo" && args[1] === "view") {
  console.log(JSON.stringify({ url: "https://github.com/" + args[2], sshUrl: "git@github.com:" + args[2] + ".git" }));
} else if (args[0] === "config" && args[1] === "get") {
  console.log("ssh");
} else {
  process.exit(1);
}
`,
    );
    chmodSync(path.join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;

    expect(resolveRepositoryGitUrl("owner/first")).toBe("git@github.com:owner/first.git");
    expect(resolveRepositoryGitUrl("owner/first")).toBe("git@github.com:owner/first.git");
    // Seeded URLs for a second repo on the same host skip both gh repo view and gh config get.
    cacheRepositoryUrls("owner/second", "https://github.com/owner/second", "git@github.com:owner/second.git");
    expect(resolveRepositoryGitUrl("owner/second")).toBe("git@github.com:owner/second.git");

    const calls = readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toEqual([
      ["repo", "view", "owner/first", "--json", "url,sshUrl"],
      ["config", "get", "git_protocol", "--host", "github.com"],
    ]);
  });
});
