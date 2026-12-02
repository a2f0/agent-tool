/**
 * Structural simplification detectors for `agent-tool deslop`:
 * - parametric clones (identical token structure with renamed identifiers/literals)
 * - over-fragmented single-caller micro-files and non-index re-export shims
 * - directory-level hotspot rollups (duplication, candidate scores, and test/source ratios)
 */
import path from "node:path";

export type DeslopSignalKind =
  | "duplicate-block"
  | "parametric-clone"
  | "oversized-file"
  | "long-function"
  | "suppressions"
  | "thin-wrapper"
  | "micro-file";

export interface DeslopSignal {
  readonly kind: DeslopSignalKind;
  readonly count: number;
  /** 1-based line numbers where the signal starts or appears. */
  readonly lines: number[];
  /** Optional function names, wrapper names, or peer clone locations. */
  readonly details?: string[];
}

export interface DeslopFileReport {
  readonly path: string;
  readonly score: number;
  readonly signals: DeslopSignal[];
}

export interface DuplicateLocation {
  readonly path: string;
  readonly start: number;
  readonly end: number;
}

export interface DuplicateCluster {
  readonly lines: number;
  readonly locations: DuplicateLocation[];
}

export interface ScannedSource {
  readonly path: string;
  readonly text: string;
  readonly syntax: "c" | "hash";
}

export interface NormalizedLine {
  readonly line: number;
  readonly text: string;
}

export interface DuplicateSpan {
  readonly fileA: number;
  readonly normStartA: number;
  readonly normEndA: number;
  readonly fileB: number;
  readonly normStartB: number;
  readonly normEndB: number;
}

export interface FileDuplicateSummary {
  readonly duplicatedLines: number;
  readonly startLines: number[];
  readonly peers: string[];
}

export interface MicroFileLead {
  readonly codeLines: number;
  readonly detail: string;
}

export interface DeslopDirectoryReport {
  readonly directory: string;
  readonly sourceFiles: number;
  readonly sourceLines: number;
  readonly testFiles: number;
  readonly testLines: number;
  readonly testRatio: number | null;
  readonly candidateFiles: number;
  readonly duplicateLines: number;
  readonly parametricLines: number;
  readonly microFiles: number;
  readonly totalScore: number;
}

export const PARAMETRIC_WINDOW = 8;
const PARAMETRIC_MIN_CHARS = 220;
const PARAMETRIC_MAX_OCCURRENCES = 12;
export const MICRO_FILE_MAX_LINES = 35;
const REEXPORT_SHIM_MAX_LINES = 15;

const PRESERVED_KEYWORDS = new Set([
  "abstract",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "defer",
  "del",
  "delete",
  "do",
  "elif",
  "else",
  "end",
  "enum",
  "except",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "fun",
  "func",
  "function",
  "go",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "is",
  "lambda",
  "let",
  "match",
  "mut",
  "namespace",
  "new",
  "nil",
  "none",
  "not",
  "null",
  "of",
  "or",
  "override",
  "package",
  "pass",
  "private",
  "protected",
  "pub",
  "public",
  "raise",
  "readonly",
  "return",
  "select",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "unless",
  "until",
  "use",
  "using",
  "var",
  "void",
  "when",
  "while",
  "with",
  "yield",
]);

interface StructuralToken {
  readonly kind: "fixed" | "ident";
  readonly value: string;
}

/**
 * Tokenizes one comment-stripped line in linear time, replacing string and
 * numeric literals with placeholders while tagging non-keyword identifiers so a
 * multi-line window can alpha-rename them consistently.
 */
function tokenizeStructuralLine(line: string, syntax: "c" | "hash"): StructuralToken[] {
  const tokens: StructuralToken[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch <= " ") {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || (syntax === "c" && ch === "`")) {
      const quote = ch;
      i++;
      while (i < line.length) {
        const cur = line[i]!;
        if (cur === "\\") i += 2;
        else if (cur === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      tokens.push({ kind: "fixed", value: "$S" });
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      i++;
      while (i < line.length && /[0-9A-Fa-fxXbBoO_.]/.test(line[i]!)) i++;
      tokens.push({ kind: "fixed", value: "$N" });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < line.length && /[\w$]/.test(line[i]!)) i++;
      const word = line.slice(start, i);
      if (PRESERVED_KEYWORDS.has(word)) tokens.push({ kind: "fixed", value: word });
      else tokens.push({ kind: "ident", value: word });
      continue;
    }
    const three = line.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === "..." || three === ">>>" || three === "**=") {
      tokens.push({ kind: "fixed", value: three });
      i += 3;
      continue;
    }
    const two = line.slice(i, i + 2);
    if (
      two === "=>" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "?." ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "::" ||
      two === "->"
    ) {
      tokens.push({ kind: "fixed", value: two });
      i += 2;
      continue;
    }
    tokens.push({ kind: "fixed", value: ch });
    i++;
  }
  return tokens;
}

