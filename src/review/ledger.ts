import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { githubRepo, isolatedGit } from "../system/checkouts";
import { assertNoLinks, readRegularFile } from "../system/files";
import { AGENT_TOOL_VERSION } from "../system/manifestVersion";
import type { ReviewerName } from "../userConfig";
import type { ReviewEffort } from "./reviewEffort";
import type { ReviewAttemptRecord, ReviewOutcome, ReviewUsage } from "./runReview";

export const REVIEW_LEDGER_SCHEMA_VERSION = 1 as const;

export const REVIEW_CALLERS = [
  "agy",
  "claude",
  "codex",
  "opencode",
  "hermes",
  "omp",
] as const;

export type ReviewCaller = (typeof REVIEW_CALLERS)[number];
export type ReviewEffortSource = "cli" | "default";
export type ReviewEventSource = "live" | "backfill";

interface ReviewEventBase {
  readonly schemaVersion: typeof REVIEW_LEDGER_SCHEMA_VERSION;
  readonly id: string;
  readonly at: string;
  readonly source: ReviewEventSource;
}

export interface ReviewStartedEvent extends ReviewEventBase {
  readonly event: "started";
  readonly repo: string | null;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly reviewer: ReviewerName;
  readonly requestedModel: string | null;
  readonly effort: ReviewEffort;
  readonly effortSource: ReviewEffortSource | null;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly diffBytes: number | null;
  readonly changedFiles: number | null;
  readonly timeoutMs: number | null;
  readonly maxAttempts: number | null;
  readonly requestedBy: ReviewCaller | null;
  readonly agentToolVersion: string | null;
  readonly machineId: string | null;
}

export interface ReviewFinishedEvent extends ReviewEventBase {
  readonly event: "finished";
  readonly durationMs: number;
  readonly attempts: readonly ReviewAttemptRecord[];
  readonly actualModel: string | null;
  readonly outcome: ReviewOutcome;
  readonly usage?: ReviewUsage;
  readonly costUsd?: number;
}

export interface ReviewCarriedEvent extends ReviewEventBase {
  readonly event: "carried";
  readonly repo: string | null;
  readonly branch: string | null;
  readonly reviewedHead: string;
  readonly head: string;
  readonly baseCommit: string;
}

export type ReviewLedgerEvent =
  | ReviewStartedEvent
  | ReviewFinishedEvent
  | ReviewCarriedEvent;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_SLUG_PATTERN =
  /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/;
const UTC_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Root state directory `${XDG_STATE_HOME:-~/.local/state}/agent-tool`. */
export function agentToolStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const base =
    xdg && path.isAbsolute(xdg)
      ? xdg
      : path.join(env.HOME || homedir(), ".local", "state");
  return path.join(base, "agent-tool");
}

/**
 * Root directory for the machine-local review ledger:
 * `AGENT_TOOL_REVIEWS_DIR`, else `$XDG_STATE_HOME/agent-tool/reviews`, else
 * `~/.local/state/agent-tool/reviews`.
 */
export function reviewLedgerDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_TOOL_REVIEWS_DIR?.trim();
  return override ? path.resolve(override) : path.join(agentToolStateDir(env), "reviews");
}

/** Deterministic immutable event path `<ledger>/v1/<YYYY-MM-DD>/<id>.<event>.json`. */
export function reviewEventPath(
  ledgerDir: string,
  at: string,
  id: string,
  event: ReviewLedgerEvent["event"],
): string {
  const date = at.slice(0, 10);
  if (!UTC_DATE_PATTERN.test(date)) {
    throw new Error(`Invalid event timestamp '${at}'.`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`Invalid event id '${id}'.`);
  }
  return path.join(ledgerDir, "v1", date, `${id}.${event}.json`);
}

function isNonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Identify every coding-agent harness whose session marker is present in `env`.
 * Used for cross-provider self-exclusion in nested sessions where multiple
 * markers can be set simultaneously.
 */
export function detectCallers(
  env: NodeJS.ProcessEnv = process.env,
): ReviewCaller[] {
  const matches: ReviewCaller[] = [];
  if (isNonEmpty(env.ANTIGRAVITY_AGENT) || isNonEmpty(env.ANTIGRAVITY_CONVERSATION_ID)) {
    matches.push("agy");
  }
  if (isNonEmpty(env.CLAUDECODE)) {
    matches.push("claude");
  }
  if (isNonEmpty(env.CODEX_THREAD_ID) || isNonEmpty(env.CODEX_SANDBOX)) {
    matches.push("codex");
  }
  if (isNonEmpty(env.OPENCODE)) {
    matches.push("opencode");
  }
  if (isNonEmpty(env.HERMES_SESSION_ID) || isNonEmpty(env.HERMES_AGENT)) {
    matches.push("hermes");
  }
  if (isNonEmpty(env.OMP_SESSION_ID) || isNonEmpty(env.OMP_AGENT)) {
    matches.push("omp");
  }
  return matches;
}

