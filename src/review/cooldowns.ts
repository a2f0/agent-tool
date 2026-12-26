import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { readRegularFile } from "../system/files";
import { isReviewerName, REVIEWERS, type ReviewerName } from "../userConfig";
import { agentToolStateDir } from "./ledger";
import { isRecord } from "./modelMetadata";
import { findGitCheckoutDirs } from "./telemetryConfig";

export const COOLDOWNS_SCHEMA_VERSION = 1 as const;

export const COOLDOWN_REASONS = [
  "quota",
  "auth",
  "reviewer-unavailable",
] as const;

export type CooldownReason = (typeof COOLDOWN_REASONS)[number];

/** Default per-machine cooldown windows by failure reason. */
export const DEFAULT_COOLDOWN_MS: Readonly<Record<CooldownReason, number>> = {
  quota: 30 * 60 * 1000,
  auth: 15 * 60 * 1000,
  "reviewer-unavailable": 5 * 60 * 1000,
};

const MAX_COOLDOWNS_BYTES = 64 * 1024;
const LOCK_RETRY_COUNT = 25;
const LOCK_RETRY_WAIT_MS = 10;
const STALE_LOCK_MS = 10_000;
const ALLOWED_TOP_KEYS = new Set(["schemaVersion", "reviewers"]);
const ALLOWED_ENTRY_KEYS = new Set(["reason", "recordedAt", "until"]);

export interface ReviewerCooldown {
  readonly reason: CooldownReason;
  readonly recordedAt: string;
  readonly until: string;
}

export type CooldownMap = Partial<Record<ReviewerName, ReviewerCooldown>>;

export interface CooldownStore {
  readonly schemaVersion: typeof COOLDOWNS_SCHEMA_VERSION;
  readonly reviewers: CooldownMap;
}

export interface CooldownReadOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly filePath?: string;
  readonly warn?: (message: string) => void;
}

export interface CooldownWriteOptions extends CooldownReadOptions {
  readonly now?: number;
}

export interface RecordCooldownOptions extends CooldownWriteOptions {
  readonly ttlMs?: number;
}

/** Whether `value` is one of the cooldown-recording failure reasons. */
export function isCooldownReason(value: unknown): value is CooldownReason {
  return COOLDOWN_REASONS.some((reason) => reason === value);
}

/**
 * Location of the local reviewer cooldown state file:
 * `AGENT_TOOL_COOLDOWNS_FILE`, else `$XDG_STATE_HOME/agent-tool/cooldowns.json`,
 * else `~/.local/state/agent-tool/cooldowns.json`.
 */
export function cooldownsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_TOOL_COOLDOWNS_FILE?.trim();
  return override ? path.resolve(override) : path.join(agentToolStateDir(env), "cooldowns.json");
}

function emptyStore(): CooldownStore {
  return { schemaVersion: COOLDOWNS_SCHEMA_VERSION, reviewers: {} };
}

function defaultWarn(message: string): void {
  writeSync(2, `agent-tool review cooldowns warning: ${message}\n`);
}

function resolveRealOrAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function enclosingGitRepo(targetPath: string): string | null {
  const realTarget = resolveRealOrAncestor(targetPath);
  return findGitCheckoutDirs(path.dirname(realTarget))[0] ?? null;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? value : null;
}

