/**
 * `agent-tool deslop`: ranks tracked source files by structural simplification
 * leads (duplicated blocks, parametric clones, oversized files, long functions,
 * suppression clusters, thin-wrapper cascades, and single-caller micro-files)
 * and optional directory hotspots (`--by-dir`). Read-only; it points a person
 * or agent at files worth inspecting and never edits anything.
 */
import { lstatSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";
import { isolatedGit, toplevel } from "../system/checkouts";
import { readRegularFile } from "../system/files";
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

Ranks tracked source files by simplification leads: duplicated code blocks,
parametric clones, oversized files, long functions, lint/type suppression
clusters, exported thin-wrapper cascades, and single-caller micro-files.
Read-only. Scans the repository holding the working directory, or the
repository holding each named path.

  --limit N         files, directories, and clone clusters listed per repository (default 25; 0 lists all)
  --min-score N     skip files scoring below N (default 3)
  --include-tests   include test and fixture files (skipped by default)
  --by-dir          include directory-level hotspot rankings and test/source ratios
  --json            JSON output for agents`;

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
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--json") json = true;
    else if (arg === "--include-tests") includeTests = true;
    else if (arg === "--by-dir") byDir = true;
    else if (arg === "--limit") limit = count(arg, argv[++index]);
    else if (arg === "--min-score") minScore = count(arg, argv[++index]);
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}.`);
    else names.push(arg);
  }
  return { names, json, limit, minScore, includeTests, byDir };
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

/** Exit status: 0, 1 when a repository could not be listed, 2 for usage errors. */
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
    print(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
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
