/** Known lockfile basenames eligible for oversized-hunk summarization. */
export const LOCKFILE_BASENAMES: ReadonlySet<string> = new Set([
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
]);

export type LockfileKind =
  | "bun.lock"
  | "package-lock.json"
  | "pnpm-lock.yaml"
  | "yarn.lock"
  | "Cargo.lock";

export interface LockfileAccumulator {
  /** Raw (untruncated) versions keyed by raw package name; display formatting truncates later. */
  readonly removed: Map<string, Set<string>>;
  readonly added: Map<string, Set<string>>;
  /** Raw (untruncated) source/integrity detail lines keyed by `name\0version`. */
  readonly removedMeta: Map<string, Set<string>>;
  readonly addedMeta: Map<string, Set<string>>;
  /** Normalized source origins keyed by package name. */
  readonly removedSources: Map<string, Set<string>>;
  readonly addedSources: Map<string, Set<string>>;
  /** Tier-1 critical alerts (mixed headers, alias substitutions) ranked ahead of caps. */
  readonly criticalFlags: Set<string>;
  /** Unparsed package keys and non-canonical lines (secondary tier, capped independently). */
  readonly flaggedRaw: Set<string>;
  /** Deduplicated security-sensitive directive alerts (secondary tier, capped independently). */
  readonly notableDirectives: Set<string>;
  unparsedLineCount: number;
}

export const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
export const MAX_NOTABLE_DIRECTIVES = 10;
export const MAX_SECONDARY_RAW_FLAGS = 20;
export const MAX_INDIVIDUAL_PER_ORIGIN = 5;
export const MAX_INDIVIDUAL_INTEGRITY_ALERTS = 20;
const MAX_PARSEABLE_LINE_LENGTH = 8_192;
const MAX_DISPLAY_TOKEN_LENGTH = 160;
const UNKNOWN_PACKAGE = "(unknown package)";
const CLEAN_SEMVER_VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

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

const PNPM_DIRECTIVE_SECTIONS = new Set([
  "overrides",
  "patchedDependencies",
  "onlyBuiltDependencies",
  "neverBuiltDependencies",
]);
const PNPM_TOP_DEP_SECTIONS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const PNPM_METADATA_SECTIONS = new Set([
  "settings",
  "specifiers",
  "time",
  "catalogs",
  "catalog",
  "ignoredOptionalDependencies",
  "peerDependencyRules",
  "sideEffectsCache",
]);
const GIT_TARBALL_HOSTS = new Set(["github.com", "codeload.github.com", "gitlab.com", "bitbucket.org"]);

const NOTABLE_DIRECTIVE_PATTERN =
  /(?:^\s*["']?(?:trustedDependencies|overrides|patchedDependencies|resolutions|requiresBuild|hasInstallScript|preinstall|postinstall|prepare)["']?\s*:|^\s*"link"\s*:\s*true\b)/;

/** Matches ONLY one complete benign metadata field on the entire line (never a multi-field line). */
const SINGLE_BENIGN_METADATA_LINE =
  /^\s*(?:"(?:url|deprecated|homepage|bugs|repository|funding|email|type|license|description|author|readme)":\s*(?:"(?:[^"\\]|\\.)*"|true|false|null|\d+),?|(?:url|deprecated|homepage|bugs|repository|funding|email|type|license|description|author|readme):\s*(?:'[^']*'|"[^"]*"|[^\s{][^{]*))$/;

/** Detects smuggled/non-canonical resolution, integrity, URL, multi-field JSON, or JSON-escaped lines inside package entries. */
const NON_CANONICAL_SECURITY_HINT =
  /(?:(?<![\w-])["']?(?:resolved|resolution|integrity|tarball|checksum|source)["']?\s*[:=\s]|(?:["'\d\]}]|true|false|null)\s*,\s*"[^"]*"\s*:|https?:\/\/|git\+|file:|\\u[0-9a-f]{4})/i;

const BUN_DIRECTIVE_BLOCK_OPENER =
  /^(\s*)"(trustedDependencies|overrides|patchedDependencies)"\s*:\s*([\[{])(.*)$/;

const BENIGN_DELIMITER_LINE = /^\s*(?:[\]{},]+)?$/;

export function sanitizeToken(value: string): string {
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

/** Store full untruncated package names and versions so long URLs differing past 160 chars never cancel out. */
function recordEntry(map: Map<string, Set<string>>, rawName: string, rawVersion: string): void {
  const name = rawName.trim();
  const version = rawVersion.trim();
  if (name.length === 0 || version.length === 0) return;
  addToMapSet(map, name, version);
}

/** Store full untruncated metadata for exact comparison; display formatting truncates later. */
function recordMeta(
  map: Map<string, Set<string>>,
  rawName: string | null,
  rawVersion: string | null,
  rawDetail: string,
): void {
  const name = rawName ? rawName.trim() : UNKNOWN_PACKAGE;
  const version = rawVersion ? rawVersion.trim() : "";
  const detail = rawDetail.trim();
  if (detail.length === 0) return;
  addToMapSet(map, `${name}\0${version}`, detail);
}

function expectedPackageLeaf(entryName: string): string {
  const idx = entryName.lastIndexOf("node_modules/");
  return idx >= 0 ? entryName.slice(idx + "node_modules/".length) : entryName;
}

/** Extract the real leaf package name of a path-delimited key, keeping `@scope/name` intact. */
function scopedLeafName(key: string): string {
  const parts = key.split("/");
  if (parts.length >= 2 && parts[parts.length - 2]!.startsWith("@")) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1]!;
}

function classifyUrlOrigin(
  rawUrl: string,
  kind: LockfileKind,
  expectedEntryName?: string | null,
  expectedVersion?: string | null,
): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.host.toLowerCase();
    const isDefaultHost =
      parsed.protocol === "https:" &&
      (host === "registry.npmjs.org" || (kind === "yarn.lock" && host === "registry.yarnpkg.com"));
    const checkVersion =
      expectedVersion && CLEAN_SEMVER_VERSION.test(expectedVersion) ? expectedVersion : null;
    if (GIT_TARBALL_HOSTS.has(host) && !parsed.pathname.includes("/packages/npm/")) {
      const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
      if (segments.length >= 2) {
        return `${parsed.protocol}//${host}/${segments[0]}/${segments[1]}`;
      }
    }
    if (host === "npm.pkg.github.com" && parsed.pathname.startsWith("/download/")) {
      const parts = parsed.pathname.slice("/download/".length).split("/").filter((s) => s.length > 0);
      if (parts.length >= 2) {
        try {
          const first = decodeURIComponent(parts[0]!);
          const isSplitScope = first.startsWith("@") && !first.includes("/") && parts.length >= 3;
          const urlPkg = isSplitScope ? `${first}/${decodeURIComponent(parts[1]!)}` : first;
          const verIdx = isSplitScope ? 2 : 1;
          if (expectedEntryName) {
            const expectedLeaf = expectedPackageLeaf(expectedEntryName);
            if (urlPkg !== expectedLeaf) {
              return `${parsed.protocol}//${host}/download/${urlPkg} (substitutes ${expectedLeaf})`;
            }
          }
          const urlVer = parts[verIdx] ? decodeURIComponent(parts[verIdx]!) : null;
          if (checkVersion && urlVer && urlVer !== checkVersion) {
            return `${parsed.protocol}//${host}/download/${urlPkg}@${urlVer} (version mismatch: declared ${checkVersion})`;
          }
          return `${parsed.protocol}//${host}`;
        } catch {
          return `${parsed.protocol}//${host}${parsed.pathname}`;
        }
      }
    }
    if (host === "npm.jsr.io" && parsed.pathname.startsWith("/~/")) {
      const parts = parsed.pathname.slice("/~/".length).split("/").filter((s) => s.length > 0);
      if (parts.length >= 3) {
        try {
          const pkgPart = decodeURIComponent(parts[1]!);
          const isSplitScope = pkgPart.startsWith("@") && !pkgPart.includes("/") && parts.length >= 4;
          const urlPkg = isSplitScope ? `${pkgPart}/${decodeURIComponent(parts[2]!)}` : pkgPart;
          const fileIdx = isSplitScope ? 3 : 2;
          if (expectedEntryName) {
            const expectedLeaf = expectedPackageLeaf(expectedEntryName);
            if (urlPkg !== expectedLeaf) {
              return `${parsed.protocol}//${host}/${urlPkg} (substitutes ${expectedLeaf})`;
            }
          }
          const filePart = parts[fileIdx] ? decodeURIComponent(parts[fileIdx]!) : null;
          if (checkVersion && filePart && filePart !== `${checkVersion}.tgz`) {
            return `${parsed.protocol}//${host}/${urlPkg}/${filePart} (version mismatch: declared ${checkVersion})`;
          }
          return `${parsed.protocol}//${host}`;
        } catch {
          return `${parsed.protocol}//${host}${parsed.pathname}`;
        }
      }
    }
    const dashSep = parsed.pathname.indexOf("/-/");
    if (dashSep > 1) {
      let rawPkgPath: string;
      let tarballName: string;
      try {
        rawPkgPath = decodeURIComponent(parsed.pathname.slice(1, dashSep));
        tarballName = decodeURIComponent(parsed.pathname.slice(dashSep + 3));
      } catch {
        return `${parsed.protocol}//${host}${parsed.pathname}`;
      }
      const urlLeaf = isDefaultHost ? rawPkgPath : scopedLeafName(rawPkgPath);
      if (expectedEntryName) {
        const expectedLeaf = expectedPackageLeaf(expectedEntryName);
        if (urlLeaf !== expectedLeaf) {
          return `${parsed.protocol}//${host}/${rawPkgPath} (substitutes ${expectedLeaf})`;
        }
      }
      if (checkVersion) {
        const unscopedLeaf = urlLeaf.includes("/") ? urlLeaf.slice(urlLeaf.indexOf("/") + 1) : urlLeaf;
        const matchesVersion =
          tarballName === `${unscopedLeaf}-${checkVersion}.tgz` ||
          tarballName === `${urlLeaf}-${checkVersion}.tgz` ||
          tarballName === `${unscopedLeaf}-${checkVersion}.tar.gz`;
        if (!matchesVersion) {
          const prefix = `${unscopedLeaf}-`;
          const actualVer =
            tarballName.startsWith(prefix) && tarballName.endsWith(".tgz")
              ? tarballName.slice(prefix.length, -".tgz".length)
              : null;
          return actualVer
            ? `${parsed.protocol}//${host}/${rawPkgPath}@${actualVer} (version mismatch: declared ${checkVersion})`
            : `${parsed.protocol}//${host}${parsed.pathname} (version mismatch: declared ${checkVersion})`;
        }
      }
      if (isDefaultHost) return "default";
      // Private registry with matching package leaf: keep host (+ optional registry mount prefix) so bulk private registries still group cleanly.
      const prefixLen = rawPkgPath.length - urlLeaf.length;
      const mount = prefixLen > 1 ? `/${rawPkgPath.slice(0, prefixLen - 1)}` : "";
      return `${parsed.protocol}//${host}${mount}`;
    }
    return `${parsed.protocol}//${host}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function classifySourceOrigin(
  raw: string,
  kind: LockfileKind,
  expectedEntryName?: string | null,
  explicitSource = true,
  expectedVersion?: string | null,
): string | null {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, "").trim();
  if (cleaned.length === 0) return "default";
  // Fail closed on any backslash escape (`\u0068`, `\x68`, `\\`, etc.) so encoded URLs/sources are never treated as default or dropped.
  if (cleaned.includes("\\")) return cleaned;
  if (kind === "Cargo.lock") {
    return cleaned === "registry+https://github.com/rust-lang/crates.io-index" ||
      cleaned === "sparse+https://index.crates.io/"
      ? "default"
      : cleaned;
  }
  if (kind === "yarn.lock") {
    const at = cleaned.indexOf("@", 1);
    // Skip Yarn Berry locator parsing for any URL with a scheme (`http://`, `git+ssh://`, etc.) so `git@` is not misread as a package name.
    if (at > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
      const locatorPkg = cleaned.slice(0, at);
      const locator = cleaned.slice(at + 1);
      if (expectedEntryName && locatorPkg !== expectedEntryName) {
        return `${cleaned} (substitutes ${expectedEntryName})`;
      }
      if (locator.startsWith("workspace:")) return "workspace";
      if (locator.startsWith("npm:")) {
        const paramIdx = locator.indexOf("::");
        const locatorVer = paramIdx === -1 ? locator.slice(4) : locator.slice(4, paramIdx);
        if (
          expectedVersion &&
          CLEAN_SEMVER_VERSION.test(expectedVersion) &&
          locatorVer !== expectedVersion
        ) {
          return `${cleaned} (version mismatch: declared ${expectedVersion})`;
        }
        if (paramIdx === -1) return "default";
        const params = new URLSearchParams(locator.slice(paramIdx + 2));
        const archiveUrls = params.getAll("__archiveUrl");
        const otherParams: string[] = [];
        for (const [k, v] of params.entries()) {
          if (k !== "__archiveUrl") otherParams.push(`${k}=${v}`);
        }
        if (archiveUrls.length === 1 && otherParams.length === 0) {
          return (
            classifySourceOrigin(archiveUrls[0]!, kind, expectedEntryName, true, expectedVersion) ??
            archiveUrls[0]!
          );
        }
        if (archiveUrls.length > 0) {
          const classified = archiveUrls.map(
            (url) =>
              classifySourceOrigin(url, kind, expectedEntryName, true, expectedVersion) ?? url,
          );
          return otherParams.length > 0
            ? `${classified.join(", ")} (${otherParams.join(", ")})`
            : classified.join(", ");
        }
        // Fail closed on unrecognized or empty `::` locator parameters.
        return cleaned;
      }
      return locator;
    }
  }
  if (cleaned.startsWith("workspace:")) return "workspace";
  if (cleaned.startsWith("http://") || cleaned.startsWith("https://")) {
    return classifyUrlOrigin(cleaned, kind, expectedEntryName, expectedVersion);
  }
  if (cleaned.includes(":") || cleaned.includes("/")) return cleaned;
  // Explicit source fields (resolved/resolution/source/tarball/bun registry URL) fail closed on unrecognized values.
  return explicitSource ? cleaned : null;
}

