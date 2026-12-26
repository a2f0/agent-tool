import path from "node:path";

/** Diff sections for known lockfiles larger than this byte threshold are summarized. */
export const DEFAULT_LOCKFILE_DIFF_THRESHOLD_BYTES = 50_000;

/** Maximum resolved package changes listed per summarized lockfile section. */
export const DEFAULT_MAX_LOCKFILE_CHANGES = 100;

/** Known lockfile basenames eligible for oversized-hunk summarization. */
export const LOCKFILE_BASENAMES: ReadonlySet<string> = new Set([
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
]);

type LockfileKind =
  | "bun.lock"
  | "package-lock.json"
  | "pnpm-lock.yaml"
  | "yarn.lock"
  | "Cargo.lock";

export interface SummarizeLockfileDiffOptions {
  readonly maxSectionBytes?: number;
  readonly maxListedChanges?: number;
}

interface LockfileAccumulator {
  readonly removed: Map<string, Set<string>>;
  readonly added: Map<string, Set<string>>;
  readonly removedMeta: Map<string, Set<string>>;
  readonly addedMeta: Map<string, Set<string>>;
  readonly flaggedRaw: Set<string>;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const MAX_DISPLAY_TOKEN_LENGTH = 160;
const UNKNOWN_PACKAGE = "(unknown package)";

const PACKAGE_LOCK_META_KEYS = new Set([
  "dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
  "peerDependenciesMeta", "bundleDependencies", "bundledDependencies", "bin",
  "engines", "funding", "packages", "workspaces", "overrides", "scripts",
  "exports", "imports", "cpu", "os", "libc", "dist", "integrity", "requires",
  "bugs", "repository", "author", "contributors", "directories", "man", "publishConfig",
]);

const PNPM_META_KEYS = new Set([
  "importers", "packages", "snapshots", "settings", "overrides", "patchedDependencies",
  "catalog", "catalogs", "time", "resolution", "dependencies", "devDependencies",
  "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "engines",
  "os", "cpu", "libc", "specifier", "version",
]);

function sanitizeToken(value: string): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned.length > MAX_DISPLAY_TOKEN_LENGTH
    ? `${cleaned.slice(0, MAX_DISPLAY_TOKEN_LENGTH)}...`
    : cleaned;
}

function addToMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = new Set();
    map.set(key, bucket);
  }
  bucket.add(value);
}

function recordEntry(map: Map<string, Set<string>>, rawName: string, rawVersion: string): void {
  const name = sanitizeToken(rawName);
  const version = sanitizeToken(rawVersion);
  if (name.length === 0 || version.length === 0) return;
  addToMapSet(map, name, version);
}

function recordMeta(
  map: Map<string, Set<string>>,
  rawName: string | null,
  rawVersion: string | null,
  rawDetail: string,
): void {
  const name = rawName ? sanitizeToken(rawName) : UNKNOWN_PACKAGE;
  const version = rawVersion ? sanitizeToken(rawVersion) : "";
  const detail = sanitizeToken(rawDetail);
  if (detail.length === 0) return;
  addToMapSet(map, `${name}\0${version}`, detail);
}

/** Record a version line, including context lines where one package replaced another at the same version. */
function recordVersionLine(
  acc: LockfileAccumulator,
  prefix: " " | "-" | "+",
  oldPkg: string | null,
  newPkg: string | null,
  version: string,
): void {
  if (prefix === "-") {
    if (oldPkg !== null) recordEntry(acc.removed, oldPkg, version);
  } else if (prefix === "+") {
    if (newPkg !== null) recordEntry(acc.added, newPkg, version);
  } else if (oldPkg !== newPkg) {
    if (oldPkg !== null) recordEntry(acc.removed, oldPkg, version);
    if (newPkg !== null) recordEntry(acc.added, newPkg, version);
  }
}

