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
  readonly changedFiles: number;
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
    maxBuffer: MAX_BUFFER_BYTES,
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
/** Keeps a leading BOM, so decoding and re-encoding a path round-trips. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** macOS Git rewrites pathspec arguments to NFC unless told not to. */
const PATHSPEC_GIT = ["-c", "core.precomposeUnicode=false"];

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

/** A changed path from `git diff --raw -z`, its bytes kept exact. */
interface RawChange {
  readonly path: Buffer;
  readonly status: string;
  readonly sides: readonly [readonly [string, string], readonly [string, string]];
}

/** Byte-exact string form of a path, for comparing paths Git reports. */
const pathKey = (path: Buffer) => path.toString("latin1");

/** The changed paths `git diff --raw` reports for these revisions and pathspecs. */
function rawChanges(rootDir: string, args: string[]): RawChange[] {
  // `-z` raw records alternate `:<modes> <oids> <status>` and the path.
  const output = execFileSync(
    "git",
    [
      ...PATHSPEC_GIT,
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      "--no-ext-diff",
      "--no-textconv",
      ...args,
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
  const changes: RawChange[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const match = RAW_RECORD.exec(fields[index]!.toString("ascii"));
    const path = fields[index + 1]!;
    if (match === null || path.length === 0) {
      throw new Error(`Malformed raw diff record: ${fields[index]}`);
    }
    const [, oldMode, newMode, oldOid, newOid, status] = match;
    changes.push({
      path,
      status: status!,
      sides: [
        [oldMode!, oldOid!],
        [newMode!, newOid!],
      ],
    });
  }
  return changes;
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

/** The path as a string that encodes back to the same bytes, or null. */
function exactUtf8(path: Buffer): string | null {
  try {
    const decoded = utf8.decode(path);
    return Buffer.from(decoded, "utf8").equals(path) ? decoded : null;
  } catch {
    return null;
  }
}

function isAssetPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && ASSET_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * Changed asset files to list instead of patch: an asset extension, a blob on
 * either side that fails Git's NUL test (read from the blob, so attributes
 * cannot decide), a path that is exact UTF-8, and no other changed path under
 * it, compared byte for byte, which excluding it would also hide.
 */
function binaryAssets(rootDir: string, changed: RawChange[]): Asset[] {
  // Every directory a changed path sits in, as `dir/`, byte for byte.
  const parents = new Set(
    changed.flatMap(({ path }) => {
      const key = pathKey(path);
      return [...key.matchAll(/\//g)].map((slash) => key.slice(0, slash.index + 1));
    }),
  );
  const candidates = changed.flatMap((change) => {
    const path = exactUtf8(change.path);
    const under = pathKey(Buffer.concat([change.path, Buffer.from("/")]));
    return path !== null && isAssetPath(path) && !parents.has(under)
      ? [{ ...change, path }]
      : [];
  });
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

/** A `--text` patch for these revisions, limited by the pathspecs when given. */
function textPatch(rootDir: string, revisions: string[], pathspecs: string[]): string {
  return git(rootDir, [
    ...PATHSPEC_GIT,
    "diff",
    "--text",
    "--no-textconv",
    "--no-ext-diff",
    ...revisions,
    "--",
    ...pathspecs,
  ]);
}

const literal = (assets: Asset[], magic: string) =>
  assets.map(({ path }) => `:(top,literal${magic})${path}`);

/**
 * The review patch: every change through `--text`, which keeps a branch's
 * attributes from hiding text, except binary asset files, which are listed;
 * then, for those, any text or submodule commit on either side, patched
 * against the empty tree, so no binary bytes reach the prompt.
 *
 * Before any pathspec shapes the patch, Git reports the exact paths it
 * selects. When they differ from what is meant, as a path Git rewrites or a
 * pathspec that reaches further would cause, nothing is listed and every
 * change is patched in full.
 */
export function reviewDiff(
  rootDir: string,
  baseCommit: string,
  headCommit: string,
): string {
  const range = `${baseCommit}...${headCommit}`;
  const changed = rawChanges(rootDir, [range]);
  const listed = binaryAssets(rootDir, changed);
  const readable = (value: Side | null) =>
    value !== null && !(value.kind === "blob" && value.binary);
  const removed = listed.filter(({ before }) => readable(before));
  const added = listed.filter(({ after }) => readable(after));
  const emptyTree =
    removed.length + added.length === 0
      ? ""
      : gitOutput(rootDir, ["hash-object", "-t", "tree", "--stdin"], "").trim();
  const mergeBase =
    removed.length === 0 ? "" : git(rootDir, ["merge-base", baseCommit, headCommit]);
  const keysOf = (assets: Asset[]) =>
    assets.map(({ path }) => pathKey(Buffer.from(path, "utf8")));
  const listedKeys = new Set(keysOf(listed));
  const selects = (revisions: string[], pathspecs: string[], expected: string[]) => {
    const selected = rawChanges(rootDir, [...revisions, "--", ...pathspecs])
      .map(({ path }) => pathKey(path))
      .sort();
    return selected.join("\0") === [...expected].sort().join("\0");
  };
  const exact =
    listed.length === 0 ||
    (selects(
      [range],
      literal(listed, ",exclude"),
      changed.map(({ path }) => pathKey(path)).filter((key) => !listedKeys.has(key)),
    ) &&
      (removed.length === 0 ||
        selects([mergeBase, emptyTree], literal(removed, ""), keysOf(removed))) &&
      (added.length === 0 ||
        selects([emptyTree, headCommit], literal(added, ""), keysOf(added))));
  if (!exact) {
    return textPatch(rootDir, [range], []);
  }
  return [
    // One argument per asset: past roughly ten thousand, the OS argument
    // limit (E2BIG) fails the review rather than patching their bytes.
    textPatch(rootDir, [range], literal(listed, ",exclude")),
    assetSummary(listed),
    removed.length === 0
      ? ""
      : textPatch(rootDir, [mergeBase, emptyTree], literal(removed, "")),
    added.length === 0 ? "" : textPatch(rootDir, [emptyTree, headCommit], literal(added, "")),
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
      changedFiles: changedPaths.length,
      reviewInstructions,
      snapshotRoot,
      generatedFiles: changedGeneratedFiles(snapshotRoot, changedPaths),
    }),
  );
}
