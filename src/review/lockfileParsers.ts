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
  readonly removed: Map<string, Set<string>>;
  readonly added: Map<string, Set<string>>;
  /** Raw (untruncated) source/integrity detail lines keyed by `name\0version`. */
  readonly removedMeta: Map<string, Set<string>>;
  readonly addedMeta: Map<string, Set<string>>;
  /** Normalized source origins (e.g. `"default"`, `"https://evil.example"`) keyed by package name. */
  readonly removedSources: Map<string, Set<string>>;
  readonly addedSources: Map<string, Set<string>>;
  readonly flaggedRaw: Set<string>;
  /** Deduplicated security-sensitive directive alerts (capped at display time with omitted count). */
  readonly notableDirectives: Set<string>;
  unparsedLineCount: number;
}

export const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
export const MAX_NOTABLE_DIRECTIVES = 10;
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

const NOTABLE_DIRECTIVE_PATTERN =
  /(?:^\s*["']?(?:trustedDependencies|overrides|patchedDependencies|resolutions|hasInstallScript|hasBin|preinstall|postinstall|prepare)["']?\s*:|^\s*"link"\s*:\s*true\b)/;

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

function recordEntry(map: Map<string, Set<string>>, rawName: string, rawVersion: string): void {
  const name = sanitizeToken(rawName);
  const version = sanitizeToken(rawVersion);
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
  const name = rawName ? sanitizeToken(rawName) : UNKNOWN_PACKAGE;
  const version = rawVersion ? sanitizeToken(rawVersion) : "";
  const detail = rawDetail.trim();
  if (detail.length === 0) return;
  addToMapSet(map, `${name}\0${version}`, detail);
}

function classifyUrlOrigin(rawUrl: string, kind: LockfileKind): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.host.toLowerCase();
    if (
      parsed.protocol === "https:" &&
      (host === "registry.npmjs.org" || (kind === "yarn.lock" && host === "registry.yarnpkg.com"))
    ) {
      return "default";
    }
    return `${parsed.protocol}//${host}`;
  } catch {
    return rawUrl;
  }
}

function classifySourceOrigin(raw: string, kind: LockfileKind): string | null {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, "").trim();
  if (cleaned.length === 0) return "default";
  if (kind === "Cargo.lock") {
    return cleaned === "registry+https://github.com/rust-lang/crates.io-index" ||
      cleaned === "sparse+https://index.crates.io/"
      ? "default"
      : cleaned;
  }
  if (kind === "yarn.lock") {
    // Yarn Berry locator like `lodash@npm:4.17.21` or `pkg@npm:1.0.1::__archiveUrl=https%3A%2F%2F...`.
    const at = cleaned.indexOf("@", 1);
    if (at > 0 && !cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
      const locator = cleaned.slice(at + 1);
      if (locator.startsWith("workspace:")) return "default";
      if (locator.startsWith("npm:")) {
        const paramIdx = locator.indexOf("::");
        if (paramIdx === -1) return "default";
        const archiveMatch = /(?:^|&)__archiveUrl=([^&]+)/.exec(locator.slice(paramIdx + 2));
        if (!archiveMatch) return "default";
        try {
          return classifySourceOrigin(decodeURIComponent(archiveMatch[1]!), kind) ?? archiveMatch[1]!;
        } catch {
          return archiveMatch[1]!;
        }
      }
      return locator;
    }
  }
  if (cleaned.startsWith("workspace:")) return "default";
  if (cleaned.startsWith("http://") || cleaned.startsWith("https://")) {
    return classifyUrlOrigin(cleaned, kind);
  }
  // Any spec carrying a scheme or path separator (`:` or `/`) is a non-default URL/git/file/protocol source.
  if (cleaned.includes(":") || cleaned.includes("/")) return cleaned;
  return null;
}

function recordSource(
  map: Map<string, Set<string>>,
  rawName: string | null,
  rawSource: string,
  kind: LockfileKind,
): void {
  const origin = classifySourceOrigin(rawSource, kind);
  if (origin === null) return;
  const name = rawName ? sanitizeToken(rawName) : UNKNOWN_PACKAGE;
  addToMapSet(map, name, origin);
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
): void {
  if (BENIGN_DELIMITER_LINE.test(body)) return;
  if (NOTABLE_DIRECTIVE_PATTERN.test(body)) {
    recordDirective(acc, prefix, body, contextLabel);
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

interface BunDirectiveBlock {
  readonly name: string;
  readonly indent: number;
  readonly closer: "]" | "}";
}

function resolveBunDirectiveBlockFromBlob(
  headLines: readonly string[],
  newStartLine: number,
): BunDirectiveBlock | null {
  for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
    const line = headLines[i]!.replace(/\r$/, "");
    const open = BUN_DIRECTIVE_BLOCK_OPENER.exec(line);
    if (open) {
      const closer: "]" | "}" = open[3] === "[" ? "]" : "}";
      if (open[4]!.includes(closer)) return null;
      return { name: open[2]!, indent: open[1]!.length, closer };
    }
    if (/^\s{0,4}[\]}],?\s*$/.test(line) || /^\s{0,4}"(?:packages|workspaces)":\s*\{/.test(line)) {
      return null;
    }
  }
  return null;
}