function parseEntry(raw: unknown, reviewer: ReviewerName): ReviewerCooldown {
  if (!isRecord(raw)) {
    throw new Error(`cooldown entry for '${reviewer}' must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ENTRY_KEYS.has(key)) {
      throw new Error(`unknown cooldown field '${reviewer}.${key}'`);
    }
  }
  if (!isCooldownReason(raw.reason)) {
    throw new Error(`invalid cooldown reason for '${reviewer}'`);
  }
  const recordedAt = parseTimestamp(raw.recordedAt);
  const until = parseTimestamp(raw.until);
  if (recordedAt === null || until === null) {
    throw new Error(`invalid cooldown timestamps for '${reviewer}'`);
  }
  return { reason: raw.reason, recordedAt, until };
}

function parseCooldownStore(source: string): CooldownStore {
  if (Buffer.byteLength(source, "utf8") > MAX_COOLDOWNS_BYTES) {
    throw new Error(`exceeds ${MAX_COOLDOWNS_BYTES} byte limit`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new Error("not valid JSON");
  }
  if (!isRecord(raw)) throw new Error("expected a JSON object");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new Error(`unknown setting '${key}'`);
    }
  }
  if (raw.schemaVersion !== COOLDOWNS_SCHEMA_VERSION) {
    throw new Error(`schemaVersion must be ${COOLDOWNS_SCHEMA_VERSION}`);
  }
  if (!isRecord(raw.reviewers)) {
    throw new Error("reviewers must be an object");
  }
  const parsedEntries = new Map<ReviewerName, ReviewerCooldown>();
  for (const [key, value] of Object.entries(raw.reviewers)) {
    if (!isReviewerName(key)) {
      throw new Error(`unknown reviewer '${key}'`);
    }
    parsedEntries.set(key, parseEntry(value, key));
  }
  const reviewers: CooldownMap = {};
  for (const name of REVIEWERS) {
    const entry = parsedEntries.get(name);
    if (entry !== undefined) reviewers[name] = entry;
  }
  return { schemaVersion: COOLDOWNS_SCHEMA_VERSION, reviewers };
}

type ReadCooldownResult =
  | { readonly status: "missing" }
  | { readonly status: "loaded"; readonly store: CooldownStore }
  | { readonly status: "invalid"; readonly error: string };

function readCooldownStore(filePath: string): ReadCooldownResult {
  try {
    const stats = lstatSync(filePath);
    if (!stats.isFile()) {
      return { status: "invalid", error: `${filePath} is not a regular file.` };
    }
    if (stats.size > MAX_COOLDOWNS_BYTES) {
      return { status: "invalid", error: `${filePath} exceeds ${MAX_COOLDOWNS_BYTES} bytes.` };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    return { status: "invalid", error: `Cannot inspect ${filePath}: ${code ?? String(error)}.` };
  }

  let file;
  try {
    file = readRegularFile(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: "invalid", error: `Cannot read ${filePath}: ${code ?? String(error)}.` };
  }
  if (file.status === "missing") return { status: "missing" };
  if (file.status === "irregular") {
    return { status: "invalid", error: `${filePath} is not a regular file.` };
  }
  try {
    return { status: "loaded", store: parseCooldownStore(file.contents) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "invalid", error: `Malformed cooldown file ${filePath}: ${detail}.` };
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function assertWritableRegularTarget(targetPath: string): void {
  try {
    const existing = lstatSync(targetPath);
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular cooldown file '${targetPath}'.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function prepareCooldownTarget(filePath: string): string {
  const repo = enclosingGitRepo(filePath);
  if (repo !== null) {
    throw new Error(`Refusing to write cooldowns inside Git repository '${repo}'.`);
  }
  assertWritableRegularTarget(filePath);
  const parentDir = path.dirname(filePath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const realParent = realpathSync(parentDir);
  const realRepo = findGitCheckoutDirs(realParent)[0] ?? null;
  if (realRepo !== null) {
    throw new Error(`Refusing to write cooldowns inside Git repository '${realRepo}'.`);
  }
  const realTarget = path.join(realParent, path.basename(filePath));
  assertWritableRegularTarget(realTarget);
  return realTarget;
}

function readLockToken(lockPath: string): string | null {
  const file = readRegularFile(lockPath);
  if (file.status !== "file") return null;
  try {
    const parsed = JSON.parse(file.contents);
    return isRecord(parsed) && typeof parsed.token === "string" ? parsed.token : null;
  } catch {
    return null;
  }
}

function tryReclaimStaleLock(lockPath: string, token: string): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    writeFileSync(reclaimPath, `${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const reclaimStats = lstatSync(reclaimPath);
        if (reclaimStats.isFile() && Date.now() - reclaimStats.mtimeMs > STALE_LOCK_MS) {
          rmSync(reclaimPath, { force: true });
        }
      } catch {}
    }
    return false;
  }
  try {
    const stats = lstatSync(lockPath);
    if (stats.isFile() && Date.now() - stats.mtimeMs > STALE_LOCK_MS) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (readLockToken(reclaimPath) === token) {
      try {
        rmSync(reclaimPath, { force: true });
      } catch {}
    }
  }
}

function withCooldownLock<T>(realTarget: string, work: () => T): T {
  const lockPath = `${realTarget}.agent-tool-lock`;
  const token = randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt <= LOCK_RETRY_COUNT; attempt += 1) {
    try {
      writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stats = lstatSync(lockPath);
        if (stats.isFile() && Date.now() - stats.mtimeMs > STALE_LOCK_MS) {
          if (tryReclaimStaleLock(lockPath, token)) continue;
        }
      } catch {
        continue;
      }
      if (attempt < LOCK_RETRY_COUNT) sleepSync(LOCK_RETRY_WAIT_MS);
    }
  }
  if (!acquired) {
    throw new Error(`Timed out waiting for cooldown file lock '${lockPath}'.`);
  }
  try {
    return work();
  } finally {
    if (readLockToken(lockPath) === token) {
      try {
        rmSync(lockPath, { force: true });
      } catch {}
    }
  }
}

