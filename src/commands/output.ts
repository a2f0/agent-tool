import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export interface OutputLimits { maxBytes: number; tailLines: number }
export const DEFAULT_LIMITS: OutputLimits = { maxBytes: 4096, tailLines: 40 };
export const FULL_FAILURE_LIMITS: OutputLimits = { maxBytes: 512 * 1024, tailLines: Infinity };
export const RUN_NESTED_ENV = "AGENT_TOOL_RUN_NESTED";

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const WRITE_RETRY_MS = 10_000;

/** Write every byte to `fd`, retrying partial writes, EINTR, and transient EAGAIN on non-blocking pipes. */
export function writeAllSync(fd: number, value: string): void {
  const buffer = Buffer.from(value, "utf8");
  let offset = 0;
  let retryDeadline = 0;
  while (offset < buffer.length) {
    try {
      const written = writeSync(fd, buffer, offset, buffer.length - offset);
      if (written === 0) break;
      offset += written;
      retryDeadline = 0;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EINTR") continue;
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        const now = performance.now();
        retryDeadline ||= now + WRITE_RETRY_MS;
        if (now >= retryDeadline) throw error;
        Atomics.wait(sleepBuffer, 0, 0, 5);
        continue;
      }
      throw error;
    }
  }
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no" && normalized !== "off";
}

export function isCi(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnv(env.CI);
}

export function isGitHubActions(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnv(env.GITHUB_ACTIONS);
}

export function isNestedRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnv(env[RUN_NESTED_ENV]);
}

export function outputLimit(flag: string, value: string | undefined): number {
  const maximum = flag === "--max-bytes" ? 65536 : 1000;
  if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > maximum) {
    throw new Error(`${flag} requires an integer from 1 to ${maximum}.`);
  }
  return Number(value);
}

export function plainText(value: string): string {
  return stripVTControlCharacters(value).replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Read at most maxBytes, including when the last line is gigabytes long. */
export function logTail(file: string, limits: OutputLimits): { text: string; bytes: number; truncated: boolean } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Log inspection requires a regular file.");
    const buffer = Buffer.alloc(Math.min(stat.size, limits.maxBytes));
    const start = Math.max(0, stat.size - buffer.length);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, start + size);
      if (read === 0) break;
      size += read;
    }
    let text = plainText(buffer.subarray(0, size).toString("utf8"));
    const lines = text.replace(/\n$/, "").split("\n");
    let truncated = stat.size > size || lines.length > limits.tailLines;
    text = Number.isFinite(limits.tailLines) ? lines.slice(-limits.tailLines).join("\n") : lines.join("\n");
    // Invalid UTF-8 can expand to replacement characters; enforce the byte cap
    // after decoding and terminal-control removal as well.
    const encoded = Buffer.from(text);
    if (encoded.length > limits.maxBytes) {
      truncated = true;
      let offset = encoded.length - limits.maxBytes;
      while ((encoded[offset] & 0xc0) === 0x80) offset++;
      text = encoded.subarray(offset).toString("utf8");
    }
    return { text, bytes: stat.size, truncated };
  } finally { closeSync(fd); }
}

export function printLogTail(file: string, limits: OutputLimits, fd = 1): void {
  const tail = logTail(file, limits);
  writeAllSync(fd, `${JSON.stringify({ log: file, outputBytes: tail.bytes, truncated: tail.truncated })}\n`);
  if (tail.text) writeAllSync(fd, `${tail.text}\n`);
}

export function inspectLog(args: string[], invoked = process.cwd()): number {
  const file = args.shift();
  if (!file || file.startsWith("--")) throw new Error("Usage: agent-tool logs <file> [--max-bytes N] [--tail-lines N]");
  const limits = { ...DEFAULT_LIMITS };
  while (args.length) {
    const flag = args.shift();
    if (flag === "--max-bytes") limits.maxBytes = outputLimit(flag, args.shift());
    else if (flag === "--tail-lines") limits.tailLines = outputLimit(flag, args.shift());
    else throw new Error(`Unknown logs argument '${flag}'.`);
  }
  printLogTail(path.resolve(invoked, file), limits);
  return 0;
}
