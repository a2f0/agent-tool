import { gitEnvironment } from "../git/environment";
import { execFileSync, spawnSync } from "node:child_process";

import { MAX_BUFFER_BYTES, type PrContext } from "../git/prContext";
import { changedGeneratedFiles, type GeneratedFiles } from "./generatedFiles";
import { readReviewInstructions } from "./reviewPrompt";
import { withReviewInterrupts } from "./reviewerProcess";
import { withReviewSnapshot } from "./reviewSnapshot";

interface PinnedReviewInput {
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly diff: string;
  readonly reviewInstructions: string;
  readonly snapshotRoot: string;
  /** Changed files agent-tool generated, from the snapshot's manifests. */
  readonly generatedFiles: GeneratedFiles;
}

const gitEnv = gitEnvironment();

function gitOutput(rootDir: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd: rootDir,
    env: gitEnv,
    encoding: "utf8",
    ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input, stdio: ["pipe", "pipe", "pipe"] }),
    maxBuffer: 8 * 1024 * 1024,
  });
}

function git(rootDir: string, args: string[]): string {
  return gitOutput(rootDir, args).trim();
}

function resolveCommit(rootDir: string, ref: string): string {
  return git(rootDir, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

function ensureChanges(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): void {
  const range = `${baseCommit}...${headCommit}`;
  const result = spawnSync(
    "git",
    ["diff", "--quiet", "--text", "--no-textconv", "--no-ext-diff", range],
    {
      cwd: rootDir,
      env: gitEnv,
      stdio: "ignore",
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status === 0) {
    throw new Error(
      `No changes found between ${baseCommit} and ${headCommit}.`,
    );
  }
  if (result.status !== 1) {
    const detail =
      result.status === null ? "on a signal" : `code ${result.status}`;
    throw new Error(
      `Could not diff pinned review commits (git exited ${detail}).`,
    );
  }
}

/** Git's own test: content is binary when its first 8000 bytes hold a NUL. */
const SNIFF_BYTES = 8000;
const RAW_RECORD = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/;

/** One side of a changed path, absent when null. */
type Side =
  | { readonly kind: "submodule"; readonly oid: string }
  | {
      readonly kind: "blob";
      readonly oid: string;
      readonly size: number;
      readonly binary: boolean;
    };

interface Change {
  readonly path: string;
  readonly status: string;
  readonly before: Side | null;
  readonly after: Side | null;
  /** Either side is a blob that fails Git's binary test. */
  readonly binary: boolean;
}

/**
 * Read each blob once, framed and checked as the snapshot reads its tree, and
 * apply Git's binary test to its bytes.
 */
function readBlobs(
  rootDir: string,
  oids: string[],
): Map<string, { size: number; binary: boolean }> {
  const blobs = new Map<string, { size: number; binary: boolean }>();
  if (oids.length === 0) {
    return blobs;
  }
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd: rootDir,
    env: gitEnv,
    input: `${oids.join("\n")}\n`,
    maxBuffer: MAX_BUFFER_BYTES,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let offset = 0;
  for (const oid of oids) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header =
      headerEnd < 0 ? "" : output.subarray(offset, headerEnd).toString("ascii");
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (match === null || match[1] !== oid) {
      throw new Error(`Malformed blob response for ${oid}: ${header}`);
    }
    const size = Number(match[2]);
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
      throw new Error(`Truncated blob response for ${oid}.`);
    }
    const sniffed = output.subarray(
      contentStart,
      Math.min(contentEnd, contentStart + SNIFF_BYTES),
    );
    blobs.set(oid, { size, binary: sniffed.includes(0) });
    offset = contentEnd + 1;
  }
  return blobs;
}

/**
 * Every changed path, marked binary by Git's NUL test on the blobs
 * themselves: content decides, never attributes, so a branch cannot mark text
 * binary to keep it out of the review.
 */
function changes(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): Change[] {
  // `-z` raw records alternate `:<modes> <oids> <status>` and the path.
  const fields = gitOutput(rootDir, [
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--no-textconv",
    `${baseCommit}...${headCommit}`,
  ]).split("\0");
  if (fields.length % 2 !== 1 || fields.at(-1) !== "") {
    throw new Error("Malformed raw diff from git.");
  }
  const entries = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const match = RAW_RECORD.exec(fields[index]!);
    const path = fields[index + 1]!;
    if (match === null || path.length === 0) {
      throw new Error(`Malformed raw diff record: ${fields[index]}`);
    }
    const [, oldMode, newMode, oldOid, newOid, status] = match;
    entries.push({
      path,
      status: status!,
      sides: [
        [oldMode!, oldOid!],
        [newMode!, newOid!],
      ] as const,
    });
  }
  const blobs = readBlobs(rootDir, [
    ...new Set(
      entries.flatMap(({ sides }) =>
        sides
          .filter(([mode]) => mode !== "000000" && mode !== "160000")
          .map(([, oid]) => oid),
      ),
    ),
  ]);
  const side = ([mode, oid]: readonly [string, string]): Side | null =>
    mode === "000000"
      ? null
      : mode === "160000"
        ? { kind: "submodule", oid }
        : { kind: "blob", oid, ...blobs.get(oid)! };
  const binary = (value: Side | null) =>
    value?.kind === "blob" && value.binary;
  return entries.map(({ path, status, sides }) => {
    const before = side(sides[0]);
    const after = side(sides[1]);
    return { path, status, before, after, binary: binary(before) || binary(after) };
  });
}

