/**
 * `agent-tool deslop`: ranks tracked source files by structural simplification
 * leads (duplicated blocks, parametric clones, oversized files, long functions,
 * suppression clusters, thin-wrapper cascades, and single-caller micro-files)
 * and optional directory hotspots (`--by-dir`). Read-only; it points a person
 * or agent at files worth inspecting and never edits anything. `--baseline`
 * checks per-directory duplicated lines against a committed ratchet instead,
 * and with `--apply` records that baseline, the only file it ever writes.
 */
import { lstatSync, realpathSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { isolatedGit, toplevel } from "../system/checkouts";
import { assertNoLinks, readRegularFile, replaceFile } from "../system/files";
import {
  compareBaseline,
  DEFAULT_THRESHOLD,
  DUPLICATION_COUNT_VERSION,
  type DuplicationBaseline,
  type RatchetResult,
  duplicatedFiles,
  duplicatedLinesByDirectory,
  formatBaseline,
  parseBaseline,
  recordBaseline,
  recordedChanges,
  renderCheck,
  renderRecord,
  startsOver,
} from "./ratchet";
import {
  type DeslopDirectoryReport,
  type DeslopFileReport,
  type DuplicateCluster,
  isGeneratedSource,
  MAX_BYTES,
  type ScannedSource,
  scanSources,
  sourceLanguage,
} from "./scan";

export interface DeslopOptions {
  readonly names: string[];
  readonly json: boolean;
  readonly limit: number;
  readonly minScore: number;
  readonly includeTests: boolean;
  readonly byDir: boolean;
  /** Check (or with `apply`, record) the duplication ratchet in this file instead of ranking. */
  readonly baseline?: string;
  readonly apply: boolean;
}

export interface DeslopRepoReport {
  readonly name: string;
  readonly root: string;
  readonly scanned: number;
  readonly files: DeslopFileReport[];
  readonly more: number;
  readonly duplicates: DuplicateCluster[];
  readonly parametricDuplicates: DuplicateCluster[];
  readonly directories?: DeslopDirectoryReport[];
  readonly moreDirectories?: number;
  readonly error?: string;
}

export interface DeslopTarget {
  readonly name: string;
  readonly root: string;
}

export const USAGE = `Usage: agent-tool deslop [path...] [--limit N] [--min-score N] [--include-tests] [--by-dir] [--json]
       agent-tool deslop --baseline <file> [--apply] [--json]

Ranks tracked source files by simplification leads: duplicated code blocks,
parametric clones, oversized files, long functions, lint/type suppression
clusters, exported thin-wrapper cascades, and single-caller micro-files.
Ranking is read-only. It scans the repository holding the working directory,
or the repository holding each named path.

  --limit N         files, directories, and clone clusters listed per repository (default 25; 0 lists all)
  --min-score N     skip files scoring below N (default 3)
  --include-tests   include test and fixture files (skipped by default)
  --by-dir          include directory-level hotspot rankings and test/source ratios
  --json            JSON output for agents

Duplication ratchet: --baseline checks the repository holding the working
directory, counting each directory's duplicated lines (duplicate blocks plus
parametric clones, tests included: the dup column of --by-dir
--include-tests). It exits 1 when a directory passes the larger of its entry
and the file's threshold (${DEFAULT_THRESHOLD} in a new file). Fewer lines than
recorded pass and are listed.

  --baseline <file> the committed baseline, inside the repository
  --apply           record current counts in <file>, creating it if needed`;

function count(flag: string, value: string | undefined): number {
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value.`);
  if (!/^\d+$/.test(value)) throw new Error(`${flag} must be a non-negative integer.`);
  return Number(value);
}

export function parseOptions(argv: string[]): DeslopOptions {
  const names: string[] = [];
  let json = false;
  let limit = 25;
  let minScore = 3;
  let includeTests = false;
  let byDir = false;
  let baseline: string | undefined;
  let apply = false;
  const ranking: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--json") json = true;
    else if (arg === "--include-tests") { includeTests = true; ranking.push(arg); }
    else if (arg === "--by-dir") { byDir = true; ranking.push(arg); }
    else if (arg === "--limit") { limit = count(arg, argv[++index]); ranking.push(arg); }
    else if (arg === "--min-score") { minScore = count(arg, argv[++index]); ranking.push(arg); }
    else if (arg === "--baseline") {
      const value = argv[++index];
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--baseline needs a file.");
      baseline = value;
    }
    else if (arg === "--apply") apply = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}.`);
    else names.push(arg);
  }
  if (apply && baseline === undefined) throw new Error("--apply records a baseline; name it with --baseline <file>.");
  if (baseline !== undefined && names.length > 0) throw new Error("--baseline checks the repository holding the working directory; drop the paths.");
  if (baseline !== undefined && ranking.length > 0) throw new Error(`--baseline counts every file in a fixed way; drop ${ranking.join(", ")}.`);
  return { names, json, limit, minScore, includeTests, byDir, ...(baseline === undefined ? {} : { baseline }), apply };
}

