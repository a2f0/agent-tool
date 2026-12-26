import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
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

import type { PrContext } from "../git/prContext";
import { installPermissions } from "../permissions/install";
import { installSkills } from "../skills/install";
import { bundledSkillFiles } from "../skills/manifest";
import {
  buildIncrementalSinceReviewDiff,
  MAX_COMMIT_SUBJECT_CHARS,
  readCommitSubjects,
  resolveSinceReviewCommit,
  reviewDiff,
  withPinnedReviewInput,
} from "./pinnedReviewInput";
import { NO_GENERATED_FILES } from "./generatedFiles";
import { buildReviewPrompt, CLAUDE_ACCESS_NOTE } from "./reviewPrompt";

const repositories: string[] = [];

function git(rootDir: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
  }).trim();
}

function createRepository(): {
  rootDir: string;
  baseCommit: string;
  headCommit: string;
} {
  const rootDir = mkdtempSync(path.join(tmpdir(), "agent-tool-pinned-"));
  repositories.push(rootDir);
  git(rootDir, "init", "--quiet", "--initial-branch=main");
  git(rootDir, "config", "user.name", "Agent Tool Test");
  git(rootDir, "config", "user.email", "agent-tool@example.com");
  git(rootDir, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(rootDir, "AGENTS.md"), "TRUSTED POLICY\n");
  writeFileSync(path.join(rootDir, "tracked.txt"), "base\n");
  git(rootDir, "add", ".");
  git(rootDir, "commit", "--quiet", "-m", "test: base");
  const baseCommit = git(rootDir, "rev-parse", "HEAD");
  git(rootDir, "switch", "--quiet", "-c", "feature");
  writeFileSync(path.join(rootDir, "AGENTS.md"), "UNTRUSTED POLICY\n");
  writeFileSync(path.join(rootDir, "tracked.txt"), "reviewed\n");
  git(rootDir, "add", ".");
  git(rootDir, "commit", "--quiet", "-m", "test: reviewed");
  return {
    rootDir,
    baseCommit,
    headCommit: git(rootDir, "rev-parse", "HEAD"),
  };
}

/** Git reads this many bytes to decide whether content is binary. */
const SNIFF = 8000;

const featureContext: PrContext = {
  branch: "feature",
  repo: "owner/repository",
  prNumber: "",
  title: "",
  baseRef: "main",
};

/** Commit files on main, as the reviewed base, and merge them into feature. */
function commitOnMain(rootDir: string, files: Record<string, string | Buffer>): void {
  git(rootDir, "switch", "--quiet", "main");
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(path.join(rootDir, name), contents);
  }
  git(rootDir, "add", ".");
  git(rootDir, "commit", "--quiet", "-m", "test: base files");
  git(rootDir, "switch", "--quiet", "feature");
  git(rootDir, "merge", "--quiet", "--no-edit", "main");
}

/**
 * Commit raw-byte paths through a private index, without the worktree, whose
 * filesystem may refuse names that are not UTF-8.
 */
function plumbingCommit(
  rootDir: string,
  files: [Buffer, Buffer | string][],
  parent?: string,
): string {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(rootDir, ".git", "plumbing-index") };
  rmSync(env.GIT_INDEX_FILE, { force: true });
  const records = files.map(([file, contents]) => {
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: rootDir,
      input: contents,
      encoding: "utf8",
    }).trim();
    return Buffer.concat([Buffer.from(`100644 ${oid}\t`), file, Buffer.from([0])]);
  });
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd: rootDir,
    env,
    input: Buffer.concat(records),
  });
  const tree = execFileSync("git", ["write-tree"], { cwd: rootDir, env, encoding: "utf8" }).trim();
  return git(rootDir, "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "test: plumbing");
}

afterEach(() => {
  for (const repository of repositories.splice(0)) {
    rmSync(repository, { recursive: true, force: true });
  }
});