function windowFingerprint(tokenizedLines: StructuralToken[][], start: number): { key: string; distinctLines: number; distinctIdents: number } {
  const identMap = new Map<string, string>();
  let nextId = 0;
  const rendered: string[] = [];
  const distinct = new Set<string>();
  for (let offset = 0; offset < PARAMETRIC_WINDOW; offset++) {
    const lineTokens = tokenizedLines[start + offset]!;
    const parts: string[] = [];
    for (const token of lineTokens) {
      if (token.kind === "fixed") {
        parts.push(token.value);
      } else {
        let mapped = identMap.get(token.value);
        if (!mapped) {
          mapped = `$${nextId++}`;
          identMap.set(token.value, mapped);
        }
        parts.push(mapped);
      }
    }
    const lineText = parts.join(" ");
    rendered.push(lineText);
    distinct.add(lineText);
  }
  return { key: rendered.join("\n"), distinctLines: distinct.size, distinctIdents: identMap.size };
}

function rangesOverlap(startA: number, endA: number, startB: number, endB: number): boolean {
  return startA <= endB && startB <= endA;
}

function isTextuallyIdentical(
  normA: NormalizedLine[],
  startA: number,
  endA: number,
  normB: NormalizedLine[],
  startB: number,
): boolean {
  for (let offset = 0; offset <= endA - startA; offset++) {
    if (normA[startA + offset]!.text !== normB[startB + offset]!.text) return false;
  }
  return true;
}

/**
 * Finds structurally identical multi-line blocks whose identifiers or literals
 * differ (alpha-renamed per window), skipping any span already covered by an
 * exact `duplicate-block` on the same file pair.
 */