function updateBunBlock(
  current: BunDirectiveBlock | null,
  body: string,
): { readonly next: BunDirectiveBlock | null; readonly opened: boolean } {
  const open = BUN_DIRECTIVE_BLOCK_OPENER.exec(body);
  if (open) {
    const closer: "]" | "}" = open[3] === "[" ? "]" : "}";
    const closedInline = open[4]!.includes(closer);
    return {
      next: closedInline ? null : { name: open[2]!, indent: open[1]!.length, closer },
      opened: true,
    };
  }
  if (current !== null) {
    const leadSpaces = body.length - body.trimStart().length;
    if (leadSpaces <= current.indent && body.trimStart().startsWith(current.closer)) {
      return { next: null, opened: false };
    }
  }
  return { next: current, opened: false };
}

function parseBunLockHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
): void {
  const entryPattern = /^\s*"([^"]+)":\s*\[\s*"([^"]+)"(.*)$/;
  let oldBlock: BunDirectiveBlock | null = null;
  let newBlock: BunDirectiveBlock | null = null;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const resolved = headLines
        ? resolveBunDirectiveBlockFromBlob(headLines, Number.parseInt(hunkMatch[1]!, 10))
        : null;
      oldBlock = resolved;
      newBlock = resolved;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const oldUpd = prefix !== "+" ? updateBunBlock(oldBlock, body) : { next: oldBlock, opened: false };
    const newUpd = prefix !== "-" ? updateBunBlock(newBlock, body) : { next: newBlock, opened: false };
    const prevBlock = prefix === "-" ? oldBlock : newBlock;
    oldBlock = oldUpd.next;
    newBlock = newUpd.next;
    if (prefix === " ") continue;
    if (oldUpd.opened || newUpd.opened) {
      recordDirective(acc, prefix, body);
      continue;
    }
    if (prevBlock !== null) {
      if (!BENIGN_DELIMITER_LINE.test(body)) recordDirective(acc, prefix, body, prevBlock.name);
      continue;
    }
    const match = entryPattern.exec(body);
    if (!match) {
      recordUnhandledLine(acc, prefix, body);
      continue;
    }
    const key = match[1]!;
    const spec = match[2]!;
    const rest = match[3]!.trim();
    const regMatch = /^,\s*"([^"]*)"/.exec(rest);
    const registryUrl = regMatch ? regMatch[1]! : "";
    // Split on the first `@` after index 0 so scoped names (`@scope/pkg@spec`) and URLs with `@` (`https://host/@a/pkg.tgz`, `git+ssh://git@host/...`) keep their full spec intact.
    const specAt = spec.indexOf("@", 1);
    const target = prefix === "-" ? acc.removed : acc.added;
    const metaTarget = prefix === "-" ? acc.removedMeta : acc.addedMeta;
    const sourceTarget = prefix === "-" ? acc.removedSources : acc.addedSources;
    let displayVersion = spec;
    let rawSpecVersion = spec;
    if (specAt > 0) {
      const resolvedName = spec.slice(0, specAt);
      const version = spec.slice(specAt + 1);
      rawSpecVersion = version;
      displayVersion = key === resolvedName || key.endsWith(`/${resolvedName}`) ? version : spec;
    }
    recordEntry(target, key, displayVersion);
    if (rest.length > 0) recordMeta(metaTarget, key, displayVersion, rest);
    const sourceOrigin =
      registryUrl.length > 0
        ? classifySourceOrigin(registryUrl, "bun.lock")
        : classifySourceOrigin(rawSpecVersion, "bun.lock") ?? "default";
    if (sourceOrigin !== null) addToMapSet(sourceTarget, sanitizeToken(key), sourceOrigin);
    if (NOTABLE_DIRECTIVE_PATTERN.test(body)) recordDirective(acc, prefix, body, key);
  }
}

interface BlockContext {
  readonly pkg: string | null;
  readonly ver: string | null;
}