function setsEqual(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function parseHeaderPath(line: string, expectedPrefix: "a/" | "b/"): string | null | "invalid" {
  // Git appends a trailing tab when filenames contain spaces.
  const raw = line.slice(4).replace(/\r$/, "").replace(/\t.*$/, "");
  if (raw === "/dev/null") return null;
  if (raw.startsWith('"') || raw.includes("\0")) return "invalid";
  if (!raw.startsWith(expectedPrefix)) return "invalid";
  const filePath = raw.slice(expectedPrefix.length);
  return filePath.length > 0 ? filePath : "invalid";
}

function detectLockfileHeader(
  headerLines: readonly string[],
): { readonly filePath: string; readonly kind: LockfileKind } | null {
  if (headerLines.length < 3) return null;
  const diffLine = headerLines[0]!.replace(/\r$/, "");
  let oldPath: string | null | "invalid" | undefined;
  let newPath: string | null | "invalid" | undefined;
  for (let i = 1; i < headerLines.length; i += 1) {
    const line = headerLines[i]!.replace(/\r$/, "");
    if (
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ") ||
      line.startsWith("GIT binary patch") ||
      line.startsWith("Binary files ")
    ) {
      return null;
    }
    if (line.startsWith("--- ")) {
      if (oldPath !== undefined) return null;
      oldPath = parseHeaderPath(line, "a/");
    } else if (line.startsWith("+++ ")) {
      if (newPath !== undefined) return null;
      newPath = parseHeaderPath(line, "b/");
    }
  }
  if (oldPath === undefined || newPath === undefined || oldPath === "invalid" || newPath === "invalid") {
    return null;
  }
  if (oldPath === null && newPath === null) return null;
  if (oldPath !== null && newPath !== null && oldPath !== newPath) return null;
  const filePath = newPath ?? oldPath!;
  if (diffLine !== `diff --git a/${filePath} b/${filePath}`) return null;
  const basename = path.posix.basename(filePath);
  if (!LOCKFILE_BASENAMES.has(basename)) return null;
  return { filePath, kind: basename as LockfileKind };
}

function parseBunLockHunks(hunkLines: readonly string[], acc: LockfileAccumulator): void {
  const entryPattern = /^\s*"([^"]+)":\s*\[\s*"([^"]+)"/;
  for (const line of hunkLines) {
    const prefix = line[0];
    if (prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const match = entryPattern.exec(body);
    if (!match) continue;
    const key = match[1]!;
    const spec = match[2]!;
    const rest = body.slice(match[0].length).trim();
    const lastAt = spec.lastIndexOf("@");
    const target = prefix === "-" ? acc.removed : acc.added;
    const metaTarget = prefix === "-" ? acc.removedMeta : acc.addedMeta;
    let displayVersion = spec;
    if (lastAt > 0) {
      const resolvedName = spec.slice(0, lastAt);
      const version = spec.slice(lastAt + 1);
      displayVersion = key === resolvedName || key.endsWith(`/${resolvedName}`) ? version : spec;
    }
    recordEntry(target, key, displayVersion);
    if (rest.length > 0) recordMeta(metaTarget, key, displayVersion, rest);
  }
}

interface BlockLockfileSpec {
  /** Returns `undefined` when line is not a header/boundary, `null` to clear active package, or the package name. */
  readonly matchPackageHeader: (body: string) => string | null | undefined;
  readonly matchVersion: (body: string) => string | null;
  readonly matchSourceOrIntegrity: (body: string) => string | null;
}

/** Shared parser for block-structured lockfiles (`package-lock.json`, `yarn.lock`, `Cargo.lock`). */
function parseBlockLockfileHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  spec: BlockLockfileSpec,
): void {
  let oldPkg: string | null = null;
  let newPkg: string | null = null;
  let oldVer: string | null = null;
  let newVer: string | null = null;
  for (const line of hunkLines) {
    if (HUNK_HEADER.test(line)) {
      oldPkg = null;
      newPkg = null;
      oldVer = null;
      newVer = null;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const header = spec.matchPackageHeader(body);
    if (header !== undefined) {
      if (prefix !== "+") {
        oldPkg = header;
        oldVer = null;
      }
      if (prefix !== "-") {
        newPkg = header;
        newVer = null;
      }
      continue;
    }
    const version = spec.matchVersion(body);
    if (version !== null) {
      if (prefix !== "+") oldVer = version;
      if (prefix !== "-") newVer = version;
      recordVersionLine(acc, prefix, oldPkg, newPkg, version);
      continue;
    }
    if (prefix === "-" || prefix === "+") {
      const detail = spec.matchSourceOrIntegrity(body);
      if (detail !== null) {
        if (prefix === "-") recordMeta(acc.removedMeta, oldPkg, oldVer, detail);
        else recordMeta(acc.addedMeta, newPkg, newVer, detail);
      }
    }
  }
}

const PACKAGE_LOCK_SPEC: BlockLockfileSpec = {
  matchPackageHeader(body) {
    const match = /^\s*"([^"]*)":\s*\{$/.exec(body);
    if (!match) return undefined;
    const key = match[1]!;
    return key.length === 0 || PACKAGE_LOCK_META_KEYS.has(key)
      ? null
      : key.replace(/^node_modules\//, "");
  },
  matchVersion: (body) => /^\s*"version":\s*"([^"]+)"/.exec(body)?.[1] ?? null,
  matchSourceOrIntegrity(body) {
    const match = /^\s*"(resolved|integrity)":\s*(.+?)\s*,?\s*$/.exec(body);
    return match ? `${match[1]}: ${match[2]}` : null;
  },
};

