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
/**
 * Media, font, document, and archive types. Only binary content under one of
 * these extensions leaves the patch: source files never do, so a NUL byte
 * cannot hide code from the reviewer.
 */
const ASSET_EXTENSIONS = new Set([
  "avif", "bmp", "gif", "heic", "icns", "ico", "jpeg", "jpg", "png", "psd",
  "tif", "tiff", "webp", "eot", "otf", "ttf", "woff", "woff2", "pdf", "aac",
  "flac", "m4a", "mp3", "ogg", "opus", "wav", "m4v", "mov", "mp4", "webm",
  "7z", "bz2", "gz", "tgz", "xz", "zip", "zst",
]);
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** One side of a changed path, absent when null. */
type Side =
  | { readonly kind: "submodule"; readonly oid: string }
  | {
      readonly kind: "blob";
      readonly oid: string;
      readonly size: number;
      readonly binary: boolean;
    };

interface Asset {
  readonly path: string;
  readonly status: string;
  readonly before: Side | null;
  readonly after: Side | null;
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

function isAssetPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && ASSET_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * Changed asset files to list instead of patch: an asset extension, a blob on
 * either side that fails Git's NUL test (read from the blob, so attributes
 * cannot decide), a UTF-8 path its literal pathspec names exactly, and no
 * other changed path under it, which excluding it would also hide.
 */
function binaryAssets(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): Asset[] {
  // `-z` raw records alternate `:<modes> <oids> <status>` and the path.
  const output = execFileSync(
    "git",
    [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      "--no-ext-diff",
      "--no-textconv",
      `${baseCommit}...${headCommit}`,
    ],
    { cwd: rootDir, env: gitEnv, maxBuffer: MAX_BUFFER_BYTES, stdio: ["ignore", "pipe", "pipe"] },
  );
  const fields: Buffer[] = [];
  for (let start = 0; start < output.length; ) {
    const end = output.indexOf(0, start);
    if (end < 0) {
      throw new Error("Malformed raw diff from git.");
    }
    fields.push(output.subarray(start, end));
    start = end + 1;
  }
  if (fields.length % 2 !== 0) {
    throw new Error("Malformed raw diff from git.");
  }
  const entries = [];
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const match = RAW_RECORD.exec(fields[index]!.toString("ascii"));
    if (match === null || fields[index + 1]!.length === 0) {
      throw new Error(`Malformed raw diff record: ${fields[index]}`);
    }
    let path: string | null;
    try {
      path = utf8.decode(fields[index + 1]!);
    } catch {
      path = null;
    }
    paths.push(path ?? fields[index + 1]!.toString("latin1"));
    if (path === null || !isAssetPath(path)) {
      continue;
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
  const candidates = entries.filter(
    ({ path }) => !paths.some((other) => other.startsWith(`${path}/`)),
  );
  const blobs = readBlobs(rootDir, [
    ...new Set(
      candidates.flatMap(({ sides }) =>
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
  return candidates.flatMap(({ path, status, sides }) => {
    const before = side(sides[0]);
    const after = side(sides[1]);
    return binary(before) || binary(after)
      ? [{ path, status, before, after }]
      : [];
  });
}

/** One line per listed asset, with quoted paths, so the reviewer still sees every change. */
function assetSummary(assets: Asset[]): string {
  if (assets.length === 0) {
    return "";
  }
  const describe = (value: Side | null) =>
    value === null
      ? "absent"
      : value.kind === "submodule"
        ? `submodule commit ${value.oid}`
        : `${value.binary ? "binary" : "text"} ${value.size} bytes (blob ${value.oid})`;
  return [
    `# Binary files: ${assets.length} changed media, font, document, or archive file(s) with binary content (a NUL byte in a blob's first ${SNIFF_BYTES} bytes, read from the blob, not attributes), left out of the patch. Review each path, size, and purpose; the bytes are in the snapshot. Text or a submodule commit on either side follows: what binary content replaces as a deletion, and what replaces binary content as a new file.`,
    ...assets.map(
      ({ path, status, before, after }) =>
        `${status} ${JSON.stringify(path)}: ${describe(before)} -> ${describe(after)}`,
    ),
  ].join("\n");
}

/**
 * The review patch: every change through `--text`, which keeps a branch's
 * attributes from hiding text, except binary asset files, which are listed;
 * then, for those, any text or submodule commit on either side, patched
 * against the empty tree, so no binary bytes reach the prompt.
 */
export function reviewDiff(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): string {
  const assets = binaryAssets(rootDir, baseCommit, headCommit);
  const patch = (from: string, to: string, files: Asset[]) =>
    git(rootDir, [
      "diff",
      "--text",
      "--no-textconv",
      "--no-ext-diff",
      from,
      to,
      "--",
      ...files.map(({ path }) => `:(top,literal)${path}`),
    ]);
  const readable = (value: Side | null) =>
    value !== null && !(value.kind === "blob" && value.binary);
  const removed = assets.filter(({ before }) => readable(before));
  const added = assets.filter(({ after }) => readable(after));
  const emptyTree =
    removed.length + added.length === 0
      ? ""
      : gitOutput(rootDir, ["hash-object", "-t", "tree", "--stdin"], "").trim();
  return [
    git(rootDir, [
      "diff",
      "--text",
      "--no-textconv",
      "--no-ext-diff",
      `${baseCommit}...${headCommit}`,
      "--",
      // One argument per asset: past roughly ten thousand, the OS argument
      // limit (E2BIG) fails the review rather than patching their bytes.
      ...assets.map(({ path }) => `:(top,literal,exclude)${path}`),
    ]),
    assetSummary(assets),
    removed.length === 0
      ? ""
      : patch(git(rootDir, ["merge-base", baseCommit, headCommit]), emptyTree, removed),
    added.length === 0 ? "" : patch(emptyTree, headCommit, added),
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