function recordSource(
  map: Map<string, Set<string>>,
  rawName: string | null,
  rawSource: string,
  kind: LockfileKind,
  explicitSource = true,
  expectedVersion?: string | null,
): void {
  const origin = classifySourceOrigin(rawSource, kind, rawName, explicitSource, expectedVersion);
  if (origin === null) return;
  const name = rawName ? rawName.trim() : UNKNOWN_PACKAGE;
  addToMapSet(map, name, origin);
}

function recordDefaultSourceLine(
  acc: LockfileAccumulator,
  prefix: " " | "-" | "+",
  oldPkg: string | null,
  newPkg: string | null,
): void {
  if (prefix === "-") addToMapSet(acc.removedSources, oldPkg ? oldPkg.trim() : UNKNOWN_PACKAGE, "default");
  else if (prefix === "+") addToMapSet(acc.addedSources, newPkg ? newPkg.trim() : UNKNOWN_PACKAGE, "default");
  else if (oldPkg !== newPkg) {
    if (oldPkg !== null) addToMapSet(acc.removedSources, oldPkg.trim(), "default");
    if (newPkg !== null) addToMapSet(acc.addedSources, newPkg.trim(), "default");
  }
}

/** Record a source line, including unchanged context lines whose enclosing package header or version changed. */
function recordSourceLine(
  acc: LockfileAccumulator,
  prefix: " " | "-" | "+",
  oldPkg: string | null,
  newPkg: string | null,
  source: string,
  kind: LockfileKind,
  oldVer: string | null = null,
  newVer: string | null = null,
): void {
  if (prefix === "-") recordSource(acc.removedSources, oldPkg, source, kind, true, oldVer);
  else if (prefix === "+") recordSource(acc.addedSources, newPkg, source, kind, true, newVer);
  else if (oldPkg !== newPkg || oldVer !== newVer) {
    if (oldPkg !== null) recordSource(acc.removedSources, oldPkg, source, kind, true, oldVer);
    if (newPkg !== null) recordSource(acc.addedSources, newPkg, source, kind, true, newVer);
  }
}

function recordDirective(
  acc: LockfileAccumulator,
  prefix: "-" | "+",
  body: string,
  contextLabel?: string | null,
): void {
  const detail = sanitizeToken(body);
  if (detail.length === 0) return;
  const label = contextLabel ? `${sanitizeToken(contextLabel)}: ${detail}` : detail;
  acc.notableDirectives.add(`! directive (${prefix}): ${label}`);
}

function recordUnhandledLine(
  acc: LockfileAccumulator,
  prefix: "-" | "+",
  body: string,
  contextLabel?: string | null,
  checkNonCanonical = true,
): void {
  const trimmedEnd = body.trimEnd();
  if (BENIGN_DELIMITER_LINE.test(trimmedEnd)) return;
  if (NOTABLE_DIRECTIVE_PATTERN.test(trimmedEnd)) {
    recordDirective(acc, prefix, trimmedEnd, contextLabel);
    return;
  }
  if (
    !SINGLE_BENIGN_METADATA_LINE.test(trimmedEnd) &&
    (trimmedEnd.includes("\\") || (checkNonCanonical && NON_CANONICAL_SECURITY_HINT.test(trimmedEnd)))
  ) {
    const label = contextLabel ? `${sanitizeToken(contextLabel)}: ${sanitizeToken(trimmedEnd)}` : sanitizeToken(trimmedEnd);
    acc.flaggedRaw.add(`! non-canonical lockfile line (${prefix}): ${label}`);
    return;
  }
  acc.unparsedLineCount += 1;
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

/** Verify a bun.lock package tuple `[...]` closes once at the end of the line. */
function isSingleCompleteBunTuple(afterOpenBracket: string): boolean {
  let depth = 1;
  let inString = false;
  let escaped = false;
  let closeIndex = -1;
  for (let i = 0; i < afterOpenBracket.length; i += 1) {
    const ch = afterOpenBracket[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        closeIndex = i;
        break;
      }
    }
  }
  if (closeIndex === -1) return false;
  const tail = afterOpenBracket.slice(closeIndex + 1).trim();
  return tail === "" || tail === ",";
}

export type BunSection =
  | { readonly status: "other" }
  | { readonly status: "packages" }
  | {
      readonly status: "directive";
      readonly name: string;
      readonly indent: number;
      readonly closer: "]" | "}";
    };

export type BunSectionEffect =
  | "none"
  | "opened-directive"
  | "entered-section"
  | "non-canonical-opener";

export interface BunSectionTransition {
  readonly next: BunSection;
  readonly effect: BunSectionEffect;
}

const BUN_OTHER_SECTION: BunSection = { status: "other" };
const BUN_PACKAGES_SECTION: BunSection = { status: "packages" };

function buildBunHunkContexts(
  blobLines: readonly string[],
  startLines: readonly number[],
): Map<number, BunSection> {
  const contexts = new Map<number, BunSection>();
  if (startLines.length === 0) return contexts;
  const needed = new Set(startLines);
  let maxStart = 0;
  for (const s of needed) {
    if (s > maxStart) maxStart = s;
  }
  let state: BunSection = BUN_OTHER_SECTION;
  const limit = Math.min(maxStart - 1, blobLines.length);
  for (let i = 0; i < limit; i += 1) {
    const oneBased = i + 1;
    if (needed.has(oneBased)) contexts.set(oneBased, state);
    const line = blobLines[i]!.replace(/\r$/, "");
    if (line.length > MAX_PARSEABLE_LINE_LENGTH) continue;
    state = transitionBunSection(state, line).next;
  }
  for (const s of needed) {
    if (!contexts.has(s)) contexts.set(s, state);
  }
  return contexts;
}