/**
 * Repositories to scan: the one holding `cwd`, or the one holding each named
 * path (relative to `invoked`), deduplicated by real root.
 */
export function resolveTargets(cwd: string, names: string[], invoked = cwd): DeslopTarget[] {
  if (names.length === 0) {
    const here = toplevel(cwd);
    if (!here) throw new Error(`${cwd} is not inside a git repository; name one`);
    const real = realpathSync(here);
    return [{ name: path.basename(real), root: real }];
  }
  const roots = names.map(name => {
    const full = path.resolve(invoked, name);
    const top = toplevel(full);
    if (!top) throw new Error(`${name} is not a path inside a git repository`);
    return realpathSync(top);
  });
  return [...new Set(roots)].map(root => ({ name: path.basename(root), root }));
}

/**
 * Reads a tracked file only when neither it nor any parent inside `root` is a
 * symlink, its size is bounded, and it stays inside `realRoot`.
 */
export function readInside(realRoot: string, file: string): string | undefined {
  if (file.split(/[\\/]/).includes("..")) return undefined;
  const full = path.join(realRoot, file);
  try {
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    const real = realpathSync(full);
    if (real !== path.join(realRoot, path.normalize(file))) return undefined;
    const read = readRegularFile(real);
    if (read.status !== "file" || read.contents.length > MAX_BYTES || read.contents.includes("\u0000")) return undefined;
    return read.contents;
  } catch {
    return undefined;
  }
}

/** Scans tracked source files in one repository without editing anything. */
export function scanRepository(
  name: string,
  root: string,
  options: Pick<DeslopOptions, "limit" | "minScore" | "includeTests"> & Partial<Pick<DeslopOptions, "byDir">>,
): DeslopRepoReport {
  const listed = isolatedGit(root, ["ls-files", "-z", "--cached"]);
  if (listed.status !== 0) {
    return {
      name,
      root,
      scanned: 0,
      files: [],
      more: 0,
      duplicates: [],
      parametricDuplicates: [],
      error: "git ls-files failed",
    };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return {
      name,
      root,
      scanned: 0,
      files: [],
      more: 0,
      duplicates: [],
      parametricDuplicates: [],
      error: "repository path is unreadable",
    };
  }

  const sources: ScannedSource[] = [];
  for (const file of listed.stdout.split("\0")) {
    if (!file) continue;
    const initial = sourceLanguage(file, undefined, options.includeTests);
    if (!initial) continue;
    const text = readInside(realRoot, file);
    if (text === undefined || isGeneratedSource(text)) continue;
    const syntax = initial === "maybe" ? sourceLanguage(file, text.split("\n", 1)[0], options.includeTests) : initial;
    if (!syntax || syntax === "maybe") continue;
    sources.push({ path: file, text, syntax });
  }

  const { files, duplicates, parametricDuplicates, directories } = scanSources(sources, options.minScore, options.includeTests);
  const shownFiles = options.limit === 0 ? files : files.slice(0, options.limit);
  const shownDuplicates = options.limit === 0 ? duplicates : duplicates.slice(0, options.limit);
  const shownParametric = options.limit === 0 ? parametricDuplicates : parametricDuplicates.slice(0, options.limit);
  const shownDirectories = options.byDir
    ? (options.limit === 0 ? directories : directories.slice(0, options.limit))
    : undefined;
  return {
    name,
    root,
    scanned: sources.length,
    files: shownFiles,
    more: files.length - shownFiles.length,
    duplicates: shownDuplicates,
    parametricDuplicates: shownParametric,
    ...(shownDirectories
      ? { directories: shownDirectories, moreDirectories: directories.length - shownDirectories.length }
      : {}),
  };
}

