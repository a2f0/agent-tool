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
import { homedir } from "node:os";
import path from "node:path";

import { readRegularFile } from "../system/files";
import { isReviewerName, REVIEWERS, type ReviewerName } from "../userConfig";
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
  if (override) return path.resolve(override);
  const xdg = env.XDG_STATE_HOME;
  const base =
    xdg && path.isAbsolute(xdg)
      ? xdg
      : path.join(env.HOME || homedir(), ".local", "state");
  return path.join(base, "agent-tool", "cooldowns.json");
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
  const reviewers: Record<string, ReviewerCooldown> = {};
  for (const name of REVIEWERS) {
    const entry = parsedEntries.get(name);
    if (entry !== undefined) reviewers[name] = entry;
  }
  return { schemaVersion: COOLDOWNS_SCHEMA_VERSION, reviewers: reviewers as CooldownMap };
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

function writeCooldownStore(filePath: string, store: CooldownStore): void {
  const repo = enclosingGitRepo(filePath);
  if (repo !== null) {
    throw new Error(`Refusing to write cooldowns inside Git repository '${repo}'.`);
  }
  // Refuse a symbolic link or non-regular file at the target before touching anything.
  try {
    const existing = lstatSync(filePath);
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular cooldown file '${filePath}'.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const parentDir = path.dirname(filePath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const realParent = realpathSync(parentDir);
  const realRepo = findGitCheckoutDirs(realParent)[0] ?? null;
  if (realRepo !== null) {
    throw new Error(`Refusing to write cooldowns inside Git repository '${realRepo}'.`);
  }
  const realTarget = path.join(realParent, path.basename(filePath));
  try {
    const existing = lstatSync(realTarget);
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular cooldown file '${realTarget}'.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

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
  const active: Record<string, ReviewerCooldown> = {};
  for (const name of REVIEWERS) {
    const entry = store.reviewers[name];
    if (entry !== undefined && Date.parse(entry.until) > nowMs) {
      active[name] = entry;
    }
  }
  return active as CooldownMap;
}

/**
 * Record a reviewer cooldown atomically with mode `0o600`, pruning expired
 * entries. Refuses to write inside any Git repository and degrades safely with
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

  const repo = enclosingGitRepo(filePath);
  if (repo !== null) {
    warn(`Refusing to write cooldowns inside Git repository '${repo}'.`);
    return null;
  }

  const existing = readCooldownStore(filePath);
  const baseStore = existing.status === "loaded" ? existing.store : emptyStore();
  if (existing.status === "invalid") warn(existing.error);

  const entry: ReviewerCooldown = {
    reason,
    recordedAt: new Date(nowMs).toISOString(),
    until: new Date(nowMs + ttlMs).toISOString(),
  };
  const nextReviewers: Record<string, ReviewerCooldown> = {
    ...activeCooldowns(baseStore, nowMs),
    [reviewer]: entry,
  };
  const ordered: Record<string, ReviewerCooldown> = {};
  for (const name of REVIEWERS) {
    if (nextReviewers[name] !== undefined) ordered[name] = nextReviewers[name]!;
  }
  try {
    writeCooldownStore(filePath, {
      schemaVersion: COOLDOWNS_SCHEMA_VERSION,
      reviewers: ordered as CooldownMap,
    });
    return entry;
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Clear a reviewer's cooldown entry after a successful review. No-ops cleanly
 * when the file is absent or the reviewer has no recorded cooldown, refuses to
 * write inside a Git repository, and degrades safely on corrupt/unwritable files.
 */
export function clearCooldown(
  reviewer: ReviewerName,
  options: CooldownWriteOptions = {},
): boolean {
  const filePath = options.filePath ?? cooldownsPath(options.env);
  const warn = options.warn ?? defaultWarn;
  const nowMs = options.now ?? Date.now();

  const existing = readCooldownStore(filePath);
  if (existing.status === "missing") return false;
  if (existing.status === "invalid") {
    warn(existing.error);
    return false;
  }
  if (existing.store.reviewers[reviewer] === undefined) return false;

  const repo = enclosingGitRepo(filePath);
  if (repo !== null) {
    warn(`Refusing to write cooldowns inside Git repository '${repo}'.`);
    return false;
  }

  const nextReviewers: Record<string, ReviewerCooldown> = {};
  for (const name of REVIEWERS) {
    if (name === reviewer) continue;
    const entry = existing.store.reviewers[name];
    if (entry !== undefined && Date.parse(entry.until) > nowMs) {
      nextReviewers[name] = entry;
    }
  }
  try {
    writeCooldownStore(filePath, {
      schemaVersion: COOLDOWNS_SCHEMA_VERSION,
      reviewers: nextReviewers as CooldownMap,
    });
    return true;
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return false;
  }
}