export function transitionBunSection(current: BunSection, body: string): BunSectionTransition {
  const isTupleEntry = /^\s*"(?:packages|workspaces)"\s*:\s*\[/.test(body);
  if (!isTupleEntry) {
    if (/^\s{0,4}"packages"\s*:\s*\{\s*$/.test(body)) {
      return { next: BUN_PACKAGES_SECTION, effect: "entered-section" };
    }
    if (/^\s*"packages"\s*:/.test(body)) {
      return { next: BUN_PACKAGES_SECTION, effect: "non-canonical-opener" };
    }
    if (/^\s{0,4}"workspaces"\s*:\s*\{\s*$/.test(body)) {
      return { next: BUN_OTHER_SECTION, effect: "entered-section" };
    }
    if (/^\s*"workspaces"\s*:/.test(body)) {
      return { next: BUN_OTHER_SECTION, effect: "non-canonical-opener" };
    }
  }
  if (current.status === "packages") {
    if (/^  \},?\s*$/.test(body)) {
      return { next: BUN_OTHER_SECTION, effect: "none" };
    }
    return { next: current, effect: "none" };
  }
  if (current.status === "directive") {
    const trimmed = body.trim();
    const leadSpaces = body.length - body.trimStart().length;
    const closesBlock =
      (leadSpaces <= current.indent && trimmed.startsWith(current.closer)) ||
      (current.closer === "]" && /^],?$/.test(trimmed));
    return {
      next: closesBlock ? BUN_OTHER_SECTION : current,
      effect: "none",
    };
  }
  const open = BUN_DIRECTIVE_BLOCK_OPENER.exec(body);
  if (open) {
    const closer: "]" | "}" = open[3] === "[" ? "]" : "}";
    const closedInline = open[4]!.includes(closer);
    return {
      next: closedInline
        ? BUN_OTHER_SECTION
        : { status: "directive", name: open[2]!, indent: open[1]!.length, closer },
      effect: "opened-directive",
    };
  }
  return { next: BUN_OTHER_SECTION, effect: "none" };
}

function parseBunLockHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
  baseLines: readonly string[] | null,
): void {
  const entryPattern = /^\s*"((?:[^"\\]|\\.)+)"\s*:\s*(\[\s*"((?:[^"\\]|\\.)+)"(.*))$/;
  const oldStarts: number[] = [];
  const newStarts: number[] = [];
  if (headLines || baseLines) {
    for (const line of hunkLines) {
      const hm = HUNK_HEADER.exec(line);
      if (hm) {
        oldStarts.push(Number.parseInt(hm[1]!, 10));
        newStarts.push(Number.parseInt(hm[2]!, 10));
      }
    }
  }
  const headContexts = headLines ? buildBunHunkContexts(headLines, newStarts) : null;
  const baseContexts = baseLines ? buildBunHunkContexts(baseLines, oldStarts) : null;
  let oldSection: BunSection = BUN_OTHER_SECTION;
  let newSection: BunSection = BUN_OTHER_SECTION;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const newStart = Number.parseInt(hunkMatch[2]!, 10);
      const newResolved = headContexts?.get(newStart) ?? BUN_OTHER_SECTION;
      const oldResolved = baseContexts?.get(oldStart) ?? newResolved;
      oldSection = oldResolved;
      newSection = newResolved;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    if (body.length > MAX_PARSEABLE_LINE_LENGTH) {
      if (prefix === "-" || prefix === "+") {
        acc.flaggedRaw.add(`! oversized lockfile line (${prefix}, ${body.length} chars): ${sanitizeToken(body)}`);
      }
      continue;
    }
    const oldUpd: BunSectionTransition =
      prefix !== "+" ? transitionBunSection(oldSection, body) : { next: oldSection, effect: "none" };
    const newUpd: BunSectionTransition =
      prefix !== "-" ? transitionBunSection(newSection, body) : { next: newSection, effect: "none" };
    const prevSection = prefix === "-" ? oldSection : newSection;
    const nextSection = prefix === "-" ? oldUpd.next : newUpd.next;
    const effect = prefix === "-" ? oldUpd.effect : newUpd.effect;
    oldSection = oldUpd.next;
    newSection = newUpd.next;
    if (prefix === " ") continue;
    if (effect === "entered-section") continue;
    if (effect === "non-canonical-opener") {
      acc.flaggedRaw.add(`! non-canonical bun.lock entry (${prefix}): ${sanitizeToken(body)}`);
      continue;
    }
    if (effect === "opened-directive") {
      recordDirective(acc, prefix, body);
      continue;
    }
    if (prevSection.status === "directive") {
      if (!BENIGN_DELIMITER_LINE.test(body)) recordDirective(acc, prefix, body, prevSection.name);
      continue;
    }
    const match = entryPattern.exec(body);
    if (!match) {
      // Flag multi-line package openers (`"lodash": [`) or any non-canonical line inside `"packages"`.
      const isPlainLineComment = /^\s*\/\//.test(body) && !/[\r\u2028\u2029]/.test(body);
      if (
        /^\s*"(?:[^"\\]|\\.)+"\s*:\s*\[/.test(body) ||
        (nextSection.status === "packages" && !BENIGN_DELIMITER_LINE.test(body) && !isPlainLineComment)
      ) {
        acc.flaggedRaw.add(`! non-canonical bun.lock entry (${prefix}): ${sanitizeToken(body)}`);
      } else {
        recordUnhandledLine(acc, prefix, body);
      }
      continue;
    }
    const tupleWithBracket = match[2]!;
    if (!isSingleCompleteBunTuple(tupleWithBracket.slice(1)) || match[1]!.includes("\\")) {
      acc.flaggedRaw.add(`! non-canonical bun.lock entry (${prefix}): ${sanitizeToken(body)}`);
      continue;
    }
    const key = match[1]!;
    const leafKey = scopedLeafName(key);
    const spec = match[3]!;
    const rest = match[4]!.trim();
    const regMatch = /^,\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
    const registryUrl = regMatch ? regMatch[1]! : "";
    const specAt = spec.indexOf("@", 1);
    const target = prefix === "-" ? acc.removed : acc.added;
    const metaTarget = prefix === "-" ? acc.removedMeta : acc.addedMeta;
    const sourceTarget = prefix === "-" ? acc.removedSources : acc.addedSources;
    let displayVersion = spec;
    let rawSpecVersion = spec;
    let substituted = false;
    if (specAt > 0) {
      const resolvedName = spec.slice(0, specAt);
      const version = spec.slice(specAt + 1);
      rawSpecVersion = version;
      const matchesKey = leafKey === resolvedName;
      substituted = !matchesKey;
      displayVersion = matchesKey ? version : spec;
    }
    recordEntry(target, key, displayVersion);
    if (rest.length > 0) recordMeta(metaTarget, key, displayVersion, rest);
    const specOrigin = classifySourceOrigin(rawSpecVersion, "bun.lock", leafKey, false);
    const regOrigin =
      registryUrl.length > 0
        ? classifySourceOrigin(registryUrl, "bun.lock", leafKey, true, rawSpecVersion)
        : null;
    const baseOrigin =
      specOrigin !== null && specOrigin !== "default"
        ? regOrigin !== null && regOrigin !== "default" && regOrigin !== specOrigin
          ? `${specOrigin} / ${regOrigin}`
          : specOrigin
        : regOrigin ?? specOrigin ?? "default";
    const finalOrigin = substituted
      ? baseOrigin && baseOrigin !== "default"
        ? `${baseOrigin} / ${spec} (substitutes ${key})`
        : `${spec} (substitutes ${key})`
      : baseOrigin;
    if (finalOrigin !== null) addToMapSet(sourceTarget, key.trim(), finalOrigin);
    if (NOTABLE_DIRECTIVE_PATTERN.test(body)) recordDirective(acc, prefix, body, key);
  }
}

export type BlockFrame =
  | {
      readonly kind: "package";
      readonly name: string;
      readonly version: string | null;
      readonly isNodeModules?: boolean;
      readonly pendingSource?: string;
    }
  | { readonly kind: "depContainer" }
  | { readonly kind: "metadata" }
  | { readonly kind: "fundingArray" };

interface BlockContext {
  readonly frames: readonly BlockFrame[];
}

interface HeaderMatch {
  readonly pkg: string | null;
  readonly rawKey?: string;
  readonly isNodeModules?: boolean;
  readonly containerKind?: "depContainer" | "metadata";
  readonly openAnonymousObject?: boolean;
  readonly criticalFlag?: string;
  readonly rawFlag?: string;
}

interface BlockLockfileSpec {
  readonly kind: LockfileKind;
  readonly matchPackageHeader: (body: string, inFundingArray?: boolean) => HeaderMatch | undefined;
  readonly matchVersion: (body: string) => string | null;
  readonly matchMeta: (body: string) => { readonly detail: string; readonly source?: string } | null;
  readonly resolveContextFromBlob?: (headLines: readonly string[], newStartLine: number) => BlockContext;
  readonly buildHunkContexts?: (
    blobLines: readonly string[],
    startLines: readonly number[],
  ) => Map<number, BlockContext>;
}

export type BlockEntryState =
  | { readonly status: "none" }
  | { readonly status: "active"; readonly frames: readonly BlockFrame[] };

export type BlockEntryEvent =
  | { readonly type: "reset"; readonly frames: readonly BlockFrame[] }
  | {
      readonly type: "header";
      readonly pkg: string | null;
      readonly rawKey?: string;
      readonly isNodeModules?: boolean;
      readonly containerKind?: "depContainer" | "metadata";
      readonly stackAware?: boolean;
    }
  | { readonly type: "openFundingArray" }
  | { readonly type: "closeFundingArray" }
  | { readonly type: "openAnonymousObject" }
  | { readonly type: "closeObject" }
  | { readonly type: "version"; readonly version: string }
  | { readonly type: "pendingSource"; readonly source: string };

const BLOCK_ENTRY_NONE: BlockEntryState = { status: "none" };

function topBlockFrame(state: BlockEntryState): BlockFrame | null {
  return state.status === "active" && state.frames.length > 0
    ? state.frames[state.frames.length - 1]!
    : null;
}

function enclosingPackageName(state: BlockEntryState): string | null {
  if (state.status !== "active") return null;
  for (let i = state.frames.length - 1; i >= 0; i -= 1) {
    const frame = state.frames[i]!;
    if (frame.kind === "package") return frame.name;
  }
  return null;
}

function replaceTopPackageFrame(
  state: BlockEntryState,
  update: (frame: Extract<BlockFrame, { readonly kind: "package" }>) => Extract<BlockFrame, { readonly kind: "package" }>,
): BlockEntryState {
  if (state.status !== "active" || state.frames.length === 0) return state;
  const top = state.frames[state.frames.length - 1]!;
  if (top.kind !== "package") return state;
  return {
    status: "active",
    frames: [...state.frames.slice(0, -1), update(top)],
  };
}

