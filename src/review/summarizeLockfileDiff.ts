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

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const MAX_DISPLAY_TOKEN_LENGTH = 160;

const PACKAGE_LOCK_META_KEYS = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bundleDependencies",
  "bundledDependencies",
  "bin",
  "engines",
  "funding",
  "packages",
  "workspaces",
  "overrides",
  "scripts",
  "exports",
  "imports",
  "cpu",
  "os",
  "libc",
  "dist",
  "integrity",
  "requires",
  "bugs",
  "repository",
  "author",
  "contributors",
  "directories",
  "man",
  "publishConfig",
]);

const PNPM_META_KEYS = new Set([
  "importers",
  "packages",
  "snapshots",
  "settings",
  "overrides",
  "patchedDependencies",
  "catalog",
  "catalogs",
  "time",
  "resolution",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "engines",
  "os",
  "cpu",
  "libc",
  "specifier",
  "version",
]);

function sanitizeToken(value: string): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned.length > MAX_DISPLAY_TOKEN_LENGTH
    ? `${cleaned.slice(0, MAX_DISPLAY_TOKEN_LENGTH)}...`
    : cleaned;
}

function recordEntry(
  map: Map<string, Set<string>>,
  rawName: string,
  rawVersion: string,
): void {
  const name = sanitizeToken(rawName);
  const version = sanitizeToken(rawVersion);
  if (name.length === 0 || version.length === 0) return;
  let versions = map.get(name);
  if (!versions) {
    versions = new Set();
    map.set(name, versions);
  }
  versions.add(version);
}

