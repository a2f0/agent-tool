import path from "node:path";

import {
  HUNK_HEADER,
  LOCKFILE_BASENAMES,
  type LockfileAccumulator,
  type LockfileKind,
  MAX_INDIVIDUAL_INTEGRITY_ALERTS,
  MAX_INDIVIDUAL_PER_ORIGIN,
  MAX_NOTABLE_DIRECTIVES,
  MAX_SECONDARY_RAW_FLAGS,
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
  /** Optional reader for the HEAD version of a lockfile, used to attribute hunk-local metadata and sections. */
  readonly readFile?: (filePath: string) => string | null;
  /** Optional reader for the base version of a lockfile, used to attribute old-side hunk context on multi-hunk bumps. */
  readonly readBaseFile?: (filePath: string) => string | null;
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
): { readonly filePath: string; readonly kind: LockfileKind; readonly deleted: boolean } | null {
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
  return { filePath, kind: basename as LockfileKind, deleted: newPath === null };
}

/**
 * Partition alerts into two guaranteed tiers:
 * - `critical`: source changes, substitutions, mixed headers, same-version integrity swaps,
 *   and non-default registry origins (collapsed by origin when >5 packages share one host).
 * - `secondary`: unparsed keys, non-canonical lines, and directives, each independently bounded
 *   and always preserved alongside `critical` so 100+ critical items never starve directives.
 */