export function transitionBlockEntry(
  state: BlockEntryState,
  event: BlockEntryEvent,
): BlockEntryState {
  switch (event.type) {
    case "reset":
      return event.frames.length > 0 ? { status: "active", frames: event.frames } : BLOCK_ENTRY_NONE;
    case "openFundingArray": {
      const existing = state.status === "active" ? state.frames : [];
      const top = existing.length > 0 ? existing[existing.length - 1]! : null;
      if (top?.kind !== "package") return state;
      return { status: "active", frames: [...existing, { kind: "fundingArray" }] };
    }
    case "closeFundingArray": {
      if (state.status !== "active" || state.frames.length === 0) return state;
      const top = state.frames[state.frames.length - 1]!;
      if (top.kind !== "fundingArray") return state;
      const nextFrames = state.frames.slice(0, -1);
      return nextFrames.length > 0 ? { status: "active", frames: nextFrames } : BLOCK_ENTRY_NONE;
    }
    case "openAnonymousObject": {
      const existing = state.status === "active" ? state.frames : [];
      const top = existing.length > 0 ? existing[existing.length - 1]! : null;
      if (top?.kind !== "fundingArray") return state;
      return { status: "active", frames: [...existing, { kind: "metadata" }] };
    }
    case "header": {
      const existing = state.status === "active" ? state.frames : [];
      const top = existing.length > 0 ? existing[existing.length - 1]! : null;
      // Directly under a v1/v2 `dependencies` container, EVERY keyed object is a package
      // (including packages named `os`, `bin`, `man`, `exports`, or `packages`).
      if (event.stackAware && top?.kind === "depContainer" && event.rawKey && event.rawKey.length > 0) {
        const pkgName = event.rawKey.replace(/^node_modules\//, "");
        return {
          status: "active",
          frames: [
            ...existing,
            { kind: "package", name: pkgName, version: null, isNodeModules: true },
          ],
        };
      }
      if (event.containerKind !== undefined) {
        if (top?.kind === "metadata") {
          return { status: "active", frames: [...existing, { kind: "metadata" }] };
        }
        return { status: "active", frames: [...existing, { kind: event.containerKind }] };
      }
      if (event.pkg === null) return BLOCK_ENTRY_NONE;
      if (event.stackAware && (top?.kind === "metadata" || top?.kind === "package") && !event.isNodeModules) {
        return { status: "active", frames: [...existing, { kind: "metadata" }] };
      }
      const nextFrame: Extract<BlockFrame, { readonly kind: "package" }> = {
        kind: "package",
        name: event.pkg,
        version: null,
        ...(event.isNodeModules ? { isNodeModules: true } : {}),
      };
      return { status: "active", frames: [nextFrame] };
    }
    case "closeObject": {
      if (state.status !== "active" || state.frames.length === 0) return BLOCK_ENTRY_NONE;
      const top = state.frames[state.frames.length - 1]!;
      if (top.kind === "fundingArray") return state;
      const nextFrames = state.frames.slice(0, -1);
      return nextFrames.length > 0 ? { status: "active", frames: nextFrames } : BLOCK_ENTRY_NONE;
    }
    case "version":
      return replaceTopPackageFrame(state, (frame) => ({
        kind: "package",
        name: frame.name,
        version: event.version,
        ...(frame.isNodeModules ? { isNodeModules: true } : {}),
      }));
    case "pendingSource":
      return replaceTopPackageFrame(state, (frame) =>
        frame.version === null ? { ...frame, pendingSource: event.source } : frame,
      );
  }
}

function advancePackageLockBlobLine(state: BlockEntryState, rawLine: string): BlockEntryState {
  const line = rawLine.replace(/\r$/, "");
  if (line.length > MAX_PARSEABLE_LINE_LENGTH) return state;
  const trimmedEnd = line.trimEnd();
  if (/^\s*"funding"\s*:\s*\[$/.test(trimmedEnd)) {
    return transitionBlockEntry(state, { type: "openFundingArray" });
  }
  const top = topBlockFrame(state);
  if (top?.kind === "fundingArray" && /^\s*\],?$/.test(trimmedEnd)) {
    return transitionBlockEntry(state, { type: "closeFundingArray" });
  }
  if (/^\s*\},?$/.test(trimmedEnd)) {
    return transitionBlockEntry(state, { type: "closeObject" });
  }
  const header = PACKAGE_LOCK_SPEC.matchPackageHeader(line, top?.kind === "fundingArray");
  if (header !== undefined) {
    if (header.openAnonymousObject) {
      return transitionBlockEntry(state, { type: "openAnonymousObject" });
    }
    return transitionBlockEntry(state, {
      type: "header",
      pkg: header.pkg,
      ...(header.rawKey !== undefined ? { rawKey: header.rawKey } : {}),
      ...(header.isNodeModules ? { isNodeModules: true } : {}),
      ...(header.containerKind !== undefined ? { containerKind: header.containerKind } : {}),
      stackAware: true,
    });
  }
  if (top?.kind === "package") {
    const version = PACKAGE_LOCK_SPEC.matchVersion(line);
    if (version !== null) return transitionBlockEntry(state, { type: "version", version });
  }
  return state;
}

function buildPackageLockHunkContexts(
  blobLines: readonly string[],
  startLines: readonly number[],
): Map<number, BlockContext> {
  const contexts = new Map<number, BlockContext>();
  if (startLines.length === 0) return contexts;
  const needed = new Set(startLines);
  let maxStart = 0;
  for (const s of needed) {
    if (s > maxStart) maxStart = s;
  }
  let state: BlockEntryState = BLOCK_ENTRY_NONE;
  const limit = Math.min(maxStart - 1, blobLines.length);
  for (let i = 0; i < limit; i += 1) {
    const oneBased = i + 1;
    if (needed.has(oneBased)) {
      contexts.set(oneBased, { frames: state.status === "active" ? state.frames : [] });
    }
    state = advancePackageLockBlobLine(state, blobLines[i]!);
  }
  const finalContext: BlockContext = { frames: state.status === "active" ? state.frames : [] };
  for (const s of needed) {
    if (!contexts.has(s)) contexts.set(s, finalContext);
  }
  return contexts;
}

function parseBlockLockfileHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  spec: BlockLockfileSpec,
  headLines: readonly string[] | null,
  baseLines: readonly string[] | null,
): void {
  let headContexts: Map<number, BlockContext> | null = null;
  let baseContexts: Map<number, BlockContext> | null = null;
  if (spec.buildHunkContexts && (headLines || baseLines)) {
    const oldStarts: number[] = [];
    const newStarts: number[] = [];
    for (const line of hunkLines) {
      const hm = HUNK_HEADER.exec(line);
      if (hm) {
        oldStarts.push(Number.parseInt(hm[1]!, 10));
        newStarts.push(Number.parseInt(hm[2]!, 10));
      }
    }
    headContexts = headLines ? spec.buildHunkContexts(headLines, newStarts) : null;
    baseContexts = baseLines ? spec.buildHunkContexts(baseLines, oldStarts) : null;
  }
  let oldEntry: BlockEntryState = BLOCK_ENTRY_NONE;
  let newEntry: BlockEntryState = BLOCK_ENTRY_NONE;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const newStart = Number.parseInt(hunkMatch[2]!, 10);
      const newResolved = headContexts
        ? headContexts.get(newStart) ?? { frames: [] }
        : headLines && spec.resolveContextFromBlob
          ? spec.resolveContextFromBlob(headLines, newStart)
          : { frames: [] };
      const oldResolved = baseContexts
        ? baseContexts.get(oldStart) ?? newResolved
        : baseLines && spec.resolveContextFromBlob
          ? spec.resolveContextFromBlob(baseLines, oldStart)
          : newResolved;
      oldEntry = transitionBlockEntry(oldEntry, { type: "reset", frames: oldResolved.frames });
      newEntry = transitionBlockEntry(newEntry, { type: "reset", frames: newResolved.frames });
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    if (body.length > MAX_PARSEABLE_LINE_LENGTH) {
      if (prefix === "-" || prefix === "+") {
        acc.flaggedRaw.add(`! oversized lockfile line (${prefix}, ${body.length} chars): ${sanitizeToken(body)}`);
      }
      continue;
    }
    if (spec.kind === "package-lock.json") {
      const trimmedEnd = body.trimEnd();
      if (/^\s*"funding"\s*:\s*\[$/.test(trimmedEnd)) {
        const openEvent: BlockEntryEvent = { type: "openFundingArray" };
        if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, openEvent);
        if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, openEvent);
        continue;
      }
      const oldTop = topBlockFrame(oldEntry);
      const newTop = topBlockFrame(newEntry);
      if ((oldTop?.kind === "fundingArray" || newTop?.kind === "fundingArray") && /^\s*\],?$/.test(trimmedEnd)) {
        const closeEvent: BlockEntryEvent = { type: "closeFundingArray" };
        if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, closeEvent);
        if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, closeEvent);
        continue;
      }
      if (/^\s*\},?$/.test(trimmedEnd)) {
        const closeObj: BlockEntryEvent = { type: "closeObject" };
        if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, closeObj);
        if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, closeObj);
        continue;
      }
    }
    const oldTopFrame = topBlockFrame(oldEntry);
    const newTopFrame = topBlockFrame(newEntry);
    const oldInFunding = oldTopFrame?.kind === "fundingArray";
    const newInFunding = newTopFrame?.kind === "fundingArray";
    const activeInFunding = prefix === "-" ? oldInFunding : prefix === "+" ? newInFunding : oldInFunding || newInFunding;
    const header = spec.matchPackageHeader(body, activeInFunding);
    if (header !== undefined) {
      if (header.openAnonymousObject) {
        const anonEvent: BlockEntryEvent = { type: "openAnonymousObject" };
        if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, anonEvent);
        if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, anonEvent);
        continue;
      }
      const headerEvent: BlockEntryEvent = {
        type: "header",
        pkg: header.pkg,
        ...(header.rawKey !== undefined ? { rawKey: header.rawKey } : {}),
        ...(header.isNodeModules ? { isNodeModules: true } : {}),
        ...(header.containerKind !== undefined ? { containerKind: header.containerKind } : {}),
        ...(spec.kind === "package-lock.json" ? { stackAware: true } : {}),
      };
      if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, headerEvent);
      if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, headerEvent);
      if (prefix === "+" && header.criticalFlag) acc.criticalFlags.add(header.criticalFlag);
      else if ((prefix === "-" || prefix === "+") && header.rawFlag) acc.flaggedRaw.add(header.rawFlag);
      if ((prefix === "-" || prefix === "+") && header.pkg === null && NOTABLE_DIRECTIVE_PATTERN.test(body)) {
        recordDirective(acc, prefix, body);
      }
      continue;
    }
    const oldPkgFrame = oldTopFrame?.kind === "package" ? oldTopFrame : null;
    const newPkgFrame = newTopFrame?.kind === "package" ? newTopFrame : null;
    const oldPkg = oldPkgFrame?.name ?? null;
    const newPkg = newPkgFrame?.name ?? null;
    const oldVer = oldPkgFrame?.version ?? null;
    const newVer = newPkgFrame?.version ?? null;
    const inNonPackageContainer =
      prefix === "-"
        ? oldTopFrame !== null && oldTopFrame.kind !== "package"
        : prefix === "+"
          ? newTopFrame !== null && newTopFrame.kind !== "package"
          : oldTopFrame !== null && oldTopFrame.kind !== "package" && newTopFrame !== null && newTopFrame.kind !== "package";
    if (inNonPackageContainer) {
      if (prefix === "-" || prefix === "+") {
        const enclosing = prefix === "-" ? enclosingPackageName(oldEntry) : enclosingPackageName(newEntry);
        recordUnhandledLine(acc, prefix, body, enclosing);
      }
      continue;
    }
    if (
      spec.kind === "package-lock.json" &&
      newPkgFrame !== null &&
      newPkgFrame.isNodeModules === true &&
      (prefix === "+" || (prefix === " " && oldPkg !== newPkg))
    ) {
      const nameMatch = /^\s*"name"\s*:\s*"((?:[^"\\]|\\.)*)",?$/.exec(body.trimEnd());
      if (nameMatch) {
        const declaredName = nameMatch[1]!;
        const expectedLeaf = expectedPackageLeaf(newPkgFrame.name);
        if (declaredName.includes("\\") || declaredName !== expectedLeaf) {
          acc.criticalFlags.add(
            `! ${sanitizeToken(newPkgFrame.name)}: name field substitutes ${sanitizeToken(declaredName)} (for ${sanitizeToken(expectedLeaf)})`,
          );
        }
        continue;
      }
    }
    const version = spec.matchVersion(body);
    if (version !== null) {
      if ((prefix === "-" && oldPkg === null) || (prefix === "+" && newPkg === null)) {
        recordUnhandledLine(acc, prefix, body, null);
        continue;
      }
      const prevOldPending = oldPkgFrame?.pendingSource;
      const prevNewPending = newPkgFrame?.pendingSource;
      const versionEvent: BlockEntryEvent = { type: "version", version };
      if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, versionEvent);
      if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, versionEvent);
      recordVersionLine(acc, prefix, oldPkg, newPkg, version);
      // If a crafted lockfile put `resolved`/`resolution` before `version`, re-classify it now with the declared version.
      if (prefix !== "+" && prevOldPending !== undefined && oldPkg !== null) {
        recordSource(acc.removedSources, oldPkg, prevOldPending, spec.kind, true, version);
      }
      if (prefix !== "-" && prevNewPending !== undefined && newPkg !== null) {
        recordSource(acc.addedSources, newPkg, prevNewPending, spec.kind, true, version);
      }
      // Lockfile v1 package-lock.json stores non-semver tarball/git/shorthand sources directly in `"version"`.
      if (
        spec.kind === "package-lock.json" &&
        !CLEAN_SEMVER_VERSION.test(version) &&
        (prefix === "-" ? oldPkg !== null : prefix === "+" ? newPkg !== null : oldPkg !== newPkg)
      ) {
        recordSourceLine(acc, prefix, oldPkg, newPkg, version, spec.kind);
      }
      continue;
    }
    const meta = spec.matchMeta(body);
    if (meta !== null) {
      if (prefix === "-" || prefix === "+") {
        const active = prefix === "-" ? oldPkgFrame : newPkgFrame;
        recordMeta(
          prefix === "-" ? acc.removedMeta : acc.addedMeta,
          active?.name ?? null,
          active?.version ?? null,
          meta.detail,
        );
      }
      if (meta.source !== undefined) {
        recordSourceLine(acc, prefix, oldPkg, newPkg, meta.source, spec.kind, oldVer, newVer);
        const pendingEvent: BlockEntryEvent = { type: "pendingSource", source: meta.source };
        if (prefix !== "+") oldEntry = transitionBlockEntry(oldEntry, pendingEvent);
        if (prefix !== "-") newEntry = transitionBlockEntry(newEntry, pendingEvent);
      }
      continue;
    }
    if (prefix === "-" || prefix === "+") {
      recordUnhandledLine(acc, prefix, body, prefix === "-" ? oldPkg : newPkg);
    }
  }
}