function describeSignal(signal: DeslopFileReport["signals"][number]): string {
  const lines = signal.lines.slice(0, 6).join(",") + (signal.lines.length > 6 ? ",..." : "");
  switch (signal.kind) {
    case "duplicate-block":
      return `    duplicate-block   ${signal.count} lines  with ${signal.details?.join(", ") ?? ""}`;
    case "parametric-clone":
      return `    parametric-clone  ${signal.count} lines  with ${signal.details?.join(", ") ?? ""}`;
    case "oversized-file":
      return `    oversized-file    ${signal.count} code lines`;
    case "long-function":
      return `    long-function     ${signal.details?.join(", ") ?? `${signal.count} functions`}  (lines ${lines})`;
    case "suppressions":
      return `    suppressions      ${signal.count} directives  (lines ${lines})`;
    case "thin-wrapper":
      return `    thin-wrapper      ${signal.details?.join(", ") ?? `${signal.count} wrappers`}  (lines ${lines})`;
    case "micro-file":
      return `    micro-file        ${signal.details?.[0] ?? `${signal.count} code lines`}`;
  }
}

function renderDirectoryRow(dir: DeslopDirectoryReport): string {
  const ratio = dir.testRatio === null
    ? (dir.testLines > 0 ? "test-only" : "-")
    : `${Math.round(dir.testRatio * 100)}%`;
  const dup = dir.duplicateLines + dir.parametricLines;
  const micro = dir.microFiles > 0 ? `  micro:${dir.microFiles}` : "";
  return `    ${dir.totalScore.toString().padStart(4)}  src:${dir.sourceLines.toString().padStart(6)} (${dir.sourceFiles}f)  test:${dir.testLines.toString().padStart(6)} (${dir.testFiles}f)  ratio:${ratio.padStart(9)}  dup:${dup.toString().padStart(5)}${micro}  ${dir.directory}`;
}

export function render(reports: DeslopRepoReport[]): string {
  const out: string[] = [];
  for (const repo of reports) {
    out.push(`${repo.name} (${repo.root}): ${repo.error ?? `${repo.files.length + repo.more} candidate files of ${repo.scanned} scanned`}`);
    if (repo.directories && repo.directories.length > 0) {
      out.push("  Directory hotspots:");
      for (const dir of repo.directories) out.push(renderDirectoryRow(dir));
      if (repo.moreDirectories) out.push(`    ... ${repo.moreDirectories} more directories (raise --limit)`);
    }
    for (const file of repo.files) {
      out.push(`  ${file.score.toString().padStart(3)}  ${file.path}`, ...file.signals.map(describeSignal));
    }
    if (repo.more) out.push(`  ... ${repo.more} more (raise --limit)`);
    if (repo.duplicates.length > 0) {
      out.push("  Top duplicate blocks:");
      for (const cluster of repo.duplicates) {
        const locs = cluster.locations.map(loc => `${loc.path}:${loc.start}-${loc.end}`).join(" <-> ");
        out.push(`    ${cluster.lines.toString().padStart(3)} lines  ${locs}`);
      }
    }
    if (repo.parametricDuplicates.length > 0) {
      out.push("  Top parametric clones:");
      for (const cluster of repo.parametricDuplicates) {
        const locs = cluster.locations.map(loc => `${loc.path}:${loc.start}-${loc.end}`).join(" <-> ");
        out.push(`    ${cluster.lines.toString().padStart(3)} lines  ${locs}`);
      }
    }
  }
  out.push("", "Candidates are leads, not findings: read each file and apply the deslopify-refactor skill before changing it.");
  return out.join("\n");
}

