import { lstatSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { isRecord, nonNegativeInt } from "./modelMetadata";

export const TELEMETRY_CONFIG_SCHEMA_VERSION = 1 as const;
export const DEFAULT_ACCESS_KEY_ID_ENV = "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID";
export const DEFAULT_SECRET_ACCESS_KEY_ENV = "AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY";
export const DEFAULT_POST_MERGE_TIMEOUT_MS = 5_000;
export const DEFAULT_REVIEWS_PREFIX = "reviews";
const MAX_POST_MERGE_TIMEOUT_MS = 60_000;
const MIN_POST_MERGE_TIMEOUT_MS = 500;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const CREDENTIAL_ENV_PATTERN = /^AGENT_TOOL_REVIEWS_[A-Z0-9_]+$/;
const FORBIDDEN_SECRET_KEYS = new Set([
  "accessKeyId",
  "secretAccessKey",
  "access_key_id",
  "secret_access_key",
  "token",
  "secret",
  "password",
]);
const ALLOWED_TOP_KEYS = new Set(["schemaVersion", "reviews"]);
const ALLOWED_REVIEWS_KEYS = new Set([
  "enabled",
  "bucket",
  "endpoint",
  "region",
  "prefix",
  "credentials",
  "postMergeTimeoutMs",
]);
const ALLOWED_CREDENTIALS_KEYS = new Set([
  "envFile",
  "accessKeyIdEnv",
  "secretAccessKeyEnv",
]);

export interface ReviewsSyncCredentialsSpec {
  readonly envFile: string | null;
  readonly accessKeyIdEnv: string;
  readonly secretAccessKeyEnv: string;
}

export interface ReviewsSyncConfig {
  readonly enabled: true;
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly prefix: string;
  readonly credentials: ReviewsSyncCredentialsSpec;
  readonly postMergeTimeoutMs: number;
}

export type TelemetryConfigResult =
  | { readonly status: "disabled"; readonly path: string; readonly reason: string }
  | { readonly status: "enabled"; readonly path: string; readonly reviews: ReviewsSyncConfig };

/**
 * Location of optional telemetry configuration:
 * `AGENT_TOOL_TELEMETRY_CONFIG`, else `${XDG_CONFIG_HOME:-~/.config}/agent-tool/telemetry.json`.
 * Never reads or extends `config.json` (which older agent-tool pins reject on unknown keys).
 */
export function telemetryConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_TOOL_TELEMETRY_CONFIG?.trim();
  if (override) return path.resolve(override);
  const xdg = env.XDG_CONFIG_HOME;
  const base =
    xdg && path.isAbsolute(xdg)
      ? xdg
      : path.join(env.HOME || homedir(), ".config");
  return path.join(base, "agent-tool", "telemetry.json");
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  section: string,
): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new Error(
        `Telemetry config '${section}.${key}' must not store raw credentials; name an env var or envFile instead.`,
      );
    }
    if (!allowed.has(key)) {
      throw new Error(`Unknown telemetry config key '${section}.${key}'.`);
    }
  }
}

function validateEndpoint(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Telemetry config 'reviews.endpoint' must be a nonempty URL.");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid telemetry config 'reviews.endpoint': '${raw}'.`);
  }
  const loopback =
    url.hostname === "127.0.0.1" ||
    url.hostname === "localhost" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(
      `Telemetry config 'reviews.endpoint' must use https:// (got '${url.protocol}').`,
    );
  }
  if (url.username || url.password) {
    throw new Error("Telemetry config 'reviews.endpoint' must not embed credentials.");
  }
  if (url.search || url.hash) {
    throw new Error("Telemetry config 'reviews.endpoint' must not include query or fragment.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function validatePrefix(raw: unknown): string {
  if (raw === undefined) return DEFAULT_REVIEWS_PREFIX;
  if (typeof raw !== "string") throw new Error("Telemetry config 'reviews.prefix' must be a string.");
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  if (cleaned.includes("..") || cleaned.includes("\\")) {
    throw new Error(`Invalid telemetry config 'reviews.prefix': '${raw}'.`);
  }
  return cleaned;
}

function validateCredentialEnvName(raw: unknown, fallback: string, field: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !CREDENTIAL_ENV_PATTERN.test(raw.trim())) {
    throw new Error(
      `Invalid telemetry config '${field}': expected an AGENT_TOOL_REVIEWS_* environment variable name.`,
    );
  }
  return raw.trim();
}