function collectFlaggedChanges(
  acc: LockfileAccumulator,
  changedVersionsByName: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly critical: string[]; readonly secondary: string[] } {
  // Tier 1A: highest-risk alerts (mixed headers, alias substitutions, package substitutions, default->non-default hijacks)
  // ranked ahead of Tier 1B (non-default->non-default bumps, bulk origins, integrity alerts) so caps never hide them.
  const priorityCritical = new Set<string>(acc.criticalFlags);
  const standardCritical = new Set<string>();
  const nonDefaultByOrigin = new Map<string, string[]>();
  const changedByTransition = new Map<string, { fromDefault: boolean; readonly pkgs: string[] }>();
  const addedMetaNames = new Set<string>();
  for (const metaKey of acc.addedMeta.keys()) {
    addedMetaNames.add(metaKey.slice(0, metaKey.indexOf("\0")));
  }
  const hasHighRiskTag = (origin: string) =>
    origin.includes("(substitutes ") || origin.includes("(version mismatch:");

  // 1. Source changes, substitutions, version mismatches, dropped sources, and non-default sources.
  const sourceNames = [...new Set([...acc.removedSources.keys(), ...acc.addedSources.keys()])].sort();
  for (const name of sourceNames) {
    const rem = acc.removedSources.get(name);
    const add = acc.addedSources.get(name);
    const displayName = sanitizeToken(name);
    if (!add || add.size === 0) {
      // Flag dropped `resolved` / source lines when the package still has added version or metadata changes.
      if (rem && rem.size > 0 && (acc.added.has(name) || addedMetaNames.has(name))) {
        priorityCritical.add(`! ${displayName}: resolved source removed`);
      }
      continue;
    }
    const newOrigins = [...add].filter((origin) => !rem?.has(origin)).sort();
    const removedOrigins = rem ? [...rem].filter((origin) => !add.has(origin)).sort() : [];
    // If another range of the same package stayed on the default registry (`rem.has("default")`),
    // still recognize a move from default -> workspace/link/non-default rather than dropping or demoting it.
    const hadDefault = rem?.has("default") ?? false;
    const oldOrigins =
      removedOrigins.length > 0 ? removedOrigins : hadDefault ? ["default"] : [];
    // Moving a registry package to `workspace` or `link:` IS flagged as a source change;
    // brand-new workspace/link deps (`oldOrigins.length === 0`) are routine in monorepos.
    const isRoutineLocalOrigin = (origin: string) =>
      origin === "workspace" || origin.startsWith("link:");
    const newNonDefault = newOrigins.filter(
      (origin) => origin !== "default" && (!isRoutineLocalOrigin(origin) || oldOrigins.length > 0),
    );
    if (newNonDefault.length === 0) continue;
    const isHighRisk = newNonDefault.some(hasHighRiskTag);
    if (oldOrigins.length > 0) {
      const transition = `${sanitizeToken(oldOrigins.join(", "))} -> ${sanitizeToken(newNonDefault.join(", "))}`;
      if (isHighRisk) {
        priorityCritical.add(`! ${displayName}: source changed (${transition})`);
      } else {
        const fromDefault = oldOrigins.includes("default");
        let bucket = changedByTransition.get(transition);
        if (!bucket) {
          bucket = { fromDefault, pkgs: [] };
          changedByTransition.set(transition, bucket);
        } else if (fromDefault) {
          bucket.fromDefault = true;
        }
        bucket.pkgs.push(displayName);
      }
      continue;
    }
    const highRiskOrigins = newNonDefault.filter(hasHighRiskTag);
    const plainOrigins = newNonDefault.filter((origin) => !hasHighRiskTag(origin));
    if (highRiskOrigins.length > 0) {
      priorityCritical.add(`! ${displayName}: non-default source (${sanitizeToken(highRiskOrigins.join(", "))})`);
    }
    if (plainOrigins.length === 1) {
      const originKey = plainOrigins[0]!;
      let bucket = nonDefaultByOrigin.get(originKey);
      if (!bucket) {
        bucket = [];
        nonDefaultByOrigin.set(originKey, bucket);
      }
      bucket.push(displayName);
    } else if (plainOrigins.length > 1) {
      standardCritical.add(`! ${displayName}: non-default source (${sanitizeToken(plainOrigins.join(", "))})`);
    }
  }

  for (const [transition, bucket] of [...changedByTransition.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const targetSet = bucket.fromDefault ? priorityCritical : standardCritical;
    if (bucket.pkgs.length > MAX_INDIVIDUAL_PER_ORIGIN) {
      const sample = bucket.pkgs.slice(0, 3).join(", ");
      targetSet.add(`! ${bucket.pkgs.length} packages changed source (${transition}; e.g. ${sample}, ...)`);
    } else {
      for (const pkg of bucket.pkgs) targetSet.add(`! ${pkg}: source changed (${transition})`);
    }
  }

  for (const [origin, pkgs] of [...nonDefaultByOrigin.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (pkgs.length > MAX_INDIVIDUAL_PER_ORIGIN) {
      const sample = pkgs.slice(0, 3).join(", ");
      standardCritical.add(
        `! ${pkgs.length} packages use non-default source ${sanitizeToken(origin)} (e.g. ${sample}, ...)`,
      );
    } else {
      for (const pkg of pkgs) {
        standardCritical.add(`! ${pkg}: non-default source (${sanitizeToken(origin)})`);
      }
    }
  }

  // 2. Same-version source/integrity/metadata changes (compared on full untruncated strings, grouped if bulk).
  const integrityAlerts: string[] = [];
  const metaKeys = [...new Set([...acc.removedMeta.keys(), ...acc.addedMeta.keys()])].sort();
  for (const metaKey of metaKeys) {
    const remMeta = acc.removedMeta.get(metaKey);
    const addMeta = acc.addedMeta.get(metaKey);
    if (setsEqual(remMeta, addMeta)) continue;
    const sep = metaKey.indexOf("\0");
    const name = metaKey.slice(0, sep);
    const version = metaKey.slice(sep + 1);
    const changedVers = changedVersionsByName.get(name);
    const bothSidesHaveMeta = (remMeta?.size ?? 0) > 0 && (addMeta?.size ?? 0) > 0;
    if (!bothSidesHaveMeta) {
      if (version.length > 0 && changedVers?.has(version)) continue;
      if (version.length === 0 && changedVers !== undefined) continue;
    }
    const displayName = sanitizeToken(name);
    const displayVer = version.length > 0 ? `@${sanitizeToken(version)}` : "";
    integrityAlerts.push(`! ${displayName}${displayVer}: source/integrity changed`);
  }
  for (const alert of integrityAlerts.slice(0, MAX_INDIVIDUAL_INTEGRITY_ALERTS)) {
    standardCritical.add(alert);
  }
  const omittedIntegrity = integrityAlerts.length - MAX_INDIVIDUAL_INTEGRITY_ALERTS;
  if (omittedIntegrity > 0) {
    standardCritical.add(
      `! ... (${omittedIntegrity} more package${omittedIntegrity === 1 ? "" : "s"} had same-version source/integrity changes)`,
    );
  }

  const secondary: string[] = [];
  const sortedRaw = [...acc.flaggedRaw].sort();
  secondary.push(...sortedRaw.slice(0, MAX_SECONDARY_RAW_FLAGS));
  const omittedRaw = sortedRaw.length - MAX_SECONDARY_RAW_FLAGS;
  if (omittedRaw > 0) {
    secondary.push(
      `! ... (${omittedRaw} more non-canonical/unparsed lockfile line${omittedRaw === 1 ? "" : "s"} omitted)`,
    );
  }
  const sortedDirectives = [...acc.notableDirectives].sort();
  secondary.push(...sortedDirectives.slice(0, MAX_NOTABLE_DIRECTIVES));
  const omittedDirectives = sortedDirectives.length - MAX_NOTABLE_DIRECTIVES;
  if (omittedDirectives > 0) {
    secondary.push(
      `! ... (${omittedDirectives} more lockfile directive${omittedDirectives === 1 ? "" : "s"} omitted)`,
    );
  }

  const orderedCritical = [
    ...[...priorityCritical].sort(),
    ...[...standardCritical].filter((entry) => !priorityCritical.has(entry)).sort(),
  ];
  return { critical: orderedCritical, secondary };
}

function parseLockfileChanges(
  kind: LockfileKind,
  hunkLines: readonly string[],
  headLines: readonly string[] | null,
  baseLines: readonly string[] | null,
) {
  const acc: LockfileAccumulator = {
    removed: new Map(),
    added: new Map(),
    removedMeta: new Map(),
    addedMeta: new Map(),
    removedSources: new Map(),
    addedSources: new Map(),
    criticalFlags: new Set(),
    flaggedRaw: new Set(),
    notableDirectives: new Set(),
    unparsedLineCount: 0,
  };
  parseLockfileHunks(kind, hunkLines, acc, headLines, baseLines);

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
    const displayName = sanitizeToken(name);
    if (addOnly.length > 0 && remOnly.length > 0) {
      updated.push(
        `~ ${displayName}: ${remOnly.map(sanitizeToken).join(", ")} -> ${addOnly.map(sanitizeToken).join(", ")}`,
      );
    } else if (addOnly.length > 0) {
      added.push(`+ ${displayName}@${addOnly.map(sanitizeToken).join(", ")}`);
    } else if (remOnly.length > 0) {
      removed.push(`- ${displayName}@${remOnly.map(sanitizeToken).join(", ")}`);
    }
  }
  const { critical, secondary } = collectFlaggedChanges(acc, changedVersionsByName);
  return {
    critical,
    secondary,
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
  readBaseFile?: (filePath: string) => string | null,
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
  const baseText = readBaseFile ? readBaseFile(detected.filePath) : null;
  const baseLines = baseText !== null ? baseText.split("\n") : null;

  const { critical, secondary, added, updated, removed, unparsedLineCount } = parseLockfileChanges(
    detected.kind,
    hunkLines,
    headLines,
    baseLines,
  );
  const criticalCap =
    maxListedChanges <= 20
      ? maxListedChanges
      : Math.max(20, Math.floor(maxListedChanges * 0.5));
  const shownCritical = critical.slice(0, criticalCap);
  const omittedCritical = critical.length - shownCritical.length;
  const shownAlerts = [
    ...shownCritical,
    ...(omittedCritical > 0
      ? [
          `! ... (${omittedCritical} more critical source/integrity alert${omittedCritical === 1 ? "" : "s"} omitted)`,
        ]
      : []),
    ...secondary,
  ];
  const allAlertsCount = critical.length + secondary.length;
  const regularChanges = [...added, ...updated, ...removed];
  const totalCount = allAlertsCount + regularChanges.length;
  const summaryLines = [
    ...headerLines,
    detected.deleted
      ? `# Lockfile diff summarized (${lockfileBytes} bytes, ${hunkLines.length} hunk lines omitted; lockfile deleted in HEAD).`
      : `# Lockfile diff summarized (${lockfileBytes} bytes, ${hunkLines.length} hunk lines omitted; full lockfile is readable in the immutable snapshot).`,
  ];
  const inspectHint = detected.deleted
    ? "inspect the prior lockfile in the base commit"
    : "inspect the lockfile in the snapshot";
  if (totalCount === 0) {
    summaryLines.push(
      unparsedLineCount > 0
        ? `# Resolved package changes: none parsed from hunk lines (see unparsed changed lines below; ${inspectHint}).`
        : `# Resolved package changes: none parsed from hunk lines (formatting or non-resolution metadata changes only; ${inspectHint} if needed).`,
    );
  } else {
    const counts = [
      ...(allAlertsCount > 0 ? [`${allAlertsCount} source/integrity/flagged`] : []),
      `${added.length} added`,
      `${removed.length} removed`,
      `${updated.length} updated`,
    ].join(", ");
    summaryLines.push(`# Resolved package changes (${totalCount} total: ${counts}):`);
    const remainingBudget = Math.max(0, maxListedChanges - shownAlerts.length);
    const listed = [...shownAlerts, ...regularChanges.slice(0, remainingBudget)];
    for (const entry of listed) summaryLines.push(`#   ${entry}`);
    const omitted = regularChanges.length - Math.min(regularChanges.length, remainingBudget);
    if (omitted > 0) {
      summaryLines.push(`#   ... (${omitted} more package change${omitted === 1 ? "" : "s"} omitted)`);
    }
  }
  if (unparsedLineCount > 0) {
    summaryLines.push(
      `# Other changed hunk lines not shown as package entries: ${unparsedLineCount} (${inspectHint} if needed).`,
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
    const summarized = summarizeSection(
      section,
      maxSectionBytes,
      maxListedChanges,
      options.readFile,
      options.readBaseFile,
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
