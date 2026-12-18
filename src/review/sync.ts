import { S3Client } from "bun";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { assertNoLinks, readRegularFile } from "../system/files";
import { reviewLedgerDir } from "./ledger";
import { isRecord } from "./modelMetadata";
import { parseReviewEvent, type SkippedLedgerFile } from "./readLedger";
import {
  loadTelemetryConfig,
  resolveSyncCredentials,
  telemetryConfigPath,
  type ReviewsSyncConfig,
} from "./telemetryConfig";

export const SYNC_INDEX_SCHEMA_VERSION = 1 as const;
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_EVENT_BYTES = 1024 * 1024;
const SYNC_INDEX_FILE = "synced.json";
const UPLOAD_CONCURRENCY = 8;

class SyncTimeoutError extends Error {
  constructor() {
    super("Sync timed out.");
  }
}

export interface SyncedLedgerIndex {
  readonly schemaVersion: typeof SYNC_INDEX_SCHEMA_VERSION;
  readonly bucket: string;
  readonly endpoint: string;
  readonly prefix: string;
  readonly lastSyncedAt: string | null;
  readonly keys: Record<string, string>;
}

export interface LocalEventFile {
  readonly relPath: string;
  readonly remoteKey: string;
  readonly contents: string;
}

export type SyncReviewsResult =
  | {
      readonly status: "disabled";
      readonly configPath: string;
      readonly reason: string;
    }
  | {
      readonly status: "synced" | "partial";
      readonly dryRun: boolean;
      readonly full: boolean;
      readonly configPath: string;
      readonly ledgerDir: string;
      readonly bucket: string;
      readonly prefix: string;
      readonly totalLocal: number;
      readonly alreadySynced: number;
      readonly pending: number;
      readonly uploaded: number;
      readonly failed: number;
      readonly timedOut: boolean;
      readonly skipped: readonly SkippedLedgerFile[];
      readonly errors: readonly string[];
    };