function extractYarnSelectorName(headerBody: string): string | null {
  const trimmed = headerBody.slice(0, -1).trim();
  if (trimmed === "__metadata" || trimmed.length === 0) return null;
  const first = trimmed.split(",", 1)[0]!.trim().replace(/^['"]|['"]$/g, "");
  const atIndex = first.indexOf("@", 1);
  if (atIndex <= 0) return null;
  const name = first.slice(0, atIndex).trim();
  return name.length > 0 ? name : null;
}

const YARN_LOCK_SPEC: BlockLockfileSpec = {
  matchPackageHeader(body) {
    if (body.length > 0 && !body.startsWith(" ") && !body.startsWith("\t") && !body.startsWith("#") && body.endsWith(":")) {
      return extractYarnSelectorName(body);
    }
    return undefined;
  },
  matchVersion: (body) => /^  version:?\s+"?([^"\s]+)"?\s*$/.exec(body)?.[1] ?? null,
  matchSourceOrIntegrity: (body) =>
    /^  (?:resolved|resolution|integrity|checksum)(?::|\s)/.test(body) ? body.trim() : null,
};

const CARGO_LOCK_SPEC: BlockLockfileSpec = {
  matchPackageHeader(body) {
    const trimmed = body.trim();
    if (trimmed === "[[package]]") return null;
    const match = /^name\s*=\s*"([^"]+)"/.exec(trimmed);
    return match ? match[1]! : undefined;
  },
  matchVersion: (body) => /^version\s*=\s*"([^"]+)"/.exec(body.trim())?.[1] ?? null,
  matchSourceOrIntegrity: (body) => {
    const trimmed = body.trim();
    return /^(?:source|checksum)\s*=/.test(trimmed) ? trimmed : null;
  },
};

function stripTrailingPeerSuffix(spec: string): string {
  // Strip trailing pnpm peer-dependency qualifiers like `(react@19.0.0)(@types/react@19.0.0)`.
  let end = spec.length;
  while (end > 0 && spec[end - 1] === ")") {
    let depth = 0;
    let open = -1;
    for (let i = end - 1; i >= 0; i -= 1) {
      const ch = spec[i]!;
      if (ch === ")") depth += 1;
      else if (ch === "(") {
        depth -= 1;
        if (depth === 0) {
          open = i;
          break;
        }
      }
    }
    if (open <= 0) break;
    end = open;
  }
  return spec.slice(0, end);
}