/**
 * Identify the coding-agent harness invoking `agent-tool`, returning `null`
 * unless exactly one known session marker is present (nested or ambiguous
 * environments stay `null`).
 */
export function detectRequestedBy(
  env: NodeJS.ProcessEnv = process.env,
): ReviewCaller | null {
  const matches = detectCallers(env);
  return matches.length === 1 ? matches[0]! : null;
}

/** Validate a repository slug (`owner/name`), rejecting filesystem paths. */
export function parseRepoSlug(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = REPO_SLUG_PATTERN.exec(trimmed);
  if (!match) return null;
  const name = match[2]!;
  if (name === "." || name === "..") return null;
  return `${match[1]}/${name}`;
}

/**
 * Resolve a normalized `owner/name` repository slug without ever returning a
 * local filesystem path: prefers a valid `candidate`, then falls back to
 * `origin`'s GitHub URL, else `null`.
 */
export function resolveRepoSlug(
  rootDir: string,
  candidate?: string | null,
): string | null {
  const parsed = parseRepoSlug(candidate);
  if (parsed !== null) return parsed;
  const remote = isolatedGit(rootDir, ["remote", "get-url", "origin"]);
  if (remote.status !== 0) return null;
  return parseRepoSlug(githubRepo(remote.stdout));
}

function ensurePrivateDir(baseDir: string, targetDir: string): void {
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  assertNoLinks(baseDir, targetDir);
  let current = baseDir;
  const relative = path.relative(baseDir, targetDir);
  if (!relative || relative === ".") return;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    mkdirSync(current, { recursive: true, mode: 0o700 });
  }
}

function loadOrCreateMachineId(baseDir: string): string {
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const file = path.join(baseDir, "machine-id");
  assertNoLinks(baseDir, file);
  const existing = readRegularFile(file);
  if (existing.status === "file") {
    const trimmed = existing.contents.trim();
    if (UUID_PATTERN.test(trimmed)) return trimmed;
    throw new Error(`Invalid machine-id in ${file}.`);
  }
  if (existing.status === "irregular") {
    throw new Error(`Refusing to use non-regular file ${file}.`);
  }
  const generated = randomUUID();
  const temporary = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    writeFileSync(temporary, `${generated}\n`, { flag: "wx", mode: 0o600 });
    created = true;
    // Hard-link atomically publishes the complete file without overwriting a concurrent writer.
    linkSync(temporary, file);
    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const concurrent = readRegularFile(file);
      if (concurrent.status === "file" && UUID_PATTERN.test(concurrent.contents.trim())) {
        return concurrent.contents.trim();
      }
    }
    throw error;
  } finally {
    if (created) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
  }
}

function writeImmutableEventFile(baseDir: string, event: ReviewLedgerEvent): string {
  const target = reviewEventPath(baseDir, event.at, event.id, event.event);
  ensurePrivateDir(baseDir, path.dirname(target));
  assertNoLinks(baseDir, target);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(event)}\n`;
  let created = false;
  try {
    writeFileSync(temporary, payload, { flag: "wx", mode: 0o600 });
    created = true;
    // Hard-link atomically publishes the write-once file and fails with EEXIST instead of overwriting.
    linkSync(temporary, target);
    return target;
  } finally {
    if (created) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
  }
}

export interface ReviewLedgerWriter {
  readonly dir: string;
  readonly agentToolVersion: string;
  machineId(): string | null;
  write(event: ReviewLedgerEvent): boolean;
}

/**
 * Non-fatal writer for one command invocation. Telemetry never alters review
 * output, verdict, or exit code: any filesystem failure emits at most one
 * warning on stderr and subsequent writes quietly no-op.
 */
export function createReviewLedgerWriter(
  env: NodeJS.ProcessEnv = process.env,
): ReviewLedgerWriter {
  const dir = reviewLedgerDir(env);
  let warned = false;
  let cachedMachineId: string | null | undefined;

  const warnOnce = (error: unknown): void => {
    if (warned) return;
    warned = true;
    const detail = error instanceof Error ? error.message : String(error);
    writeSync(2, `agent-tool review ledger warning: ${detail}\n`);
  };

  return {
    dir,
    agentToolVersion: AGENT_TOOL_VERSION,
    machineId(): string | null {
      if (cachedMachineId !== undefined) return cachedMachineId;
      try {
        cachedMachineId = loadOrCreateMachineId(dir);
        return cachedMachineId;
      } catch (error) {
        warnOnce(error);
        cachedMachineId = null;
        return null;
      }
    },
    write(event: ReviewLedgerEvent): boolean {
      if (warned) return false;
      try {
        writeImmutableEventFile(dir, event);
        return true;
      } catch (error) {
        warnOnce(error);
        return false;
      }
    },
  };
}