export interface SyncReviewsOptions {
  readonly full?: boolean;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly ledgerDir?: string;
  readonly configPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function remoteKeyFor(prefix: string, dateName: string, fileName: string): string {
  const base = prefix ? `${prefix}/v1/events` : "v1/events";
  return `${base}/${dateName}/${fileName}`;
}

function remotePrefixFor(prefix: string): string {
  return prefix ? `${prefix}/v1/events/` : "v1/events/";
}

/** Collect every valid local v1 event file eligible for upload. */
export function scanLocalEventFiles(
  ledgerDir: string,
  prefix: string,
): { files: LocalEventFile[]; skipped: SkippedLedgerFile[] } {
  const files: LocalEventFile[] = [];
  const skipped: SkippedLedgerFile[] = [];
  const v1 = path.join(ledgerDir, "v1");
  if (!existsSync(v1)) return { files, skipped };

  let dateEntries: string[];
  try {
    assertNoLinks(ledgerDir, v1);
    if (!lstatSync(v1).isDirectory()) {
      return { files, skipped: [{ file: "v1", reason: "Not a directory." }] };
    }
    dateEntries = readdirSync(v1).sort();
  } catch (error) {
    return {
      files,
      skipped: [{ file: "v1", reason: error instanceof Error ? error.message : String(error) }],
    };
  }

  for (const dateName of dateEntries) {
    if (!DATE_DIR_PATTERN.test(dateName)) continue;
    const dateRel = path.join("v1", dateName);
    const dateFull = path.join(v1, dateName);
    let names: string[];
    try {
      assertNoLinks(ledgerDir, dateFull);
      if (!lstatSync(dateFull).isDirectory()) {
        skipped.push({ file: dateRel, reason: "Expected a date directory." });
        continue;
      }
      names = readdirSync(dateFull).sort();
    } catch (error) {
      skipped.push({ file: dateRel, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }

    for (const fileName of names) {
      if (!fileName.endsWith(".json")) continue;
      const rel = path.join(dateRel, fileName);
      const full = path.join(dateFull, fileName);
      try {
        assertNoLinks(ledgerDir, full);
        const stat = lstatSync(full);
        if (!stat.isFile()) {
          skipped.push({ file: rel, reason: "Not a regular file." });
          continue;
        }
        if (stat.size > MAX_EVENT_BYTES) {
          skipped.push({ file: rel, reason: `Exceeds ${MAX_EVENT_BYTES} byte limit.` });
          continue;
        }
        const read = readRegularFile(full);
        if (read.status !== "file") {
          skipped.push({ file: rel, reason: "Unreadable or irregular file." });
          continue;
        }
        parseReviewEvent(read.contents);
        files.push({
          relPath: rel,
          remoteKey: remoteKeyFor(prefix, dateName, fileName),
          contents: read.contents,
        });
      } catch (error) {
        skipped.push({ file: rel, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { files, skipped };
}

function emptyIndex(config: ReviewsSyncConfig): SyncedLedgerIndex {
  return {
    schemaVersion: SYNC_INDEX_SCHEMA_VERSION,
    bucket: config.bucket,
    endpoint: config.endpoint,
    prefix: config.prefix,
    lastSyncedAt: null,
    keys: {},
  };
}

/** Read `<ledgerDir>/synced.json` when it matches the active bucket, endpoint, and prefix. */
export function readSyncIndex(
  ledgerDir: string,
  config: ReviewsSyncConfig,
): SyncedLedgerIndex {
  const indexPath = path.join(ledgerDir, SYNC_INDEX_FILE);
  if (!existsSync(indexPath)) return emptyIndex(config);
  try {
    assertNoLinks(ledgerDir, indexPath);
    const read = readRegularFile(indexPath);
    if (read.status !== "file") return emptyIndex(config);
    const raw = JSON.parse(read.contents);
    if (!isRecord(raw) || raw.schemaVersion !== SYNC_INDEX_SCHEMA_VERSION) {
      return emptyIndex(config);
    }
    if (
      raw.bucket !== config.bucket ||
      raw.endpoint !== config.endpoint ||
      raw.prefix !== config.prefix ||
      !isRecord(raw.keys)
    ) {
      return emptyIndex(config);
    }
    const keys: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.keys)) {
      if (typeof v === "string") keys[k] = v;
    }
    return {
      schemaVersion: SYNC_INDEX_SCHEMA_VERSION,
      bucket: config.bucket,
      endpoint: config.endpoint,
      prefix: config.prefix,
      lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null,
      keys,
    };
  } catch {
    return emptyIndex(config);
  }
}

function writeSyncIndex(ledgerDir: string, index: SyncedLedgerIndex): void {
  mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  const indexPath = path.join(ledgerDir, SYNC_INDEX_FILE);
  assertNoLinks(ledgerDir, indexPath);
  const temp = `${indexPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, indexPath);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {}
  }
}

function withTimeout<T>(promise: Promise<T>, remainingMs: number): Promise<T> {
  if (!Number.isFinite(remainingMs)) return promise;
  if (remainingMs <= 0) return Promise.reject(new SyncTimeoutError());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SyncTimeoutError()), remainingMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function listRemoteEventKeys(
  client: S3Client,
  prefix: string,
  deadlineMs: number,
): Promise<Set<string>> {
  const keys = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const remaining = deadlineMs - Date.now();
    const page = await withTimeout(
      client.list({
        prefix: remotePrefixFor(prefix),
        ...(continuationToken ? { continuationToken } : {}),
      }),
      remaining,
    );
    for (const item of page.contents ?? []) {
      if (item.key) keys.add(item.key);
    }
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

/** Upload pending local v1 review ledger events to the configured private R2 bucket. */
export async function syncReviews(options: SyncReviewsOptions = {}): Promise<SyncReviewsResult> {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? telemetryConfigPath(env);
  const loaded = loadTelemetryConfig(configPath, env);
  if (loaded.status === "disabled") {
    return { status: "disabled", configPath: loaded.path, reason: loaded.reason };
  }

  const config = loaded.reviews;
  const ledgerDir = options.ledgerDir ?? reviewLedgerDir(env);
  const full = options.full ?? false;
  const dryRun = options.dryRun ?? false;
  const deadlineMs =
    options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;

  const { files, skipped } = scanLocalEventFiles(ledgerDir, config.prefix);
  const index = readSyncIndex(ledgerDir, config);
  const needsClient = full || (!dryRun && files.some((f) => !(f.relPath in index.keys)));

  let client: S3Client | null = null;
  if (needsClient) {
    const creds = resolveSyncCredentials(config.credentials, env);
    client = new S3Client({
      bucket: config.bucket,
      endpoint: config.endpoint,
      region: config.region,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
    });
  }

  let alreadySyncedKeys: Set<string>;
  if (full) {
    let remoteKeys: Set<string>;
    try {
      remoteKeys = await listRemoteEventKeys(client!, config.prefix, deadlineMs);
    } catch (error) {
      if (error instanceof SyncTimeoutError) {
        return {
          status: "partial",
          dryRun,
          full,
          configPath: loaded.path,
          ledgerDir,
          bucket: config.bucket,
          prefix: config.prefix,
          totalLocal: files.length,
          alreadySynced: 0,
          pending: files.length,
          uploaded: 0,
          failed: 0,
          timedOut: true,
          skipped,
          errors: [],
        };
      }
      throw error;
    }
    alreadySyncedKeys = new Set(
      files.filter((f) => remoteKeys.has(f.remoteKey)).map((f) => f.relPath),
    );
  } else {
    alreadySyncedKeys = new Set(
      files.filter((f) => f.relPath in index.keys).map((f) => f.relPath),
    );
  }

  const pendingFiles = files.filter((f) => !alreadySyncedKeys.has(f.relPath));
  if (dryRun) {
    return {
      status: "synced",
      dryRun: true,
      full,
      configPath: loaded.path,
      ledgerDir,
      bucket: config.bucket,
      prefix: config.prefix,
      totalLocal: files.length,
      alreadySynced: alreadySyncedKeys.size,
      pending: pendingFiles.length,
      uploaded: 0,
      failed: 0,
      timedOut: false,
      skipped,
      errors: [],
    };
  }

  const nextKeys: Record<string, string> = {};
  const nowIso = new Date().toISOString();
  for (const rel of alreadySyncedKeys) {
    nextKeys[rel] = index.keys[rel] ?? nowIso;
  }

  let uploaded = 0;
  let failed = 0;
  let timedOut = false;
  const errors: string[] = [];
  let cursor = 0;

  async function uploadWorker(): Promise<void> {
    while (!timedOut) {
      const idx = cursor++;
      const file = pendingFiles[idx];
      if (!file) return;
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        return;
      }
      try {
        await withTimeout(
          client!.write(file.remoteKey, file.contents, { type: "application/json" }),
          remaining,
        );
        nextKeys[file.relPath] = new Date().toISOString();
        uploaded += 1;
      } catch (error) {
        if (error instanceof SyncTimeoutError) {
          timedOut = true;
          return;
        }
        failed += 1;
        errors.push(`${file.relPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const workerCount = Math.min(UPLOAD_CONCURRENCY, pendingFiles.length);
  await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));

  if (uploaded > 0 || full) {
    writeSyncIndex(ledgerDir, {
      schemaVersion: SYNC_INDEX_SCHEMA_VERSION,
      bucket: config.bucket,
      endpoint: config.endpoint,
      prefix: config.prefix,
      lastSyncedAt: new Date().toISOString(),
      keys: nextKeys,
    });
  }

  return {
    status: failed === 0 && !timedOut ? "synced" : "partial",
    dryRun: false,
    full,
    configPath: loaded.path,
    ledgerDir,
    bucket: config.bucket,
    prefix: config.prefix,
    totalLocal: files.length,
    alreadySynced: alreadySyncedKeys.size,
    pending: pendingFiles.length,
    uploaded,
    failed,
    timedOut,
    skipped,
    errors,
  };
}

/**
 * Best-effort post-merge sync bounded by `postMergeTimeoutMs`; prints at most
 * one compact warning on stderr and never throws or changes the caller's exit status.
 */
export async function syncReviewsBestEffort(
  options: { readonly ledgerDir?: string; readonly configPath?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    const configPath = options.configPath ?? telemetryConfigPath(env);
    const loaded = loadTelemetryConfig(configPath, env);
    if (loaded.status === "disabled") return;
    const result = await syncReviews({
      ...options,
      configPath,
      timeoutMs: loaded.reviews.postMergeTimeoutMs,
    });
    if (result.status === "partial") {
      const detail = result.timedOut
        ? `timed out after ${loaded.reviews.postMergeTimeoutMs}ms (${result.uploaded}/${result.pending} uploaded)`
        : `${result.failed} upload(s) failed`;
      try {
        writeSync(2, `agent-tool reviews sync warning: ${detail}\n`);
      } catch {}
    }
  } catch (error) {
    try {
      writeSync(
        2,
        `agent-tool reviews sync warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    } catch {}
  }
}