interface BlockLockfileSpec {
  readonly kind: LockfileKind;
  readonly matchPackageHeader: (body: string) => string | null | undefined;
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
        oldPkg = header;
        oldVer = null;
      }
      if (prefix !== "-") {
        newPkg = header;
        newVer = null;
      }
      if ((prefix === "-" || prefix === "+") && header === null && NOTABLE_DIRECTIVE_PATTERN.test(body)) {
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
    if (prefix === "-" || prefix === "+") {
      const activePkg = prefix === "-" ? oldPkg : newPkg;
      const activeVer = prefix === "-" ? oldVer : newVer;
      const meta = spec.matchMeta(body);
      if (meta !== null) {
        recordMeta(prefix === "-" ? acc.removedMeta : acc.addedMeta, activePkg, activeVer, meta.detail);
        if (meta.source !== undefined) {
          recordSource(prefix === "-" ? acc.removedSources : acc.addedSources, activePkg, meta.source, spec.kind);
        }
        continue;
      }
      recordUnhandledLine(acc, prefix, body, activePkg);
    }
  }
}

const PACKAGE_LOCK_SPEC: BlockLockfileSpec = {
  kind: "package-lock.json",
  matchPackageHeader(body) {
    const match = /^\s*"([^"]*)":\s*\{$/.exec(body);
    if (!match) return undefined;
    const key = match[1]!;
    return key.length === 0 || PACKAGE_LOCK_META_KEYS.has(key)
      ? null
      : key.replace(/^node_modules\//, "");
  },
  matchVersion: (body) => /^\s*"version":\s*"([^"]+)"/.exec(body)?.[1] ?? null,
  matchMeta(body) {
    const match = /^\s*"(resolved|integrity)":\s*(.+?)\s*,?\s*$/.exec(body);
    if (!match) return null;
    return {
      detail: `${match[1]}: ${match[2]}`,
      ...(match[1] === "resolved" ? { source: match[2]! } : {}),
    };
  },
  resolveContextFromBlob(headLines, newStartLine) {
    let ver: string | null = null;
    for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
      const line = headLines[i]!.replace(/\r$/, "");
      if (ver === null) {
        const vm = /^\s+"version":\s*"([^"]+)"/.exec(line);
        if (vm) ver = vm[1]!;
      }
      const pm = /^\s+"([^"]*)":\s*\{$/.exec(line);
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
  kind: "yarn.lock",
  matchPackageHeader(body) {
    if (body.length > 0 && !body.startsWith(" ") && !body.startsWith("\t") && !body.startsWith("#") && body.endsWith(":")) {
      return extractYarnSelectorName(body);
    }
    return undefined;
  },
  matchVersion: (body) => /^  version:?\s+"?([^"\s]+)"?\s*$/.exec(body)?.[1] ?? null,
  matchMeta(body) {
    const match = /^  (resolved|resolution|integrity|checksum):?\s+(.+?)\s*$/.exec(body);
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
        return { pkg: extractYarnSelectorName(line), ver };
      }
    }
    return { pkg: null, ver: null };
  },
};

const CARGO_LOCK_SPEC: BlockLockfileSpec = {
  kind: "Cargo.lock",
  matchPackageHeader(body) {
    const trimmed = body.trim();
    if (trimmed === "[[package]]") return null;
    const match = /^name\s*=\s*"([^"]+)"/.exec(trimmed);
    return match ? match[1]! : undefined;
  },
  matchVersion: (body) => /^version\s*=\s*"([^"]+)"/.exec(body.trim())?.[1] ?? null,
  matchMeta(body) {
    const trimmed = body.trim();
    const match = /^(source|checksum)\s*=\s*(.+)$/.exec(trimmed);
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
        const vm = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
        if (vm) ver = vm[1]!;
      }
      if (pkg === null) {
        const nm = /^name\s*=\s*"([^"]+)"/.exec(trimmed);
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

  // pnpm v5/v6 direct Git/URL/file package keys (e.g. `github.com/org/repo/<sha>:`, `file:../pkg:`).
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

function extractPnpmResolutionSource(body: string): string | undefined {
  const tarball = /\btarball\s*:\s*['"]?([^'",}\s]+)['"]?/.exec(body);
  if (tarball) return tarball[1]!;
  const repo = /\brepo\s*:\s*['"]?([^'",}\s]+)['"]?/.exec(body);
  if (repo) return repo[1]!;
  const dir = /\bdirectory\s*:\s*['"]?([^'",}\s]+)['"]?/.exec(body);
  if (dir) return `file:${dir[1]!}`;
  if (/\bintegrity\s*:/.test(body)) return "default";
  return undefined;
}