function parseCredentialsSpec(
  raw: unknown,
  configDir: string,
  env: NodeJS.ProcessEnv,
): ReviewsSyncCredentialsSpec {
  if (raw === undefined) {
    return {
      envFile: null,
      accessKeyIdEnv: DEFAULT_ACCESS_KEY_ID_ENV,
      secretAccessKeyEnv: DEFAULT_SECRET_ACCESS_KEY_ENV,
    };
  }
  if (!isRecord(raw)) {
    throw new Error("Telemetry config 'reviews.credentials' must be an object.");
  }
  assertAllowedKeys(raw, ALLOWED_CREDENTIALS_KEYS, "reviews.credentials");
  let envFile: string | null = null;
  if (raw.envFile !== undefined && raw.envFile !== null) {
    if (typeof raw.envFile !== "string" || raw.envFile.trim().length === 0) {
      throw new Error("Telemetry config 'reviews.credentials.envFile' must be a nonempty path.");
    }
    const trimmed = raw.envFile.trim();
    const home = env.HOME || homedir();
    const expanded = trimmed.startsWith("~/") ? path.join(home, trimmed.slice(2)) : trimmed;
    envFile = path.resolve(configDir, expanded);
  }
  return {
    envFile,
    accessKeyIdEnv: validateCredentialEnvName(
      raw.accessKeyIdEnv,
      DEFAULT_ACCESS_KEY_ID_ENV,
      "reviews.credentials.accessKeyIdEnv",
    ),
    secretAccessKeyEnv: validateCredentialEnvName(
      raw.secretAccessKeyEnv,
      DEFAULT_SECRET_ACCESS_KEY_ENV,
      "reviews.credentials.secretAccessKeyEnv",
    ),
  };
}

function isDanglingLink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Follow symlinks for dotfiles setups while failing closed on dangling links or irregular files. */
function readFollowLinksFile(
  filePath: string,
  label: string,
): { status: "missing" } | { status: "file"; contents: string; realPath: string } {
  let stats: Stats;
  try {
    stats = statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (isDanglingLink(filePath)) {
        throw new Error(`Cannot read ${label} '${filePath}': dangling link.`);
      }
      return { status: "missing" };
    }
    throw new Error(
      `Cannot read ${label} '${filePath}': ${(error as NodeJS.ErrnoException).code ?? String(error)}.`,
    );
  }
  if (!stats.isFile()) {
    throw new Error(`${label} '${filePath}' must be a regular file.`);
  }
  return {
    status: "file",
    contents: readFileSync(filePath, "utf8"),
    realPath: realpathSync(filePath),
  };
}