function parseHeaderPath(
  line: string,
  expectedPrefix: "a/" | "b/",
): string | null | "invalid" {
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
  if (
    oldPath === undefined ||
    newPath === undefined ||
    oldPath === "invalid" ||
    newPath === "invalid"
  ) {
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

function parseBunLockHunks(
  hunkLines: readonly string[],
  removed: Map<string, Set<string>>,
  added: Map<string, Set<string>>,
): void {
  const entryPattern = /^\s*"([^"]+)":\s*\[\s*"([^"]+)"/;
  for (const line of hunkLines) {
    const prefix = line[0];
    if (prefix !== "-" && prefix !== "+") continue;
    const match = entryPattern.exec(line.slice(1));
    if (!match) continue;
    const key = match[1]!;
    const spec = match[2]!;
    const lastAt = spec.lastIndexOf("@");
    const target = prefix === "-" ? removed : added;
    if (lastAt > 0) {
      const resolvedName = spec.slice(0, lastAt);
      const version = spec.slice(lastAt + 1);
      const displayVersion =
        key === resolvedName || key.endsWith(`/${resolvedName}`)
          ? version
          : spec;
      recordEntry(target, key, displayVersion);
    } else {
      recordEntry(target, key, spec);
    }
  }
}

function parsePackageLockHunks(
  hunkLines: readonly string[],
  removed: Map<string, Set<string>>,
  added: Map<string, Set<string>>,
): void {
  const opener = /^\s*"([^"]*)":\s*\{$/;
  const versionPattern = /^\s*"version":\s*"([^"]+)"/;
  let oldPkg: string | null = null;
  let newPkg: string | null = null;
  for (const line of hunkLines) {
    if (HUNK_HEADER.test(line)) {
      oldPkg = null;
      newPkg = null;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const openMatch = opener.exec(body);
    if (openMatch) {
      const key = openMatch[1]!;
      if (key.length === 0 || PACKAGE_LOCK_META_KEYS.has(key)) {
        // Entering root "" or a metadata block (e.g. "dependencies", "bin") clears active package
        // so a nested key literally named "version" is never misread as the enclosing package's version.
        if (prefix !== "+") oldPkg = null;
        if (prefix !== "-") newPkg = null;
      } else {
        const normalized = key.replace(/^node_modules\//, "");
        if (prefix !== "+") oldPkg = normalized;
        if (prefix !== "-") newPkg = normalized;
      }
      continue;
    }
    const verMatch = versionPattern.exec(body);
    if (!verMatch) continue;
    if (prefix === "-" && oldPkg !== null) {
      recordEntry(removed, oldPkg, verMatch[1]!);
    } else if (prefix === "+" && newPkg !== null) {
      recordEntry(added, newPkg, verMatch[1]!);
    }
  }
}

function parsePnpmLockHunks(
  hunkLines: readonly string[],
  removed: Map<string, Set<string>>,
  added: Map<string, Set<string>>,
): void {
  const pkgPattern =
    /^  ['"]?\/?((?:@[^/\s'":]+\/)?[^@/\s'":]+)[@/]([^(\s'":]+)(?:\(.*\))?['"]?:\s*$/;
  for (const line of hunkLines) {
    const prefix = line[0];
    if (prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const match = pkgPattern.exec(body);
    if (!match) continue;
    const name = match[1]!;
    const version = match[2]!;
    if (PNPM_META_KEYS.has(name) || version.startsWith("{")) continue;
    recordEntry(prefix === "-" ? removed : added, name, version);
  }
}

function extractYarnSelectorName(headerBody: string): string | null {
  const trimmed = headerBody.slice(0, -1).trim();
  if (trimmed === "__metadata" || trimmed.length === 0) return null;
  // Take the first descriptor when a block covers multiple ranges (comma-separated).
  const first = trimmed.split(",", 1)[0]!.trim().replace(/^['"]|['"]$/g, "");
  const atIndex = first.indexOf("@", 1);
  if (atIndex <= 0) return null;
  const name = first.slice(0, atIndex).trim();
  return name.length > 0 ? name : null;
}

function parseYarnLockHunks(
  hunkLines: readonly string[],
  removed: Map<string, Set<string>>,
  added: Map<string, Set<string>>,
): void {
  const versionPattern = /^  version:?\s+"?([^"\s]+)"?\s*$/;
  let oldPkg: string | null = null;
  let newPkg: string | null = null;
  for (const line of hunkLines) {
    if (HUNK_HEADER.test(line)) {
      oldPkg = null;
      newPkg = null;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    if (
      body.length > 0 &&
      !body.startsWith(" ") &&
      !body.startsWith("\t") &&
      !body.startsWith("#") &&
      body.endsWith(":")
    ) {
      const name = extractYarnSelectorName(body);
      if (prefix !== "+") oldPkg = name;
      if (prefix !== "-") newPkg = name;
      continue;
    }
    const verMatch = versionPattern.exec(body);
    if (!verMatch) continue;
    if (prefix === "-" && oldPkg !== null) {
      recordEntry(removed, oldPkg, verMatch[1]!);
    } else if (prefix === "+" && newPkg !== null) {
      recordEntry(added, newPkg, verMatch[1]!);
    }
  }
}

function parseCargoLockHunks(
  hunkLines: readonly string[],
  removed: Map<string, Set<string>>,
  added: Map<string, Set<string>>,
): void {
  const namePattern = /^name\s*=\s*"([^"]+)"/;
  const versionPattern = /^version\s*=\s*"([^"]+)"/;
  let oldPkg: string | null = null;
  let newPkg: string | null = null;
  for (const line of hunkLines) {
    if (HUNK_HEADER.test(line)) {
      oldPkg = null;
      newPkg = null;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "").trim();
    if (body === "[[package]]") {
      if (prefix !== "+") oldPkg = null;
      if (prefix !== "-") newPkg = null;
      continue;
    }
    const nameMatch = namePattern.exec(body);
    if (nameMatch) {
      if (prefix !== "+") oldPkg = nameMatch[1]!;
      if (prefix !== "-") newPkg = nameMatch[1]!;
      continue;
    }
    const verMatch = versionPattern.exec(body);
    if (!verMatch) continue;
    if (prefix === "-" && oldPkg !== null) {
      recordEntry(removed, oldPkg, verMatch[1]!);
    } else if (prefix === "+" && newPkg !== null) {
      recordEntry(added, newPkg, verMatch[1]!);
    }
  }
}

function parseLockfileChanges(
  kind: LockfileKind,
  hunkLines: readonly string[],
): {
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
} {
  const removedMap = new Map<string, Set<string>>();
  const addedMap = new Map<string, Set<string>>();
  switch (kind) {
    case "bun.lock":
      parseBunLockHunks(hunkLines, removedMap, addedMap);
      break;
    case "package-lock.json":
      parsePackageLockHunks(hunkLines, removedMap, addedMap);
      break;
    case "pnpm-lock.yaml":
      parsePnpmLockHunks(hunkLines, removedMap, addedMap);
      break;
    case "yarn.lock":
      parseYarnLockHunks(hunkLines, removedMap, addedMap);
      break;
    case "Cargo.lock":
      parseCargoLockHunks(hunkLines, removedMap, addedMap);
      break;
  }

  const names = [...new Set([...removedMap.keys(), ...addedMap.keys()])].sort();
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  for (const name of names) {
    const remSet = removedMap.get(name);
    const addSet = addedMap.get(name);
    const remOnly = remSet
      ? [...remSet].filter((ver) => !addSet?.has(ver)).sort()
      : [];
    const addOnly = addSet
      ? [...addSet].filter((ver) => !remSet?.has(ver)).sort()
      : [];
    if (addOnly.length > 0 && remOnly.length > 0) {
      updated.push(`~ ${name}: ${remOnly.join(", ")} -> ${addOnly.join(", ")}`);
    } else if (addOnly.length > 0) {
      added.push(`+ ${name}@${addOnly.join(", ")}`);
    } else if (remOnly.length > 0) {
      removed.push(`- ${name}@${remOnly.join(", ")}`);
    }
  }
  return { added, updated, removed };
}

function isUnifiedDiffLine(line: string): boolean {
  if (line.length === 0) return false;
  const first = line[0];
  return (
    first === " " ||
    first === "+" ||
    first === "-" ||
    first === "\\" ||
    HUNK_HEADER.test(line)
  );
}

function summarizeSection(
  sectionText: string,
  maxSectionBytes: number,
  maxListedChanges: number,
): string | null {
  const hasTrailingNewline = sectionText.endsWith("\n");
  const rawBody = hasTrailingNewline ? sectionText.slice(0, -1) : sectionText;
  const lines = rawBody.split("\n");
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
  const lockfilePortion = [...headerLines, ...hunkLines].join("\n");
  const lockfileBytes = Buffer.byteLength(lockfilePortion, "utf8");
  if (lockfileBytes <= maxSectionBytes) return null;

  const { added, updated, removed } = parseLockfileChanges(
    detected.kind,
    hunkLines,
  );
  // List newly added packages first so truncation never hides new dependencies.
  const allChanges = [...added, ...updated, ...removed];
  const summaryLines = [
    ...headerLines,
    `# Lockfile diff summarized (${lockfileBytes} bytes, ${hunkLines.length} hunk lines omitted; full lockfile is readable in the immutable snapshot).`,
  ];
  if (allChanges.length === 0) {
    summaryLines.push(
      "# Resolved package changes: none parsed from hunk lines (metadata, integrity, or formatting changes only; inspect the lockfile in the snapshot if needed).",
    );
  } else {
    summaryLines.push(
      `# Resolved package changes (${allChanges.length} total: ${added.length} added, ${removed.length} removed, ${updated.length} updated):`,
    );
    const listed = allChanges.slice(0, maxListedChanges);
    for (const entry of listed) {
      summaryLines.push(`#   ${entry}`);
    }
    const omitted = allChanges.length - listed.length;
    if (omitted > 0) {
      summaryLines.push(
        `#   ... (${omitted} more package change${omitted === 1 ? "" : "s"} omitted)`,
      );
    }
  }
  if (trailingLines.length > 0) {
    summaryLines.push(...trailingLines);
  }
  return `${summaryLines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
}

/**
 * Split a raw `git diff` into `diff --git` file sections and replace ONLY
 * oversized known-lockfile hunks with a compact deterministic summary of
 * added, removed, and updated resolved packages. Preserves `diff` byte-for-byte
 * whenever no known lockfile section exceeds `maxSectionBytes`.
 */
export function summarizeLockfileDiff(
  diff: string,
  options: SummarizeLockfileDiffOptions = {},
): string {
  const maxSectionBytes =
    options.maxSectionBytes ?? DEFAULT_LOCKFILE_DIFF_THRESHOLD_BYTES;
  const maxListedChanges =
    options.maxListedChanges ?? DEFAULT_MAX_LOCKFILE_CHANGES;
  if (Buffer.byteLength(diff, "utf8") <= maxSectionBytes) {
    return diff;
  }

  const starts: number[] = [];
  let cursor = 0;
  while (cursor < diff.length) {
    if (diff.startsWith("diff --git ", cursor)) {
      starts.push(cursor);
    }
    const nextNewline = diff.indexOf("\n", cursor);
    if (nextNewline === -1) break;
    cursor = nextNewline + 1;
  }
  if (starts.length === 0) return diff;

  const chunks: string[] = [];
  if (starts[0]! > 0) {
    chunks.push(diff.slice(0, starts[0]!));
  }
  let changed = false;
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! : diff.length;
    const section = diff.slice(start, end);
    const summarized = summarizeSection(
      section,
      maxSectionBytes,
      maxListedChanges,
    );
    if (summarized !== null) {
      chunks.push(summarized);
      changed = true;
    } else {
      chunks.push(section);
    }
  }
  return changed ? chunks.join("") : diff;
}
