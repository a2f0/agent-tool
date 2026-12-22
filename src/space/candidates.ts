/** Which ignored paths in a repository are regenerable, and which must be kept. */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, type Stats } from "node:fs";
import path from "node:path";
import { isolatedGit } from "../system/checkouts";

/** Git bound to the repository it is asked about, whatever the caller's environment. */
function git(root: string, args: string[]): { ok: boolean; stdout: string } {
  const result = isolatedGit(root, args);
  return { ok: result.status === 0, stdout: result.stdout };
}

export const TIERS = ["caches", "builds", "deps"] as const;
export type Tier = (typeof TIERS)[number];

/** Tool and test caches: rebuilt on the next run at little cost. */
const CACHE_NAMES = new Set([
  ".turbo",
  ".parcel-cache",
  ".eslintcache",
  ".stylelintcache",
  "coverage",
  ".nyc_output",
  "test-results",
  "playwright-report",
  "blob-report",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);
/** Build outputs: rebuilt by the repository's build, which can take minutes. */
const BUILD_NAMES = new Set(["dist", "build", "out", ".next", ".nuxt", ".output", ".svelte-kit", ".expo", ".gradle", ".build", "DerivedData"]);
/** Installed dependencies: restored by the repository's documented install. */
const DEPS_NAMES = new Set(["node_modules", ".venv"]);
/** Regenerable children of ignored directories that are themselves kept by a lighter tier. */
const NESTED: Record<string, Array<[string, Tier]>> = {
  node_modules: [
    [".cache", "caches"],
    [".vite", "caches"],
  ],
  ".next": [["cache", "caches"]],
  // .wrangler/state holds local D1, KV, and R2 data; only tmp is disposable.
  ".wrangler": [["tmp", "caches"]],
  vendor: [["bundle", "deps"]],
};

/** Whether `dir` holds `wasm-pack` output (a `*_bg.wasm` artifact). */
function isWasmPackDir(dir: string): boolean {
  try {
    return readdirSync(dir).some(entry => entry.endsWith("_bg.wasm"));
  } catch {
    return false;
  }
}

/** The tier a git-ignored path belongs to, or undefined when it is not known to be regenerable. */
function classify(rel: string, root: string): Tier | undefined {
  const name = path.posix.basename(rel);
  const parent = path.join(root, path.posix.dirname(rel));
  if (CACHE_NAMES.has(name)) return "caches";
  // Small, but deleting one makes the next typecheck start from scratch.
  if (BUILD_NAMES.has(name) || name.endsWith(".tsbuildinfo")) return "builds";
  if (name === "target" && existsSync(path.join(parent, "Cargo.toml"))) return "builds";
  if (name === "pkg" && (existsSync(path.join(parent, "Cargo.toml")) || existsSync(path.join(parent, "package.json"))) && isWasmPackDir(path.join(root, rel))) {
    return "builds";
  }
  if (DEPS_NAMES.has(name)) return "deps";
  if (name === "Pods" && existsSync(path.join(parent, "Podfile"))) return "deps";
  // Bundler's install path, ignored on its own beside a tracked vendor/.
  if (name === "bundle" && path.posix.basename(path.posix.dirname(rel)) === "vendor") return "deps";
  return undefined;
}

/** Ignored and dirty/untracked paths from `git status --porcelain=v1 -z --ignored`, without trailing slashes. */
export function parsePorcelain(porcelain: string): { ignored: string[]; dirty: string[] } {
  const ignored: string[] = [];
  const dirty: string[] = [];
  const entries = porcelain.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const rel = entry.slice(3).replace(/\/$/, "");
    if (status === "!!") {
      ignored.push(rel);
      continue;
    }
    dirty.push(rel);
    // Porcelain v1 -z puts the rename/copy source path in the next NUL-delimited entry.
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") index++;
  }
  return { ignored, dirty };
}

/** Ignored paths from `git status --porcelain=v1 -z --ignored`, without trailing slashes. */
export function parseIgnored(porcelain: string): string[] {
  return parsePorcelain(porcelain).ignored;
}

export interface Candidate {
  readonly path: string;
  readonly tier: Tier;
  bytes: number;
}

/** Names that mark a tree as holding work or data rather than regenerable output. */
// `.env*` covers `.envrc` and `.env-production` as well as `.env.local`.
const PROTECTED = [".git", ".env*", ".secrets", "*.sqlite", "*.sqlite3", "*.db"];
const TEMPLATE = /\.(example|sample|template)$/;
/**
 * The llbuild databases Xcode (`Build/Intermediates.noindex/XCBuildData/build.db`, in DerivedData
 * or a `build/` directory) and SwiftPM (`.build/build.db`) write beside their output.
 */
const BUILD_DATABASES = ["*/XCBuildData/build.db", "*/.build/build.db"];

/** Whether one path component is protected, by the same patterns `find` applies below. */
export function protectedName(name: string): boolean {
  if (TEMPLATE.test(name)) return false;
  return PROTECTED.some(pattern =>
    pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
  );
}

/** A working tree (`.git` inside) or a bare repository (`HEAD`, `objects`, `refs`). */
export function isRepository(directory: string): boolean {
  return (
    existsSync(path.join(directory, ".git")) ||
    (existsSync(path.join(directory, "HEAD")) && existsSync(path.join(directory, "objects")) && existsSync(path.join(directory, "refs")))
  );
}