const PACKAGE_LOCK_SPEC: BlockLockfileSpec = {
  kind: "package-lock.json",
  matchPackageHeader(body, inFundingArray = false) {
    const trimmedEnd = body.trimEnd();
    const match = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s*\{$/.exec(trimmedEnd);
    if (match) {
      const key = match[1]!;
      if (key.includes("\\")) {
        return {
          pkg: null,
          criticalFlag: `! escaped package-lock key: ${sanitizeToken(body)}`,
          rawFlag: `! escaped package-lock key: ${sanitizeToken(body)}`,
        };
      }
      if (key.length === 0 || key === "packages") return { pkg: null, rawKey: key };
      if (key === "dependencies") return { pkg: null, rawKey: key, containerKind: "depContainer" };
      if (PACKAGE_LOCK_META_KEYS.has(key)) return { pkg: null, rawKey: key, containerKind: "metadata" };
      const isNodeModules = /(?:^|\/)node_modules\//.test(key);
      return {
        pkg: key.replace(/^node_modules\//, ""),
        rawKey: key,
        ...(isNodeModules ? { isNodeModules: true } : {}),
      };
    }
    if (trimmedEnd === "{") return { pkg: null };
    if (inFundingArray && /^\s+\{$/.test(trimmedEnd)) {
      return { pkg: null, openAnonymousObject: true };
    }
    // Non-canonical JSON openers (`"node_modules/evil":` on its own line, indented standalone `{`, or non-empty `{ ... }` inline object):
    // reset active package so following fields cannot be misattributed to the previous package, and flag.
    if (
      /^\s+\{$/.test(trimmedEnd) ||
      /^\s*"(?:[^"\\]|\\.)*"\s*:$/.test(trimmedEnd) ||
      /^\s*"(?:[^"\\]|\\.)*"\s*:\s*\{\s*[^}\s]/.test(trimmedEnd)
    ) {
      return {
        pkg: null,
        rawFlag: `! non-canonical package-lock opener: ${sanitizeToken(body)}`,
      };
    }
    return undefined;
  },
  matchVersion: (body) => /^\s*"version"\s*:\s*"([^"]+)",?$/.exec(body.trimEnd())?.[1] ?? null,
  matchMeta(body) {
    const match = /^\s*"(resolved|integrity)"\s*:\s*"((?:[^"\\]|\\.)*)",?$/.exec(body.trimEnd());
    if (!match) return null;
    return {
      detail: `${match[1]}: "${match[2]}"`,
      ...(match[1] === "resolved" ? { source: match[2]! } : {}),
    };
  },
  buildHunkContexts: buildPackageLockHunkContexts,
};

/** Resolve the target package name of a Yarn selector, unwrapping `alias@npm:target@range` aliases. */
function extractYarnSelectorTarget(selector: string): string {
  const atIndex = selector.indexOf("@", 1);
  if (atIndex <= 0) return "";
  const name = selector.slice(0, atIndex).trim();
  const range = selector.slice(atIndex + 1).trim();
  if (range.startsWith("npm:")) {
    const npmSpec = range.slice(4);
    const targetAt = npmSpec.indexOf("@", 1);
    if (targetAt > 0) return npmSpec.slice(0, targetAt).trim();
  }
  return name;
}

/** Parse every selector in a Yarn header line and flag headers mixing distinct target package names. */
function parseYarnHeaderSelectors(headerBody: string): HeaderMatch {
  const trimmed = headerBody.slice(0, -1).trim();
  if (trimmed === "__metadata" || trimmed.length === 0) return { pkg: null };
  const unwrapped =
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))) &&
    trimmed.length >= 2
      ? trimmed.slice(1, -1)
      : trimmed;
  const distinctNames: string[] = [];
  const seen = new Set<string>();
  for (const rawPart of unwrapped.split(",")) {
    const selector = rawPart.trim().replace(/^['"]|['"]$/g, "");
    if (selector.length === 0) continue;
    const name = extractYarnSelectorTarget(selector);
    if (name.length === 0) {
      return {
        pkg: distinctNames[0] ?? null,
        criticalFlag: `! malformed yarn header: ${sanitizeToken(headerBody)}`,
      };
    }
    if (!seen.has(name)) {
      seen.add(name);
      distinctNames.push(name);
    }
  }
  if (distinctNames.length === 0) return { pkg: null };
  if (distinctNames.length > 1) {
    return {
      pkg: distinctNames[0]!,
      criticalFlag: `! mixed yarn header (${distinctNames.map(sanitizeToken).join(", ")}): ${sanitizeToken(headerBody)}`,
    };
  }
  return { pkg: distinctNames[0]! };
}

const YARN_LOCK_SPEC: BlockLockfileSpec = {
  kind: "yarn.lock",
  matchPackageHeader(body) {
    if (body.length > 0 && !body.startsWith(" ") && !body.startsWith("\t") && !body.startsWith("#")) {
      const headerMatch = /^(.+?):\s*(?:#.*)?$/.exec(body);
      if (!headerMatch) {
        return { pkg: null, criticalFlag: `! malformed yarn header: ${sanitizeToken(body)}` };
      }
      return parseYarnHeaderSelectors(`${headerMatch[1]!}:`);
    }
    return undefined;
  },
  matchVersion: (body) => /^  version:?\s+"?([^"\s]+)"?\s*$/.exec(body)?.[1] ?? null,
  matchMeta(body) {
    const match = /^  (resolved|resolution|integrity|checksum):?\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s]+)\s*$/.exec(body);
    if (!match) return null;
    const field = match[1]!;
    return {
      detail: body.trim(),
      ...(field === "resolved" || field === "resolution" ? { source: match[2]! } : {}),
    };
  },
  resolveContextFromBlob(headLines, newStartLine) {
    let ver: string | null = null;
    for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
      const line = headLines[i]!.replace(/\r$/, "");
      if (ver === null) {
        const vm = /^  version:?\s+"?([^"\s]+)"?\s*$/.exec(line);
        if (vm) ver = vm[1]!;
      }
      if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("\t") && !line.startsWith("#")) {
        const headerMatch = /^(.+?):\s*(?:#.*)?$/.exec(line);
        const pkg = headerMatch ? parseYarnHeaderSelectors(`${headerMatch[1]!}:`).pkg : null;
        return {
          frames: pkg !== null ? [{ kind: "package", name: pkg, version: ver }] : [],
        };
      }
    }
    return { frames: [] };
  },
};