function findMainWorktreeFromGitdir(gitdirPath: string): string | undefined {
  let current: string;
  try {
    current = realpathSync(gitdirPath);
  } catch {
    current = path.resolve(gitdirPath);
  }
  while (true) {
    if (path.basename(current) === ".git") {
      const parent = path.dirname(current);
      return parent !== current ? parent : undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function collectGitCheckoutsFrom(startDir: string, found: Set<string>, visited: Set<string>): void {
  let current: string;
  try {
    current = realpathSync(startDir);
  } catch {
    current = path.resolve(startDir);
  }
  while (!visited.has(current)) {
    visited.add(current);
    const dotGit = path.join(current, ".git");
    let st: Stats | null = null;
    try {
      st = lstatSync(dotGit);
    } catch {
      st = null;
    }
    if (st) {
      found.add(current);
      if (st.isFile()) {
        try {
          const text = readFileSync(dotGit, "utf8");
          const match = /^gitdir:\s*(.+)$/m.exec(text);
          if (match?.[1]) {
            const targetGitdir = path.resolve(current, match[1].trim());
            const mainRoot = findMainWorktreeFromGitdir(targetGitdir);
            if (mainRoot) {
              found.add(mainRoot);
              collectGitCheckoutsFrom(mainRoot, found, visited);
            }
          }
        } catch {}
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Walk upward from `startDir` collecting every enclosing Git checkout root
 * (including parent checkouts of nested worktrees/submodules and the main
 * worktree referenced by a `.git` file's `gitdir:` pointer) without invoking
 * `git` (so ambient `GIT_DIR` / `GIT_CEILING_DIRECTORIES` from a checkout's
 * `.env` cannot hide the repository boundary).
 */
export function findGitCheckoutDirs(startDir: string): string[] {
  const found = new Set<string>();
  const visited = new Set<string>();
  collectGitCheckoutsFrom(startDir, found, visited);
  return [...found];
}

/** Return the nearest enclosing Git checkout root, if any. */
export function findGitCheckoutDir(startDir: string): string | undefined {
  return findGitCheckoutDirs(startDir)[0];
}

/** Refuse `targetPath` when it resolves inside any blocked repository checkout. */
export function assertOutsideCheckouts(
  targetPath: string,
  checkoutDirs: readonly string[] | undefined,
  label: string,
): void {
  if (!checkoutDirs?.length) return;
  let realTarget: string;
  try {
    realTarget = realpathSync(targetPath);
  } catch {
    realTarget = path.resolve(targetPath);
  }
  for (const checkoutDir of checkoutDirs) {
    let realCheckout: string;
    try {
      realCheckout = realpathSync(checkoutDir);
    } catch {
      realCheckout = path.resolve(checkoutDir);
    }
    const rel = path.relative(realCheckout, realTarget);
    if (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
    ) {
      throw new Error(
        `Refusing ${label} inside the repository checkout '${realCheckout}' ('${realTarget}'); telemetry configuration and ledger data must live outside the repository.`,
      );
    }
  }
}

function normalizeCheckoutDirs(dirs: string | readonly string[] | undefined): readonly string[] | undefined {
  if (!dirs) return undefined;
  return typeof dirs === "string" ? [dirs] : dirs;
}

/** Parse and validate `telemetry.json` from `configPath`. */
export function loadTelemetryConfig(
  configPath: string = telemetryConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
  checkoutDirs?: string | readonly string[],
): TelemetryConfigResult {
  const read = readFollowLinksFile(configPath, "Telemetry config");
  if (read.status === "missing") {
    return { status: "disabled", path: configPath, reason: "Telemetry config file not found." };
  }
  assertOutsideCheckouts(read.realPath, normalizeCheckoutDirs(checkoutDirs), "telemetry config");
  let raw: unknown;
  try {
    raw = JSON.parse(read.contents);
  } catch {
    throw new Error(`Telemetry config '${configPath}' contains malformed JSON.`);
  }
  if (!isRecord(raw)) throw new Error("Telemetry config must be a JSON object.");
  assertAllowedKeys(raw, ALLOWED_TOP_KEYS, "root");
  if (raw.schemaVersion !== TELEMETRY_CONFIG_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported telemetry config schemaVersion '${String(raw.schemaVersion)}'.`,
    );
  }
  if (raw.reviews === undefined) {
    return { status: "disabled", path: configPath, reason: "Telemetry 'reviews' section is absent." };
  }
  if (!isRecord(raw.reviews)) {
    throw new Error("Telemetry config 'reviews' must be an object.");
  }
  assertAllowedKeys(raw.reviews, ALLOWED_REVIEWS_KEYS, "reviews");
  if (raw.reviews.enabled !== true) {
    if (raw.reviews.enabled !== false && raw.reviews.enabled !== undefined) {
      throw new Error("Telemetry config 'reviews.enabled' must be a boolean.");
    }
    return { status: "disabled", path: configPath, reason: "Telemetry review sync is disabled." };
  }
  if (
    typeof raw.reviews.bucket !== "string" ||
    !BUCKET_PATTERN.test(raw.reviews.bucket.trim()) ||
    raw.reviews.bucket.includes("..")
  ) {
    throw new Error("Telemetry config 'reviews.bucket' must be a valid bucket name.");
  }
  const region =
    raw.reviews.region === undefined
      ? "auto"
      : typeof raw.reviews.region === "string" && raw.reviews.region.trim().length > 0
        ? raw.reviews.region.trim()
        : (() => {
            throw new Error("Telemetry config 'reviews.region' must be a nonempty string.");
          })();
  const postMergeTimeoutMs =
    raw.reviews.postMergeTimeoutMs === undefined
      ? DEFAULT_POST_MERGE_TIMEOUT_MS
      : (() => {
          const parsed = nonNegativeInt(raw.reviews.postMergeTimeoutMs);
          if (
            parsed === undefined ||
            parsed < MIN_POST_MERGE_TIMEOUT_MS ||
            parsed > MAX_POST_MERGE_TIMEOUT_MS
          ) {
            throw new Error(
              `Telemetry config 'reviews.postMergeTimeoutMs' must be an integer between ${MIN_POST_MERGE_TIMEOUT_MS} and ${MAX_POST_MERGE_TIMEOUT_MS}.`,
            );
          }
          return parsed;
        })();

  return {
    status: "enabled",
    path: configPath,
    reviews: {
      enabled: true,
      bucket: raw.reviews.bucket.trim(),
      endpoint: validateEndpoint(raw.reviews.endpoint),
      region,
      prefix: validatePrefix(raw.reviews.prefix),
      credentials: parseCredentialsSpec(raw.reviews.credentials, path.dirname(configPath), env),
      postMergeTimeoutMs,
    },
  };
}

/** Parse plain `KEY=VALUE` lines from a local env file without shell execution. */
export function parseEnvFile(source: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!ENV_NAME_PATTERN.test(key)) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/** Resolve R2 credentials from environment variables, falling back to `credentials.envFile`. */
export function resolveSyncCredentials(
  spec: ReviewsSyncCredentialsSpec,
  env: NodeJS.ProcessEnv = process.env,
  checkoutDirs?: string | readonly string[],
): { readonly accessKeyId: string; readonly secretAccessKey: string } {
  let fileValues: Record<string, string> = {};
  if (spec.envFile) {
    const read = readFollowLinksFile(spec.envFile, "Telemetry credentials file");
    if (read.status === "file") {
      assertOutsideCheckouts(read.realPath, normalizeCheckoutDirs(checkoutDirs), "telemetry credentials file");
      fileValues = parseEnvFile(read.contents);
    } else if (!env[spec.accessKeyIdEnv]?.trim() || !env[spec.secretAccessKeyEnv]?.trim()) {
      throw new Error(`Telemetry credentials file '${spec.envFile}' could not be read.`);
    }
  }
  const accessKeyId = env[spec.accessKeyIdEnv]?.trim() || fileValues[spec.accessKeyIdEnv]?.trim();
  const secretAccessKey =
    env[spec.secretAccessKeyEnv]?.trim() || fileValues[spec.secretAccessKeyEnv]?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      `Missing telemetry credentials: set ${spec.accessKeyIdEnv} and ${spec.secretAccessKeyEnv}${spec.envFile ? ` (or provide them in ${spec.envFile})` : ""}.`,
    );
  }
  return { accessKeyId, secretAccessKey };
}