function resolvePnpmContextFromBlob(
  headLines: readonly string[],
  newStartLine: number,
): { readonly section: string | null; readonly pkg: { readonly name: string; readonly version: string } | null } {
  let pkgLine: string | null = null;
  for (let i = Math.min(newStartLine - 2, headLines.length - 1); i >= 0; i -= 1) {
    const line = headLines[i]!.replace(/\r$/, "");
    if (pkgLine === null && /^  \S/.test(line) && line.trimEnd().endsWith(":")) {
      pkgLine = line;
    }
    const topMatch = /^([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (topMatch) {
      const section = topMatch[1]!;
      if ((section === "packages" || section === "snapshots") && pkgLine !== null) {
        const parsed = parsePnpmHeaderKey(pkgLine, true);
        return {
          section,
          pkg: parsed.kind === "package" ? { name: parsed.name, version: parsed.version } : null,
        };
      }
      return { section, pkg: null };
    }
  }
  return { section: null, pkg: null };
}

function parsePnpmLockHunks(
  hunkLines: readonly string[],
  acc: LockfileAccumulator,
  headLines: readonly string[] | null,
): void {
  const metaPattern = /^\s{4,}(?:resolution|integrity|tarball|commit|repo|directory)\s*:/;
  let oldSection: string | null = null;
  let newSection: string | null = null;
  let oldPkg: { readonly name: string; readonly version: string } | null = null;
  let newPkg: { readonly name: string; readonly version: string } | null = null;
  for (const line of hunkLines) {
    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch) {
      const resolved = headLines
        ? resolvePnpmContextFromBlob(headLines, Number.parseInt(hunkMatch[1]!, 10))
        : { section: null, pkg: null };
      oldSection = resolved.section;
      newSection = resolved.section;
      oldPkg = resolved.pkg;
      newPkg = resolved.pkg;
      continue;
    }
    const prefix = line[0];
    if (prefix !== " " && prefix !== "-" && prefix !== "+") continue;
    const body = line.slice(1).replace(/\r$/, "");
    const topMatch = /^([A-Za-z0-9_-]+):\s*$/.exec(body);
    if (topMatch) {
      const sec = topMatch[1]!;
      if (prefix !== "+") {
        oldSection = sec;
        oldPkg = null;
      }
      if (prefix !== "-") {
        newSection = sec;
        newPkg = null;
      }
      if ((prefix === "-" || prefix === "+") && NOTABLE_DIRECTIVE_PATTERN.test(body)) {
        recordDirective(acc, prefix, body);
      }
      continue;
    }
    const activeSection = prefix === "-" ? oldSection : prefix === "+" ? newSection : newSection ?? oldSection;
    const inPackageSection = activeSection === "packages" || activeSection === "snapshots";
    const header = parsePnpmHeaderKey(body, inPackageSection);
    if (header.kind === "package") {
      const ref = { name: header.name, version: header.version };
      if (prefix !== "+") oldPkg = ref;
      if (prefix !== "-") newPkg = ref;
      if (prefix === "-") {
        recordEntry(acc.removed, ref.name, ref.version);
        if (header.source) recordSource(acc.removedSources, ref.name, header.source, "pnpm-lock.yaml");
      } else if (prefix === "+") {
        recordEntry(acc.added, ref.name, ref.version);
        if (header.source) recordSource(acc.addedSources, ref.name, header.source, "pnpm-lock.yaml");
      }
      continue;
    }
    if (header.kind === "unparsed") {
      if (prefix !== "+") oldPkg = null;
      if (prefix !== "-") newPkg = null;
      if (prefix === "-" || prefix === "+") {
        acc.flaggedRaw.add(`! unparsed pnpm package key (${prefix}): ${sanitizeToken(header.rawKey)}`);
      }
      continue;
    }
    if (prefix === "-" || prefix === "+") {
      const active = prefix === "-" ? oldPkg : newPkg;
      if (metaPattern.test(body)) {
        recordMeta(prefix === "-" ? acc.removedMeta : acc.addedMeta, active?.name ?? null, active?.version ?? null, body.trim());
        const src = extractPnpmResolutionSource(body);
        if (src !== undefined) {
          recordSource(prefix === "-" ? acc.removedSources : acc.addedSources, active?.name ?? null, src, "pnpm-lock.yaml");
        }
        continue;
      }
      recordUnhandledLine(acc, prefix, body, active?.name ?? null);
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