const CARGO_LOCK_SPEC: BlockLockfileSpec = {
  kind: "Cargo.lock",
  matchPackageHeader(body) {
    const trimmed = body.trim();
    if (trimmed === "[[package]]") return { pkg: null };
    const match = /^name\s*=\s*"([^"]+)"\s*$/.exec(trimmed);
    return match ? { pkg: match[1]! } : undefined;
  },
  matchVersion: (body) => /^version\s*=\s*"([^"]+)"\s*$/.exec(body.trim())?.[1] ?? null,
  matchMeta(body) {
    const trimmed = body.trim();
    const match = /^(source|checksum)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(trimmed);
    if (!match) return null;
    return {
      detail: trimmed,
      ...(match[1] === "source" ? { source: match[2]! } : {}),
    };
  },
  resolveContextFromBlob(headLines, newStartLine) {
    let pkg: string | null = null;
    let ver: string | null = null;
    for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
      const trimmed = headLines[i]!.replace(/\r$/, "").trim();
      if (trimmed === "[[package]]") {
        return {
          frames: pkg !== null ? [{ kind: "package", name: pkg, version: ver }] : [],
        };
      }
      if (ver === null) {
        const vm = /^version\s*=\s*"([^"]+)"\s*$/.exec(trimmed);
        if (vm) ver = vm[1]!;
      }
      if (pkg === null) {
        const nm = /^name\s*=\s*"([^"]+)"\s*$/.exec(trimmed);
        if (nm) pkg = nm[1]!;
      }
    }
    return {
      frames: pkg !== null ? [{ kind: "package", name: pkg, version: ver }] : [],
    };
  },
};

