/** Which repositories other processes are working in. */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { HARNESSES } from "../processes/session";

export interface Proc {
  readonly pid: number;
  readonly ppid: number;
  /** Process group: members of the caller's shell pipeline share it. */
  readonly pgid?: number;
  readonly name: string;
  readonly args: string;
  /** Elapsed wall-clock runtime in seconds from `ps etime=`, when available. */
  readonly ageSeconds?: number;
  cwd?: string;
  /** lsof named the working directory but could not read it, as Linux does for non-dumpable processes. */
  readonly unreadable?: true;
}

export interface BusyOptions {
  /**
   * When set (only when `--min-age` is given and `--deps` is not selected),
   * a known agent harness running at least this long with no active non-MCP
   * worker children counts as idle, and harness-owned MCP server subtrees do
   * not block cleanup on their own.
   */
  readonly quietHarnessMinAgeMs?: number;
}

/** Parses POSIX `ps etime=` (`[[dd-]hh:]mm:ss`) into elapsed seconds, or undefined when malformed. */
export function parseEtime(value: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return (((days * 24 + hours) * 60 + minutes) * 60) + seconds;
}

const MCP_PACKAGE = /^(?:@[^/\s]+\/)?mcp[-_]?server(?:@[^\s]*)?$|^@modelcontextprotocol\/server-[^\s]+$/i;
const MCP_BIN = /^mcp[-_]?server(?:\.[cm]?js|@[^\s]*)?$/i;
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const MANAGER_EXEC = new Set(["npm", "npm-cli", "bun", "pnpm", "yarn"]);
const EXEC_VERBS = new Set(["exec", "x", "dlx"]);
const MANAGER_VALUE_FLAGS = new Set(["-C", "--cwd", "--prefix", "--dir", "-F", "--filter"]);
const INTERPRETER = /^(?:node|nodejs|bun|deno|python[0-9.]*|ruby|perl)$/;
/** Zero-argument interpreter flags that may safely precede a script path (fail closed on unknown flags). */
const INTERPRETER_BOOL_FLAGS = new Set(["--", "--bun", "--no-warnings", "--no-deprecation", "--enable-source-maps", "-I", "-u", "-B", "-S", "-E", "-s"]);
const HERMES_PYTHON = /^(?:\S*\/)?python[0-9.]*(?:\s+-[A-Za-z]+)*\s+(?:-m\s+hermes[\w.]*(?:\s|$)|-c\s+.*\bhermes_(?:cli|agent)\b|(?:\S*\/)?hermes(?:\s|$))/;

/**
 * Whether `proc` is a known coding-agent harness.
 * For interpreter-launched wrappers (`node /opt/bin/codex`), accepts only
 * extensionless bin entrypoints in `HARNESSES` (not project scripts such as
 * `node dist/gemini.js`, `bun src/goose.ts`, or `python3 hermes.py`).
 */
export function isHarness(proc: Proc): boolean {
  if (HARNESSES.has(proc.name)) return true;
  const trimmed = proc.args.trim();
  if (HERMES_PYTHON.test(trimmed)) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const first = path.basename(tokens[0]!).replace(/^-/, "");
  if (!INTERPRETER.test(first)) return false;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (INTERPRETER_BOOL_FLAGS.has(token)) continue;
    if (token.startsWith("-")) return false;
    return HARNESSES.has(path.basename(token));
  }
  return false;
}

export interface RunnerPackage {
  readonly spec: string;
  readonly scope?: string;
  readonly stem: string;
}

function parsePackageSpec(spec: string): RunnerPackage {
  const hasScope = spec.startsWith("@") && spec.includes("/");
  const scope = hasScope ? spec.slice(1, spec.indexOf("/")).toLowerCase() : undefined;
  const unscoped = hasScope ? spec.slice(spec.indexOf("/") + 1) : spec;
  const at = unscoped.indexOf("@");
  const stem = (at > 0 ? unscoped.slice(0, at) : unscoped).toLowerCase();
  return { spec, ...(scope ? { scope } : {}), stem };
}