function writeCooldownAtomic(realTarget: string, store: CooldownStore): void {
  assertWritableRegularTarget(realTarget);
  const temp = `${realTarget}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(temp, 0o600);
    renameSync(temp, realTarget);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {}
  }
}

/**
 * Load the local reviewer cooldown store. A missing file returns an empty store;
 * malformed or unreadable files warn on stderr and degrade safely to empty.
 */
export function loadCooldowns(options: CooldownReadOptions = {}): CooldownStore {
  const filePath = options.filePath ?? cooldownsPath(options.env);
  const warn = options.warn ?? defaultWarn;
  const result = readCooldownStore(filePath);
  if (result.status === "loaded") return result.store;
  if (result.status === "invalid") warn(result.error);
  return emptyStore();
}

/** Filter a cooldown store to entries whose `until` timestamp is strictly after `nowMs`. */
export function activeCooldowns(
  store: CooldownStore = loadCooldowns(),
  nowMs: number = Date.now(),
): CooldownMap {
  const active: CooldownMap = {};
  for (const name of REVIEWERS) {
    const entry = store.reviewers[name];
    if (entry !== undefined && Date.parse(entry.until) > nowMs) {
      active[name] = entry;
    }
  }
  return active;
}

/**
 * Record a reviewer cooldown atomically with mode `0o600` under a lockfile,
 * pruning expired entries. Refuses to write inside any Git repository or
 * overwrite an unrecognized/malformed existing file, and degrades safely with
 * a stderr warning on filesystem errors.
 */
export function recordCooldown(
  reviewer: ReviewerName,
  reason: CooldownReason,
  options: RecordCooldownOptions = {},
): ReviewerCooldown | null {
  const filePath = options.filePath ?? cooldownsPath(options.env);
  const warn = options.warn ?? defaultWarn;
  const nowMs = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_COOLDOWN_MS[reason];
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    warn(`Invalid cooldown TTL (${ttlMs}ms) for '${reviewer}'.`);
    return null;
  }

  // Refuse to touch an unrecognized or malformed existing file before acquiring a lock,
  // so an ambient or mistyped AGENT_TOOL_COOLDOWNS_FILE can never clobber user files.
  const initial = readCooldownStore(filePath);
  if (initial.status === "invalid") {
    warn(`${initial.error} Refusing to overwrite unrecognized cooldown file.`);
    return null;
  }

  try {
    const realTarget = prepareCooldownTarget(filePath);
    return withCooldownLock(realTarget, () => {
      const existing = readCooldownStore(realTarget);
      if (existing.status === "invalid") {
        warn(`${existing.error} Refusing to overwrite unrecognized cooldown file.`);
        return null;
      }
      const baseStore = existing.status === "loaded" ? existing.store : emptyStore();
      const candidate: ReviewerCooldown = {
        reason,
        recordedAt: new Date(nowMs).toISOString(),
        until: new Date(nowMs + ttlMs).toISOString(),
      };
      const currentActive = activeCooldowns(baseStore, nowMs);
      const prior = currentActive[reviewer];
      const entry =
        prior !== undefined && Date.parse(prior.until) > Date.parse(candidate.until)
          ? prior
          : candidate;
      const merged: CooldownMap = {
        ...currentActive,
        [reviewer]: entry,
      };
      const ordered: CooldownMap = {};
      for (const name of REVIEWERS) {
        if (merged[name] !== undefined) ordered[name] = merged[name];
      }
      writeCooldownAtomic(realTarget, {
        schemaVersion: COOLDOWNS_SCHEMA_VERSION,
        reviewers: ordered,
      });
      return entry;
    });
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Clear a reviewer's cooldown entry after a successful review under a lockfile.
 * No-ops cleanly when the file is absent or the reviewer has no recorded
 * cooldown, refuses to write inside a Git repository, and degrades safely on
 * corrupt/unwritable files.
 */
export function clearCooldown(
  reviewer: ReviewerName,
  options: CooldownWriteOptions = {},
): boolean {
  const filePath = options.filePath ?? cooldownsPath(options.env);
  const warn = options.warn ?? defaultWarn;
  const nowMs = options.now ?? Date.now();

  const initial = readCooldownStore(filePath);
  if (initial.status === "missing") return false;
  if (initial.status === "invalid") {
    warn(initial.error);
    return false;
  }
  if (initial.store.reviewers[reviewer] === undefined) return false;

  try {
    const realTarget = prepareCooldownTarget(filePath);
    return withCooldownLock(realTarget, () => {
      const fresh = readCooldownStore(realTarget);
      if (fresh.status === "missing") return false;
      if (fresh.status === "invalid") {
        warn(fresh.error);
        return false;
      }
      if (fresh.store.reviewers[reviewer] === undefined) return false;
      const nextReviewers: CooldownMap = {};
      for (const name of REVIEWERS) {
        if (name === reviewer) continue;
        const entry = fresh.store.reviewers[name];
        if (entry !== undefined && Date.parse(entry.until) > nowMs) {
          nextReviewers[name] = entry;
        }
      }
      writeCooldownAtomic(realTarget, {
        schemaVersion: COOLDOWNS_SCHEMA_VERSION,
        reviewers: nextReviewers,
      });
      return true;
    });
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return false;
  }
}
