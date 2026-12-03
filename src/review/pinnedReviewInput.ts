import { gitEnvironment } from "../git/environment";
import { execFileSync, spawnSync } from "node:child_process";

import { type PrContext } from "../git/prContext";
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
const GITLINK_MODE = "160000";

interface BlobSide {
  readonly oid: string;
  readonly size: number;
  readonly binary: boolean;
}

export interface BinaryChange {
  readonly path: string;
  readonly status: string;
  readonly before: BlobSide | null;
  readonly after: BlobSide | null;
}

/** Read each blob once and apply Git's binary test to its bytes. */
function readBlobs(rootDir: string, oids: string[]): Map<string, BlobSide> {
  const blobs = new Map<string, BlobSide>();
  if (oids.length === 0) {
    return blobs;
  }
  const input = `${oids.join("\n")}\n`;
  const sizes = gitOutput(rootDir, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], input)
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => Number(line.split(" ")[1]));
  // Room for every blob plus its header and newline.
  const maxBuffer = sizes.reduce((sum, size) => sum + size + 128, 1024 * 1024);
  const result = spawnSync("git", ["cat-file", "--batch"], {
    cwd: rootDir,
    env: gitEnv,
    input,
    maxBuffer,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Could not read changed blobs: ${result.stderr.toString().trim()}`);
  }
  const output = result.stdout;
  let offset = 0;
  for (const requested of oids) {
    const newline = output.indexOf(0x0a, offset);
    const [oid, type, sizeText] = output.subarray(offset, newline).toString("utf8").split(" ");
    if (oid !== requested || type !== "blob") {
      throw new Error(`Expected blob ${requested} from git cat-file.`);
    }
    const size = Number(sizeText);
    const start = newline + 1;
    const binary = output.subarray(start, start + Math.min(size, SNIFF_BYTES)).includes(0);
    blobs.set(oid, { oid, size, binary });
    offset = start + size + 1;
  }
  return blobs;
}

/**
 * Paths whose committed content is binary: the new blob, or the old one for a
 * deletion, fails Git's NUL test. Content decides, never attributes, so a
 * branch cannot mark text binary to keep it out of the review.
 */
export function binaryChanges(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): BinaryChange[] {
  // `-z` raw records alternate `:<modes> <oids> <status>` and the path.
  const records = gitOutput(rootDir, [
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--no-textconv",
    `${baseCommit}...${headCommit}`,
  ]).split("\0");
  const entries: { path: string; status: string; sides: [string | null, string | null] }[] = [];
  for (let index = 0; index + 1 < records.length; index += 2) {
    const [oldMode, newMode, oldOid, newOid, status] = records[index]!.slice(1).split(" ");
    const side = (mode: string | undefined, oid: string | undefined) =>
      mode === undefined || oid === undefined || mode === GITLINK_MODE || /^0+$/.test(oid) ? null : oid;
    entries.push({ path: records[index + 1]!, status: status ?? "", sides: [side(oldMode, oldOid), side(newMode, newOid)] });
  }
  const blobs = readBlobs(rootDir, [...new Set(entries.flatMap(({ sides }) => sides.filter((oid) => oid !== null)))]);
  return entries.flatMap(({ path, status, sides }) => {
    const [before, after] = sides.map((oid) => (oid === null ? null : blobs.get(oid)!));
    return (after ?? before)?.binary ? [{ path, status, before: before ?? null, after: after ?? null }] : [];
  });
}

/** One line per omitted binary, with quoted paths, so the reviewer still sees every change. */
export function binarySummary(changes: BinaryChange[]): string {
  if (changes.length === 0) {
    return "";
  }
  const describe = (side: BlobSide | null) => (side ? `${side.size} bytes (blob ${side.oid})` : "absent");
  return [
    `# Binary files: ${changes.length} changed path(s) whose committed content is binary (a NUL byte in its first ${SNIFF_BYTES} bytes, read from the blob), omitted from the patch above. Review each path, size, and purpose; the bytes are in the snapshot.`,
    ...changes.map(({ path, status, before, after }) => `${status} ${JSON.stringify(path)}: ${describe(before)} -> ${describe(after)}`),
  ].join("\n");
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

  const binaries = binaryChanges(rootDir, baseCommit, headCommit);
  // `--text` keeps a branch's attributes from hiding text; only paths whose
  // committed content is binary leave the patch, and the summary names them.
  const diff = [
    git(rootDir, [
      "diff",
      "--text",
      "--no-textconv",
      "--no-ext-diff",
      `${baseCommit}...${headCommit}`,
      "--",
      ...binaries.map((change) => `:(top,literal,exclude)${change.path}`),
    ]),
    binarySummary(binaries),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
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