/** `file` with its nearest existing ancestor resolved, so a missing parent still has a real location. */
function resolveExisting(file: string): string {
  const missing: string[] = [path.basename(file)];
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    try { return path.join(realpathSync(directory), ...missing); }
    catch {
      if (path.dirname(directory) === directory) return file;
      missing.unshift(path.basename(directory));
    }
  }
}

/** The baseline's real path, its path inside the repository, and whether its directory exists; null when outside. */
function locateBaseline(root: string, file: string): { real: string; relative: string; parentExists: boolean } | null {
  const real = resolveExisting(file);
  const relative = path.relative(root, real);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  // Recording is allowed without a prompt, so it writes only a JSON file in the working tree:
  // never into any repository's Git directory (in any case), and never a script a hook could run.
  if (relative.split(path.sep).some(part => part.toLowerCase() === ".git") || path.extname(real).toLowerCase() !== ".json") return null;
  let parentExists: boolean;
  try { parentExists = statSync(path.dirname(real)).isDirectory(); } catch { parentExists = false; }
  return { real, relative: relative.split(path.sep).join("/"), parentExists };
}

/** A path as one shell word, quoted only when it needs it. */
function shellWord(value: string): string {
  return /^[\w./@:+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** What `--baseline` does: record (over an earlier baseline, if any) or check an existing one. */
type RatchetMode =
  | { readonly status: "record"; readonly baseline: DuplicationBaseline | undefined }
  | { readonly status: "check"; readonly baseline: DuplicationBaseline };

/** Exit status: 0 when no directory grew or the baseline was recorded, 1 otherwise, 2 for usage errors. */
function ratchetCommand(options: DeslopOptions & { baseline: string }, cwd: string, print: (text: string) => void, invoked: string): number {
  // With --json every outcome is one JSON object, failures included.
  const fail = (status: "missing" | "error" | "usage", message: string, baseline?: string): number => {
    print(options.json ? JSON.stringify({ ...(baseline === undefined ? {} : { baseline }), status, message }, null, 2) : message);
    return status === "usage" ? 2 : 1;
  };
  const here = toplevel(cwd);
  if (!here) return fail("usage", `${cwd} is not inside a git repository.`);
  const root = realpathSync(here);
  const located = locateBaseline(root, path.resolve(invoked, options.baseline));
  if (!located) return fail("usage", `The baseline must be a .json file inside ${root}, outside .git.`);
  const { real, relative } = located;
  // Suggested from where the command ran, since --baseline resolves from there,
  // keeping --repo when that directory belongs to another repository.
  const invokedTop = toplevel(invoked);
  const repo = invokedTop && realpathSync(invokedTop) === root ? "" : `--repo ${shellWord(path.relative(invoked, root) || ".")} `;
  const apply = `agent-tool ${repo}deslop --baseline ${shellWord(path.relative(invoked, real) || real)} --apply`;
  if (!located.parentExists) {
    return options.apply
      ? fail("error", `${path.posix.dirname(relative)} is not a directory; create it before recording ${relative}.`, relative)
      : fail("missing", `No duplication baseline at ${relative}; create ${path.posix.dirname(relative)}, then record one with \`${apply}\`.`, relative);
  }
  let mode: RatchetMode;
  try {
    // locateBaseline resolved every parent, so only the file itself could be a link:
    // reading refuses one as irregular, and replaceFile's rename replaces a link
    // instead of following it, even one made during the scan.
    if (options.apply) assertNoLinks(root, real);
    const read = readRegularFile(real);
    if (read.status === "irregular") throw new Error(`${relative} is not a regular file.`);
    const baseline = read.status === "file" ? parseBaseline(read.contents) : undefined;
    if (options.apply && baseline && baseline.countVersion > DUPLICATION_COUNT_VERSION) {
      throw new Error(`A newer agent-tool recorded it, with duplication count version ${baseline.countVersion}; this one counts with version ${DUPLICATION_COUNT_VERSION}. Run the agent-tool version the repository pins.`);
    }
    if (options.apply) mode = { status: "record", baseline };
    else if (baseline) mode = { status: "check", baseline };
    else return fail("missing", `No duplication baseline at ${relative}; record one with \`${apply}\`.`, relative);
  } catch (error) {
    return fail("error", `${relative}: ${(error as Error).message}`, relative);
  }
  const printCheck = (baseline: DuplicationBaseline, result: RatchetResult, files: DeslopFileReport[]): void => {
    if (!options.json) {
      print(renderCheck(relative, baseline, result, files, apply));
      return;
    }
    const detail = result.status === "grew"
      ? { ...result, grew: result.grew.map(item => ({ ...item, files: duplicatedFiles(files, item.directory) })) }
      : result;
    print(JSON.stringify({ baseline: relative, threshold: baseline.threshold, ...detail }, null, 2));
  };
  // Counts taken under other rules are never compared, so there is nothing to scan for.
  if (mode.status === "check" && startsOver(mode.baseline)) {
    printCheck(mode.baseline, compareBaseline(mode.baseline, new Map()), []);
    return 1;
  }
  const report = scanRepository(path.basename(root), root, { limit: 0, minScore: 0, includeTests: true, byDir: true });
  if (report.error) return fail("error", `${root}: ${report.error}`, relative);
  const counts = duplicatedLinesByDirectory(report.directories ?? []);
  if (mode.status === "record") {
    const recorded = recordBaseline(counts, mode.baseline?.threshold ?? DEFAULT_THRESHOLD);
    try {
      replaceFile(real, new TextEncoder().encode(formatBaseline(recorded)));
    } catch (error) {
      return fail("error", `${relative}: ${(error as Error).message}`, relative);
    }
    const changes = recordedChanges(mode.baseline, recorded);
    const fresh = startsOver(mode.baseline);
    print(options.json
      ? JSON.stringify({ baseline: relative, status: "recorded", threshold: recorded.threshold, directories: Object.keys(recorded.directories).length, fresh, changes }, null, 2)
      : renderRecord(relative, recorded, changes, fresh));
    return 0;
  }
  const result = compareBaseline(mode.baseline, counts);
  printCheck(mode.baseline, result, report.files);
  return result.status === "pass" ? 0 : 1;
}

/** Exit status: 0, 1 when a repository could not be listed, 2 for usage errors; `--baseline` as ratchetCommand says. */
export function deslopCommand(
  argv: string[],
  cwd = process.cwd(),
  print: (text: string) => void = text => { writeSync(1, `${text}\n`); },
  invoked = cwd,
): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    print(USAGE);
    return 0;
  }
  let options: DeslopOptions;
  try {
    options = parseOptions(argv);
  } catch (error) {
    const message = (error as Error).message;
    // The ratchet's --json promises one JSON object for every outcome, usage errors included.
    // argv names --baseline here even when its value is missing, since parseOptions never
    // takes a -- option as that value.
    print(argv.includes("--json") && argv.includes("--baseline") ? JSON.stringify({ status: "usage", message }, null, 2) : `${message}\n\n${USAGE}`);
    return 2;
  }
  if (options.baseline !== undefined) return ratchetCommand({ ...options, baseline: options.baseline }, cwd, print, invoked);
  let targets: DeslopTarget[];
  try {
    targets = resolveTargets(cwd, options.names, invoked);
  } catch (error) {
    print((error as Error).message);
    return 2;
  }
  const reports = targets.map(target => scanRepository(target.name, target.root, options));
  print(options.json ? JSON.stringify({ repos: reports }, null, 2) : render(reports));
  return reports.some(report => report.error) ? 1 : 0;
}