/** One line per binary path, with quoted paths, so the reviewer still sees every change. */
function binarySummary(binaries: Change[]): string {
  if (binaries.length === 0) {
    return "";
  }
  const describe = (value: Side | null) =>
    value === null
      ? "absent"
      : value.kind === "submodule"
        ? `submodule commit ${value.oid}`
        : `${value.binary ? "binary" : "text"} ${value.size} bytes (blob ${value.oid})`;
  return [
    `# Binary files: ${binaries.length} changed path(s) with binary content (a NUL byte in a blob's first ${SNIFF_BYTES} bytes, read from the blob, not attributes), left out of the patch above. Review each path, size, and purpose; the bytes are in the snapshot. Text or a submodule commit that replaces binary content follows as a new file.`,
    ...binaries.map(
      ({ path, status, before, after }) =>
        `${status} ${JSON.stringify(path)}: ${describe(before)} -> ${describe(after)}`,
    ),
  ].join("\n");
}

/**
 * The review patch: every text change through `--text`, which keeps a
 * branch's attributes from hiding text; then the binary paths, listed; then
 * any text or submodule commit replacing binary content, as a new file, so
 * no old binary bytes reach the prompt.
 *
 * A pathspec also matches everything under its path, so excluding binary
 * `foo` hides text `foo/bar` when `foo` is a file on one side and a
 * directory on the other. That hidden text is patched again by exact path;
 * no binary can sit under it, because the side holding the text has `foo`
 * as a directory and the other has `foo` as a file.
 */
export function reviewDiff(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): string {
  const changed = changes(rootDir, baseCommit, headCommit);
  const binaries = changed.filter(({ binary }) => binary);
  const patch = (...args: string[]) =>
    git(rootDir, ["diff", "--text", "--no-textconv", "--no-ext-diff", ...args]);
  const range = `${baseCommit}...${headCommit}`;
  const hidden = changed.filter(
    ({ path, binary }) =>
      !binary && binaries.some((entry) => path.startsWith(`${entry.path}/`)),
  );
  const replaced = binaries.filter(
    ({ after }) => after !== null && !(after.kind === "blob" && after.binary),
  );
  return [
    patch(
      range,
      "--",
      ...binaries.map(({ path }) => `:(top,literal,exclude)${path}`),
    ),
    hidden.length === 0
      ? ""
      : patch(range, "--", ...hidden.map(({ path }) => `:(top,literal)${path}`)),
    binarySummary(binaries),
    replaced.length === 0
      ? ""
      : patch(
          gitOutput(rootDir, ["hash-object", "-t", "tree", "--stdin"], "").trim(),
          headCommit,
          "--",
          ...replaced.map(({ path }) => `:(top,literal)${path}`),
        ),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/**
 * Resolve refs once, then derive every review artifact from those commit IDs.
 * An interruption stops the reviewer and removes the snapshot before the
 * signal ends the process.
 */
export function withPinnedReviewInput<T>(
  rootDir: string,
  context: PrContext,
  callback: (input: PinnedReviewInput) => T | Promise<T>,
): Promise<T> {
  return withReviewInterrupts(() => pinnedReviewInput(rootDir, context, callback));
}

async function pinnedReviewInput<T>(
  rootDir: string,
  context: PrContext,
  callback: (input: PinnedReviewInput) => T | Promise<T>,
): Promise<T> {
  const baseCommit = resolveCommit(rootDir, context.baseRef);
  const headCommit = resolveCommit(rootDir, "HEAD");
  ensureChanges(rootDir, baseCommit, headCommit);

  const diff = reviewDiff(rootDir, baseCommit, headCommit);
  // NUL-separated and untrimmed, so a path is never quoted or altered; a rename counts as both paths.
  const changedPaths = gitOutput(rootDir, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    `${baseCommit}...${headCommit}`,
  ])
    .split("\0")
    .filter((file) => file.length > 0);
  const reviewInstructions = readReviewInstructions(rootDir, baseCommit);
  return withReviewSnapshot(rootDir, headCommit, (snapshotRoot) =>
    callback({
      baseCommit,
      headCommit,
      diff,
      reviewInstructions,
      snapshotRoot,
      generatedFiles: changedGeneratedFiles(snapshotRoot, changedPaths),
    }),
  );
}
