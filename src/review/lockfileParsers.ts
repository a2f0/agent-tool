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

export const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
export const MAX_NOTABLE_DIRECTIVES = 10;
export const MAX_SECONDARY_RAW_FLAGS = 20;
export const MAX_INDIVIDUAL_PER_ORIGIN = 5;
export const MAX_INDIVIDUAL_INTEGRITY_ALERTS = 20;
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

const PNPM_DIRECTIVE_SECTIONS = new Set(["overrides", "patchedDependencies"]);
const PNPM_TOP_DEP_SECTIONS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);
const PNPM_METADATA_SECTIONS = new Set([
  "settings",
  "specifiers",
  "time",
  "catalogs",
  "catalog",
  "ignoredOptionalDependencies",
  "neverBuiltDependencies",
  "onlyBuiltDependencies",
  "peerDependencyRules",
  "sideEffectsCache",
]);
const GIT_TARBALL_HOSTS = new Set(["github.com", "codeload.github.com", "gitlab.com", "bitbucket.org"]);

const NOTABLE_DIRECTIVE_PATTERN =
  /(?:^\s*["']?(?:trustedDependencies|overrides|patchedDependencies|resolutions|requiresBuild|hasInstallScript|preinstall|postinstall|prepare)["']?\s*:|^\s*"link"\s*:\s*true\b)/;

/** Matches ONLY one complete benign metadata field on the entire line (never a multi-field line). */
const SINGLE_BENIGN_METADATA_LINE =
  /^\s*(?:"(?:url|deprecated|homepage|bugs|repository|funding|email|type|license|description|author|readme)":\s*(?:"(?:[^"\\]|\\.)*"|true|false|null|\d+)\s*,?|(?:url|deprecated|homepage|bugs|repository|funding|email|type|license|description|author|readme):\s*(?:'[^']*'|"[^"]*"|[^\s,{][^,{]*))\s*$/;

/** Detects smuggled/non-canonical resolution, integrity, URL, or JSON-escaped lines inside package entries. */
const NON_CANONICAL_SECURITY_HINT =
  /(?:["']?(?:resolved|resolution|integrity|tarball|checksum|source)["']?\s*[:=\s]|https?:\/\/|git\+|file:|\\u[0-9a-f]{4})/i;

const BUN_DIRECTIVE_BLOCK_OPENER =
  /^(\s*)"(trustedDependencies|overrides|patchedDependencies)":\s*([\[{])(.*)$/;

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
): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.host.toLowerCase();
    const isDefaultHost =
      parsed.protocol === "https:" &&
      (host === "registry.npmjs.org" || (kind === "yarn.lock" && host === "registry.yarnpkg.com"));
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
          const urlPkg =
            first.startsWith("@") && !first.includes("/") && parts.length >= 3
              ? `${first}/${decodeURIComponent(parts[1]!)}`
              : first;
          if (expectedEntryName) {
            const expectedLeaf = expectedPackageLeaf(expectedEntryName);
            if (urlPkg !== expectedLeaf) {
              return `${parsed.protocol}//${host}/download/${urlPkg} (substitutes ${expectedLeaf})`;
            }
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
          const urlPkg =
            pkgPart.startsWith("@") && !pkgPart.includes("/") && parts.length >= 4
              ? `${pkgPart}/${decodeURIComponent(parts[2]!)}`
              : pkgPart;
          if (expectedEntryName) {
            const expectedLeaf = expectedPackageLeaf(expectedEntryName);
            if (urlPkg !== expectedLeaf) {
              return `${parsed.protocol}//${host}/${urlPkg} (substitutes ${expectedLeaf})`;
            }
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
      try {
        rawPkgPath = decodeURIComponent(parsed.pathname.slice(1, dashSep));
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
    if (at > 0 && !cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
      const locatorPkg = cleaned.slice(0, at);
      const locator = cleaned.slice(at + 1);
      if (expectedEntryName && locatorPkg !== expectedEntryName) {
        return `${cleaned} (substitutes ${expectedEntryName})`;
      }
      if (locator.startsWith("workspace:")) return "default";
      if (locator.startsWith("npm:")) {
        const paramIdx = locator.indexOf("::");
        if (paramIdx === -1) return "default";
        const params = new URLSearchParams(locator.slice(paramIdx + 2));
        const archiveUrls = params.getAll("__archiveUrl");
        const otherParams: string[] = [];
        for (const [k, v] of params.entries()) {
          if (k !== "__archiveUrl") otherParams.push(`${k}=${v}`);
        }
        if (archiveUrls.length === 1 && otherParams.length === 0) {
          return classifySourceOrigin(archiveUrls[0]!, kind, expectedEntryName, true) ?? archiveUrls[0]!;
        }
        if (archiveUrls.length > 0) {
          const classified = archiveUrls.map(
            (url) => classifySourceOrigin(url, kind, expectedEntryName, true) ?? url,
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
  if (cleaned.startsWith("workspace:")) return "default";
  if (cleaned.startsWith("http://") || cleaned.startsWith("https://")) {
    return classifyUrlOrigin(cleaned, kind, expectedEntryName);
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
): void {
  const origin = classifySourceOrigin(rawSource, kind, rawName, explicitSource);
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

/** Record a source line, including unchanged context lines whose enclosing package header changed. */
function recordSourceLine(
  acc: LockfileAccumulator,
  prefix: " " | "-" | "+",
  oldPkg: string | null,
  newPkg: string | null,
  source: string,
  kind: LockfileKind,
): void {
  if (prefix === "-") recordSource(acc.removedSources, oldPkg, source, kind);
  else if (prefix === "+") recordSource(acc.addedSources, newPkg, source, kind);
  else if (oldPkg !== newPkg) {
    if (oldPkg !== null) recordSource(acc.removedSources, oldPkg, source, kind);
    if (newPkg !== null) recordSource(acc.addedSources, newPkg, source, kind);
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
  if (BENIGN_DELIMITER_LINE.test(body)) return;
  if (NOTABLE_DIRECTIVE_PATTERN.test(body)) {
    recordDirective(acc, prefix, body, contextLabel);
    return;
  }
  if (checkNonCanonical && !SINGLE_BENIGN_METADATA_LINE.test(body) && NON_CANONICAL_SECURITY_HINT.test(body)) {
    const label = contextLabel ? `${sanitizeToken(contextLabel)}: ${sanitizeToken(body)}` : sanitizeToken(body);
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
  return /^\s*,?\s*$/.test(afterOpenBracket.slice(closeIndex + 1));
}

type BunSection =
  | { readonly status: "other" }
  | { readonly status: "packages" }
  | {
      readonly status: "directive";
      readonly name: string;
      readonly indent: number;
      readonly closer: "]" | "}";
    };

interface BunSectionTransition {
  readonly next: BunSection;
  readonly openedDirective: boolean;
  readonly enteredSection: boolean;
}

const BUN_OTHER_SECTION: BunSection = { status: "other" };
const BUN_PACKAGES_SECTION: BunSection = { status: "packages" };

function resolveBunSectionFromBlob(
  headLines: readonly string[],
  newStartLine: number,
): BunSection {
  let sawBlockClose = false;
  let sawTopClose = false;
  for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
    const line = headLines[i]!.replace(/\r$/, "");
    if (!sawBlockClose) {
      const open = BUN_DIRECTIVE_BLOCK_OPENER.exec(line);
      if (open) {
        const closer: "]" | "}" = open[3] === "[" ? "]" : "}";
        if (!open[4]!.includes(closer)) {
          return { status: "directive", name: open[2]!, indent: open[1]!.length, closer };
        }
      }
    }
    if (/^\s{0,4}"packages":\s*\{\s*$/.test(line)) {
      return sawTopClose ? BUN_OTHER_SECTION : BUN_PACKAGES_SECTION;
    }
    if (/^\s{0,4}"workspaces":\s*\{\s*$/.test(line)) return BUN_OTHER_SECTION;
    if (/^  \},?\s*$/.test(line)) {
      sawTopClose = true;
      sawBlockClose = true;
    } else if (/^\s{0,4}[\]}],?\s*$/.test(line) || /^\s*],?$/.test(line)) {
      sawBlockClose = true;
    }
  }
  return BUN_OTHER_SECTION;
}

function transitionBunSection(current: BunSection, body: string): BunSectionTransition {
  if (/^\s{0,4}"packages":\s*\{\s*$/.test(body)) {
    return { next: BUN_PACKAGES_SECTION, openedDirective: false, enteredSection: true };
  }
  if (/^\s{0,4}"workspaces":\s*\{\s*$/.test(body)) {
    return { next: BUN_OTHER_SECTION, openedDirective: false, enteredSection: true };
  }
  if (current.status === "packages") {
    if (/^  \},?\s*$/.test(body)) {
      return { next: BUN_OTHER_SECTION, openedDirective: false, enteredSection: false };
    }
    return { next: current, openedDirective: false, enteredSection: false };
  }
  if (current.status === "directive") {
    const trimmed = body.trim();
    const leadSpaces = body.length - body.trimStart().length;
    const closesBlock =
      (leadSpaces <= current.indent && trimmed.startsWith(current.closer)) ||
      (current.closer === "]" && /^],?$/.test(trimmed));
    return {
      next: closesBlock ? BUN_OTHER_SECTION : current,
      openedDirective: false,
      enteredSection: false,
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
      openedDirective: true,
      enteredSection: false,
    };
  }
  return { next: BUN_OTHER_SECTION, openedDirective: false, enteredSection: false };
}

function parseBunLockHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
): void {
  const entryPattern = /^\s*"([^"]+)":\s*(\[\s*"([^"]+)"(.*))$/;
  let oldSection: BunSection = BUN_OTHER_SECTION;
  let newSection: BunSection = BUN_OTHER_SECTION;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const resolved = headLines
        ? resolveBunSectionFromBlob(headLines, Number.parseInt(hunkMatch[1]!, 10))
        : BUN_OTHER_SECTION;
      oldSection = resolved;
      newSection = resolved;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const oldUpd =
      prefix !== "+"
        ? transitionBunSection(oldSection, body)
        : { next: oldSection, openedDirective: false, enteredSection: false };
    const newUpd =
      prefix !== "-"
        ? transitionBunSection(newSection, body)
        : { next: newSection, openedDirective: false, enteredSection: false };
    const prevSection = prefix === "-" ? oldSection : newSection;
    const nextSection = prefix === "-" ? oldUpd.next : newUpd.next;
    oldSection = oldUpd.next;
    newSection = newUpd.next;
    if (prefix === " ") continue;
    if (oldUpd.enteredSection || newUpd.enteredSection) continue;
    if (oldUpd.openedDirective || newUpd.openedDirective) {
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
      if (
        /^\s*"[^"]+":\s*\[/.test(body) ||
        (nextSection.status === "packages" && !BENIGN_DELIMITER_LINE.test(body) && !/^\s*\/\//.test(body))
      ) {
        acc.flaggedRaw.add(`! non-canonical bun.lock entry (${prefix}): ${sanitizeToken(body)}`);
      } else {
        recordUnhandledLine(acc, prefix, body);
      }
      continue;
    }
    const tupleWithBracket = match[2]!;
    if (!isSingleCompleteBunTuple(tupleWithBracket.slice(1))) {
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
    const baseOrigin =
      registryUrl.length > 0
        ? classifySourceOrigin(registryUrl, "bun.lock", leafKey, true)
        : classifySourceOrigin(rawSpecVersion, "bun.lock", leafKey, false) ?? "default";
    const finalOrigin = substituted
      ? baseOrigin && baseOrigin !== "default"
        ? `${baseOrigin} / ${spec} (substitutes ${key})`
        : `${spec} (substitutes ${key})`
      : baseOrigin;
    if (finalOrigin !== null) addToMapSet(sourceTarget, key.trim(), finalOrigin);
    if (NOTABLE_DIRECTIVE_PATTERN.test(body)) recordDirective(acc, prefix, body, key);
  }
}

interface BlockContext {
  readonly pkg: string | null;
  readonly ver: string | null;
}

interface HeaderMatch {
  readonly pkg: string | null;
  readonly criticalFlag?: string;
  readonly rawFlag?: string;
}

interface BlockLockfileSpec {
  readonly kind: LockfileKind;
  readonly matchPackageHeader: (body: string) => HeaderMatch | undefined;
  readonly matchVersion: (body: string) => string | null;
  readonly matchMeta: (body: string) => { readonly detail: string; readonly source?: string } | null;
  readonly resolveContextFromBlob: (headLines: readonly string[], newStartLine: number) => BlockContext;
}

function parseBlockLockfileHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  spec: BlockLockfileSpec,
  headLines: readonly string[] | null,
): void {
  let oldPkg: string | null = null;
  let newPkg: string | null = null;
  let oldVer: string | null = null;
  let newVer: string | null = null;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const resolved = headLines
        ? spec.resolveContextFromBlob(headLines, Number.parseInt(hunkMatch[1]!, 10))
        : { pkg: null, ver: null };
      oldPkg = resolved.pkg;
      newPkg = resolved.pkg;
      oldVer = resolved.ver;
      newVer = resolved.ver;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const header = spec.matchPackageHeader(body);
    if (header !== undefined) {
      if (prefix !== "+") {
        oldPkg = header.pkg;
        oldVer = null;
      }
      if (prefix !== "-") {
        newPkg = header.pkg;
        newVer = null;
      }
      if (prefix === "+" && header.criticalFlag) acc.criticalFlags.add(header.criticalFlag);
      if ((prefix === "-" || prefix === "+") && header.rawFlag) acc.flaggedRaw.add(header.rawFlag);
      if ((prefix === "-" || prefix === "+") && header.pkg === null && NOTABLE_DIRECTIVE_PATTERN.test(body)) {
        recordDirective(acc, prefix, body);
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
    const meta = spec.matchMeta(body);
    if (meta !== null) {
      if (prefix === "-" || prefix === "+") {
        const activePkg = prefix === "-" ? oldPkg : newPkg;
        const activeVer = prefix === "-" ? oldVer : newVer;
        recordMeta(prefix === "-" ? acc.removedMeta : acc.addedMeta, activePkg, activeVer, meta.detail);
      }
      if (meta.source !== undefined) {
        recordSourceLine(acc, prefix, oldPkg, newPkg, meta.source, spec.kind);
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
  matchPackageHeader(body) {
    const match = /^\s*"([^"]*)":\s*\{\s*$/.exec(body);
    if (match) {
      const key = match[1]!;
      return {
        pkg:
          key.length === 0 || PACKAGE_LOCK_META_KEYS.has(key)
            ? null
            : key.replace(/^node_modules\//, ""),
      };
    }
    if (/^\{\s*$/.test(body)) return { pkg: null };
    // Non-canonical JSON openers (`"node_modules/evil":` on its own line, indented standalone `{`, or non-empty `{ ... }` inline object):
    // reset active package so following fields cannot be misattributed to the previous package, and flag.
    if (/^\s+\{\s*$/.test(body) || /^\s*"[^"]*":\s*$/.test(body) || /^\s*"[^"]*":\s*\{\s*[^}\s]/.test(body)) {
      return {
        pkg: null,
        rawFlag: `! non-canonical package-lock opener: ${sanitizeToken(body)}`,
      };
    }
    return undefined;
  },
  matchVersion: (body) => /^\s*"version":\s*"([^"]+)"\s*,?\s*$/.exec(body)?.[1] ?? null,
  matchMeta(body) {
    const match = /^\s*"(resolved|integrity)":\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*,?\s*$/.exec(body);
    if (!match) return null;
    return {
      detail: `${match[1]}: "${match[2]}"`,
      ...(match[1] === "resolved" ? { source: match[2]! } : {}),
    };
  },
  resolveContextFromBlob(headLines, newStartLine) {
    let ver: string | null = null;
    for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
      const line = headLines[i]!.replace(/\r$/, "");
      if (ver === null) {
        const vm = /^\s+"version":\s*"([^"]+)"\s*,?\s*$/.exec(line);
        if (vm) ver = vm[1]!;
      }
      const pm = /^\s+"([^"]*)":\s*\{\s*$/.exec(line);
      if (pm) {
        const key = pm[1]!;
        if (key === "" || key === "packages") return { pkg: null, ver: null };
        if (PACKAGE_LOCK_META_KEYS.has(key)) {
          ver = null;
          continue;
        }
        return { pkg: key.replace(/^node_modules\//, ""), ver };
      }
    }
    return { pkg: null, ver: null };
  },
};

/** Parse every selector in a Yarn header line and flag headers mixing distinct package names. */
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
    const atIndex = selector.indexOf("@", 1);
    const name = atIndex > 0 ? selector.slice(0, atIndex).trim() : "";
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
    if (body.length > 0 && !body.startsWith(" ") && !body.startsWith("\t") && !body.startsWith("#") && body.endsWith(":")) {
      return parseYarnHeaderSelectors(body);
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
      if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("\t") && !line.startsWith("#") && line.endsWith(":")) {
        return { pkg: parseYarnHeaderSelectors(line).pkg, ver };
      }
    }
    return { pkg: null, ver: null };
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
      if (trimmed === "[[package]]") return { pkg, ver };
      if (ver === null) {
        const vm = /^version\s*=\s*"([^"]+)"\s*$/.exec(trimmed);
        if (vm) ver = vm[1]!;
      }
      if (pkg === null) {
        const nm = /^name\s*=\s*"([^"]+)"\s*$/.exec(trimmed);
        if (nm) pkg = nm[1]!;
      }
    }
    return { pkg, ver };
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

function parsePnpmHeaderKey(body: string, inPackageSection: boolean): PnpmKeyParseResult {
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
  let name = "";
  let rawSpec = "";
  if (atIndex >= minSep) {
    name = key.slice(0, atIndex);
    rawSpec = key.slice(atIndex + 1);
    if (!isScoped && !hadLeadingSlash && name.includes("/")) {
      return inPackageSection ? { kind: "unparsed", rawKey: unquoted } : { kind: "ignore" };
    }
  } else if (hadLeadingSlash) {
    const slashIndex = key.indexOf("/", minSep);
    if (slashIndex >= minSep) {
      name = key.slice(0, slashIndex);
      rawSpec = key.slice(slashIndex + 1);
    } else {
      return { kind: "unparsed", rawKey: unquoted };
    }
  } else if (key.includes("@") || inPackageSection) {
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

function extractPnpmQuotedField(body: string, fieldName: string): string | null {
  const re = new RegExp(
    `(?:^|[\\s,{])['"]?${fieldName}['"]?\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^'",}\\s]+))`,
  );
  const match = re.exec(body);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

function extractPnpmResolutionSource(body: string): {
  readonly source?: string;
  readonly isDefaultIntegrity?: boolean;
  readonly nonCanonical?: boolean;
} {
  const tarball = extractPnpmQuotedField(body, "tarball");
  if (tarball !== null) return { source: tarball };
  const repo = extractPnpmQuotedField(body, "repo");
  if (repo !== null) return { source: repo };
  const dir = extractPnpmQuotedField(body, "directory");
  if (dir !== null) return { source: `file:${dir}` };
  if (/(?:https?:\/\/|git\+|file:|\\x|\\u)/i.test(body)) return { nonCanonical: true };
  if (/(?:^|[\s,{])['"]?integrity['"]?\s*:/.test(body)) return { isDefaultIntegrity: true };
  return {};
}

const PNPM_BENIGN_TOP_SCALAR = /^(?:lockfileVersion|pnpmfileChecksum):\s*\S/;

function matchPnpmTopLevelSection(line: string): string | null {
  // Only plain unescaped identifiers (optional matching quotes, optional trailing comment).
  // Escaped headers such as `"\x70ackages":` deliberately do not match here so they are flagged and keep package parsing active.
  const match = /^(?:([A-Za-z][A-Za-z0-9_-]*)|'([A-Za-z][A-Za-z0-9_-]*)'|"([A-Za-z][A-Za-z0-9_-]*)"):\s*(?:#.*)?$/.exec(line);
  return match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
}

function isPnpmColumnZeroStatement(line: string): boolean {
  return /^\S/.test(line) && !line.startsWith("#") && !/^(?:---|\.\.\.)\s*$/.test(line);
}

interface PnpmPkgRef {
  readonly name: string;
  readonly version: string;
}

type PnpmSection =
  | { readonly status: "packages"; readonly pkg: PnpmPkgRef | null }
  | { readonly status: "importers"; readonly depKey: string | null }
  | { readonly status: "topDeps"; readonly depKey: string | null }
  | { readonly status: "directive"; readonly name: string }
  | { readonly status: "metadata" }
  | { readonly status: "unknown"; readonly pkg: PnpmPkgRef | null };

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

function activePnpmPkg(section: PnpmSection): PnpmPkgRef | null {
  return section.status === "packages" || section.status === "unknown" ? section.pkg : null;
}

function withPnpmPkg(section: PnpmSection, pkg: PnpmPkgRef | null): PnpmSection {
  if (section.status === "packages") return { status: "packages", pkg };
  if (section.status === "unknown") return { status: "unknown", pkg };
  return section;
}

function resolvePnpmContextFromBlob(
  headLines: readonly string[],
  newStartLine: number,
): PnpmSection {
  let pkgLine: string | null = null;
  let importerDepKey: string | null = null;
  let topDepKey: string | null = null;
  for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
    const line = headLines[i]!.replace(/\r$/, "");
    if (importerDepKey === null) {
      const dm = /^ {6}['"]?([^'":\s]+)['"]?:\s*$/.exec(line);
      if (dm && !PNPM_META_KEYS.has(dm[1]!)) importerDepKey = dm[1]!;
    }
    if (topDepKey === null) {
      const tm = /^ {2}['"]?([^'":\s]+)['"]?:\s*$/.exec(line);
      if (tm && !PNPM_META_KEYS.has(tm[1]!)) topDepKey = tm[1]!;
    }
    if (pkgLine === null && /^  \S/.test(line) && line.trimEnd().endsWith(":")) {
      pkgLine = line;
    }
    const headerName = matchPnpmTopLevelSection(line);
    if (headerName !== null) {
      const { section } = pnpmSectionFromHeader(headerName);
      if (section.status === "packages" || section.status === "unknown") {
        const parsed = pkgLine !== null ? parsePnpmHeaderKey(pkgLine, section.status === "packages") : null;
        const pkg = parsed?.kind === "package" ? { name: parsed.name, version: parsed.version } : null;
        return withPnpmPkg(section, pkg);
      }
      if (section.status === "importers") return { status: "importers", depKey: importerDepKey };
      if (section.status === "topDeps") return { status: "topDeps", depKey: topDepKey };
      return section;
    }
    if (isPnpmColumnZeroStatement(line)) {
      const parsed = pkgLine !== null ? parsePnpmHeaderKey(pkgLine, false) : null;
      const pkg = parsed?.kind === "package" ? { name: parsed.name, version: parsed.version } : null;
      return { status: "unknown", pkg };
    }
  }
  return PNPM_UNKNOWN_SECTION;
}

function flagPnpmAlias(acc: LockfileAccumulator, depName: string | null, rawValue: string): void {
  const target = extractPnpmAliasTarget(rawValue);
  if (target !== null && target !== depName) {
    const dep = depName ? sanitizeToken(depName) : UNKNOWN_PACKAGE;
    acc.criticalFlags.add(
      `! ${dep}: alias substitutes ${sanitizeToken(target)} (${sanitizeToken(rawValue)})`,
    );
  }
}

function checkPnpmAliasLine(
  acc: LockfileAccumulator,
  body: string,
  section: PnpmSection,
): void {
  if (section.status === "importers") {
    const iv = /^ {8}(?:version|specifier):\s*(.+?)\s*$/.exec(body);
    if (iv) flagPnpmAlias(acc, section.depKey, iv[1]!);
    return;
  }
  if (section.status === "topDeps") {
    const v6 = /^ {4}(?:version|specifier):\s*(.+?)\s*$/.exec(body);
    if (v6) {
      flagPnpmAlias(acc, section.depKey, v6[1]!);
      return;
    }
    const v5 = /^ {2}['"]?([^'":\s]+)['"]?:\s*(.+?)\s*$/.exec(body);
    if (v5 && !PNPM_META_KEYS.has(v5[1]!)) flagPnpmAlias(acc, v5[1]!, v5[2]!);
    return;
  }
  const depMap = /^ {6}['"]?([^'":\s]+)['"]?:\s*(.+?)\s*$/.exec(body);
  if (depMap && !PNPM_META_KEYS.has(depMap[1]!)) flagPnpmAlias(acc, depMap[1]!, depMap[2]!);
}

function transitionPnpmDepKey(section: PnpmSection, body: string): PnpmSection {
  if (section.status === "importers") {
    const dm = /^ {6}['"]?([^'":\s]+)['"]?:\s*$/.exec(body);
    if (dm && !PNPM_META_KEYS.has(dm[1]!)) return { status: "importers", depKey: dm[1]! };
  } else if (section.status === "topDeps") {
    const tm = /^ {2}['"]?([^'":\s]+)['"]?:\s*$/.exec(body);
    if (tm && !PNPM_META_KEYS.has(tm[1]!)) return { status: "topDeps", depKey: tm[1]! };
  }
  return section;
}

function parsePnpmLockHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
): void {
  const metaPattern = /^\s{4,}['"]?(?:resolution|integrity|tarball|commit|repo|directory)['"]?\s*:/;
  let oldSection: PnpmSection = PNPM_UNKNOWN_SECTION;
  let newSection: PnpmSection = PNPM_UNKNOWN_SECTION;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const resolved = headLines
        ? resolvePnpmContextFromBlob(headLines, Number.parseInt(hunkMatch[1]!, 10))
        : PNPM_UNKNOWN_SECTION;
      oldSection = resolved;
      newSection = resolved;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const topSection = matchPnpmTopLevelSection(body);
    if (topSection !== null) {
      const { section, recognized } = pnpmSectionFromHeader(topSection);
      if (prefix !== "+") oldSection = section;
      if (prefix !== "-") newSection = section;
      if ((prefix === "-" || prefix === "+") && !recognized) {
        acc.flaggedRaw.add(`! non-canonical pnpm top-level line (${prefix}): ${sanitizeToken(body)}`);
      }
      if ((prefix === "-" || prefix === "+") && NOTABLE_DIRECTIVE_PATTERN.test(body)) {
        recordDirective(acc, prefix, body);
      }
      continue;
    }
    if (isPnpmColumnZeroStatement(body)) {
      if (prefix !== "+") oldSection = PNPM_UNKNOWN_SECTION;
      if (prefix !== "-") newSection = PNPM_UNKNOWN_SECTION;
      if ((prefix === "-" || prefix === "+") && !PNPM_BENIGN_TOP_SCALAR.test(body)) {
        acc.flaggedRaw.add(`! non-canonical pnpm top-level line (${prefix}): ${sanitizeToken(body)}`);
      }
      continue;
    }
    if (prefix !== "+") oldSection = transitionPnpmDepKey(oldSection, body);
    if (prefix !== "-") newSection = transitionPnpmDepKey(newSection, body);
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
        if (prefix !== "+") oldSection = withPnpmPkg(oldSection, ref);
        if (prefix !== "-") newSection = withPnpmPkg(newSection, ref);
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
        if (prefix !== "+") oldSection = withPnpmPkg(oldSection, null);
        if (prefix !== "-") newSection = withPnpmPkg(newSection, null);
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
      if (extracted.source !== undefined) {
        recordSourceLine(acc, prefix, oldPkg?.name ?? null, newPkg?.name ?? null, extracted.source, "pnpm-lock.yaml");
      } else if (extracted.isDefaultIntegrity) {
        recordDefaultSourceLine(acc, prefix, oldPkg?.name ?? null, newPkg?.name ?? null);
      }
      continue;
    }
    if (prefix === "-" || prefix === "+") {
      const active = activePnpmPkg(activeSection);
      if (prefix === "+") checkPnpmAliasLine(acc, body, activeSection);
      recordUnhandledLine(acc, prefix, body, active?.name ?? null, allowPackageParsing);
    }
  }
}

export function parseLockfileHunks(
  kind: LockfileKind,
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
): void {
  if (kind === "bun.lock") parseBunLockHunks(hunkLines, acc, headLines);
  else if (kind === "package-lock.json") parseBlockLockfileHunks(hunkLines, acc, PACKAGE_LOCK_SPEC, headLines);
  else if (kind === "pnpm-lock.yaml") parsePnpmLockHunks(hunkLines, acc, headLines);
  else if (kind === "yarn.lock") parseBlockLockfileHunks(hunkLines, acc, YARN_LOCK_SPEC, headLines);
  else parseBlockLockfileHunks(hunkLines, acc, CARGO_LOCK_SPEC, headLines);
}
