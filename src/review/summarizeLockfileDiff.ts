import path from "node:path";

import {
  HUNK_HEADER,
  LOCKFILE_BASENAMES,
  type LockfileAccumulator,
  type LockfileKind,
  MAX_NOTABLE_DIRECTIVES,
  parseLockfileHunks,
  sanitizeToken,
} from "./lockfileParsers";

export { LOCKFILE_BASENAMES };

/** Diff sections for known lockfiles larger than this byte threshold are summarized. */
export const DEFAULT_LOCKFILE_DIFF_THRESHOLD_BYTES = 50_000;

/** Maximum resolved package changes listed per summarized lockfile section. */
export const DEFAULT_MAX_LOCKFILE_CHANGES = 100;

export interface SummarizeLockfileDiffOptions {
  readonly maxSectionBytes?: number;
  readonly maxListedChanges?: number;
  /** Optional reader for the HEAD version of a lockfile, used to attribute hunk-local metadata (e.g. Yarn Berry checksums). */
  readonly readFile?: (filePath: string) => string | null;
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

function collectFlaggedChanges(
  acc: LockfileAccumulator,
  changedVersionsByName: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const flagged = new Set<string>();

  // 1. Flag added or updated entries with non-default or changed source origins (even when version changed).
  const sourceNames = [...new Set([...acc.removedSources.keys(), ...acc.addedSources.keys()])].sort();
  for (const name of sourceNames) {
    const rem = acc.removedSources.get(name);
    const add = acc.addedSources.get(name);
    if (!add || add.size === 0) continue;
    const newOrigins = [...add].filter((origin) => !rem?.has(origin)).sort();
    const newNonDefault = newOrigins.filter((origin) => origin !== "default");
    if (newNonDefault.length > 0) {
      const oldOrigins = rem ? [...rem].filter((origin) => !add.has(origin)).sort() : [];
      if (oldOrigins.length > 0) {
        flagged.add(
          `! ${name}: source changed (${sanitizeToken(oldOrigins.join(", "))} -> ${sanitizeToken(newNonDefault.join(", "))})`,
        );
      } else {
        flagged.add(
          `! ${name}: non-default source (${sanitizeToken(newNonDefault.join(", "))})`,
        );
      }
    }
  }

  // 2. Flag same-version source/integrity/metadata changes (compared on full untruncated strings).
  const metaKeys = [...new Set([...acc.removedMeta.keys(), ...acc.addedMeta.keys()])].sort();
  for (const metaKey of metaKeys) {
    if (setsEqual(acc.removedMeta.get(metaKey), acc.addedMeta.get(metaKey))) continue;
    const sep = metaKey.indexOf("\0");
    const name = metaKey.slice(0, sep);
    const version = metaKey.slice(sep + 1);
    const changedVers = changedVersionsByName.get(name);
    if (version.length > 0 && changedVers?.has(version)) continue;
    if (version.length === 0 && changedVers !== undefined) continue;
    flagged.add(`! ${name}${version.length > 0 ? `@${version}` : ""}: source/integrity changed`);
  }

  for (const rawFlag of [...acc.flaggedRaw].sort()) flagged.add(rawFlag);
  const sortedDirectives = [...acc.notableDirectives].sort();
  for (const directive of sortedDirectives.slice(0, MAX_NOTABLE_DIRECTIVES)) {
    flagged.add(directive);
  }
  const result = [...flagged].sort();
  const omittedDirectives = sortedDirectives.length - MAX_NOTABLE_DIRECTIVES;
  if (omittedDirectives > 0) {
    result.push(
      `! ... (${omittedDirectives} more lockfile directive${omittedDirectives === 1 ? "" : "s"} omitted)`,
    );
  }
  return result;
}

function parseLockfileChanges(
  kind: LockfileKind,
  hunkLines: readonly string[],
  headLines: readonly string[] | null,
) {
  const acc: LockfileAccumulator = {
    removed: new Map(),
    added: new Map(),
    removedMeta: new Map(),
    addedMeta: new Map(),
    removedSources: new Map(),
    addedSources: new Map(),
    flaggedRaw: new Set(),
    notableDirectives: new Set(),
    unparsedLineCount: 0,
  };
  parseLockfileHunks(kind, hunkLines, acc, headLines);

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
    if (addOnly.length > 0 && remOnly.length > 0) {
      updated.push(`~ ${name}: ${remOnly.join(", ")} -> ${addOnly.join(", ")}`);
    } else if (addOnly.length > 0) {
      added.push(`+ ${name}@${addOnly.join(", ")}`);
    } else if (remOnly.length > 0) {
      removed.push(`- ${name}@${remOnly.join(", ")}`);
    }
  }
  return {
    flagged: collectFlaggedChanges(acc, changedVersionsByName),
    added,
    updated,
    removed,
    unparsedLineCount: acc.unparsedLineCount,
  };
}

function isUnifiedDiffLine(line: string): boolean {
  if (line.length === 0) return false;
  const first = line[0];
  return first === " " || first === "+" || first === "-" || first === "\\" || HUNK_HEADER.test(line);
}

function summarizeSection(
  sectionText: string,
  maxSectionBytes: number,
  maxListedChanges: number,
  readFile?: (filePath: string) => string | null,
): string | null {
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

  const headText = readFile ? readFile(detected.filePath) : null;
  const headLines = headText !== null ? headText.split("\n") : null;

  const { flagged, added, updated, removed, unparsedLineCount } = parseLockfileChanges(
    detected.kind,
    hunkLines,
    headLines,
  );
  // Prioritize flagged source/integrity/directive items and newly added packages so truncation never hides them.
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
    if (omitted > 0) {
      summaryLines.push(`#   ... (${omitted} more package change${omitted === 1 ? "" : "s"} omitted)`);
    }
  }
  if (unparsedLineCount > 0) {
    summaryLines.push(
      `# Other changed hunk lines not shown as package entries: ${unparsedLineCount} (inspect the lockfile in the snapshot if needed).`,
    );
  }
  if (trailingLines.length > 0) summaryLines.push(...trailingLines);
  return `${summaryLines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
}

/**
 * Split a raw `git diff` into `diff --git` file sections and replace ONLY
 * oversized known-lockfile hunks with a compact deterministic summary of
 * source/integrity/directive alerts plus added, updated, and removed resolved
 * packages. Preserves `diff` byte-for-byte whenever no known lockfile section
 * exceeds `maxSectionBytes`.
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
    const summarized = summarizeSection(section, maxSectionBytes, maxListedChanges, options.readFile);
    if (summarized !== null) {
      chunks.push(summarized);
      changed = true;
    } else {
      chunks.push(section);
    }
  }
  return changed ? chunks.join("") : diff;
}