export function findParametricClones(
  sources: ScannedSource[],
  normalizedByFile: NormalizedLine[][],
  exactSpans: DuplicateSpan[],
): { perFile: Map<number, FileDuplicateSummary>; clusters: DuplicateCluster[] } {
  const exactByPair = new Map<string, DuplicateSpan[]>();
  for (const span of exactSpans) {
    const key = `${span.fileA}:${span.fileB}`;
    const list = exactByPair.get(key);
    if (list) list.push(span);
    else exactByPair.set(key, [span]);
  }

  const tokenizedByFile = sources.map((source, fileIndex) =>
    normalizedByFile[fileIndex]!.map(entry => tokenizeStructuralLine(entry.text, source.syntax)),
  );

  const buckets = new Map<string, Array<{ fileIndex: number; normIndex: number }> | null>();
  for (let fileIndex = 0; fileIndex < normalizedByFile.length; fileIndex++) {
    const lines = normalizedByFile[fileIndex]!;
    const tokenized = tokenizedByFile[fileIndex]!;
    for (let normIndex = 0; normIndex + PARAMETRIC_WINDOW <= lines.length; normIndex++) {
      let chars = 0;
      for (let offset = 0; offset < PARAMETRIC_WINDOW; offset++) {
        chars += lines[normIndex + offset]!.text.length;
      }
      if (chars < PARAMETRIC_MIN_CHARS) continue;
      const { key, distinctLines, distinctIdents } = windowFingerprint(tokenized, normIndex);
      if (distinctLines < 3 || distinctIdents < 2) continue;
      const existing = buckets.get(key);
      if (existing === null) continue;
      if (!existing) {
        buckets.set(key, [{ fileIndex, normIndex }]);
      } else if (existing.length >= PARAMETRIC_MAX_OCCURRENCES) {
        buckets.set(key, null);
      } else {
        existing.push({ fileIndex, normIndex });
      }
    }
  }

  const pairStarts = new Map<string, Array<{ a: number; b: number }>>();
  for (const occurrences of buckets.values()) {
    if (!occurrences || occurrences.length < 2) continue;
    for (let i = 0; i < occurrences.length; i++) {
      for (let j = i + 1; j < occurrences.length; j++) {
        const first = occurrences[i]!;
        const second = occurrences[j]!;
        if (first.fileIndex === second.fileIndex && second.normIndex - first.normIndex < PARAMETRIC_WINDOW) continue;
        const key = `${first.fileIndex}:${second.fileIndex}`;
        const list = pairStarts.get(key);
        const item = { a: first.normIndex, b: second.normIndex };
        if (list) list.push(item);
        else pairStarts.set(key, [item]);
      }
    }
  }

  const rawSpans: DuplicateSpan[] = [];
  for (const [pairKey, matches] of pairStarts) {
    const [fileA, fileB] = pairKey.split(":").map(Number) as [number, number];
    const byDiag = new Map<number, number[]>();
    for (const { a, b } of matches) {
      const diag = b - a;
      const list = byDiag.get(diag);
      if (list) list.push(a);
      else byDiag.set(diag, [a]);
    }
    for (const [diag, starts] of byDiag) {
      starts.sort((x, y) => x - y);
      let runStart = starts[0]!;
      let runEnd = runStart + PARAMETRIC_WINDOW - 1;
      for (let i = 1; i < starts.length; i++) {
        const next = starts[i]!;
        const candidateEnd = Math.max(runEnd, next + PARAMETRIC_WINDOW - 1);
        if (next <= runEnd + 1 && (fileA !== fileB || candidateEnd < runStart + diag)) {
          runEnd = candidateEnd;
        } else {
          if (fileA !== fileB || runEnd < runStart + diag) {
            rawSpans.push({ fileA, normStartA: runStart, normEndA: runEnd, fileB, normStartB: runStart + diag, normEndB: runEnd + diag });
          }
          runStart = next;
          runEnd = next + PARAMETRIC_WINDOW - 1;
        }
      }
      if (fileA !== fileB || runEnd < runStart + diag) {
        rawSpans.push({ fileA, normStartA: runStart, normEndA: runEnd, fileB, normStartB: runStart + diag, normEndB: runEnd + diag });
      }
    }
  }

  rawSpans.sort(
    (x, y) =>
      y.normEndA - y.normStartA - (x.normEndA - x.normStartA) ||
      x.fileA - y.fileA ||
      x.fileB - y.fileB ||
      x.normStartA - y.normStartA ||
      x.normStartB - y.normStartB,
  );

  const acceptedByPair = new Map<string, DuplicateSpan[]>();
  const spans: DuplicateSpan[] = [];
  for (const span of rawSpans) {
    const normA = normalizedByFile[span.fileA]!;
    const normB = normalizedByFile[span.fileB]!;
    if (isTextuallyIdentical(normA, span.normStartA, span.normEndA, normB, span.normStartB)) continue;

    const key = `${span.fileA}:${span.fileB}`;
    const exact = exactByPair.get(key);
    if (
      exact?.some(
        kept =>
          rangesOverlap(span.normStartA, span.normEndA, kept.normStartA, kept.normEndA) &&
          rangesOverlap(span.normStartB, span.normEndB, kept.normStartB, kept.normEndB),
      )
    ) {
      continue;
    }

    const accepted = acceptedByPair.get(key) ?? [];
    const redundant = accepted.some(
      kept =>
        rangesOverlap(span.normStartA, span.normEndA, kept.normStartA, kept.normEndA) &&
        rangesOverlap(span.normStartB, span.normEndB, kept.normStartB, kept.normEndB),
    );
    if (redundant) continue;
    accepted.push(span);
    acceptedByPair.set(key, accepted);
    spans.push(span);
  }

  const fileLineSets = new Map<number, Set<number>>();
  const fileStarts = new Map<number, Set<number>>();
  const filePeers = new Map<number, Set<string>>();
  const clusters: DuplicateCluster[] = [];

  const record = (fileIndex: number, normStart: number, normEnd: number, peerIndex: number, peerStart: number, peerEnd: number) => {
    const norm = normalizedByFile[fileIndex]!;
    const peerNorm = normalizedByFile[peerIndex]!;
    const covered = fileLineSets.get(fileIndex) ?? new Set<number>();
    for (let i = normStart; i <= normEnd; i++) covered.add(norm[i]!.line);
    fileLineSets.set(fileIndex, covered);
    const starts = fileStarts.get(fileIndex) ?? new Set<number>();
    starts.add(norm[normStart]!.line);
    fileStarts.set(fileIndex, starts);
    const peers = filePeers.get(fileIndex) ?? new Set<string>();
    const peerLabel = peerIndex === fileIndex
      ? `self:${peerNorm[peerStart]!.line}-${peerNorm[peerEnd]!.line}`
      : `${sources[peerIndex]!.path}:${peerNorm[peerStart]!.line}-${peerNorm[peerEnd]!.line}`;
    peers.add(peerLabel);
    filePeers.set(fileIndex, peers);
  };

  for (const span of spans) {
    const normA = normalizedByFile[span.fileA]!;
    const normB = normalizedByFile[span.fileB]!;
    const count = span.normEndA - span.normStartA + 1;
    record(span.fileA, span.normStartA, span.normEndA, span.fileB, span.normStartB, span.normEndB);
    record(span.fileB, span.normStartB, span.normEndB, span.fileA, span.normStartA, span.normEndA);
    clusters.push({
      lines: count,
      locations: [
        { path: sources[span.fileA]!.path, start: normA[span.normStartA]!.line, end: normA[span.normEndA]!.line },
        { path: sources[span.fileB]!.path, start: normB[span.normStartB]!.line, end: normB[span.normEndB]!.line },
      ],
    });
  }

  const perFile = new Map<number, FileDuplicateSummary>();
  for (const [fileIndex, covered] of fileLineSets) {
    perFile.set(fileIndex, {
      duplicatedLines: covered.size,
      startLines: [...(fileStarts.get(fileIndex) ?? [])].sort((a, b) => a - b),
      peers: [...(filePeers.get(fileIndex) ?? [])].sort().slice(0, 5),
    });
  }

  clusters.sort(
    (a, b) =>
      b.lines - a.lines ||
      a.locations[0]!.path.localeCompare(b.locations[0]!.path) ||
      a.locations[0]!.start - b.locations[0]!.start,
  );
  return { perFile, clusters };
}

const JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const RELATIVE_IMPORT_SPECIFIER = /(?:(?:from|import)\s*\(?|require\s*\()\s*["'](\.[^"']+)["']/g;
const EXEMPT_MICRO_BASENAME = /^(?:index|main|cli|mod|lib|types|constants)\.[^.]+$|\.types\.[^.]+$/i;
const REEXPORT_LINE = /^export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s+["'][^"']+["']\s*;?$/;

function isJsModulePath(file: string): boolean {
  const lower = file.toLowerCase();
  return JS_EXTENSIONS.some(ext => lower.endsWith(ext));
}

function resolveRelativeTarget(fromFile: string, specifier: string, knownFiles: ReadonlySet<string>): string | undefined {
  const baseDir = path.posix.dirname(fromFile);
  const raw = path.posix.normalize(path.posix.join(baseDir, specifier));
  if (knownFiles.has(raw)) return raw;
  const withoutJs = raw.replace(/\.(?:[cm]?js|jsx)$/i, "");
  for (const ext of JS_EXTENSIONS) {
    const candidate = `${withoutJs}${ext}`;
    if (knownFiles.has(candidate)) return candidate;
  }
  for (const ext of JS_EXTENSIONS) {
    const indexCandidate = path.posix.join(raw, `index${ext}`);
    if (knownFiles.has(indexCandidate)) return indexCandidate;
  }
  return undefined;
}

function isPureReexportShim(stripped: string[]): boolean {
  const nonEmpty = stripped.map(line => line.trim()).filter(Boolean);
  if (nonEmpty.length === 0 || nonEmpty.length > REEXPORT_SHIM_MAX_LINES) return false;
  return nonEmpty.every(line => REEXPORT_LINE.test(line));
}

/**
 * Flags over-fragmented production micro-files: tiny JS/TS modules (<= 35 code
 * lines, excluding entrypoints/barrels/type files and tests) that have exactly
 * one non-test caller in the scanned tree, or non-index pure re-export shims.
 */
export function findMicroFiles(
  sources: ScannedSource[],
  strippedByFile: string[][],
  codeLineCounts: number[],
  isTestPath: (file: string) => boolean,
): Map<number, MicroFileLead> {
  const knownFiles = new Set(sources.map(source => source.path));
  const prodImporters = new Map<string, Set<string>>();

  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    if (source.syntax !== "c" || isTestPath(source.path) || !isJsModulePath(source.path)) continue;
    const stripped = strippedByFile[index]!;
    const joined = stripped.join("\n");
    RELATIVE_IMPORT_SPECIFIER.lastIndex = 0;
    let match = RELATIVE_IMPORT_SPECIFIER.exec(joined);
    while (match) {
      const target = resolveRelativeTarget(source.path, match[1]!, knownFiles);
      if (target && target !== source.path) {
        const callers = prodImporters.get(target) ?? new Set<string>();
        callers.add(source.path);
        prodImporters.set(target, callers);
      }
      match = RELATIVE_IMPORT_SPECIFIER.exec(joined);
    }
  }

  const leads = new Map<number, MicroFileLead>();
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    if (source.syntax !== "c" || isTestPath(source.path) || !isJsModulePath(source.path)) continue;
    const base = path.posix.basename(source.path);
    if (EXEMPT_MICRO_BASENAME.test(base)) continue;
    const lines = codeLineCounts[index]!;
    if (lines === 0 || lines > MICRO_FILE_MAX_LINES) continue;

    if (isPureReexportShim(strippedByFile[index]!)) {
      leads.set(index, { codeLines: lines, detail: `${lines} lines, re-export shim` });
      continue;
    }

    const callers = prodImporters.get(source.path);
    if (callers && callers.size === 1) {
      const soleCaller = [...callers][0]!;
      if (!/^index\.[^.]+$/i.test(path.posix.basename(soleCaller))) {
        leads.set(index, { codeLines: lines, detail: `${lines} lines, sole caller ${soleCaller}` });
      }
    }
  }
  return leads;
}