/** Package spec launched by a one-off package runner (`npx`, `bunx`, `pnpx`, `npm exec`, `bun x`, `pnpm dlx`), or undefined. */
export function runnerPackage(args: string): RunnerPackage | undefined {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return undefined;
  const first = path.basename(tokens[0]!).replace(/^-/, "").replace(/\.(?:c|m)?js$/, "");
  let pkgStart = -1;
  if (PACKAGE_RUNNERS.has(first)) {
    pkgStart = 1;
  } else if (MANAGER_EXEC.has(first)) {
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (MANAGER_VALUE_FLAGS.has(token)) {
        i++;
        continue;
      }
      if (token.startsWith("-")) continue;
      if (EXEC_VERBS.has(token)) pkgStart = i + 1;
      break;
    }
  }
  if (pkgStart < 0) return undefined;
  for (let i = pkgStart; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "--") continue;
    if (token === "-p" || token === "--package") {
      const pkg = tokens[++i];
      if (pkg) return parsePackageSpec(pkg);
      continue;
    }
    if (token.startsWith("--package=")) return parsePackageSpec(token.slice("--package=".length));
    if (token.startsWith("-")) continue;
    return parsePackageSpec(token);
  }
  return undefined;
}

/**
 * Whether `proc` is a long-lived MCP server launcher or binary.
 * Inspects `args` when available (falling back to `name` only when `args` is
 * empty) and matches only the launched executable, runner package (`npx`/`npm exec`),
 * or interpreter entry script — failing closed on unknown interpreter flags.
 */
export function isMcpServer(proc: Proc): boolean {
  const tokens = proc.args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return MCP_BIN.test(proc.name);
  const first = path.basename(tokens[0]!).replace(/^-/, "").replace(/\.(?:c|m)?js$/, "");
  if (MCP_BIN.test(first)) return true;

  const pkg = runnerPackage(proc.args);
  if (pkg) return MCP_PACKAGE.test(pkg.spec);

  if (INTERPRETER.test(first)) {
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (INTERPRETER_BOOL_FLAGS.has(token)) continue;
      if (token.startsWith("-")) return false;
      return MCP_BIN.test(path.basename(token));
    }
  }
  return false;
}

export const PIPELINE_FILTERS = new Set(["head", "tail", "less", "more", "cat", "tee", "grep", "rg", "sed", "awk", "jq", "sort", "uniq", "wc", "cut", "tr", "column"]);
/** An interactive shell waiting at a prompt; `bash build.sh` and `sh -c ...` are working. */
const IDLE_SHELL = /^-?(?:\S*\/)?(?:zsh|bash|sh|fish|dash|tmux)(?:\s+-[il]+)*$/;
function idleShell(proc: Proc): boolean {
  return IDLE_SHELL.test(proc.args.trim());
}

/** Whether a ps `stat` column names a zombie, dead, or exiting process (no cwd left to protect). */
export function isExitingStat(stat: string): boolean {
  return stat.startsWith("Z") || stat.startsWith("X") || stat.includes("E");
}

function defaultSignal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Classify one `ps -o stat= -p <pid>` result: `""` when the pid is gone, `null` when ps failed (fail closed). */
export function classifyPsStat(result: {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}): string | null {
  if (result.error) return null;
  const stat = result.stdout.trim();
  if (result.status === 0) return stat;
  if (result.status === 1 && stat.length === 0 && result.stderr.trim().length === 0) return "";
  return null;
}

function defaultReadStat(pid: number): string | null {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  return classifyPsStat({
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  });
}

/**
 * Whether `pid` is still a live, non-exiting process. `kill(pid, 0)` alone
 * returns true for an unreaped zombie or a macOS exiting (`E`) process whose
 * working directory the kernel has already released, so confirm with `ps`.
 */
export function isLiveProcess(
  pid: number,
  signal: (target: number) => boolean = defaultSignal,
  readStat: (target: number) => string | null = defaultReadStat,
): boolean {
  if (!signal(pid)) return false;
  const stat = readStat(pid);
  if (stat === null) return true;
  return stat.length > 0 && !isExitingStat(stat);
}

/** Every process's cwd; throws when it cannot list them, so busy repositories are never mistaken for idle ones. */
export function processes(): Proc[] {
  const list = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    // lsof exits 1 when some processes are unreadable but still lists the rest; completeness is checked below.
    if (result.error || !result.stdout || (result.status !== 0 && !(command === "lsof" && result.status === 1))) {
      throw new Error(`cannot list processes with ${command} (${result.error?.message ?? `exit ${result.status}`}); ${UNLISTED}`);
    }
    return result.stdout;
  };
  const table = list("ps", ["-axo", "pid=,ppid=,pgid=,uid=,stat=,etime=,comm="]);
  // -ww: never truncate command lines, which busy detection reads for path arguments and installs.
  const args = list("ps", ["-ww", "-axo", "pid=,args="]);
  const cwds = list("lsof", ["-nP", "-d", "cwd", "-Fpn"]);
  return parseProcesses(table, args, cwds, process.getuid?.() ?? -1, pid => isLiveProcess(pid));
}

