import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { plainText } from "../commands/output";
import { assertNoLinks, readRegularFile } from "../system/files";
import { reviewLedgerDir } from "./ledger";
import { isRecord } from "./modelMetadata";
import { type SkippedLedgerFile, walkReviewLedgerFiles } from "./readLedger";
import { S3HttpError, s3ListObjectsV2, s3PutObject, type S3RequestConfig } from "./s3SigV4";
import {
  assertOutsideCheckouts,
  findGitCheckoutDirs,
  loadTelemetryConfig,
  resolveSyncCredentials,
  telemetryConfigPath,
  type ReviewsSyncConfig,
} from "./telemetryConfig";

export const SYNC_INDEX_SCHEMA_VERSION = 1 as const;
const SYNC_INDEX_FILE = "synced.json";
const UPLOAD_CONCURRENCY = 8;
const MAX_REPORTED_ERRORS = 20;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CHECKPOINT_EVERY_UPLOADS = 50;
const MAX_CONSECUTIVE_FAILURES = 10;

class SyncDeadlineError extends Error {
  constructor() {
    super("Sync timed out.");
  }
}

class RequestTimeoutError extends Error {
  constructor(limitMs: number) {
    super(`Request timed out after ${limitMs}ms.`);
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

interface SyncSummaryBase {
  readonly full: boolean;
  readonly configPath: string;
  readonly ledgerDir: string;
  readonly bucket: string;
  readonly prefix: string;
  readonly totalLocal: number;
  readonly alreadySynced: number;
  readonly pending: number;
  readonly skipped: readonly SkippedLedgerFile[];
}

export type SyncStopReason = "none" | "timeout" | "auth" | "failures";

/** Pure transition for sync stop reason: auth > timeout > failures. */
export function nextSyncStopReason(
  current: SyncStopReason,
  incoming: Exclude<SyncStopReason, "none">,
): Exclude<SyncStopReason, "none"> {
  if (current === "auth" || incoming === "auth") return "auth";
  if (current === "timeout" || incoming === "timeout") return "timeout";
  return "failures";
}

export type SyncReviewsResult =
  | {
      readonly status: "disabled";
      readonly configPath: string;
      readonly reason: string;
    }
  | (SyncSummaryBase & {
      readonly status: "preview";
      readonly dryRun: true;
    })
  | (SyncSummaryBase & {
      readonly status: "synced";
      readonly dryRun: false;
      readonly uploaded: number;
      readonly alreadyRemote: number;
    })
  | (SyncSummaryBase & {
      readonly status: "partial";
      readonly dryRun: boolean;
      readonly uploaded: number;
      readonly alreadyRemote: number;
      readonly failed: number;
      readonly stopReason: SyncStopReason;
      readonly errors: readonly string[];
    });

export interface SyncReviewsOptions {
  readonly full?: boolean;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly ledgerDir?: string;
  readonly configPath?: string;
  readonly checkoutDirs?: readonly string[];
  readonly invokedDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function collectBlockedCheckoutDirs(options: {
  readonly checkoutDirs?: readonly string[];
  readonly invokedDir?: string;
}): string[] {
  const dirs = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate) return;
    for (const found of findGitCheckoutDirs(candidate)) dirs.add(found);
  };
  for (const dir of options.checkoutDirs ?? []) {
    dirs.add(dir);
    add(dir);
  }
  add(options.invokedDir);
  add(process.cwd());
  return [...dirs];
}

function remoteKeyFor(prefix: string, dateName: string, fileName: string): string {
  const base = prefix ? `${prefix}/v1/events` : "v1/events";
  return `${base}/${dateName}/${fileName}`;
}

function remotePrefixFor(prefix: string): string {
  return prefix ? `${prefix}/v1/events/` : "v1/events/";
}

/**
 * Collect every valid local v1 event file eligible for upload, serializing the
 * validated `ReviewLedgerEvent` rather than raw file bytes so extra fields are dropped.
 */
export function scanLocalEventFiles(
  ledgerDir: string,
  prefix: string,
  skipRelPaths?: ReadonlySet<string>,
): {
  files: LocalEventFile[];
  skippedKnown: readonly string[];
  skipped: readonly SkippedLedgerFile[];
} {
  const walked = walkReviewLedgerFiles(
    ledgerDir,
    skipRelPaths !== undefined ? { skipRelPaths } : undefined,
  );
  const files = walked.entries.map((entry) => ({
    relPath: entry.relPath,
    remoteKey: remoteKeyFor(prefix, entry.dateName, entry.fileName),
    contents: `${JSON.stringify(entry.event)}\n`,
  }));
  return { files, skippedKnown: walked.skippedKnown, skipped: walked.skipped };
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

async function runWithDeadline<T>(
  deadlineMs: number,
  action: (signal: AbortSignal) => Promise<T>,
  requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const overallRemaining = Number.isFinite(deadlineMs)
    ? deadlineMs - Date.now()
    : Number.POSITIVE_INFINITY;
  if (overallRemaining <= 0) {
    throw new SyncDeadlineError();
  }
  const isOverall = overallRemaining <= requestTimeoutMs;
  const waitMs = isOverall ? overallRemaining : requestTimeoutMs;
  const timeoutError = isOverall
    ? new SyncDeadlineError()
    : new RequestTimeoutError(requestTimeoutMs);
  const timer = setTimeout(() => controller.abort(timeoutError), waitMs);
  try {
    return await action(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error ? controller.signal.reason : timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function listRemoteEventKeys(
  client: S3RequestConfig,
  prefix: string,
  deadlineMs: number,
  requestTimeoutMs: number,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const seenTokens = new Set<string>();
  let continuationToken: string | undefined;
  do {
    const page = await runWithDeadline(
      deadlineMs,
      (signal) => s3ListObjectsV2(client, remotePrefixFor(prefix), continuationToken, signal),
      requestTimeoutMs,
    );
    for (const key of page.keys) keys.add(key);
    if (page.isTruncated) {
      if (!page.nextContinuationToken) {
        throw new Error("S3 ListObjectsV2 returned IsTruncated=true without NextContinuationToken.");
      }
      if (seenTokens.has(page.nextContinuationToken)) {
        throw new Error("S3 ListObjectsV2 repeated a continuation token.");
      }
      seenTokens.add(page.nextContinuationToken);
      continuationToken = page.nextContinuationToken;
    } else {
      continuationToken = undefined;
    }
  } while (continuationToken);
  return keys;
}

function isAuthError(error: unknown): boolean {
  return error instanceof S3HttpError && (error.status === 401 || error.status === 403);
}

/** Upload pending local v1 review ledger events to the configured private R2 bucket. */
export async function syncReviews(options: SyncReviewsOptions = {}): Promise<SyncReviewsResult> {
  const env = options.env ?? process.env;
  const blockedCheckoutDirs = collectBlockedCheckoutDirs(options);
  const configPath = options.configPath ?? telemetryConfigPath(env);
  const loaded = loadTelemetryConfig(configPath, env, blockedCheckoutDirs);
  if (loaded.status === "disabled") {
    return { status: "disabled", configPath: loaded.path, reason: loaded.reason };
  }

  const config = loaded.reviews;
  const ledgerDir = options.ledgerDir ?? reviewLedgerDir(env);
  assertOutsideCheckouts(ledgerDir, blockedCheckoutDirs, "review ledger directory");
  const full = options.full ?? false;
  const dryRun = options.dryRun ?? false;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const index = readSyncIndex(ledgerDir, config);
  const skipRelPaths = full ? undefined : new Set(Object.keys(index.keys));
  const { files, skippedKnown, skipped } = scanLocalEventFiles(
    ledgerDir,
    config.prefix,
    skipRelPaths,
  );
  const needsClient = full || (!dryRun && files.length > 0);
  const deadlineMs =
    options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;

  let client: S3RequestConfig | null = null;
  if (needsClient) {
    const creds = resolveSyncCredentials(config.credentials, env, blockedCheckoutDirs);
    client = {
      bucket: config.bucket,
      endpoint: config.endpoint,
      region: config.region,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
    };
  }

  let alreadySyncedKeys: Set<string>;
  if (full) {
    let remoteKeys: Set<string>;
    try {
      remoteKeys = await listRemoteEventKeys(client!, config.prefix, deadlineMs, requestTimeoutMs);
    } catch (error) {
      const stopReason: SyncStopReason = isAuthError(error)
        ? "auth"
        : error instanceof SyncDeadlineError
          ? "timeout"
          : "none";
      const isTimeout = stopReason === "timeout";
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
        alreadyRemote: 0,
        failed: isTimeout ? 0 : 1,
        stopReason,
        skipped,
        errors: isTimeout
          ? []
          : [`list: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
    alreadySyncedKeys = new Set(
      files.filter((f) => remoteKeys.has(f.remoteKey)).map((f) => f.relPath),
    );
  } else {
    alreadySyncedKeys = new Set(skippedKnown);
  }

  const pendingFiles = full
    ? files.filter((f) => !alreadySyncedKeys.has(f.relPath))
    : files;
  const summaryBase: SyncSummaryBase = {
    full,
    configPath: loaded.path,
    ledgerDir,
    bucket: config.bucket,
    prefix: config.prefix,
    totalLocal: skippedKnown.length + files.length,
    alreadySynced: alreadySyncedKeys.size,
    pending: pendingFiles.length,
    skipped,
  };

  if (dryRun) {
    return { ...summaryBase, status: "preview", dryRun: true };
  }

  const nextKeys: Record<string, string> = {};
  const nowIso = new Date().toISOString();
  for (const rel of alreadySyncedKeys) {
    nextKeys[rel] = index.keys[rel] ?? nowIso;
  }
  if (!full) {
    const unreadablePrefixes = skipped
      .filter((entry) => !entry.file.endsWith(".json"))
      .map((entry) => `${entry.file}${path.sep}`);
    if (unreadablePrefixes.length > 0) {
      for (const [rel, syncedAt] of Object.entries(index.keys)) {
        if (
          !(rel in nextKeys) &&
          unreadablePrefixes.some((prefix) => rel.startsWith(prefix))
        ) {
          nextKeys[rel] = syncedAt;
        }
      }
    }
  }
  const prunedKeys = !full && Object.keys(nextKeys).length < Object.keys(index.keys).length;

  const persistIndex = () =>
    writeSyncIndex(ledgerDir, {
      schemaVersion: SYNC_INDEX_SCHEMA_VERSION,
      bucket: config.bucket,
      endpoint: config.endpoint,
      prefix: config.prefix,
      lastSyncedAt: new Date().toISOString(),
      keys: nextKeys,
    });

  let uploaded = 0;
  let alreadyRemote = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const runState: { stopReason: SyncStopReason } = { stopReason: "none" };
  const errors: string[] = [];
  let cursor = 0;

  async function uploadWorker(): Promise<void> {
    while (runState.stopReason === "none") {
      const idx = cursor++;
      const file = pendingFiles[idx];
      if (!file) return;
      try {
        const putOutcome = await runWithDeadline(
          deadlineMs,
          (signal) => s3PutObject(client!, file.remoteKey, file.contents, signal),
          requestTimeoutMs,
        );
        consecutiveFailures = 0;
        nextKeys[file.relPath] = new Date().toISOString();
        if (putOutcome === "exists") alreadyRemote += 1;
        else uploaded += 1;
        if ((uploaded + alreadyRemote) % CHECKPOINT_EVERY_UPLOADS === 0) {
          try {
            persistIndex();
          } catch {}
        }
      } catch (error) {
        if (error instanceof SyncDeadlineError) {
          runState.stopReason = nextSyncStopReason(runState.stopReason, "timeout");
          return;
        }
        failed += 1;
        consecutiveFailures += 1;
        if (errors.length < MAX_REPORTED_ERRORS) {
          errors.push(`${file.relPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (isAuthError(error)) {
          runState.stopReason = nextSyncStopReason(runState.stopReason, "auth");
          return;
        }
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          runState.stopReason = nextSyncStopReason(runState.stopReason, "failures");
          return;
        }
      }
    }
  }

  const workerCount = Math.min(UPLOAD_CONCURRENCY, pendingFiles.length);
  await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));

  if (uploaded > 0 || alreadyRemote > 0 || full || prunedKeys) {
    try {
      persistIndex();
    } catch (error) {
      failed += 1;
      if (errors.length < MAX_REPORTED_ERRORS) {
        errors.push(`synced.json: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (failed === 0 && runState.stopReason === "none") {
    return { ...summaryBase, status: "synced", dryRun: false, uploaded, alreadyRemote };
  }
  return {
    ...summaryBase,
    status: "partial",
    dryRun: false,
    uploaded,
    alreadyRemote,
    failed,
    stopReason: runState.stopReason,
    errors,
  };
}

function safeWarningLine(message: string): string {
  return plainText(message).replace(/\s+/g, " ").trim();
}

/**
 * Best-effort post-merge sync bounded by `postMergeTimeoutMs`; prints at most
 * one compact sanitized warning on stderr and never throws or changes the caller's exit status.
 */
export async function syncReviewsBestEffort(
  options: {
    readonly ledgerDir?: string;
    readonly configPath?: string;
    readonly checkoutDirs?: readonly string[];
    readonly invokedDir?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    const blockedCheckoutDirs = collectBlockedCheckoutDirs(options);
    const configPath = options.configPath ?? telemetryConfigPath(env);
    const loaded = loadTelemetryConfig(configPath, env, blockedCheckoutDirs);
    if (loaded.status === "disabled") return;
    const result = await syncReviews({
      ...options,
      configPath,
      checkoutDirs: blockedCheckoutDirs,
      timeoutMs: loaded.reviews.postMergeTimeoutMs,
    });
    if (result.status === "partial") {
      const timeoutLabel =
        loaded.reviews.postMergeTimeoutMs > DEFAULT_REQUEST_TIMEOUT_MS
          ? `${loaded.reviews.postMergeTimeoutMs}ms (${DEFAULT_REQUEST_TIMEOUT_MS}ms per-request limit)`
          : `${loaded.reviews.postMergeTimeoutMs}ms`;
      const firstErr = result.errors[0] ? ` (${result.errors[0]})` : "";
      const detail =
        result.stopReason === "auth"
          ? `authentication failed (${result.errors[0] ?? "401/403"})`
          : result.stopReason === "timeout"
            ? `timed out after ${timeoutLabel} (${result.uploaded}/${result.pending} uploaded)`
            : result.stopReason === "failures"
              ? `stopped after repeated upload failures${firstErr}`
              : `${result.failed} upload(s) failed${firstErr}`;
      try {
        writeSync(2, `agent-tool reviews sync warning: ${safeWarningLine(detail)}\n`);
      } catch {}
    }
  } catch (error) {
    try {
      const detail = error instanceof Error ? error.message : String(error);
      writeSync(2, `agent-tool reviews sync warning: ${safeWarningLine(detail)}\n`);
    } catch {}
  }
}