/**
 * Rolls up per-file metrics and candidate signals by parent directory to expose
 * duplication clusters, over-fragmented modules, and high test-to-source hotspots.
 */
export function summarizeDirectories(
  sources: ScannedSource[],
  codeLineCounts: number[],
  reports: DeslopFileReport[],
  isTestPath: (file: string) => boolean,
): DeslopDirectoryReport[] {
  const reportByPath = new Map(reports.map(report => [report.path, report]));
  const buckets = new Map<
    string,
    {
      sourceFiles: number;
      sourceLines: number;
      testFiles: number;
      testLines: number;
      candidateFiles: number;
      duplicateLines: number;
      parametricLines: number;
      microFiles: number;
      totalScore: number;
    }
  >();

  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    const dir = path.posix.dirname(source.path);
    const lines = codeLineCounts[index]!;
    const entry = buckets.get(dir) ?? {
      sourceFiles: 0,
      sourceLines: 0,
      testFiles: 0,
      testLines: 0,
      candidateFiles: 0,
      duplicateLines: 0,
      parametricLines: 0,
      microFiles: 0,
      totalScore: 0,
    };

    if (isTestPath(source.path)) {
      entry.testFiles++;
      entry.testLines += lines;
    } else {
      entry.sourceFiles++;
      entry.sourceLines += lines;
    }

    const report = reportByPath.get(source.path);
    if (report) {
      entry.candidateFiles++;
      entry.totalScore += report.score;
      for (const signal of report.signals) {
        if (signal.kind === "duplicate-block") entry.duplicateLines += signal.count;
        else if (signal.kind === "parametric-clone") entry.parametricLines += signal.count;
        else if (signal.kind === "micro-file") entry.microFiles++;
      }
    }
    buckets.set(dir, entry);
  }

  const summaries: DeslopDirectoryReport[] = [];
  for (const [directory, entry] of buckets) {
    if (entry.candidateFiles === 0 && entry.testLines < 200) continue;
    const testRatio = entry.sourceLines > 0
      ? Math.round((entry.testLines / entry.sourceLines) * 100) / 100
      : null;
    summaries.push({ directory, ...entry, testRatio });
  }

  summaries.sort(
    (a, b) =>
      b.totalScore - a.totalScore ||
      b.duplicateLines + b.parametricLines - (a.duplicateLines + a.parametricLines) ||
      b.testLines + b.sourceLines - (a.testLines + a.sourceLines) ||
      a.directory.localeCompare(b.directory),
  );
  return summaries;
}