type PnpmKeyParseResult =
  | { readonly kind: "ignore" }
  | { readonly kind: "package"; readonly name: string; readonly version: string }
  | { readonly kind: "unparsed"; readonly rawKey: string };

function parsePnpmHeaderKey(body: string): PnpmKeyParseResult {
  if (!/^  \S/.test(body) || !body.trimEnd().endsWith(":")) return { kind: "ignore" };
  const trimmed = body.trim().slice(0, -1).trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return { kind: "ignore" };
  const unquoted =
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))) &&
    trimmed.length >= 2
      ? trimmed.slice(1, -1)
      : trimmed;
  if (PNPM_META_KEYS.has(unquoted)) return { kind: "ignore" };

  const hadLeadingSlash = unquoted.startsWith("/");
  const key = hadLeadingSlash ? unquoted.slice(1) : unquoted;
  if (key.length === 0) return { kind: "ignore" };

  const isScoped = key.startsWith("@");
  const scopeSlash = isScoped ? key.indexOf("/") : -1;
  if (isScoped && scopeSlash <= 1) return { kind: "unparsed", rawKey: unquoted };
  const searchFrom = isScoped ? scopeSlash + 1 : 1;
  const atIndex = key.indexOf("@", searchFrom);
  let name = "";
  let rawSpec = "";
  if (atIndex > searchFrom) {
    name = key.slice(0, atIndex);
    rawSpec = key.slice(atIndex + 1);
    if (!isScoped && !hadLeadingSlash && name.includes("/")) return { kind: "ignore" };
  } else if (hadLeadingSlash) {
    const slashIndex = key.indexOf("/", searchFrom);
    if (slashIndex > searchFrom) {
      name = key.slice(0, slashIndex);
      rawSpec = key.slice(slashIndex + 1);
    } else {
      return { kind: "unparsed", rawKey: unquoted };
    }
  } else if (key.includes("@")) {
    return { kind: "unparsed", rawKey: unquoted };
  } else {
    return { kind: "ignore" };
  }

  if (PNPM_META_KEYS.has(name)) return { kind: "ignore" };
  const version = stripTrailingPeerSuffix(rawSpec).trim();
  if (name.length === 0 || version.length === 0 || version.startsWith("{")) {
    return { kind: "unparsed", rawKey: unquoted };
  }
  return { kind: "package", name, version };
}