function stripTrailingPeerSuffix(spec: string): string {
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

/** Extract the target package name when a pnpm dependency value aliases another package (`evil@1.0.0`, `/evil/1.0.0`, `npm:evil@^1.0.0`). */
function extractPnpmAliasTarget(rawValue: string): string | null {
  const cleaned = rawValue.trim().replace(/^['"]|['"]$/g, "");
  const paren = cleaned.indexOf("(");
  const core = (paren >= 0 ? cleaned.slice(0, paren) : cleaned).trim();
  if (core.length === 0 || /^(?:workspace:|link:|file:|https?:\/\/|git\+)/i.test(core)) return null;
  const withoutNpm = core.startsWith("npm:") ? core.slice(4) : core;
  const hadLeadingSlash = withoutNpm.startsWith("/");
  const withoutSlash = hadLeadingSlash ? withoutNpm.slice(1) : withoutNpm;
  let minSep = 1;
  if (withoutSlash.startsWith("@")) {
    const slash = withoutSlash.indexOf("/");
    if (slash <= 1) return null;
    minSep = slash + 2;
  }
  const at = withoutSlash.indexOf("@", minSep);
  const slashSep = at < minSep && hadLeadingSlash ? withoutSlash.indexOf("/", minSep) : -1;
  const sep = at >= minSep ? at : slashSep;
  if (sep < minSep) return null;
  const target = withoutSlash.slice(0, sep);
  return target.length > 0 && !/^\d+\./.test(target) ? target : null;
}

type PnpmKeyParseResult =
  | { readonly kind: "ignore" }
  | { readonly kind: "package"; readonly name: string; readonly version: string; readonly source?: string }
  | { readonly kind: "unparsed"; readonly rawKey: string };

function extractPnpmTwoSpaceHeader(
  body: string,
  inPackageSection: boolean,
):
  | { readonly kind: "ignore" }
  | { readonly kind: "key"; readonly rawKey: string }
  | { readonly kind: "unparsed"; readonly rawKey: string } {
  if (!/^  \S/.test(body)) return { kind: "ignore" };
  const trimmed = body.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return { kind: "ignore" };

  let keyPart: string;
  let afterColon: string;
  const quote = trimmed[0];
  if (quote === "'" || quote === '"') {
    let close = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (quote === '"' && trimmed[i] === "\\") {
        i += 1;
        continue;
      }
      if (trimmed[i] === quote) {
        if (quote === "'" && trimmed[i + 1] === "'") {
          i += 1;
          continue;
        }
        close = i;
        break;
      }
    }
    if (close <= 0 || trimmed[close + 1] !== ":") {
      return inPackageSection ? { kind: "unparsed", rawKey: trimmed } : { kind: "ignore" };
    }
    keyPart = trimmed.slice(1, close);
    afterColon = trimmed.slice(close + 2).trim();
  } else {
    const colonMatch = /:(\s|$)/.exec(trimmed);
    if (!colonMatch) {
      return inPackageSection ? { kind: "unparsed", rawKey: trimmed } : { kind: "ignore" };
    }
    keyPart = trimmed.slice(0, colonMatch.index).trim();
    afterColon = trimmed.slice(colonMatch.index + 1).trim();
  }

  const validTrailing =
    afterColon.length === 0 ||
    afterColon.startsWith("#") ||
    /^\{\}\s*(?:#.*)?$/.test(afterColon);
  if (!validTrailing) {
    return inPackageSection ? { kind: "unparsed", rawKey: trimmed } : { kind: "ignore" };
  }
  if (keyPart.includes("\\")) {
    return { kind: "unparsed", rawKey: trimmed };
  }
  return { kind: "key", rawKey: keyPart };
}

function parsePnpmHeaderKey(body: string, inPackageSection: boolean): PnpmKeyParseResult {
  const extracted = extractPnpmTwoSpaceHeader(body, inPackageSection);
  if (extracted.kind !== "key") return extracted;
  const unquoted = extracted.rawKey;
  if (unquoted.length === 0 || PNPM_META_KEYS.has(unquoted)) return { kind: "ignore" };

  if (/^(?:https?:\/\/|git\+|file:|link:|github\.com\/|codeload\.github\.com\/)/i.test(unquoted)) {
    const cleaned = stripTrailingPeerSuffix(unquoted).trim();
    const ghMatch = /^(github\.com\/[^/]+\/[^/]+)\/(.+)$/.exec(cleaned);
    if (ghMatch) {
      return { kind: "package", name: ghMatch[1]!, version: ghMatch[2]!, source: cleaned };
    }
    return { kind: "package", name: cleaned, version: "(direct)", source: cleaned };
  }

  const hadLeadingSlash = unquoted.startsWith("/");
  const key = hadLeadingSlash ? unquoted.slice(1) : unquoted;
  if (key.length === 0) return { kind: "ignore" };

  const isScoped = key.startsWith("@");
  const scopeSlash = isScoped ? key.indexOf("/") : -1;
  if (isScoped && scopeSlash <= 1) return { kind: "unparsed", rawKey: unquoted };
  const minSep = isScoped ? scopeSlash + 2 : 1;
  const atIndex = key.indexOf("@", minSep);
  const slashIndex = hadLeadingSlash ? key.indexOf("/", minSep) : -1;
  let name = "";
  let rawSpec = "";
  if (hadLeadingSlash && slashIndex >= minSep && (atIndex < minSep || slashIndex < atIndex)) {
    // pnpm v5 `/name/version` or `/name/version_peer@ver` (strip trailing `_...` peer suffix).
    name = key.slice(0, slashIndex);
    const afterSlash = key.slice(slashIndex + 1);
    const peerUnderscore = afterSlash.indexOf("_");
    rawSpec = peerUnderscore > 0 ? afterSlash.slice(0, peerUnderscore) : afterSlash;
  } else if (atIndex >= minSep) {
    name = key.slice(0, atIndex);
    rawSpec = key.slice(atIndex + 1);
    if (!isScoped && !hadLeadingSlash && name.includes("/")) {
      return inPackageSection ? { kind: "unparsed", rawKey: unquoted } : { kind: "ignore" };
    }
  } else if (key.includes("@") || inPackageSection || hadLeadingSlash) {
    return { kind: "unparsed", rawKey: unquoted };
  } else {
    return { kind: "ignore" };
  }

  const version = stripTrailingPeerSuffix(rawSpec).trim();
  if (name.length === 0 || version.length === 0 || version.startsWith("{")) {
    return { kind: "unparsed", rawKey: unquoted };
  }
  return { kind: "package", name, version, source: version };
}

function extractPnpmQuotedFields(body: string, fieldName: string): string[] {
  const re = new RegExp(
    `(?:^|[\\s,{])['"]?${fieldName}['"]?\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^'",}\\s]+))`,
    "g",
  );
  const values: string[] = [];
  for (const match of body.matchAll(re)) {
    const val = match[1] ?? match[2] ?? match[3];
    if (val !== undefined) values.push(val);
  }
  return values;
}

function extractPnpmResolutionSource(body: string): {
  readonly sources: readonly string[];
  readonly isDefaultIntegrity?: boolean;
  readonly nonCanonical?: boolean;
} {
  const tarballs = extractPnpmQuotedFields(body, "tarball");
  const repos = extractPnpmQuotedFields(body, "repo");
  const dirs = extractPnpmQuotedFields(body, "directory").map((dir) => `file:${dir}`);
  const sources = [...tarballs, ...repos, ...dirs];
  const hasEscape = /(?:\\x|\\u)/i.test(body);
  const hasUnmatchedSource = sources.length === 0 && /(?:https?:\/\/|git\+|file:)/i.test(body);
  const nonCanonical = sources.length > 1 || hasEscape || hasUnmatchedSource;
  if (sources.length > 0) {
    return { sources, ...(nonCanonical ? { nonCanonical: true } : {}) };
  }
  if (nonCanonical) return { sources, nonCanonical: true };
  if (/(?:^|[\s,{])['"]?integrity['"]?\s*:/.test(body)) {
    return { sources, isDefaultIntegrity: true };
  }
  return { sources };
}

const PNPM_BENIGN_TOP_SCALAR = /^(?:lockfileVersion|pnpmfileChecksum|packageExtensionsChecksum):\s*\S/;

function matchPnpmTopLevelSection(line: string): string | null {
  // Only plain unescaped identifiers (optional matching quotes, optional trailing comment).
  // Escaped headers such as `"\x70ackages":` deliberately do not match here so they are flagged and keep package parsing active.
  const match = /^(?:([A-Za-z][A-Za-z0-9_-]*)|'([A-Za-z][A-Za-z0-9_-]*)'|"([A-Za-z][A-Za-z0-9_-]*)"):\s*(?:#.*)?$/.exec(line);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

function isPnpmColumnZeroStatement(line: string): boolean {
  return /^\S/.test(line) && !line.startsWith("#") && !/^(?:---|\.\.\.)\s*$/.test(line);
}

export interface PnpmPkgRef {
  readonly name: string;
  readonly version: string;
}

export type PnpmSection =
  | { readonly status: "packages"; readonly pkg: PnpmPkgRef | null; readonly inPeerDeps?: boolean }
  | { readonly status: "importers"; readonly depKey: string | null; readonly inSpecifiers?: boolean }
  | { readonly status: "topDeps"; readonly depKey: string | null }
  | { readonly status: "directive"; readonly name: string }
  | { readonly status: "metadata" }
  | { readonly status: "unknown"; readonly pkg: PnpmPkgRef | null; readonly inPeerDeps?: boolean };

export type PnpmSectionEvent =
  | { readonly type: "reset"; readonly section: PnpmSection }
  | { readonly type: "topHeader"; readonly sectionName: string }
  | { readonly type: "unknownTop" }
  | { readonly type: "depKeyLine"; readonly body: string }
  | { readonly type: "package"; readonly pkg: PnpmPkgRef | null };

const PNPM_UNKNOWN_SECTION: PnpmSection = { status: "unknown", pkg: null };

function pnpmSectionFromHeader(
  sectionName: string,
): { readonly section: PnpmSection; readonly recognized: boolean } {
  if (sectionName === "packages" || sectionName === "snapshots") {
    return { section: { status: "packages", pkg: null }, recognized: true };
  }
  if (PNPM_DIRECTIVE_SECTIONS.has(sectionName)) {
    return { section: { status: "directive", name: sectionName }, recognized: true };
  }
  if (sectionName === "importers") {
    return { section: { status: "importers", depKey: null }, recognized: true };
  }
  if (PNPM_TOP_DEP_SECTIONS.has(sectionName)) {
    return { section: { status: "topDeps", depKey: null }, recognized: true };
  }
  if (PNPM_METADATA_SECTIONS.has(sectionName)) {
    return { section: { status: "metadata" }, recognized: true };
  }
  return { section: PNPM_UNKNOWN_SECTION, recognized: false };
}

function matchPnpmDepKeyLine(body: string, status: "importers" | "topDeps"): string | null {
  const match =
    status === "importers"
      ? /^ {6}(?:'([^']+)'|"([^"]+)"|([^'":\s#]+)):\s*(?:#.*)?$/.exec(body)
      : /^ {2}(?:'([^']+)'|"([^"]+)"|([^'":\s#]+)):\s*(?:#.*)?$/.exec(body);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

export function pnpmSectionTransition(
  section: PnpmSection,
  event: PnpmSectionEvent,
): PnpmSection {
  switch (event.type) {
    case "reset":
      return event.section;
    case "topHeader":
      return pnpmSectionFromHeader(event.sectionName).section;
    case "unknownTop":
      return PNPM_UNKNOWN_SECTION;
    case "depKeyLine": {
      if (section.status === "importers") {
        const key = matchPnpmDepKeyLine(event.body, "importers");
        if (key !== null) {
          return {
            status: "importers",
            depKey: key,
            ...(section.inSpecifiers ? { inSpecifiers: true } : {}),
          };
        }
        if (/^ {4}specifiers:\s*(?:#.*)?$/.test(event.body)) {
          return { status: "importers", depKey: null, inSpecifiers: true };
        }
        if (/^ {2,4}\S/.test(event.body) && !event.body.trimStart().startsWith("#")) {
          return { status: "importers", depKey: null };
        }
      } else if (section.status === "topDeps") {
        const key = matchPnpmDepKeyLine(event.body, "topDeps");
        if (key !== null) return { status: "topDeps", depKey: key };
      } else if (section.status === "packages" || section.status === "unknown") {
        if (/^ {4}(?:peerDependencies|peerDependenciesMeta|engines):\s*(?:#.*)?$/.test(event.body)) {
          return { status: section.status, pkg: section.pkg, inPeerDeps: true };
        }
        if (/^ {4}\S/.test(event.body) && !event.body.trimStart().startsWith("#")) {
          return { status: section.status, pkg: section.pkg };
        }
      }
      return section;
    }
    case "package":
      if (section.status === "packages") return { status: "packages", pkg: event.pkg };
      if (section.status === "unknown") return { status: "unknown", pkg: event.pkg };
      return section;
  }
}

function activePnpmPkg(section: PnpmSection): PnpmPkgRef | null {
  return section.status === "packages" || section.status === "unknown" ? section.pkg : null;
}

/**
 * Precompute the pnpm section/package context immediately preceding each
 * requested 1-indexed hunk start line in a single O(N) forward pass.
 */
function buildPnpmHunkContexts(
  blobLines: readonly string[],
  startLines: readonly number[],
): Map<number, PnpmSection> {
  const contexts = new Map<number, PnpmSection>();
  if (startLines.length === 0) return contexts;
  const needed = new Set(startLines);
  let maxStart = 0;
  for (const s of needed) {
    if (s > maxStart) maxStart = s;
  }
  let state: PnpmSection = PNPM_UNKNOWN_SECTION;
  const limit = Math.min(maxStart - 1, blobLines.length);
  for (let i = 0; i < limit; i += 1) {
    const oneBased = i + 1;
    if (needed.has(oneBased)) contexts.set(oneBased, state);
    const line = blobLines[i]!.replace(/\r$/, "");
    if (line.length > MAX_PARSEABLE_LINE_LENGTH) continue;
    const headerName = matchPnpmTopLevelSection(line);
    if (headerName !== null) {
      state = pnpmSectionTransition(state, { type: "topHeader", sectionName: headerName });
      continue;
    }
    if (isPnpmColumnZeroStatement(line)) {
      state = pnpmSectionTransition(state, { type: "unknownTop" });
      continue;
    }
    if (state.status === "importers" || state.status === "topDeps") {
      state = pnpmSectionTransition(state, { type: "depKeyLine", body: line });
      continue;
    }
    if (state.status === "packages" || state.status === "unknown") {
      const parsed = parsePnpmHeaderKey(line, state.status === "packages");
      if (parsed.kind === "package") {
        state = pnpmSectionTransition(state, {
          type: "package",
          pkg: { name: parsed.name, version: parsed.version },
        });
      } else if (parsed.kind === "unparsed") {
        state = pnpmSectionTransition(state, { type: "package", pkg: null });
      } else {
        state = pnpmSectionTransition(state, { type: "depKeyLine", body: line });
      }
    }
  }
  for (const s of needed) {
    if (!contexts.has(s)) contexts.set(s, state);
  }
  return contexts;
}

function flagPnpmAlias(acc: LockfileAccumulator, depName: string | null, rawValue: string): boolean {
  const target = extractPnpmAliasTarget(rawValue);
  if (target !== null && target !== depName) {
    const dep = depName ? sanitizeToken(depName) : UNKNOWN_PACKAGE;
    acc.criticalFlags.add(
      `! ${dep}: alias substitutes ${sanitizeToken(target)} (${sanitizeToken(rawValue)})`,
    );
    return true;
  }
  return false;
}

/**
 * Record source origins for pnpm dependency `version` values.
 * Returns `true` when a non-default source was recorded, or `false` for plain semver
 * so semver repoints remain visible in `unparsedLineCount`.
 */
function recordPnpmDepValueSource(
  acc: LockfileAccumulator,
  prefix: "-" | "+",
  depName: string | null,
  rawValue: string,
  explicitSource = true,
): boolean {
  const cleaned = rawValue.trim().replace(/^['"]|['"]$/g, "").trim();
  const withoutPeers = stripTrailingPeerSuffix(cleaned).trim();
  if (withoutPeers.length === 0) return false;
  const underscore = withoutPeers.indexOf("_");
  const semverCandidate = underscore > 0 ? withoutPeers.slice(0, underscore) : withoutPeers;
  const target = prefix === "-" ? acc.removedSources : acc.addedSources;
  if (CLEAN_SEMVER_VERSION.test(semverCandidate)) {
    addToMapSet(target, depName ? depName.trim() : UNKNOWN_PACKAGE, "default");
    return false;
  }
  // Self-addressed pnpm v5/v6 key (`/lodash@4.17.21` or `lodash@4.17.21`) whose version is clean semver.
  const aliasTarget = extractPnpmAliasTarget(withoutPeers);
  if (aliasTarget !== null) {
    if (aliasTarget !== depName) return true;
    const stripped = withoutPeers.replace(/^npm:/, "").replace(/^\//, "");
    const verPart = stripped.slice(aliasTarget.length + 1);
    const verCore = verPart.indexOf("_") > 0 ? verPart.slice(0, verPart.indexOf("_")) : verPart;
    if (CLEAN_SEMVER_VERSION.test(verCore)) {
      addToMapSet(target, depName ? depName.trim() : UNKNOWN_PACKAGE, "default");
      return false;
    }
  }
  // Fail closed on unrecognized values (or URL/path/escape tokens when `explicitSource === false`).
  const origin = classifySourceOrigin(withoutPeers, "pnpm-lock.yaml", depName, explicitSource);
  if (origin === null) return false;
  addToMapSet(target, depName ? depName.trim() : UNKNOWN_PACKAGE, origin);
  return origin !== "default";
}

function isCanonicalPnpmDepSectionLine(body: string, status: "importers" | "topDeps"): boolean {
  const trimmed = body.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#") || BENIGN_DELIMITER_LINE.test(body)) return true;
  if (matchPnpmDepKeyLine(body, status) !== null) return true;
  if (status === "importers") {
    return (
      /^ {2}[^#\s][^:{]*:\s*(?:\{\}\s*)?(?:#.*)?$/.test(body) ||
      /^ {4}(?:dependencies|devDependencies|optionalDependencies|peerDependencies|peerDependenciesMeta|dependenciesMeta|specifiers):\s*(?:\{\}\s*)?(?:#.*)?$/.test(body) ||
      /^ {4}publishDirectory:\s*\S/.test(body) ||
      /^ {8}(?:optional|injected|publishDirectory):\s*\S/.test(body)
    );
  }
  return false;
}

function checkPnpmDepLine(
  acc: LockfileAccumulator,
  prefix: "-" | "+",
  body: string,
  section: PnpmSection,
): boolean {
  if (prefix === "+" && /:\s*\{\s*[^}\s]/.test(body)) {
    if (
      section.status === "importers" ||
      section.status === "topDeps" ||
      /^\s*(?:dependencies|optionalDependencies|devDependencies|peerDependencies)\s*:/.test(body)
    ) {
      acc.flaggedRaw.add(`! non-canonical pnpm dependency line (+): ${sanitizeToken(body)}`);
      return true;
    }
  }
  if (section.status === "importers") {
    const iv = /^ {8}['"]?(version|specifier)['"]?\s*:\s*(.+?)\s*$/.exec(body);
    if (iv) {
      const aliased = prefix === "+" ? flagPnpmAlias(acc, section.depKey, iv[2]!) : false;
      if (iv[1] === "version") {
        const recordedNonDefault = recordPnpmDepValueSource(acc, prefix, section.depKey, iv[2]!);
        return aliased || recordedNonDefault;
      }
      return aliased;
    }
    if (matchPnpmDepKeyLine(body, "importers") === null) {
      const v5Imp = /^ {6}['"]?([^'":\s]+)['"]?:\s*(\S.*)$/.exec(body);
      if (v5Imp && !v5Imp[2]!.startsWith("#")) {
        const aliased = prefix === "+" ? flagPnpmAlias(acc, v5Imp[1]!, v5Imp[2]!) : false;
        const recordedNonDefault = section.inSpecifiers
          ? false
          : recordPnpmDepValueSource(acc, prefix, v5Imp[1]!, v5Imp[2]!);
        return aliased || recordedNonDefault;
      }
    }
    if (prefix === "+" && !isCanonicalPnpmDepSectionLine(body, "importers")) {
      acc.flaggedRaw.add(`! non-canonical pnpm dependency line (+): ${sanitizeToken(body)}`);
      return true;
    }
    return false;
  }
  if (section.status === "topDeps") {
    const v6 = /^ {4}['"]?(version|specifier)['"]?\s*:\s*(.+?)\s*$/.exec(body);
    if (v6) {
      const aliased = prefix === "+" ? flagPnpmAlias(acc, section.depKey, v6[2]!) : false;
      if (v6[1] === "version") {
        const recordedNonDefault = recordPnpmDepValueSource(acc, prefix, section.depKey, v6[2]!);
        return aliased || recordedNonDefault;
      }
      return aliased;
    }
    if (matchPnpmDepKeyLine(body, "topDeps") === null) {
      const v5 = /^ {2}['"]?([^'":\s]+)['"]?:\s*(\S.*)$/.exec(body);
      if (v5 && !v5[2]!.startsWith("#") && !PNPM_META_KEYS.has(v5[1]!)) {
        const aliased = prefix === "+" ? flagPnpmAlias(acc, v5[1]!, v5[2]!) : false;
        const recordedNonDefault = recordPnpmDepValueSource(acc, prefix, v5[1]!, v5[2]!);
        return aliased || recordedNonDefault;
      }
    }
    if (prefix === "+" && !isCanonicalPnpmDepSectionLine(body, "topDeps")) {
      acc.flaggedRaw.add(`! non-canonical pnpm dependency line (+): ${sanitizeToken(body)}`);
      return true;
    }
    return false;
  }
  if (
    (section.status === "packages" || section.status === "unknown") &&
    section.inPeerDeps === true
  ) {
    return false;
  }
  const depMap = /^ {6}['"]?([^'":\s]+)['"]?:\s*(\S.*)$/.exec(body);
  if (depMap && !depMap[2]!.startsWith("#") && !PNPM_META_KEYS.has(depMap[1]!)) {
    const aliased = prefix === "+" ? flagPnpmAlias(acc, depMap[1]!, depMap[2]!) : false;
    const recordedNonDefault = recordPnpmDepValueSource(acc, prefix, depMap[1]!, depMap[2]!, false);
    return aliased || recordedNonDefault;
  }
  return false;
}

function parsePnpmLockHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
  baseLines: readonly string[] | null,
): void {
  const metaPattern = /^\s{4,}['"]?(?:resolution|integrity|tarball|commit|repo|directory)['"]?\s*:/;
  const oldStarts: number[] = [];
  const newStarts: number[] = [];
  if (headLines || baseLines) {
    for (const line of hunkLines) {
      const hm = HUNK_HEADER.exec(line);
      if (hm) {
        oldStarts.push(Number.parseInt(hm[1]!, 10));
        newStarts.push(Number.parseInt(hm[2]!, 10));
      }
    }
  }
  const headContexts = headLines ? buildPnpmHunkContexts(headLines, newStarts) : null;
  const baseContexts = baseLines ? buildPnpmHunkContexts(baseLines, oldStarts) : null;
  let oldSection: PnpmSection = PNPM_UNKNOWN_SECTION;
  let newSection: PnpmSection = PNPM_UNKNOWN_SECTION;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const newStart = Number.parseInt(hunkMatch[2]!, 10);
      const newResolved = headContexts?.get(newStart) ?? PNPM_UNKNOWN_SECTION;
      const oldResolved = baseContexts?.get(oldStart) ?? newResolved;
      oldSection = pnpmSectionTransition(oldSection, { type: "reset", section: oldResolved });
      newSection = pnpmSectionTransition(newSection, { type: "reset", section: newResolved });
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    if (body.length > MAX_PARSEABLE_LINE_LENGTH) {
      if (prefix === "-" || prefix === "+") {
        acc.flaggedRaw.add(`! oversized lockfile line (${prefix}, ${body.length} chars): ${sanitizeToken(body)}`);
      }
      continue;
    }
    const topSection = matchPnpmTopLevelSection(body);
    if (topSection !== null) {
      const { recognized } = pnpmSectionFromHeader(topSection);
      const topEvent: PnpmSectionEvent = { type: "topHeader", sectionName: topSection };
      if (prefix !== "+") oldSection = pnpmSectionTransition(oldSection, topEvent);
      if (prefix !== "-") newSection = pnpmSectionTransition(newSection, topEvent);
      if ((prefix === "-" || prefix === "+") && !recognized) {
        acc.flaggedRaw.add(`! non-canonical pnpm top-level line (${prefix}): ${sanitizeToken(body)}`);
      }
      if ((prefix === "-" || prefix === "+") && NOTABLE_DIRECTIVE_PATTERN.test(body)) {
        recordDirective(acc, prefix, body);
      }
      continue;
    }
    if (isPnpmColumnZeroStatement(body)) {
      const unknownEvent: PnpmSectionEvent = { type: "unknownTop" };
      if (prefix !== "+") oldSection = pnpmSectionTransition(oldSection, unknownEvent);
      if (prefix !== "-") newSection = pnpmSectionTransition(newSection, unknownEvent);
      if ((prefix === "-" || prefix === "+") && !PNPM_BENIGN_TOP_SCALAR.test(body)) {
        acc.flaggedRaw.add(`! non-canonical pnpm top-level line (${prefix}): ${sanitizeToken(body)}`);
      }
      continue;
    }
    const depKeyEvent: PnpmSectionEvent = { type: "depKeyLine", body };
    if (prefix !== "+") oldSection = pnpmSectionTransition(oldSection, depKeyEvent);
    if (prefix !== "-") newSection = pnpmSectionTransition(newSection, depKeyEvent);
    const activeSection = prefix === "-" ? oldSection : newSection;
    if (activeSection.status === "directive") {
      if ((prefix === "-" || prefix === "+") && !BENIGN_DELIMITER_LINE.test(body)) {
        recordDirective(acc, prefix, body, activeSection.name);
      }
      continue;
    }
    const inPackageSection = activeSection.status === "packages";
    const allowPackageParsing = inPackageSection || activeSection.status === "unknown";
    if (allowPackageParsing) {
      const header = parsePnpmHeaderKey(body, inPackageSection);
      if (header.kind === "package") {
        const ref: PnpmPkgRef = { name: header.name, version: header.version };
        const pkgEvent: PnpmSectionEvent = { type: "package", pkg: ref };
        if (prefix !== "+") oldSection = pnpmSectionTransition(oldSection, pkgEvent);
        if (prefix !== "-") newSection = pnpmSectionTransition(newSection, pkgEvent);
        if (prefix === "-") {
          recordEntry(acc.removed, ref.name, ref.version);
          if (header.source) recordSource(acc.removedSources, ref.name, header.source, "pnpm-lock.yaml", false);
        } else if (prefix === "+") {
          recordEntry(acc.added, ref.name, ref.version);
          if (header.source) recordSource(acc.addedSources, ref.name, header.source, "pnpm-lock.yaml", false);
        }
        continue;
      }
      if (header.kind === "unparsed") {
        const clearEvent: PnpmSectionEvent = { type: "package", pkg: null };
        if (prefix !== "+") oldSection = pnpmSectionTransition(oldSection, clearEvent);
        if (prefix !== "-") newSection = pnpmSectionTransition(newSection, clearEvent);
        if (prefix === "-" || prefix === "+") {
          acc.flaggedRaw.add(`! unparsed pnpm package key (${prefix}): ${sanitizeToken(header.rawKey)}`);
        }
        continue;
      }
    }
    if (allowPackageParsing && metaPattern.test(body)) {
      const extracted = extractPnpmResolutionSource(body);
      const oldPkg = activePnpmPkg(oldSection);
      const newPkg = activePnpmPkg(newSection);
      if (prefix === "-" || prefix === "+") {
        const active = prefix === "-" ? oldPkg : newPkg;
        recordMeta(prefix === "-" ? acc.removedMeta : acc.addedMeta, active?.name ?? null, active?.version ?? null, body.trim());
        if (extracted.nonCanonical) {
          const label = active?.name ? `${sanitizeToken(active.name)}: ${sanitizeToken(body)}` : sanitizeToken(body);
          acc.flaggedRaw.add(`! non-canonical pnpm resolution (${prefix}): ${label}`);
        }
      }
      if (extracted.sources.length > 0) {
        for (const source of extracted.sources) {
          recordSourceLine(
            acc,
            prefix,
            oldPkg?.name ?? null,
            newPkg?.name ?? null,
            source,
            "pnpm-lock.yaml",
            oldPkg?.version ?? null,
            newPkg?.version ?? null,
          );
        }
      } else if (extracted.isDefaultIntegrity) {
        recordDefaultSourceLine(acc, prefix, oldPkg?.name ?? null, newPkg?.name ?? null);
      }
      continue;
    }
    if (prefix === "-" || prefix === "+") {
      const active = activePnpmPkg(activeSection);
      if (!checkPnpmDepLine(acc, prefix, body, activeSection)) {
        recordUnhandledLine(acc, prefix, body, active?.name ?? null, allowPackageParsing);
      }
    }
  }
}

export function parseLockfileHunks(
  kind: LockfileKind,
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
  baseLines: readonly string[] | null = null,
): void {
  if (kind === "bun.lock") parseBunLockHunks(hunkLines, acc, headLines, baseLines);
  else if (kind === "package-lock.json") parseBlockLockfileHunks(hunkLines, acc, PACKAGE_LOCK_SPEC, headLines, baseLines);
  else if (kind === "pnpm-lock.yaml") parsePnpmLockHunks(hunkLines, acc, headLines, baseLines);
  else if (kind === "yarn.lock") parseBlockLockfileHunks(hunkLines, acc, YARN_LOCK_SPEC, headLines, baseLines);
  else parseBlockLockfileHunks(hunkLines, acc, CARGO_LOCK_SPEC, headLines, baseLines);
}
