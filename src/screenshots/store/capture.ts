/** Running a repository's capture under the lock and recording it. */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { git, gitValue } from "./git";
import { linkState } from "./link";
import { acquireLock, alive, type LockInfo, replaceLock } from "./lock";
import { claimNamespace } from "./namespace";
import {
  type CaptureRecord,
  type FinishedStatus,
  type RecordFields,
  type RunningRecord,
  readRecord,
  type StoredRecord,
  transition,
  writeRecord,
} from "./record";
import { lockPath, SCREENSHOTS_STORE, type StoreKind, storeDir, type Target } from "./store";
import { packageScripts } from "./targets";

export interface Runner {
  /**
   * Starts the repository's capture with inherited output and the given
   * environment, in a process group of its own when it can. Resolves with its
   * exit code and that group, which must be empty before the lock is released.
   */
  capture(root: string, args: string[], env: NodeJS.ProcessEnv, started: (pgid: number) => void): Promise<{ code: number | null; pgid?: number }>;
}

export function runnerFor(kind: StoreKind): Runner {
  return {
    capture(root, args, env, started) {
      return new Promise((resolve, reject) => {
        // detached gives the capture its own process group, so its descendants can be found, signalled, and waited for.
        // The script's output goes to stderr, so a --json report on stdout stays parseable.
        const child = spawn("bun", ["run", kind.script, ...args], { cwd: root, env, stdio: ["inherit", 2, "inherit"], detached: true });
        child.once("error", error => reject(new Error(`Could not run bun: ${error.message}`)));
        child.once("spawn", () => {
          if (child.pid) started(child.pid);
        });
        child.once("exit", code => resolve({ code, ...(child.pid ? { pgid: child.pid } : {}) }));
      });
    },
  };
}

export const RUNNER: Runner = runnerFor(SCREENSHOTS_STORE);

/**
 * Waits for every process in a group to exit, stopping them after `graceMs`.
 * `exited` means they finished on their own; `stopped` that they had to be
 * killed, so their output is incomplete; `stuck` that some still run.
 */
export async function drainGroup(pgid: number, graceMs = 30_000, killMs = 10_000): Promise<"exited" | "stopped" | "stuck"> {
  const empty = () => !alive(-pgid);
  const wait = async (ms: number) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise(done => setTimeout(done, 100))) if (empty()) return true;
    return empty();
  };
  if (await wait(graceMs)) return "exited";
  process.stderr.write(`Capture processes in group ${pgid} outlived the capture; stopping them, so this capture fails.\n`);
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    /* exited meanwhile */
  }
  if (await wait(killMs)) return "stopped";
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    /* exited meanwhile */
  }
  return (await wait(killMs)) ? "stopped" : "stuck";
}

/** A capture as planned: what it would run and record. */
interface PlannedCapture {
  readonly name: string;
  readonly project: string;
  readonly store: string;
  readonly command: string;
  readonly commit: string;
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly merged: boolean | null;
  readonly previous?: StoredRecord;
  readonly applied?: never;
  readonly record?: never;
}

/** A planned capture that ran, with the record it left; `--json` prints `applied` before `record`. */
interface AppliedCapture extends Omit<PlannedCapture, "applied" | "record"> {
  readonly applied: true;
  readonly record: CaptureRecord;
}

export type CapturePlan = PlannedCapture | AppliedCapture;

