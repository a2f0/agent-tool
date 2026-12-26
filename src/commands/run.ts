import { spawn } from "node:child_process";
import { closeSync, fstatSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { DEFAULT_LIMITS, FULL_FAILURE_LIMITS, RUN_NESTED_ENV, isCi, isNestedRun, logTail, outputLimit, plainText, writeAllSync, type OutputLimits } from "./output";
import { createLog } from "./logFile";

export const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface RunReceipt { status: string; label?: string; exitCode: number; signal: string | null; durationMs: number; outputBytes: number; log: string; leftoverProcessGroup?: number }

/**
 * Whether a process group still has members. macOS answers EPERM, not ESRCH,
 * for a group whose only members are zombies awaiting their reaper, such as a
 * descendant that exited after its parent and before launchd reaped it, and
 * for a group holding only processes this user cannot signal. Both still exist.
 */
export function processGroupExists(group: number): boolean {
  try { process.kill(-group, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

/**
 * Run directly into a private file: child output never accumulates in memory.
 * A caller that must record the interruption before exiting passes
 * `reraiseInterrupt: false` and re-raises the signal itself.
 */
export async function runCommand(
  args: string[],
  record?: (receipt: RunReceipt) => void,
  options: { quiet?: boolean; reraiseChildSignal?: boolean; reraiseInterrupt?: boolean; printFailureTail?: boolean; failureLimits?: OutputLimits } = {},
): Promise<number> {
  let maxBytes: number | undefined;
  let tailLines: number | undefined;
  let label: string | undefined;
  while (args[0] !== "--" && args.length) {
    const flag = args.shift();
    if (flag === "--max-bytes") maxBytes = outputLimit(flag, args.shift());
    else if (flag === "--tail-lines") tailLines = outputLimit(flag, args.shift());
    else if (flag === "--label") {
      label = args.shift();
      if (!label || label.length > 120) throw new Error("--label requires 1 to 120 characters.");
      label = plainText(label);
    } else throw new Error(`Unknown run argument '${flag}'.`);
  }
  if (args.shift() !== "--" || !args[0]) throw new Error("Usage: agent-tool run [--label text] [--max-bytes N] [--tail-lines N] -- <command> [args...]");
  const explicitLimits = maxBytes !== undefined || tailLines !== undefined;
  const baseLimits = options.failureLimits ?? (!explicitLimits && (isCi() || isNestedRun()) ? FULL_FAILURE_LIMITS : DEFAULT_LIMITS);
  const limits: OutputLimits = { maxBytes: maxBytes ?? baseLimits.maxBytes, tailLines: tailLines ?? baseLimits.tailLines };
  const { log, fd } = createLog();
  const started = performance.now();
  let interrupted: NodeJS.Signals | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelDeadline = Infinity;
  const handlers = new Map<NodeJS.Signals, () => void>();
  const grouped = process.platform !== "win32";
  let status: number | null = null;
  let signal: NodeJS.Signals | null = null;
  try {
    const child = spawn(args[0], args.slice(1), {
      stdio: ["inherit", fd, fd], detached: grouped, env: { ...process.env, [RUN_NESTED_ENV]: "1" },
    });
    const forward = (value: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, value);
        else child.kill(value);
      } catch (error) {
        // ESRCH: the group is gone. EPERM: no member could be signalled, as in
        // a group of zombies on macOS; there is nothing left to stop.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && code !== "EPERM") throw error;
      }
    };
    for (const value of FORWARDED_SIGNALS) {
      const handler = () => {
        interrupted ??= value;
        cancelDeadline = Math.min(cancelDeadline, performance.now() + 5000);
        forward(value);
        // A child may ignore cancellation; do not leave its process group behind.
        timer ??= setTimeout(() => forward("SIGKILL"), 5000);
      };
      handlers.set(value, handler);
      process.on(value, handler);
    }
    const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        writeSync(fd, `Unable to start command: ${error.message}\n`);
        resolve({ status: error.code === "ENOENT" ? 127 : 126, signal: null });
      });
      child.once("close", (code, childSignal) => resolve({ status: code, signal: childSignal }));
    });
    status = result.status;
    signal = interrupted ?? result.signal;
    if (interrupted) {
      // The direct child can exit before its descendants finish cleanup. Keep
      // the original grace period for the remaining process group as well.
      while (grouped && child.pid && performance.now() < cancelDeadline && processGroupExists(child.pid)) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      forward("SIGKILL");
    }
    const exitCode = signal ? 128 + (constants.signals[signal] ?? 0) : status ?? 1;
    // A finite command that left processes behind in its group, such as `server &`, is reported:
    // nothing else would notice them before the work is called done.
    let leftover: number | undefined;
    if (grouped && !interrupted && child.pid) {
      // EPERM still means the group exists, now holding a process this user cannot signal.
      try { process.kill(-child.pid, 0); leftover = child.pid; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") leftover = child.pid; }
    }
    const receipt: RunReceipt = { status: exitCode === 0 ? "passed" : "failed", ...(label ? { label } : {}), exitCode, signal, durationMs: Math.round(performance.now() - started), outputBytes: fstatSync(fd).size, log, ...(leftover ? { leftoverProcessGroup: leftover } : {}) };
    record?.(receipt);
    if (!options.quiet) writeSync(1, `${JSON.stringify(receipt)}\n`);
    if (leftover) writeSync(2, `Processes this command started are still running in its process group ${leftover} (\`kill -TERM -${leftover}\`). Stop them, or start long-running processes with \`agent-tool proc start\`.\n`);
    if (exitCode !== 0 && options.printFailureTail !== false) {
      let tail: { text: string; bytes: number; truncated: boolean } | null = null;
      try {
        tail = logTail(log, limits);
      } catch (error) {
        try { writeAllSync(2, `Unable to read log (${log}): ${(error as Error).message}\n`); } catch {}
      }
      if (tail) {
        try {
          writeAllSync(2, `${JSON.stringify({ log, outputBytes: tail.bytes, truncated: tail.truncated })}\n`);
          if (tail.text) writeAllSync(2, `${tail.text}\n`);
        } catch {}
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    for (const [value, handler] of handlers) process.removeListener(value, handler);
    closeSync(fd);
  }
  // Preserve signal termination for calling shells/supervisors, after the receipt.
  if (signal) {
    if (interrupted ? options.reraiseInterrupt !== false : options.reraiseChildSignal !== false) {
      process.kill(process.pid, signal);
      // Let the runtime deliver its signal before main sets process.exitCode
      // can turn signal termination into an ordinary numeric exit under load.
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return 128 + (constants.signals[signal] ?? 0);
  }
  return status ?? 1;
}