function parsePnpmLockHunks(hunkLines: readonly string[], acc: LockfileAccumulator): void {
  const metaPattern = /^\s{4,}(?:resolution|integrity|tarball|commit|repo|directory)\s*:/;
  let oldPkg: { readonly name: string; readonly version: string } | null = null;
  let newPkg: { readonly name: string; readonly version: string } | null = null;
  for (const line of hunkLines) {
    if (HUNK_HEADER.test(line)) {
      oldPkg = null;
      newPkg = null;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    if (/^\S.*:\s*$/.test(body) && !body.startsWith("#")) {
      if (prefix !== "+") oldPkg = null;
      if (prefix !== "-") newPkg = null;
      continue;
    }
    const header = parsePnpmHeaderKey(body);
    if (header.kind === "package") {
      const ref = { name: header.name, version: header.version };
      if (prefix !== "+") oldPkg = ref;
      if (prefix !== "-") newPkg = ref;
      if (prefix === "-") recordEntry(acc.removed, ref.name, ref.version);
      else if (prefix === "+") recordEntry(acc.added, ref.name, ref.version);
      continue;
    }
    if (header.kind === "unparsed" && (prefix === "-" || prefix === "+")) {
      acc.flaggedRaw.add(`! unparsed pnpm package key (${prefix}): ${sanitizeToken(header.rawKey)}`);
      if (prefix === "-") oldPkg = null;
      else newPkg = null;
      continue;
    }
    if ((prefix === "-" || prefix === "+") && metaPattern.test(body)) {
      const active = prefix === "-" ? oldPkg : newPkg;
      recordMeta(prefix === "-" ? acc.removedMeta : acc.addedMeta, active?.name ?? null, active?.version ?? null, body.trim());
    }
  }
}

function collectFlaggedChanges(
  acc: LockfileAccumulator,
  changedVersionsByName: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const flagged: string[] = [];
  const metaKeys = [...new Set([...acc.removedMeta.keys(), ...acc.addedMeta.keys()])].sort();
  for (const metaKey of metaKeys) {
    if (setsEqual(acc.removedMeta.get(metaKey), acc.addedMeta.get(metaKey))) continue;
    const sep = metaKey.indexOf("\0");
    const name = metaKey.slice(0, sep);
    const version = metaKey.slice(sep + 1);
    const changedVers = changedVersionsByName.get(name);
    if (version.length > 0 && changedVers?.has(version)) continue;
    if (version.length === 0 && changedVers !== undefined) continue;
    flagged.push(`! ${name}${version.length > 0 ? `@${version}` : ""}: source/integrity changed`);
  }
  for (const rawFlag of [...acc.flaggedRaw].sort()) flagged.push(rawFlag);
  return flagged;
}

function parseLockfileChanges(kind: LockfileKind, hunkLines: readonly string[]) {
  const acc: LockfileAccumulator = {
    removed: new Map(),
    added: new Map(),
    removedMeta: new Map(),
    addedMeta: new Map(),
    flaggedRaw: new Set(),
  };
  if (kind === "bun.lock") parseBunLockHunks(hunkLines, acc);
  else if (kind === "package-lock.json") parseBlockLockfileHunks(hunkLines, acc, PACKAGE_LOCK_SPEC);
  else if (kind === "pnpm-lock.yaml") parsePnpmLockHunks(hunkLines, acc);
  else if (kind === "yarn.lock") parseBlockLockfileHunks(hunkLines, acc, YARN_LOCK_SPEC);
  else parseBlockLockfileHunks(hunkLines, acc, CARGO_LOCK_SPEC);

  const names = [...new Set([...acc.removed.keys(), ...acc.added.keys()])].sort();
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const changedVersionsByName = new Map<string, Set<string>>();
  for (const name of names) {
    const remSet = acc.removed.get(name);
    const addSet = acc.added.get(name);
    const remOnly = remSet ? [...remSet].filter((ver) => !addSet?.has(ver)).sort() : [];
    const addOnly = addSet ? [...addSet].filter((ver) => !remSet?.has(ver)).sort() : [];
    if (remOnly.length > 0 || addOnly.length > 0) {
      changedVersionsByName.set(name, new Set([...remOnly, ...addOnly]));
    }
    if (addOnly.length > 0 && remOnly.length > 0) updated.push(`~ ${name}: ${remOnly.join(", ")} -> ${addOnly.join(", ")}`);
    else if (addOnly.length > 0) added.push(`+ ${name}@${addOnly.join(", ")}`);
    else if (remOnly.length > 0) removed.push(`- ${name}@${remOnly.join(", ")}`);
  }
  return { flagged: collectFlaggedChanges(acc, changedVersionsByName), added, updated, removed };
}

function isUnifiedDiffLine(line: string): boolean {
  if (line.length === 0) return false;
  const first = line[0];
  return first === " " || first === "+" || first === "-" || first === "\\" || HUNK_HEADER.test(line);
}

function summarizeSection(sectionText: string, maxSectionBytes: number, maxListedChanges: number): string | null {
  const hasTrailingNewline = sectionText.endsWith("\n");
  const lines = (hasTrailingNewline ? sectionText.slice(0, -1) : sectionText).split("\n");
  const firstHunkIndex = lines.findIndex((line) => HUNK_HEADER.test(line));
  if (firstHunkIndex <= 0) return null;

  const headerLines = lines.slice(0, firstHunkIndex);
  const detected = detectLockfileHeader(headerLines);
  if (!detected) return null;

  // Separate any trailing non-diff text (such as a concatenated binary-asset footer).
  let hunkEndIndex = lines.length;
  for (let i = firstHunkIndex; i < lines.length; i += 1) {
    if (!isUnifiedDiffLine(lines[i]!)) {
      hunkEndIndex = i;
      break;
    }
  }
  const hunkLines = lines.slice(firstHunkIndex, hunkEndIndex);
  const trailingLines = lines.slice(hunkEndIndex);
  const lockfileBytes = Buffer.byteLength([...headerLines, ...hunkLines].join("\n"), "utf8");
  if (lockfileBytes <= maxSectionBytes) return null;

  const { flagged, added, updated, removed } = parseLockfileChanges(detected.kind, hunkLines);
  // Prioritize same-version source/integrity changes and newly added packages so truncation never hides them.
  const allChanges = [...flagged, ...added, ...updated, ...removed];
  const summaryLines = [
    ...headerLines,
    `# Lockfile diff summarized (${lockfileBytes} bytes, ${hunkLines.length} hunk lines omitted; full lockfile is readable in the immutable snapshot).`,
  ];
  if (allChanges.length === 0) {
    summaryLines.push(
      "# Resolved package changes: none parsed from hunk lines (formatting or non-resolution metadata changes only; inspect the lockfile in the snapshot if needed).",
    );
  } else {
    const counts = [
      ...(flagged.length > 0 ? [`${flagged.length} source/integrity/flagged`] : []),
      `${added.length} added`,
      `${removed.length} removed`,
      `${updated.length} updated`,
    ].join(", ");
    summaryLines.push(`# Resolved package changes (${allChanges.length} total: ${counts}):`);
    const listed = allChanges.slice(0, maxListedChanges);
    for (const entry of listed) summaryLines.push(`#   ${entry}`);
    const omitted = allChanges.length - listed.length;
    if (omitted > 0) summaryLines.push(`#   ... (${omitted} more package change${omitted === 1 ? "" : "s"} omitted)`);
  }
  if (trailingLines.length > 0) summaryLines.push(...trailingLines);
  return `${summaryLines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
}

/**
 * Split a raw `git diff` into `diff --git` file sections and replace ONLY
 * oversized known-lockfile hunks with a compact deterministic summary of
 * same-version source/integrity changes plus added, updated, and removed
 * resolved packages. Preserves `diff` byte-for-byte whenever no known lockfile
 * section exceeds `maxSectionBytes`.
 */
export function summarizeLockfileDiff(diff: string, options: SummarizeLockfileDiffOptions = {}): string {
  const maxSectionBytes = options.maxSectionBytes ?? DEFAULT_LOCKFILE_DIFF_THRESHOLD_BYTES;
  const maxListedChanges = options.maxListedChanges ?? DEFAULT_MAX_LOCKFILE_CHANGES;
  if (Buffer.byteLength(diff, "utf8") <= maxSectionBytes) return diff;

  const starts: number[] = [];
  for (let cursor = 0; cursor < diff.length; ) {
    if (diff.startsWith("diff --git ", cursor)) starts.push(cursor);
    const nextNewline = diff.indexOf("\n", cursor);
    if (nextNewline === -1) break;
    cursor = nextNewline + 1;
  }
  if (starts.length === 0) return diff;

  const chunks: string[] = [];
  if (starts[0]! > 0) chunks.push(diff.slice(0, starts[0]!));
  let changed = false;
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! : diff.length;
    const section = diff.slice(start, end);
    const summarized = summarizeSection(section, maxSectionBytes, maxListedChanges);
    if (summarized !== null) {
      chunks.push(summarized);
      changed = true;
    } else {
      chunks.push(section);
    }
  }
  return changed ? chunks.join("") : diff;
}