/** Local changes, including edits behind assume-unchanged or skip-worktree flags that git status cannot see. */
function isDirty(root: string): boolean {
  const checked = (...args: string[]) => {
    const result = git(root, ...args);
    // A check that fails proves nothing about the tree, so it never passes for clean.
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${root}; cannot tell whether it has local changes`);
    return result.stdout;
  };
  // `ls-files -v` tags assume-unchanged entries in lowercase and skip-worktree entries with S.
  if (
    checked("ls-files", "-v")
      .split("\n")
      .some(line => /^[a-zS] /.test(line))
  )
    return true;
  // Configured submodule ignore settings could hide a submodule's changes; count them all.
  return checked("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none") !== "";
}

/** How long leftover capture processes get before they are stopped; tests shorten it. */
export interface Timing {
  readonly graceMs?: number;
  readonly killMs?: number;
  /** Waits for the capture's group; tests substitute one that reports a group that would not stop. */
  readonly drain?: (pgid: number, graceMs?: number, killMs?: number) => Promise<Awaited<ReturnType<typeof drainGroup>>>;
}

export interface CaptureOptions {
  readonly apply: boolean;
  readonly allowDirty: boolean;
  readonly args: string[];
}

export async function capture(
  target: Target,
  artifacts: string,
  options: CaptureOptions,
  runner?: Runner,
  timing: Timing = {},
  kind: StoreKind = SCREENSHOTS_STORE,
): Promise<CapturePlan> {
  const plan = planCapture(target, artifacts, options, false, kind);
  if (!options.apply) return plan;
  return runCapture(target, artifacts, plan, options.args, runner ?? runnerFor(kind), timing, kind);
}

/**
 * Checks the repository can be captured and describes the capture, changing
 * nothing. `willLink` plans a clone that is not linked yet as linked, for a
 * caller that links it before capturing; capture() itself never passes it.
 */
export function planCapture(
  target: Target,
  artifacts: string,
  options: Omit<CaptureOptions, "apply">,
  willLink = false,
  kind: StoreKind = SCREENSHOTS_STORE,
): PlannedCapture {
  if (typeof packageScripts(target.root)[kind.script] !== "string") {
    throw new Error(`${target.name} has no \`${kind.script}\` package script; see the ${kind.skill} skill's repository contract`);
  }
  const state = linkState(target, artifacts, kind);
  if (state.state !== "linked" && !willLink) throw new Error(`${target.name}/${kind.link} is ${state.state}, not linked to the store; run \`link --apply\` first`);
  // Refused here too, not only under the lock, so a capture into another repository's namespace links no clone.
  const foreign = claimNamespace(target, artifacts, false, kind);
  if (foreign) throw new Error(foreign);
  const commit = gitValue(target.root, "rev-parse", "HEAD");
  if (!commit) throw new Error(`${target.name} has no commit to capture`);
  const dirty = isDirty(target.root);
  if (dirty && !options.allowDirty) {
    throw new Error(`${target.name} has local changes; a shared capture would publish them. Commit first, or pass --allow-dirty for a local-only look`);
  }
  const branch = gitValue(target.root, "symbolic-ref", "--quiet", "--short", "HEAD") ?? null;
  const upstream = gitValue(target.root, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD");
  const merged = upstream ? git(target.root, "merge-base", "--is-ancestor", commit, upstream).status === 0 : null;
  const store = storeDir(target, artifacts, kind);
  const planned = readRecord(store);
  return {
    name: target.name,
    project: target.project,
    store,
    command: ["bun", "run", kind.script, ...options.args].join(" "),
    commit,
    branch,
    dirty,
    merged,
    ...(planned ? { previous: planned } : {}),
  };
}

/** Signals that would end this process while its capture keeps writing: a closed terminal sends SIGHUP. */
const FORWARDED: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Runs a planned capture under the project's lock and records how it finished. */
async function runCapture(
  target: Target,
  artifacts: string,
  plan: PlannedCapture,
  args: string[],
  runner: Runner,
  timing: Timing,
  kind: StoreKind,
): Promise<AppliedCapture> {
  const { store } = plan;
  const startedAt = new Date().toISOString();
  const lockFile = lockPath(target, artifacts, kind);
  const holder: LockInfo = { pid: process.pid, host: os.hostname(), checkout: target.root, startedAt };
  const release = acquireLock(lockFile, holder, kind.plural);
  // Forward SIGINT, SIGTERM, and SIGHUP to the capture's group and finish here, so the record and lock are settled.
  let signal: NodeJS.Signals | undefined;
  let group: number | undefined;
  const hold = (received: NodeJS.Signals) => {
    signal = received;
    if (group !== undefined)
      try {
        process.kill(-group, received);
      } catch {
        /* already gone */
      }
  };
  for (const name of FORWARDED) process.on(name, hold);
  try {
    // Re-read under the lock: the previous capture is now settled.
    const previous = readRecord(store);
    const foreign = claimNamespace(target, artifacts, true, kind);
    if (foreign) throw new Error(foreign);
    const { base, inheritsIncomplete } = runningRecord(target, plan, args, previous, startedAt);
    const running = transition(previous, { type: "start", fields: base });
    writeRecord(store, running);
    let exitCode: number | null = null;
    // Runners that honor the output env var must write through the link, whatever the caller's shell exports.
    const env = { ...process.env, [kind.outputEnv]: path.join(target.root, kind.link) };
    let drained: Awaited<ReturnType<typeof drainGroup>> = "exited";
    let finished: CaptureRecord;
    try {
      const result = await runner.capture(target.root, args, env, pgid => {
        group = pgid;
        // Record the capture's own group in the lock, so a person can find leftovers if this process is killed.
        // This runs in the spawn listener, where a throw would end agent-tool with the capture unsupervised.
        try {
          replaceLock(lockFile, { ...holder, pgid });
        } catch (error) {
          process.stderr.write(`Could not record the capture's process group ${pgid} in ${lockFile}: ${(error as Error).message}\n`);
        }
      });
      exitCode = result.code;
      if (result.pgid !== undefined) drained = await (timing.drain ?? drainGroup)(result.pgid, timing.graceMs, timing.killMs);
    } finally {
      finished = finishedRecord(target, artifacts, plan, running, { exitCode, signal, drained, inheritsIncomplete }, kind);
      // The capture may have replaced the shared directory's contents; the record goes back in either way.
      writeRecord(store, finished);
    }
    if (drained === "stuck") throw new Error(`capture processes in group ${group} would not stop; the lock ${lockFile} stays until they are gone`);
    release();
    return { ...plan, applied: true, record: finished };
  } catch (error) {
    // Release only when no capture process can still be writing.
    if (group === undefined || !alive(-group)) release();
    throw error;
  } finally {
    for (const name of FORWARDED) process.off(name, hold);
  }
}