/** The first repository at or under `directory`, undefined when there is none; throws when it cannot search. */
function findRepository(directory: string): string | undefined {
  if (isRepository(directory)) return directory;
  const result = spawnSync("find", [directory, "(", "-name", ".git", "-o", "-name", "HEAD", ")", "-print"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`could not search ${directory} for repositories`);
  for (const found of result.stdout.split("\n").filter(Boolean)) {
    if (path.basename(found) === ".git") return path.dirname(found);
    if (isRepository(path.dirname(found))) return path.dirname(found);
  }
  return undefined;
}

/**
 * Why a directory must be kept because a repository, credentials, or a local
 * database is somewhere inside it; undefined when nothing is. Paths in the
 * reason are relative to `base`.
 */
export function holdsProtected(directory: string, base: string): string | undefined {
  const protectedFile = spawnSync(
    "find",
    [
      directory,
      "(",
      ...PROTECTED.flatMap((name, index) => [...(index ? ["-o"] : []), "-name", name]),
      ")",
      "!",
      "-name",
      "*.example",
      "!",
      "-name",
      "*.sample",
      "!",
      "-name",
      "*.template",
      // Build systems' own dependency databases are build output, not local data.
      ...BUILD_DATABASES.flatMap(pattern => ["!", "-path", pattern]),
      "-print",
      "-quit",
    ],
    { encoding: "utf8" },
  );
  if (protectedFile.status !== 0) return "could not search for protected files";
  const found = protectedFile.stdout.trim();
  if (found !== "") return `contains ${path.relative(base, found)}`;
  let repository: string | undefined;
  try {
    repository = findRepository(directory);
  } catch {
    return "could not search for repositories";
  }
  if (repository) return `contains repository ${path.relative(base, repository) || "."}`;
  return undefined;
}

/** Why one directory on the way to a candidate, or the candidate itself, rules it out; checked in this order. */
function componentReason(root: string, current: string, part: string): string | undefined {
  let stats: Stats;
  try {
    stats = lstatSync(current);
  } catch {
    return "missing";
  }
  if (stats.isSymbolicLink()) return "symlink";
  // A nested clone above the candidate owns it (an ignored node_modules that is a repository).
  if (isRepository(current)) return `inside repository ${path.relative(root, current)}`;
  // An ignored `.secrets/build` is still inside credentials.
  if (protectedName(part)) return `inside ${path.relative(root, current)}`;
  return undefined;
}

/** Why a path must not be removed, or undefined when it is safe to. */
export function unsafeReason(root: string, rel: string): string | undefined {
  if (rel === "" || path.isAbsolute(rel) || rel.split("/").some(part => part === ".." || part === "." || part === ".git")) return "outside the repository";
  let current = root;
  for (const part of rel.split("/")) {
    current = path.join(current, part);
    const reason = componentReason(root, current, part);
    if (reason) return reason;
  }
  const held = holdsProtected(current, root);
  if (held) return held;
  // Checked here, not only at scan time: a file can be force-added between scan and removal.
  // Literal: a path name that looks like pathspec magic (`:(glob)x`) names only itself.
  const tracked = git(root, ["--literal-pathspecs", "ls-files", "-z", "--", rel]);
  if (!tracked.ok) return "could not list tracked files";
  if (tracked.stdout !== "") return "tracked";
  if (!git(root, ["check-ignore", "-q", "--", rel]).ok) return "not ignored";
  return undefined;
}

/**
 * Ignored, untracked, regenerable paths and dirty/untracked paths in one
 * repository; with `tiers`, only those tiers' paths, so a caller that will not
 * remove dependencies does not wait for a search of every `node_modules`.
 */
export function scanWorkingTree(root: string, tiers?: ReadonlySet<Tier>): { candidates: Candidate[]; dirty: string[] } {
  const status = git(root, ["status", "--porcelain=v1", "-z", "--ignored=traditional", "--untracked-files=normal"]);
  if (!status.ok) throw new Error("git status failed");
  const { ignored, dirty } = parsePorcelain(status.stdout);
  const found: Candidate[] = [];
  for (const rel of ignored) {
    const tier = classify(rel, root);
    if (tier) found.push({ path: rel, tier, bytes: 0 });
    const nested = NESTED[path.posix.basename(rel)];
    for (const [child, childTier] of nested ?? []) {
      const childRel = `${rel}/${child}`;
      if (existsSync(path.join(root, childRel))) found.push({ path: childRel, tier: childTier, bytes: 0 });
    }
  }
  const wanted = tiers ? found.filter(candidate => tiers.has(candidate.tier)) : found;
  return { candidates: wanted.filter(candidate => unsafeReason(root, candidate.path) === undefined), dirty };
}

/** Ignored, untracked, regenerable paths in one repository. */
export function findCandidates(root: string): Candidate[] {
  return scanWorkingTree(root).candidates;
}

/** Kilobyte-accurate sizes from du, which counts each hard link once per call. */
export function measure(paths: string[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (let start = 0; start < paths.length; start += 200) {
    const batch = paths.slice(start, start + 200);
    const result = spawnSync("du", ["-sk", "--", ...batch], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    for (const line of (result.stdout ?? "").split("\n")) {
      const match = /^(\d+)\t(.*)$/.exec(line);
      if (match) sizes.set(match[2]!, Number(match[1]) * 1024);
    }
  }
  return sizes;
}

/** Candidates in the chosen tiers, without paths inside another chosen path. */
export function selected(candidates: Candidate[], tiers: ReadonlySet<Tier>): Candidate[] {
  const chosen = candidates.filter(candidate => tiers.has(candidate.tier)).toSorted((a, b) => a.path.length - b.path.length);
  return chosen.filter((candidate, index) => !chosen.slice(0, index).some(other => candidate.path.startsWith(`${other.path}/`)));
}