const UNLISTED = "without every process's working directory busy repositories cannot be detected, so pass --include-busy only if none is in use";

/**
 * Joins `ps` and `lsof` output. Throws when lsof lists no working directory
 * for a live process of this user, so partial visibility never passes for
 * idle. A working directory lsof lists as unreadable (Linux's non-dumpable
 * processes, such as `(sd-pam)` or an `sshd` session) is marked `unreadable`,
 * and busyRoots attributes that process by its absolute path arguments.
 * Other users' processes (root daemons) are listed when lsof can read them.
 */
export function parseProcesses(table: string, argsOutput: string, lsofOutput: string, uid: number, alive: (pid: number) => boolean): Proc[] {
  const rows = parseTable(table);
  const args = parseArgs(argsOutput);
  const { cwds, unreadable } = parseCwds(lsofOutput);
  // A process that exited between ps and lsof has nothing left to protect.
  // Stop after four unseen processes: the error reports three plus ellipsis, so a blind lsof never probes hundreds.
  const unseen: Row[] = [];
  for (const row of rows) {
    if (row.uid === uid && !row.exiting && !cwds.has(row.pid) && !unreadable.has(row.pid) && alive(row.pid)) {
      unseen.push(row);
      if (unseen.length === 4) break;
    }
  }
  if (unseen.length > 0) {
    throw new Error(
      `cannot read the working directory of ${unseen
        .slice(0, 3)
        .map(row => `${row.name} ${row.pid}`)
        .join(", ")}${unseen.length > 3 ? ", ..." : ""}; ${UNLISTED}`,
    );
  }
  return rows
    .filter(row => !row.exiting)
    .map(({ pid, ppid, pgid, name, ageSeconds }) => ({
      pid,
      ppid,
      pgid,
      name,
      args: args.get(pid) ?? "",
      ...(ageSeconds !== undefined ? { ageSeconds } : {}),
      cwd: cwds.get(pid),
      ...(unreadable.has(pid) ? { unreadable: true as const } : {}),
    }));
}

interface Row {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  exiting: boolean;
  ageSeconds?: number;
  name: string;
}

/** Rows of `ps -axo pid=,ppid=,pgid=,uid=,stat=,etime=,comm=` (also accepts 6-column tables without `etime`). */
function parseTable(table: string): Row[] {
  const rows: Row[] = [];
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const rest = match[6]!.trim();
    const withAge = /^(\S+)\s+(.+)$/.exec(rest);
    const ageSeconds = withAge ? parseEtime(withAge[1]!) : undefined;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      uid: Number(match[4]),
      exiting: isExitingStat(match[5]!),
      ...(ageSeconds !== undefined ? { ageSeconds } : {}),
      name: path.basename((ageSeconds !== undefined ? withAge![2]! : rest).trim()),
    });
  }
  return rows;
}

/** Command lines by pid from `ps -axo pid=,args=`. */
function parseArgs(argsOutput: string): Map<number, string> {
  const args = new Map<number, string>();
  for (const line of argsOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) args.set(Number(match[1]), match[2]!);
  }
  return args;
}

/** Working directories by pid from `lsof -d cwd -Fpn`. */
function parseCwds(lsofOutput: string): { cwds: Map<number, string>; unreadable: Set<number> } {
  const cwds = new Map<number, string>();
  const unreadable = new Set<number>();
  let current = 0;
  for (const line of lsofOutput.split("\n")) {
    if (line.startsWith("p")) current = Number(line.slice(1));
    else if (!line.startsWith("n") || !current) continue;
    // Linux's lsof names an unreadable cwd `/proc/<pid>/cwd (readlink: Permission denied)`: that is no directory.
    else if (/ \((?:readlink|stat): /.test(line)) unreadable.add(current);
    else cwds.set(current, line.slice(1));
  }
  return { cwds, unreadable };
}

const SCOPED_PACKAGE = /^@[^/\s]+\/[^/\s]+$/;

/** The entry script token for an interpreter invocation (`node mcp-server.js`), if any. */
function interpreterEntry(tokens: string[]): string | undefined {
  if (tokens.length < 2) return undefined;
  const first = path.basename(tokens[0]!).replace(/^-/, "");
  if (!INTERPRETER.test(first)) return undefined;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (INTERPRETER_BOOL_FLAGS.has(token)) continue;
    if (token.startsWith("-")) return undefined;
    return token;
  }
  return undefined;
}