/** The record's fields while the capture runs, and whether a complete one still counts as incomplete. */
function runningRecord(
  target: Target,
  plan: PlannedCapture,
  args: string[],
  previous: StoredRecord | undefined,
  startedAt: string,
): { base: RecordFields; inheritsIncomplete: boolean } {
  const { commit, branch, dirty, merged } = plan;
  // A partial capture keeps whatever else the store holds; with no record, that is of unknown provenance.
  const partial = args.length > 0;
  const inheritsDirty = partial && previous?.dirty === true;
  const inheritsIncomplete = partial && (previous === undefined || previous.status !== "complete");
  const base = {
    schemaVersion: 1 as const,
    project: target.project,
    ...(target.repo ? { repo: target.repo } : {}),
    commit,
    branch,
    dirty: dirty || inheritsDirty,
    args,
    // Kept images are only as merged as the capture that made them.
    merged: partial && previous && previous.merged !== true && merged !== false ? previous.merged : merged,
    ...(partial && previous ? { over: { commit: previous.commit, status: previous.status, dirty: previous.dirty } } : {}),
    checkout: target.root,
    host: os.hostname(),
    startedAt,
  };
  return { base, inheritsIncomplete };
}

/** How a capture's run ended, as the finished record judges it. */
interface RunOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | undefined;
  readonly drained: Awaited<ReturnType<typeof drainGroup>>;
  readonly inheritsIncomplete: boolean;
}

/** The record of a finished capture, after checking that the clone still shows the planned commit through the link. */
function finishedRecord(
  target: Target,
  artifacts: string,
  plan: PlannedCapture,
  running: RunningRecord,
  outcome: RunOutcome,
  kind: StoreKind,
): CaptureRecord {
  const { exitCode, signal, drained, inheritsIncomplete } = outcome;
  const shows = showsPlannedCommit(target, artifacts, plan, kind);
  const finalStatus = (): FinishedStatus => {
    if (exitCode !== 0 || signal || !shows || drained !== "exited") return "failed";
    return inheritsIncomplete ? "incomplete" : "complete";
  };
  return transition(running, { type: "finish", status: finalStatus(), finishedAt: new Date().toISOString(), exitCode });
}

/**
 * Whether the clone still shows the planned commit through the link, saying why when it does not.
 * A check that fails proves nothing, so it counts as not showing it: the record must still be written.
 */
function showsPlannedCommit(target: Target, artifacts: string, plan: PlannedCapture, kind: StoreKind): boolean {
  const { commit, dirty } = plan;
  let kept: boolean;
  let moved: boolean;
  try {
    // A capture that deleted and recreated the link wrote into the clone, not the store.
    kept = linkState(target, artifacts, kind).state === "linked";
    // The record names one commit: a branch switch or new edit mid-capture makes that untrue.
    moved = gitValue(target.root, "rev-parse", "HEAD") !== commit || (!dirty && isDirty(target.root));
  } catch (error) {
    process.stderr.write(
      `Could not check ${target.name} after the capture (${error instanceof Error ? error.message : String(error)}), so it fails; capture again.\n`,
    );
    return false;
  }
  if (moved)
    process.stderr.write(
      `${target.name} changed commit or gained local changes during the capture, so it does not show ${commit.slice(0, 10)}; capture again.\n`,
    );
  if (!kept)
    process.stderr.write(
      `${target.name}/${kind.link} is no longer linked: the capture replaced it, so the store did not receive it. Never remove ${kind.link} itself; clear its contents.\n`,
    );
  return kept && !moved;
}