describe("withPinnedReviewInput", () => {
  test("uses one base and head commit for policy, diff, and snapshot", async () => {
    const { rootDir, baseCommit, headCommit } = createRepository();
    const context: PrContext = {
      branch: "feature",
      repo: "owner/repository",
      prNumber: "",
      title: "",
      baseRef: "main",
    };

    await withPinnedReviewInput(rootDir, context, (input) => {
      expect(input.baseCommit).toBe(baseCommit);
      expect(input.headCommit).toBe(headCommit);
      expect(input.reviewInstructions).toBe("TRUSTED POLICY\n");
      expect(input.diff).toContain("+reviewed");
      expect(
        readFileSync(path.join(input.snapshotRoot, "tracked.txt"), "utf8"),
      ).toBe("reviewed\n");

      writeFileSync(path.join(rootDir, "tracked.txt"), "later\n");
      git(rootDir, "add", ".");
      git(rootDir, "commit", "--quiet", "-m", "test: later");
      expect(input.headCommit).toBe(headCommit);
      expect(
        readFileSync(path.join(input.snapshotRoot, "tracked.txt"), "utf8"),
      ).toBe("reviewed\n");
    });
  });

  test("ignores branch-selected textconv and external diff drivers", async () => {
    const { rootDir } = createRepository();
    const textconvMarker = path.join(rootDir, "textconv-ran");
    const externalMarker = path.join(rootDir, "external-diff-ran");
    const textconvScript = path.join(rootDir, "textconv-driver.sh");
    const externalScript = path.join(rootDir, "external-diff-driver.sh");
    writeFileSync(
      textconvScript,
      `#!/bin/sh\ntouch ${JSON.stringify(textconvMarker)}\ncat "$1"\n`,
    );
    writeFileSync(
      externalScript,
      `#!/bin/sh\ntouch ${JSON.stringify(externalMarker)}\n`,
    );
    chmodSync(textconvScript, 0o755);
    chmodSync(externalScript, 0o755);
    git(rootDir, "config", "diff.hostile-textconv.textconv", textconvScript);
    git(rootDir, "config", "diff.hostile-external.command", externalScript);
    writeFileSync(
      path.join(rootDir, ".gitattributes"),
      [
        "tracked.txt diff=hostile-textconv",
        "AGENTS.md diff=hostile-external",
        "",
      ].join("\n"),
    );
    git(rootDir, "add", ".gitattributes");
    git(rootDir, "commit", "--quiet", "-m", "test: add hostile diff drivers");

    const context: PrContext = {
      branch: "feature",
      repo: "owner/repository",
      prNumber: "",
      title: "",
      baseRef: "main",
    };
    await withPinnedReviewInput(rootDir, context, (input) => {
      expect(input.diff).toContain("+reviewed");
    });

    expect(existsSync(textconvMarker)).toBe(false);
    expect(existsSync(externalMarker)).toBe(false);
  });

  test("forces branch-selected binary paths into the review patch", async () => {
    const { rootDir } = createRepository();
    writeFileSync(path.join(rootDir, ".gitattributes"), "tracked.txt -diff\n");
    git(rootDir, "add", ".gitattributes");
    git(rootDir, "commit", "--quiet", "-m", "test: hide tracked diff");

    const context: PrContext = {
      branch: "feature",
      repo: "owner/repository",
      prNumber: "",
      title: "",
      baseRef: "main",
    };
    await withPinnedReviewInput(rootDir, context, (input) => {
      expect(input.diff).toContain("+reviewed");
      expect(input.diff).not.toContain("Binary files");
    });
  });

  test("lists binary asset files by path, size, and blob instead of patching their bytes", async () => {
    const { rootDir } = createRepository();
    const pointer = "version https://git-lfs.github.com/spec/v1\n";
    commitOnMain(rootDir, {
      "photo.png": Buffer.from([0x00, 0x01]),
      "logo.png": pointer,
    });
    const image = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
      Buffer.from("BINARY-PAYLOAD-MARKER"),
    ]);
    writeFileSync(path.join(rootDir, "image.png"), image);
    writeFileSync(path.join(rootDir, "photo.png"), Buffer.from([0x00, 0x01, 0x02]));
    writeFileSync(path.join(rootDir, "logo.png"), Buffer.from([0x00, 0x03]));
    // Literal pathspecs: as a glob, `[t]racked.png` would also hide tracked.png.
    writeFileSync(path.join(rootDir, "[t]racked.png"), Buffer.from([0x00, 0x04]));
    writeFileSync(path.join(rootDir, "tracked.png"), "text named png\n");
    writeFileSync(path.join(rootDir, "line\nbreak.png"), Buffer.from([0x00, 0x05]));
    // A branch cannot force binary bytes into the prompt by calling them text.
    writeFileSync(path.join(rootDir, ".gitattributes"), "*.png text diff\n");
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: change binaries");
    const blob = (file: string) => git(rootDir, "rev-parse", `HEAD:${file}`);
    const based = (file: string) => git(rootDir, "rev-parse", `main:${file}`);

    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.diff).toContain("+reviewed");
      expect(input.diff).toContain("+*.png text diff");
      expect(input.diff).toContain("+text named png");
      expect(input.diff).not.toContain("BINARY-PAYLOAD-MARKER");
      expect(input.diff).not.toContain("\0");
      expect(input.diff).toContain("# Binary files: 5 changed");
      for (const line of [
        `A "image.png": absent -> binary ${image.length} bytes (blob ${blob("image.png")})`,
        `M "photo.png": binary 2 bytes (blob ${based("photo.png")}) -> binary 3 bytes (blob ${blob("photo.png")})`,
        `M "logo.png": text ${pointer.length} bytes (blob ${based("logo.png")}) -> binary 2 bytes (blob ${blob("logo.png")})`,
        `A "[t]racked.png": absent -> binary 2 bytes (blob ${blob("[t]racked.png")})`,
        `A "line\\nbreak.png": absent -> binary 2 bytes (blob ${blob("line\nbreak.png")})`,
      ]) {
        expect(input.diff).toContain(line);
      }
      // The text the binary replaced follows as a deletion.
      expect(input.diff).toMatch(
        /diff --git a\/logo\.png b\/logo\.png\ndeleted file mode 100644\n[^]*-version https:\/\/git-lfs/,
      );
    });
  });

  test("patches source files whatever their bytes, so a NUL byte cannot hide code", async () => {
    const { rootDir } = createRepository();
    writeFileSync(path.join(rootDir, "hidden.ts"), "// \0\nconst hidden = 1;\n");
    writeFileSync(path.join(rootDir, "late.png"), `${"a".repeat(SNIFF)}\0LATE-MARKER\n`);
    writeFileSync(path.join(rootDir, "edge.png"), `${"a".repeat(SNIFF - 1)}\0EDGE-MARKER\n`);
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: add NUL-bearing files");

    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.diff).toContain("+const hidden = 1;");
      // Git's test reads only the first 8000 bytes: a later NUL is text.
      expect(input.diff).toContain("LATE-MARKER");
      expect(input.diff).not.toContain("EDGE-MARKER");
      expect(input.diff).toMatch(/^A "edge\.png": absent -> binary 8012 bytes \(blob [0-9a-f]+\)$/m);
      expect(input.diff).toContain("# Binary files: 1 changed");
    });
  });

  test("shows text that replaces a binary asset as a new file and lists deleted assets", async () => {
    const { rootDir } = createRepository();
    commitOnMain(rootDir, {
      "removed.png": Buffer.from([0x00, 0x01]),
      "converted.png": Buffer.from([0x00, 0x02]),
    });
    git(rootDir, "rm", "--quiet", "removed.png");
    writeFileSync(path.join(rootDir, "converted.png"), "now text\n");
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: replace binaries");

    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.diff).not.toContain("\0");
      expect(input.diff).toMatch(
        /^D "removed\.png": binary 2 bytes \(blob [0-9a-f]+\) -> absent$/m,
      );
      expect(input.diff).toMatch(
        /^M "converted\.png": binary 2 bytes \(blob [0-9a-f]+\) -> text 9 bytes \(blob [0-9a-f]+\)$/m,
      );
      expect(input.diff).toMatch(
        /diff --git a\/converted\.png b\/converted\.png\nnew file mode 100644\n[^]*\+now text$/,
      );
    });
  });

  test("patches an asset path that is a file on one side and a directory on the other", async () => {
    const { rootDir } = createRepository();
    git(rootDir, "switch", "--quiet", "main");
    writeFileSync(path.join(rootDir, "foo.png"), Buffer.from([0x00, 0x01]));
    mkdirSync(path.join(rootDir, "dir.png"));
    writeFileSync(path.join(rootDir, "dir.png", "a.ts"), "removed text\n");
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: base paths");
    git(rootDir, "switch", "--quiet", "feature");
    git(rootDir, "merge", "--quiet", "--no-edit", "main");
    git(rootDir, "rm", "--quiet", "-r", "foo.png", "dir.png");
    mkdirSync(path.join(rootDir, "foo.png"));
    writeFileSync(path.join(rootDir, "foo.png", "evil.ts"), "added text\n");
    writeFileSync(path.join(rootDir, "dir.png"), Buffer.from([0x00, 0x02]));
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: swap files and directories");

    // Excluding either asset would also hide the text under it.
    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.diff).toContain("+added text");
      expect(input.diff).toContain("-removed text");
      expect(input.diff).not.toContain("# Binary files");
    });
  });

  test("compares paths byte for byte, so text under an asset with a non-UTF-8 name stays in the patch", () => {
    const { rootDir } = createRepository();
    const asset = Buffer.from("\u00e9.png");
    const child = Buffer.concat([asset, Buffer.from([0x2f, 0xff]), Buffer.from(".ts")]);
    const binary = plumbingCommit(rootDir, [[asset, Buffer.from([0x00, 0x01])]]);
    const text = plumbingCommit(rootDir, [[child, "hidden text\n"]], binary);
    const again = plumbingCommit(rootDir, [[asset, Buffer.from([0x00, 0x02])]], text);

    expect(reviewDiff(rootDir, binary, text)).toContain("+hidden text");
    expect(reviewDiff(rootDir, text, again)).toContain("-hidden text");
  });

  test("keeps pathspecs byte-exact where macOS would precompose them", () => {
    const { rootDir } = createRepository();
    git(rootDir, "config", "core.precomposeUnicode", "true");
    const decomposed = "e\u0301.png";
    const base = plumbingCommit(rootDir, [[Buffer.from("base.txt"), "base\n"]]);
    const head = plumbingCommit(
      rootDir,
      [
        [Buffer.from("base.txt"), "base\n"],
        [Buffer.from(decomposed), Buffer.from("\0BINARY-PAYLOAD-MARKER")],
        [Buffer.from("\u00e9.png"), "composed text\n"],
      ],
      base,
    );

    const diff = reviewDiff(rootDir, base, head);
    expect(diff).toContain("+composed text");
    expect(diff).not.toContain("BINARY-PAYLOAD-MARKER");
    expect(diff).toContain(`A ${JSON.stringify(decomposed)}: absent -> binary 22 bytes`);
  });

  test("lists a change with only binary content without an empty patch", async () => {
    const { rootDir } = createRepository();
    writeFileSync(path.join(rootDir, "only.png"), Buffer.from([0x00, 0x01]));
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: add only a binary");

    await withPinnedReviewInput(rootDir, { ...featureContext, baseRef: "HEAD~1" }, (input) => {
      expect(input.diff).toMatch(
        /^# Binary files: 1 changed[^\n]*\nA "only\.png": absent -> binary 2 bytes \(blob [0-9a-f]+\)$/,
      );
    });
  });

  test("shows the submodule commit that replaces a binary asset", () => {
    // The snapshot refuses a head with a submodule, so this diff is built directly.
    const { rootDir, baseCommit } = createRepository();
    commitOnMain(rootDir, { "vendor.zip": Buffer.from([0x00, 0x01]) });
    git(rootDir, "rm", "--quiet", "vendor.zip");
    git(rootDir, "update-index", "--add", "--cacheinfo", `160000,${baseCommit},vendor.zip`);
    git(rootDir, "commit", "--quiet", "-m", "test: vendor as a submodule");

    const diff = reviewDiff(rootDir, git(rootDir, "rev-parse", "main"), git(rootDir, "rev-parse", "HEAD"));
    expect(diff).toMatch(
      new RegExp(`^T "vendor\\.zip": binary 2 bytes \\(blob [0-9a-f]+\\) -> submodule commit ${baseCommit}$`, "m"),
    );
    expect(diff).toContain(`+Subproject commit ${baseCommit}`);
    expect(diff).not.toContain("\0");
  });

  test("lists a binary asset that replaces a submodule", async () => {
    const { rootDir, baseCommit } = createRepository();
    git(rootDir, "switch", "--quiet", "main");
    git(rootDir, "update-index", "--add", "--cacheinfo", `160000,${baseCommit},vendor.zip`);
    git(rootDir, "commit", "--quiet", "-m", "test: vendor as a submodule");
    git(rootDir, "switch", "--quiet", "feature");
    git(rootDir, "merge", "--quiet", "--no-edit", "main");
    git(rootDir, "rm", "--quiet", "--cached", "vendor.zip");
    rmSync(path.join(rootDir, "vendor.zip"), { recursive: true, force: true });
    writeFileSync(path.join(rootDir, "vendor.zip"), Buffer.from([0x00, 0x01]));
    git(rootDir, "add", "vendor.zip");
    git(rootDir, "commit", "--quiet", "-m", "test: vendor as a binary");

    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.diff).toMatch(
        new RegExp(`^T "vendor\\.zip": submodule commit ${baseCommit} -> binary 2 bytes \\(blob [0-9a-f]+\\)$`, "m"),
      );
      expect(input.diff).toContain(`-Subproject commit ${baseCommit}`);
      expect(input.diff).not.toContain("\0");
    });
  });

  test("names the generated files the reviewed commit changes, from its own manifests", async () => {
    const { rootDir } = createRepository();
    installSkills(rootDir, "claude", true);
    installPermissions(rootDir, "codex", true);
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "test: install agent-tool files");
    // Worktree edits never reach the review; the committed manifests decide.
    rmSync(path.join(rootDir, ".agent-tool-skills.json"));

    const context: PrContext = {
      branch: "feature",
      repo: "owner/repository",
      prNumber: "",
      title: "",
      baseRef: "main",
    };
    await withPinnedReviewInput(rootDir, context, (input) => {
      expect(input.generatedFiles.skills).toEqual(
        bundledSkillFiles()
          .flatMap(([name, files]) => files.map(([inside]) => `.claude/skills/${name}/${inside}`))
          .sort(),
      );
      expect(input.generatedFiles.permissions).toEqual([
        { path: ".codex/rules/agent-tool.rules", whole: true },
      ]);
    });
  }, 30_000);

  test("extracts bounded base..head commit subjects with exact total count when truncated", async () => {
    const { rootDir, baseCommit } = createRepository();
    for (let i = 1; i <= 4; i += 1) {
      writeFileSync(path.join(rootDir, "tracked.txt"), `commit-${i}\n`);
      git(rootDir, "add", "tracked.txt");
      git(rootDir, "commit", "--quiet", "-m", `feat: commit ${i}`);
    }
    const headCommit = git(rootDir, "rev-parse", "HEAD");

    const bounded = readCommitSubjects(rootDir, baseCommit, headCommit, 3);
    expect(bounded.total).toBe(5);
    expect(bounded.subjects).toEqual([
      "feat: commit 4",
      "feat: commit 3",
      "feat: commit 2",
    ]);

    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.totalCommits).toBe(5);
      expect(input.commitSubjects).toHaveLength(5);
      expect(input.commitSubjects[0]).toBe("feat: commit 4");
      expect(input.commitSubjects[4]).toBe("test: reviewed");
    });

    // Oversized commit subjects are bounded to MAX_COMMIT_SUBJECT_CHARS + "...".
    const hugeSubject = `feat: ${"x".repeat(MAX_COMMIT_SUBJECT_CHARS + 50)}`;
    writeFileSync(path.join(rootDir, "tracked.txt"), "huge-subject\n");
    git(rootDir, "add", "tracked.txt");
    git(rootDir, "commit", "--quiet", "-m", hugeSubject);
    const hugeHead = git(rootDir, "rev-parse", "HEAD");
    const boundedHuge = readCommitSubjects(rootDir, baseCommit, hugeHead, 1);
    expect(boundedHuge.subjects[0]).toBe(`${hugeSubject.slice(0, MAX_COMMIT_SUBJECT_CHARS)}...`);
  });

  test("validates --since-review ancestry and builds a hardened incremental diff", async () => {
    const { rootDir, headCommit: firstReviewHead } = createRepository();
    // Create a sibling commit not in feature's ancestry.
    git(rootDir, "switch", "--quiet", "-c", "sibling", "main");
    writeFileSync(path.join(rootDir, "sibling.txt"), "other\n");
    git(rootDir, "add", "sibling.txt");
    git(rootDir, "commit", "--quiet", "-m", "test: sibling");
    const siblingCommit = git(rootDir, "rev-parse", "HEAD");
    git(rootDir, "switch", "--quiet", "feature");

    // Add a follow-up repair commit plus a binary asset on feature.
    writeFileSync(path.join(rootDir, "tracked.txt"), "repaired\n");
    writeFileSync(path.join(rootDir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    git(rootDir, "add", ".");
    git(rootDir, "commit", "--quiet", "-m", "fix: repair finding");
    const newHead = git(rootDir, "rev-parse", "HEAD");

    expect(() => resolveSinceReviewCommit(rootDir, "not-a-commit", newHead)).toThrow(
      "could not resolve to a local commit",
    );
    expect(() => resolveSinceReviewCommit(rootDir, newHead, newHead)).toThrow(
      "is equal to HEAD",
    );
    expect(() => resolveSinceReviewCommit(rootDir, siblingCommit, newHead)).toThrow(
      "is not an ancestor of HEAD",
    );

    await withPinnedReviewInput(
      rootDir,
      featureContext,
      (input) => {
        expect(input.sinceReview?.baseCommit).toBe(firstReviewHead);
        expect(input.sinceReview?.scope).toBe("all");
        expect(input.sinceReview?.diff).toContain("-reviewed");
        expect(input.sinceReview?.diff).toContain("+repaired");
        expect(input.sinceReview?.diff).toContain('# Binary files: 1 changed');
        expect(input.sinceReview?.diff).not.toContain("\0");
        // Full diff still shows base -> repaired.
        expect(input.diff).toContain("-base");
        expect(input.diff).toContain("+repaired");
      },
      { sinceReview: firstReviewHead },
    );
  });

  test("scopes --since-review to PR-touched paths and flags base merges when base was merged after the previous review", async () => {
    const { rootDir, headCommit: firstReviewHead } = createRepository();
    // Advance main with an unrelated upstream file after the first review, then merge main into feature.
    git(rootDir, "switch", "--quiet", "main");
    writeFileSync(path.join(rootDir, "upstream-only.txt"), "upstream change\n");
    git(rootDir, "add", "upstream-only.txt");
    git(rootDir, "commit", "--quiet", "-m", "chore: upstream commit on main");
    git(rootDir, "switch", "--quiet", "feature");
    git(rootDir, "merge", "--quiet", "--no-edit", "main");
    // Also make a follow-up edit to the PR's own file.
    writeFileSync(path.join(rootDir, "tracked.txt"), "after-merge-repair\n");
    git(rootDir, "add", "tracked.txt");
    git(rootDir, "commit", "--quiet", "-m", "fix: post-merge repair");

    await withPinnedReviewInput(
      rootDir,
      featureContext,
      (input) => {
        expect(input.sinceReview?.baseCommit).toBe(firstReviewHead);
        expect(input.sinceReview?.scope).toBe("base-merged-scoped");
        expect(input.sinceReview?.diff).toContain("+after-merge-repair");
        // Unrelated upstream file merged from main is excluded from the incremental diff.
        expect(input.sinceReview?.diff).not.toContain("upstream-only.txt");
        expect(input.sinceReview?.diff).not.toContain("upstream change");
      },
      { sinceReview: firstReviewHead },
    );

    // Exceeding maxScopedPaths OR encountering a non-UTF-8 path falls back to unscoped base-merged mode.
    const mainHead = git(rootDir, "rev-parse", "main");
    const currentHead = git(rootDir, "rev-parse", "HEAD");
    const overLimit = buildIncrementalSinceReviewDiff(rootDir, mainHead, firstReviewHead, currentHead, 1);
    expect(overLimit.scope).toBe("base-merged-unscoped");
    expect(overLimit.diff).toContain("upstream-only.txt");
    const promptWithUnscoped = buildReviewPrompt({
      context: featureContext,
      diff: "+after-merge-repair",
      reviewInstructions: "",
      accessNote: CLAUDE_ACCESS_NOTE,
      repositoryRoot: "/snapshot",
      generatedFiles: NO_GENERATED_FILES,
      sinceReview: overLimit,
    });
    expect(promptWithUnscoped).toContain("may include merged upstream changes");

    const nonUtf8Commit = plumbingCommit(
      rootDir,
      [
        [Buffer.from("tracked.txt"), "after-merge-repair\n"],
        [Buffer.from("upstream-only.txt"), "upstream change\n"],
        [Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]), "raw\n"],
      ],
      currentHead,
    );
    const nonUtf8Fallback = buildIncrementalSinceReviewDiff(rootDir, mainHead, firstReviewHead, nonUtf8Commit);
    expect(nonUtf8Fallback.scope).toBe("base-merged-unscoped");
    expect(nonUtf8Fallback.diff).toContain("upstream-only.txt");
  });

  test("summarizes oversized lockfile hunks in reviewDiff while keeping code diffs intact and full lockfile in snapshot", async () => {
    const { rootDir } = createRepository();
    const bigLock = [
      "{",
      '  "packages": {',
      ...Array.from(
        { length: 700 },
        (_, i) =>
          `    "pkg-${String(i).padStart(4, "0")}": ["pkg-${String(i).padStart(4, "0")}@1.0.0", "", {}, "sha512-${"a".repeat(60)}"],`,
      ),
      "  }",
      "}",
      "",
    ].join("\n");
    writeFileSync(path.join(rootDir, "bun.lock"), bigLock);
    git(rootDir, "add", "bun.lock");
    git(rootDir, "commit", "--quiet", "-m", "chore: large lockfile");

    await withPinnedReviewInput(rootDir, featureContext, (input) => {
      expect(input.diff).toContain("+reviewed");
      expect(input.diff).toContain("diff --git a/bun.lock b/bun.lock");
      expect(input.diff).toContain("# Lockfile diff summarized");
      expect(input.diff).toContain("Resolved package changes (700 total: 700 added, 0 removed, 0 updated):");
      expect(input.diff).toContain("#   ... (600 more package changes omitted)");
      // Full lockfile stays readable inside the immutable snapshot.
      expect(readFileSync(path.join(input.snapshotRoot, "bun.lock"), "utf8")).toBe(bigLock);
    });
  });
});