/**
 * Absolute paths that a command line's path-like arguments (`a/b`, `--flag=./x`, `-C ../dir`) resolve to;
 * without a working directory, only the absolute ones. When `includeLaunchedPaths` is true (for a quiet
 * MCP process whose inherited cwd is ignored), `@scope/pkg` tokens are skipped as relative paths while
 * `argv[0]` (when path-like) and any bare interpreter entry script (`node mcp-server.js`) are resolved
 * against `cwd` so a binary or script running out of build output still marks its repository busy.
 */
function argumentPaths(args: string, cwd: string | undefined, includeLaunchedPaths = false): string[] {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const paths: string[] = [];
  if (tokens.length > 0) {
    const exe = tokens[0]!;
    if (cwd === undefined ? path.isAbsolute(exe) : exe.includes("/")) paths.push(path.resolve(cwd ?? "/", exe));
    if (includeLaunchedPaths) {
      const entry = interpreterEntry(tokens);
      if (entry && !SCOPED_PACKAGE.test(entry) && (cwd !== undefined || path.isAbsolute(entry))) {
        paths.push(path.resolve(cwd ?? "/", entry));
      }
    }
  }
  for (const token of tokens.slice(1)) {
    const value = token.startsWith("-") && token.includes("=") ? token.slice(token.indexOf("=") + 1) : token;
    if (value === "" || value.startsWith("-")) continue;
    if (includeLaunchedPaths && SCOPED_PACKAGE.test(value)) continue;
    if (cwd === undefined ? path.isAbsolute(value) : value.includes("/") || value === "." || value === "..") paths.push(path.resolve(cwd ?? "/", value));
  }
  return paths;
}

/** This process and its ancestors: the agent, shell, or launcher (`bunx`, `bun run`) that ran it. */
export function selfAndAncestors(procs: Proc[], self = process.pid): Set<number> {
  const parent = new Map(procs.map(proc => [proc.pid, proc.ppid]));
  const ancestors = new Set<number>();
  for (let pid: number | undefined = self; pid && !ancestors.has(pid); pid = parent.get(pid)) ancestors.add(pid);
  return ancestors;
}

/** Whether `script` is an interpreter entry point belonging to the MCP runner package `pkg`. */
function scriptMatchesMcpPackage(script: string, pkg: RunnerPackage): boolean {
  const lower = script.toLowerCase();
  const base = path.basename(lower);
  const segments = lower.split(/[/\\]/);
  if (segments.some(segment => segment === pkg.stem || segment.startsWith(`${pkg.stem}.`))) return true;
  if (/(?:^|\/)node_modules\/\.bin\/[^/]+$/.test(lower)) {
    if (base.includes(pkg.stem) || (pkg.scope !== undefined && base.includes(pkg.scope) && base.includes("mcp"))) return true;
  }
  return false;
}

/**
 * Processes that can be relaxed when `--min-age` is set and `--deps` is not:
 * - `harnesses`: harnesses running at least `minAgeMs` with no active non-MCP
 *   worker descendants (skipped completely).
 * - `mcpCwdOnly`: MCP server launchers (and, only for package-runner launchers
 *   such as `npm exec` / `npx`, their direct leaf interpreter child whose
 *   script resolves to the launched package) owned by a quiet harness; only
 *   their inherited `cwd` is ignored, while path arguments and any non-MCP
 *   descendants still mark their repositories busy.
 */
function quietProcesses(procs: Proc[], minAgeMs: number, self: number, ancestors: ReadonlySet<number>): { harnesses: Set<number>; mcpCwdOnly: Set<number> } {
  const children = new Map<number, Proc[]>();
  for (const proc of procs) {
    const list = children.get(proc.ppid);
    if (list) list.push(proc);
    else children.set(proc.ppid, [proc]);
  }
  const isQuietMcpLeafChild = (proc: Proc, pkg: RunnerPackage): boolean => {
    if ((children.get(proc.pid)?.length ?? 0) !== 0) return false;
    const tokens = proc.args.trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 2) return false;
    const first = path.basename(tokens[0]!).replace(/^-/, "");
    if (!INTERPRETER.test(first)) return false;
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (INTERPRETER_BOOL_FLAGS.has(token)) continue;
      if (token.startsWith("-")) return false;
      return scriptMatchesMcpPackage(token, pkg);
    }
    return false;
  };
  const mcpRuntimeChildren = (mcp: Proc): Proc[] | undefined => {
    const direct = children.get(mcp.pid) ?? [];
    if (direct.length === 0) return [];
    // Only a package-runner MCP launcher (`npm exec`, `npx`, ...) is expected to have a leaf runtime child.
    const pkg = runnerPackage(mcp.args);
    if (!pkg || !MCP_PACKAGE.test(pkg.spec)) return undefined;
    if (direct.every(child => isQuietMcpLeafChild(child, pkg))) return direct;
    return undefined;
  };
  const inspectHarness = (rootPid: number): { active: boolean; mcpPids: number[] } => {
    const visited = new Set<number>([rootPid]);
    const queue = [...(children.get(rootPid) ?? [])];
    const mcpPids: number[] = [];
    while (queue.length > 0) {
      const child = queue.shift()!;
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      // This cleanup command's own process chain under a scheduling harness (e.g. Hermes cron) is not another worker.
      if (ancestors.has(child.pid) || child.pid === self || child.ppid === self) continue;
      if (isMcpServer(child)) {
        const runtime = mcpRuntimeChildren(child);
        if (!runtime) return { active: true, mcpPids: [] };
        mcpPids.push(child.pid, ...runtime.map(leaf => leaf.pid));
        continue;
      }
      if (idleShell(child) || (isHarness(child) && child.ageSeconds !== undefined && child.ageSeconds * 1000 >= minAgeMs)) {
        for (const grand of children.get(child.pid) ?? []) queue.push(grand);
        continue;
      }
      return { active: true, mcpPids: [] };
    }
    return { active: false, mcpPids };
  };
  const harnesses = new Set<number>();
  const mcpCwdOnly = new Set<number>();
  for (const proc of procs) {
    if (!isHarness(proc) || proc.ageSeconds === undefined || proc.ageSeconds * 1000 < minAgeMs) continue;
    const result = inspectHarness(proc.pid);
    if (!result.active) {
      harnesses.add(proc.pid);
      for (const pid of result.mcpPids) mcpCwdOnly.add(pid);
    }
  }
  return { harnesses, mcpCwdOnly };
}

/**
 * Processes working in each root, other than this process, its ancestors (the
 * agent or shell that ran it), its children, idle shells, text filters in its
 * process group (`| head`, `| jq`: the rest of the caller's pipeline), and
 * (when `options.quietHarnessMinAgeMs` is set) quiet harnesses (with only the
 * inherited `cwd` of their quiet MCP servers ignored, never roots named in
 * arguments).
 * A process counts for the root holding its cwd and for every root a path in
 * its arguments points into.
 * A build or server in the same group still counts: non-interactive shells
 * put background jobs there too. A process in a
 * nested root counts only for the deepest root containing it.
 */
export function busyRoots(procs: Proc[], roots: string[], self = process.pid, options?: BusyOptions): Map<string, Proc[]> {
  const ancestors = selfAndAncestors(procs, self);
  const group = procs.find(proc => proc.pid === self)?.pgid;
  const quiet = options?.quietHarnessMinAgeMs !== undefined ? quietProcesses(procs, options.quietHarnessMinAgeMs, self, ancestors) : undefined;
  const busy = new Map<string, Proc[]>();
  const byDepth = roots.toSorted((a, b) => b.length - a.length);
  for (const proc of procs) {
    const pipeline = group !== undefined && proc.pgid === group && PIPELINE_FILTERS.has(proc.name);
    if ((!proc.cwd && !proc.unreadable) || ancestors.has(proc.pid) || proc.ppid === self || pipeline || idleShell(proc) || quiet?.harnesses.has(proc.pid)) continue;
    const ignoreCwd = quiet?.mcpCwdOnly.has(proc.pid) ?? false;
    for (const root of touchedRoots(proc.cwd, proc.args, byDepth, ignoreCwd)) busy.set(root, [...(busy.get(root) ?? []), proc]);
  }
  return busy;
}

/** The deepest root holding a process's cwd (unless `ignoreCwd`), and the deepest holding each path in its arguments. */
function touchedRoots(cwd: string | undefined, args: string, byDepth: string[], ignoreCwd = false): Set<string> {
  const deepest = (location: string) => byDepth.find(candidate => location === candidate || location.startsWith(`${candidate}/`));
  const touched = new Set<string>();
  const home = ignoreCwd || cwd === undefined ? undefined : deepest(cwd);
  if (home) touched.add(home);
  // A process can work in a root it is not in: `cargo build --manifest-path checkouts/app/Cargo.toml`.
  for (const location of argumentPaths(args, cwd, ignoreCwd)) {
    const root = deepest(location);
    if (root) touched.add(root);
  }
  return touched;
}
