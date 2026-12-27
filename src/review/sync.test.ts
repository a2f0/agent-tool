import { createHmac } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { claudePermissions, codexRules } from "../permissions/catalog";
import {
  REVIEW_LEDGER_SCHEMA_VERSION,
  reviewEventPath,
  type ReviewCarriedEvent,
  type ReviewFinishedEvent,
  type ReviewLedgerEvent,
  type ReviewStartedEvent,
} from "./ledger";
import { buildSignedRequest, sha256Hex } from "./s3SigV4";
import { nextSyncStopReason, scanLocalEventFiles, syncReviews, syncReviewsBestEffort } from "./sync";
import {
  DEFAULT_ACCESS_KEY_ID_ENV,
  DEFAULT_SECRET_ACCESS_KEY_ENV,
  findGitCheckoutDir,
  findGitCheckoutDirs,
  loadTelemetryConfig,
  parseEnvFile,
  resolveSyncCredentials,
  telemetryConfigPath,
} from "./telemetryConfig";

const CLI = path.resolve(import.meta.dir, "../index.ts");
const directories: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "reviews-sync-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_OID = "0".repeat(40);

function makeStarted(overrides: Partial<ReviewStartedEvent> = {}): ReviewStartedEvent {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "started",
    id: "run-1",
    at: "2026-12-18T10:00:00.000Z",
    source: "live",
    repo: "owner/repo",
    branch: "feat/demo",
    prNumber: 42,
    reviewer: "claude",
    requestedModel: null,
    effort: "xhigh",
    effortSource: "default",
    baseCommit: BASE_OID,
    headCommit: HEAD_A,
    diffBytes: 1200,
    changedFiles: 3,
    timeoutMs: 600_000,
    maxAttempts: 2,
    requestedBy: "agy",
    agentToolVersion: "0.1.104",
    machineId: "00000000-0000-4000-8000-000000000001",
    ...overrides,
  };
}

function makeFinished(overrides: Partial<ReviewFinishedEvent> = {}): ReviewFinishedEvent {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "finished",
    id: "run-1",
    at: "2026-12-18T10:01:00.000Z",
    source: "live",
    durationMs: 60_000,
    attempts: [{ durationMs: 60_000, outcome: { status: "reviewed", verdict: "CLEAN" } }],
    actualModel: "claude-opus-5-5",
    outcome: { status: "reviewed", verdict: "CLEAN" },
    usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500 },
    costUsd: 0.1234,
    ...overrides,
  };
}

function makeCarried(overrides: Partial<ReviewCarriedEvent> = {}): ReviewCarriedEvent {
  return {
    schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION,
    event: "carried",
    id: "carry-1",
    at: "2026-12-18T10:05:00.000Z",
    source: "live",
    repo: "owner/repo",
    branch: "feat/demo",
    reviewedHead: HEAD_A,
    head: HEAD_B,
    baseCommit: BASE_OID,
    ...overrides,
  };
}

function writeEvent(ledgerDir: string, event: ReviewLedgerEvent): string {
  const file = reviewEventPath(ledgerDir, event.at, event.id, event.event);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(event, null, 2)}\n`);
  return file;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

interface MockS3Options {
  readonly bucket: string;
  readonly pageSize?: number;
  readonly putDelayMs?: number;
  readonly stallPutKeys?: ReadonlySet<string>;
  readonly failPutKeys?: ReadonlySet<string>;
  readonly authErrorStatus?: 401 | 403;
  readonly listErrorStatus?: number;
  readonly badListMode?: "missing-token" | "repeat-token";
  readonly redirectTo?: string;
}

interface MockS3 {
  readonly endpoint: string;
  readonly objects: Map<string, string>;
  readonly seenAuthHeaders: string[];
  readonly seenSecurityTokens: Array<string | null>;
  readonly seenIfNoneMatch: Array<string | null>;
  putCalls: string[];
  listCalls: number;
}

function startMockS3(options: MockS3Options): MockS3 {
  const objects = new Map<string, string>();
  const putCalls: string[] = [];
  const seenAuthHeaders: string[] = [];
  const seenSecurityTokens: Array<string | null> = [];
  const seenIfNoneMatch: Array<string | null> = [];
  let listCalls = 0;
  const pageSize = options.pageSize ?? 1000;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (options.redirectTo) {
        return new Response(null, { status: 307, headers: { Location: options.redirectTo } });
      }
      const auth = req.headers.get("authorization") ?? "";
      seenAuthHeaders.push(auth);
      seenSecurityTokens.push(req.headers.get("x-amz-security-token"));
      if (!auth.startsWith("AWS4-HMAC-SHA256 Credential=test-access-key/")) {
        return new Response("InvalidSignature", { status: 403 });
      }

      const url = new URL(req.url);
      const bucketPrefix = `/${options.bucket}`;
      if (url.pathname !== bucketPrefix && !url.pathname.startsWith(`${bucketPrefix}/`)) {
        return new Response("NoSuchBucket", { status: 404 });
      }
      const key = decodeURIComponent(url.pathname.slice(bucketPrefix.length).replace(/^\/+/, ""));

      if (options.authErrorStatus) {
        if (req.method === "PUT") putCalls.push(key);
        return new Response("AccessDenied", { status: options.authErrorStatus });
      }

      if (req.method === "PUT") {
        if (options.stallPutKeys?.has(key)) await Bun.sleep(5_000);
        if (options.putDelayMs) await Bun.sleep(options.putDelayMs);
        putCalls.push(key);
        const ifNoneMatch = req.headers.get("if-none-match");
        seenIfNoneMatch.push(ifNoneMatch);
        const body = await req.text();
        if (req.headers.get("x-amz-content-sha256") !== sha256Hex(body)) {
          return new Response("XAmzContentSHA256Mismatch", { status: 400 });
        }
        if (options.failPutKeys?.has(key)) {
          return new Response("InternalError", { status: 500 });
        }
        if (ifNoneMatch === "*" && objects.has(key)) {
          return new Response("PreconditionFailed", { status: 412 });
        }
        objects.set(key, body);
        return new Response(null, { status: 200, headers: { ETag: '"mock-etag"' } });
      }

      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        listCalls += 1;
        if (options.listErrorStatus) {
          return new Response("ListError", { status: options.listErrorStatus });
        }
        if (options.badListMode === "missing-token") {
          return new Response(
            `<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>`,
            { status: 200, headers: { "Content-Type": "application/xml" } },
          );
        }
        if (options.badListMode === "repeat-token") {
          return new Response(
            `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>stuck</NextContinuationToken></ListBucketResult>`,
            { status: 200, headers: { "Content-Type": "application/xml" } },
          );
        }
        const prefix = url.searchParams.get("prefix") ?? "";
        const token = url.searchParams.get("continuation-token");
        const start = token ? Number(token) : 0;
        const matched = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const slice = matched.slice(start, start + pageSize);
        const isTruncated = start + slice.length < matched.length;
        const nextToken = isTruncated ? String(start + slice.length) : "";
        const itemsXml = slice
          .map(
            (k) =>
              `<Contents><Key>${escapeXml(k)}</Key><Size>${objects.get(k)?.length ?? 0}</Size></Contents>`,
          )
          .join("");
        const xml =
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ListBucketResult>` +
          `<Name>${escapeXml(options.bucket)}</Name>` +
          `<Prefix>${escapeXml(prefix)}</Prefix>` +
          `<KeyCount>${slice.length}</KeyCount>` +
          `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
          (isTruncated ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : "") +
          itemsXml +
          `</ListBucketResult>`;
        return new Response(xml, { status: 200, headers: { "Content-Type": "application/xml" } });
      }

      return new Response("MethodNotAllowed", { status: 405 });
    },
  });
  servers.push(server);
  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    objects,
    seenAuthHeaders,
    seenSecurityTokens,
    seenIfNoneMatch,
    putCalls,
    get listCalls() {
      return listCalls;
    },
    set listCalls(value: number) {
      listCalls = value;
    },
  };
}

function writeTelemetryConfig(
  dir: string,
  config: Record<string, unknown>,
  name = "telemetry.json",
): string {
  const file = path.join(dir, name);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return file;
}

const TEST_CREDS_ENV: NodeJS.ProcessEnv = {
  [DEFAULT_ACCESS_KEY_ID_ENV]: "test-access-key",
  [DEFAULT_SECRET_ACCESS_KEY_ENV]: "test-secret-key",
};

test("loadTelemetryConfig returns disabled when absent or reviews.enabled is false", () => {
  const dir = makeTempDir();
  const missing = loadTelemetryConfig(path.join(dir, "missing.json"));
  expect(missing.status).toBe("disabled");

  const disabledFile = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: false },
  });
  expect(loadTelemetryConfig(disabledFile).status).toBe("disabled");
});

test("loadTelemetryConfig rejects raw secret keys, unknown keys, non-https remote endpoints, and bad buckets", () => {
  const dir = makeTempDir();

  const rawCreds = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com",
      accessKeyId: "nope",
    },
  }, "raw-creds.json");
  expect(() => loadTelemetryConfig(rawCreds)).toThrow(/must not store raw credentials/);

  const nestedSecret = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com",
      credentials: { secretAccessKey: "nope" },
    },
  }, "nested-secret.json");
  expect(() => loadTelemetryConfig(nestedSecret)).toThrow(/must not store raw credentials/);

  const unknownKey = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    extra: true,
  }, "unknown.json");
  expect(() => loadTelemetryConfig(unknownKey)).toThrow(/Unknown telemetry config key/);

  const plainHttp = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "http://example.r2.cloudflarestorage.com",
    },
  }, "http.json");
  expect(() => loadTelemetryConfig(plainHttp)).toThrow(/must use https/);

  const urlQuery = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com/?foo=bar",
    },
  }, "query.json");
  expect(() => loadTelemetryConfig(urlQuery)).toThrow(/query or fragment/);

  const badBucket = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "../escape",
      endpoint: "https://example.r2.cloudflarestorage.com",
    },
  }, "bad-bucket.json");
  expect(() => loadTelemetryConfig(badBucket)).toThrow(/valid bucket name/);

  const disallowedEnv = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com",
      credentials: { accessKeyIdEnv: "GITHUB_TOKEN" },
    },
  }, "disallowed-env.json");
  expect(() => loadTelemetryConfig(disallowedEnv)).toThrow(/AGENT_TOOL_REVIEWS_/);

  // Dotfiles symlink works; dangling symlink fails closed; config inside checkout is refused.
  const realTarget = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com",
    },
  }, "dotfiles-telemetry.json");
  const linked = path.join(dir, "linked-telemetry.json");
  symlinkSync(realTarget, linked);
  expect(loadTelemetryConfig(linked).status).toBe("enabled");
  expect(() => loadTelemetryConfig(linked, {}, dir)).toThrow(/inside the repository checkout/);

  // A `..`-prefixed directory inside the checkout must still be treated as inside the checkout
  // (for both telemetry.json and credentials.envFile).
  const dotdotDir = path.join(dir, "..cfg");
  mkdirSync(dotdotDir, { recursive: true });
  const dotdotConfig = writeTelemetryConfig(dotdotDir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com",
    },
  });
  expect(() => loadTelemetryConfig(dotdotConfig, {}, dir)).toThrow(/inside the repository checkout/);

  const dotdotEnv = path.join(dotdotDir, "creds.env");
  writeFileSync(
    dotdotEnv,
    "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=k\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=s\n",
  );
  expect(() =>
    resolveSyncCredentials(
      {
        envFile: dotdotEnv,
        accessKeyIdEnv: DEFAULT_ACCESS_KEY_ID_ENV,
        secretAccessKeyEnv: DEFAULT_SECRET_ACCESS_KEY_ENV,
      },
      {},
      dir,
    ),
  ).toThrow(/inside the repository checkout/);

  const dangling = path.join(dir, "dangling-telemetry.json");
  symlinkSync(path.join(dir, "does-not-exist.json"), dangling);
  expect(() => loadTelemetryConfig(dangling)).toThrow(/dangling link/);
});

test("parseEnvFile and resolveSyncCredentials support env overrides, envFile, and ~/ expansion", () => {
  const home = makeTempDir("reviews-home-");
  const secretDir = path.join(home, "secrets");
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(
    path.join(secretDir, "uploader.env"),
    [
      "# comment",
      "export AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID='file-key'",
      'AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY="file-secret"',
      "IGNORED_LINE_WITHOUT_EQUALS",
    ].join("\n"),
  );

  expect(parseEnvFile("export FOO=\"bar\"\nBAZ='qux'\n# ignored\n")).toEqual({
    FOO: "bar",
    BAZ: "qux",
  });

  const cfgPath = writeTelemetryConfig(home, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "example-reviews-bucket",
      endpoint: "https://example.r2.cloudflarestorage.com",
      credentials: { envFile: "~/secrets/uploader.env" },
    },
  });
  const loaded = loadTelemetryConfig(cfgPath, { HOME: home });
  expect(loaded.status).toBe("enabled");
  if (loaded.status !== "enabled") return;

  expect(resolveSyncCredentials(loaded.reviews.credentials, {})).toEqual({
    accessKeyId: "file-key",
    secretAccessKey: "file-secret",
  });
  expect(
    resolveSyncCredentials(loaded.reviews.credentials, {
      [DEFAULT_ACCESS_KEY_ID_ENV]: "env-key",
    }),
  ).toEqual({
    accessKeyId: "env-key",
    secretAccessKey: "file-secret",
  });
  expect(() =>
    resolveSyncCredentials(
      {
        envFile: null,
        accessKeyIdEnv: DEFAULT_ACCESS_KEY_ID_ENV,
        secretAccessKeyEnv: DEFAULT_SECRET_ACCESS_KEY_ENV,
      },
      {},
    ),
  ).toThrow(/Missing telemetry credentials/);
});

test("syncReviews uploads valid v1 events incrementally, skips malformed/symlinks, and writes 0600 synced.json", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  const mock = startMockS3({ bucket: "reviews-bucket" });

  writeEvent(ledgerDir, makeStarted());
  writeEvent(ledgerDir, makeFinished());
  writeEvent(ledgerDir, makeCarried());
  writeFileSync(path.join(ledgerDir, "machine-id"), "00000000-0000-4000-8000-000000000001\n");
  writeFileSync(path.join(ledgerDir, "v1", "2026-12-18", "broken.json"), "{bad json");
  const outside = path.join(dir, "outside.json");
  writeFileSync(outside, `${JSON.stringify(makeCarried({ id: "outside" }))}\n`);
  symlinkSync(outside, path.join(ledgerDir, "v1", "2026-12-18", "linked.carried.json"));

  const configPath = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: mock.endpoint,
      prefix: "reviews",
    },
  });

  // Dry run returns status "preview" without any HTTP requests or writing synced.json.
  const dry = await syncReviews({ dryRun: true, ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(dry.status).toBe("preview");
  if (dry.status === "disabled") return;
  expect(dry.dryRun).toBe(true);
  expect(dry.totalLocal).toBe(3);
  expect(dry.pending).toBe(3);
  expect(dry.skipped).toHaveLength(2);
  expect(mock.putCalls).toHaveLength(0);
  expect(mock.listCalls).toBe(0);

  // First real sync uploads all 3 valid events and writes synced.json with 0600 permissions,
  // ignoring ambient AWS/S3 session token variables and sending valid SigV4 headers.
  const first = await syncReviews({
    ledgerDir,
    configPath,
    env: { ...TEST_CREDS_ENV, AWS_SESSION_TOKEN: "ambient-aws", S3_SESSION_TOKEN: "ambient-s3" },
  });
  expect(first.status).toBe("synced");
  if (first.status !== "synced") return;
  expect(first.uploaded).toBe(3);
  expect(first.alreadySynced).toBe(0);
  expect(mock.seenAuthHeaders).toHaveLength(3);
  expect(mock.seenSecurityTokens.every((t) => t === null)).toBe(true);
  expect(mock.seenIfNoneMatch).toEqual(["*", "*", "*"]);
  expect(mock.objects.size).toBe(3);

  // Removing synced.json and re-syncing sends If-None-Match: *, receives 412,
  // preserves the original remote payload, reports uploaded: 0 / alreadyRemote: 3,
  // and records the keys as synced.
  const originalBody = mock.objects.get("reviews/v1/events/2026-12-18/run-1.started.json");
  rmSync(path.join(ledgerDir, "synced.json"), { force: true });
  const idempotent = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(idempotent.status).toBe("synced");
  if (idempotent.status === "synced") {
    expect(idempotent.uploaded).toBe(0);
    expect(idempotent.alreadyRemote).toBe(3);
  }
  expect(mock.objects.get("reviews/v1/events/2026-12-18/run-1.started.json")).toBe(originalBody);
  expect([...mock.objects.keys()].sort()).toEqual([
    "reviews/v1/events/2026-12-18/carry-1.carried.json",
    "reviews/v1/events/2026-12-18/run-1.finished.json",
    "reviews/v1/events/2026-12-18/run-1.started.json",
  ]);
  const indexPath = path.join(ledgerDir, "synced.json");
  expect(statSync(indexPath).mode & 0o777).toBe(0o600);

  // Second incremental sync performs zero HTTP calls.
  mock.putCalls.length = 0;
  const second = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(second.status).toBe("synced");
  if (second.status !== "synced") return;
  expect(second.alreadySynced).toBe(3);
  expect(second.pending).toBe(0);
  expect(second.uploaded).toBe(0);
  expect(mock.putCalls).toHaveLength(0);
  expect(mock.listCalls).toBe(0);

  // Adding one new event uploads only that event.
  writeEvent(ledgerDir, makeCarried({ id: "carry-2", at: "2026-12-19T01:00:00.000Z" }));
  const third = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(third.status).toBe("synced");
  if (third.status !== "synced") return;
  expect(third.totalLocal).toBe(4);
  expect(third.alreadySynced).toBe(3);
  expect(third.pending).toBe(1);
  expect(third.uploaded).toBe(1);
  expect(mock.putCalls).toEqual(["reviews/v1/events/2026-12-19/carry-2.carried.json"]);
});

test("syncReviews --full reconciles paginated remote listings and re-uploads missing keys", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  const mock = startMockS3({ bucket: "reviews-bucket", pageSize: 1 });

  writeEvent(ledgerDir, makeStarted());
  writeEvent(ledgerDir, makeFinished());
  writeEvent(ledgerDir, makeCarried());

  const configPath = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: mock.endpoint,
      prefix: "reviews",
    },
  });

  await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(mock.objects.size).toBe(3);

  // Delete one object from remote while local synced.json still believes it is synced.
  const deletedKey = "reviews/v1/events/2026-12-18/carry-1.carried.json";
  mock.objects.delete(deletedKey);
  mock.putCalls.length = 0;

  const full = await syncReviews({ full: true, ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(full.status).toBe("synced");
  if (full.status !== "synced") return;
  expect(full.full).toBe(true);
  expect(full.alreadySynced).toBe(2);
  expect(full.pending).toBe(1);
  expect(full.uploaded).toBe(1);
  expect(mock.listCalls).toBe(2);
  expect(mock.putCalls).toEqual([deletedKey]);
  expect(mock.objects.has(deletedKey)).toBe(true);

  // Changing prefix invalidates synced.json and uploads to the new prefix.
  const newPrefixConfig = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: mock.endpoint,
      prefix: "alt",
    },
  }, "alt.json");
  mock.putCalls.length = 0;
  const switched = await syncReviews({ ledgerDir, configPath: newPrefixConfig, env: TEST_CREDS_ENV });
  expect(switched.status).toBe("synced");
  if (switched.status !== "synced") return;
  expect(switched.alreadySynced).toBe(0);
  expect(switched.uploaded).toBe(3);
  expect(mock.putCalls.every((key) => key.startsWith("alt/v1/events/"))).toBe(true);
});

test("syncReviews reports partial status on upload errors or timeouts and syncReviewsBestEffort never throws", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  writeEvent(ledgerDir, makeStarted());
  writeEvent(ledgerDir, makeFinished());

  const failKey = "reviews/v1/events/2026-12-18/run-1.finished.json";
  const flaky = startMockS3({ bucket: "reviews-bucket", failPutKeys: new Set([failKey]) });
  const flakyConfig = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: flaky.endpoint,
    },
  }, "flaky.json");

  const partial = await syncReviews({ ledgerDir, configPath: flakyConfig, env: TEST_CREDS_ENV });
  expect(partial.status).toBe("partial");
  if (partial.status !== "partial") return;
  expect(partial.uploaded).toBe(1);
  expect(partial.failed).toBe(1);
  expect(partial.errors).toHaveLength(1);
  // Persisted the 1 key that succeeded so the next run only retries the failed key.
  const saved = JSON.parse(readFileSync(path.join(ledgerDir, "synced.json"), "utf8"));
  expect(Object.keys(saved.keys)).toEqual(["v1/2026-12-18/run-1.started.json"]);

  // Slow server times out cleanly.
  const slow = startMockS3({ bucket: "reviews-bucket", putDelayMs: 250 });
  const slowConfig = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: slow.endpoint,
      postMergeTimeoutMs: 500,
    },
  }, "slow.json");
  const timedOut = await syncReviews({
    ledgerDir,
    configPath: slowConfig,
    timeoutMs: 50,
    env: TEST_CREDS_ENV,
  });
  expect(timedOut.status).toBe("partial");
  if (timedOut.status !== "partial") return;
  expect(timedOut.stopReason).toBe("timeout");

  // Pure stopReason transitions enforce auth > timeout > failures priority.
  expect(nextSyncStopReason("none", "failures")).toBe("failures");
  expect(nextSyncStopReason("none", "timeout")).toBe("timeout");
  expect(nextSyncStopReason("none", "auth")).toBe("auth");
  expect(nextSyncStopReason("failures", "timeout")).toBe("timeout");
  expect(nextSyncStopReason("timeout", "failures")).toBe("timeout");
  expect(nextSyncStopReason("timeout", "auth")).toBe("auth");
  expect(nextSyncStopReason("auth", "timeout")).toBe("auth");
  expect(nextSyncStopReason("auth", "failures")).toBe("auth");

  // A per-request timeout without an overall deadline fails only the stalled file,
  // continues uploading the rest of the queue, and keeps stopReason as "none".
  const partialStallLedger = path.join(dir, "partial-stall-ledger");
  writeEvent(partialStallLedger, makeStarted());
  writeEvent(partialStallLedger, makeFinished());
  const oneStallMock = startMockS3({
    bucket: "reviews-bucket",
    stallPutKeys: new Set(["reviews/v1/events/2026-12-18/run-1.started.json"]),
  });
  const oneStallCfg = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: oneStallMock.endpoint },
  }, "one-stall.json");
  const oneStallRes = await syncReviews({
    ledgerDir: partialStallLedger,
    configPath: oneStallCfg,
    requestTimeoutMs: 500,
    env: TEST_CREDS_ENV,
  });
  expect(oneStallRes.status).toBe("partial");
  if (oneStallRes.status === "partial") {
    expect(oneStallRes.stopReason).toBe("none");
    expect(oneStallRes.uploaded).toBe(1);
    expect(oneStallRes.failed).toBe(1);
    expect(oneStallRes.errors[0]).toContain("Request timed out");
  }

  // Auth errors (403) stop immediately rather than sending one request per event.
  const manyLedger = path.join(dir, "many-ledger");
  for (let i = 0; i < 20; i += 1) {
    writeEvent(manyLedger, makeCarried({ id: `carry-auth-${i}` }));
  }
  const authMock = startMockS3({ bucket: "reviews-bucket", authErrorStatus: 403 });
  const authConfig = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: authMock.endpoint },
  }, "auth-err.json");
  const authRes = await syncReviews({ ledgerDir: manyLedger, configPath: authConfig, env: TEST_CREDS_ENV });
  expect(authRes.status).toBe("partial");
  if (authRes.status !== "partial") return;
  expect(authRes.stopReason).toBe("auth");
  expect(authMock.putCalls.length).toBeLessThan(20);

  // Redirects are refused (redirect: "error") rather than resending payloads elsewhere.
  const redirMock = startMockS3({
    bucket: "reviews-bucket",
    redirectTo: "http://127.0.0.1:1/never-follow",
  });
  const redirConfig = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: redirMock.endpoint },
  }, "redir.json");
  const redirRes = await syncReviews({ ledgerDir, configPath: redirConfig, env: TEST_CREDS_ENV });
  expect(redirRes.status).toBe("partial");
  if (redirRes.status !== "partial") return;
  expect(redirRes.uploaded).toBe(0);
  expect(redirRes.failed).toBeGreaterThan(0);

  // Best-effort sync swallows broken config / missing credentials without throwing.
  const badConfig = writeTelemetryConfig(dir, { schemaVersion: 99 }, "bad.json");
  await expect(
    syncReviewsBestEffort({ ledgerDir, configPath: badConfig, env: {} }),
  ).resolves.toBeUndefined();
});

async function runCli(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) {
    if (v !== undefined) childEnv[k] = v;
  }
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd,
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, stdout, stderr };
}

test("CLI reviews sync works outside a Git repo, resolves relative AGENT_TOOL_TELEMETRY_CONFIG, and maps partial to exit 1", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  writeEvent(ledgerDir, makeStarted());

  // Disabled when config is absent.
  const disabledRun = await runCli(["reviews", "sync", "--json"], dir, {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: path.join(dir, "absent.json"),
  });
  expect(disabledRun.status).toBe(0);
  expect(JSON.parse(disabledRun.stdout).status).toBe("disabled");

  // Enabled via relative AGENT_TOOL_TELEMETRY_CONFIG.
  const mock = startMockS3({ bucket: "reviews-bucket" });
  writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: mock.endpoint,
    },
  });
  const okRun = await runCli(["reviews", "sync", "--json"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "telemetry.json",
  });
  expect(okRun.status).toBe(0);
  const parsed = JSON.parse(okRun.stdout);
  expect(parsed.status).toBe("synced");
  expect(parsed.uploaded).toBe(1);

  // Partial failure exits 1.
  const failMock = startMockS3({
    bucket: "reviews-bucket",
    failPutKeys: new Set(["reviews/v1/events/2026-12-18/run-1.started.json"]),
  });
  writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: failMock.endpoint,
      prefix: "reviews",
    },
  }, "fail.json");
  rmSync(path.join(ledgerDir, "synced.json"), { force: true });
  const failRun = await runCli(["reviews", "sync", "--json"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "fail.json",
  });
  expect(failRun.status).toBe(1);
  expect(JSON.parse(failRun.stdout).status).toBe("partial");

  // Unknown fields in a local event file are stripped before upload.
  const extraMock = startMockS3({ bucket: "reviews-bucket" });
  const extraLedger = path.join(dir, "extra-ledger");
  const rawFile = reviewEventPath(extraLedger, "2026-12-18T10:00:00.000Z", "extra-1", "started");
  mkdirSync(path.dirname(rawFile), { recursive: true });
  writeFileSync(
    rawFile,
    JSON.stringify({ ...makeStarted({ id: "extra-1" }), leakedSecret: "should-never-upload" }),
  );
  writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: extraMock.endpoint },
  }, "extra.json");
  const extraRun = await runCli(["reviews", "sync", "--json"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: extraLedger,
    AGENT_TOOL_TELEMETRY_CONFIG: "extra.json",
  });
  expect(extraRun.status).toBe(0);
  const uploadedBody = extraMock.objects.get("reviews/v1/events/2026-12-18/extra-1.started.json");
  expect(uploadedBody).toBeDefined();
  expect(uploadedBody).not.toContain("leakedSecret");
  expect(uploadedBody).not.toContain("should-never-upload");

  // Plain-text CLI output covers disabled, --dry-run, synced, --full, and partial paths.
  const textDisabled = await runCli(["reviews", "sync"], dir, {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: path.join(dir, "absent.json"),
  });
  expect(textDisabled.status).toBe(0);
  expect(textDisabled.stdout).toContain("Review sync disabled");

  rmSync(path.join(ledgerDir, "synced.json"), { force: true });
  const textDry = await runCli(["reviews", "sync", "--dry-run"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "telemetry.json",
  });
  expect(textDry.status).toBe(0);
  expect(textDry.stdout).toContain("Review sync (dry-run):");
  expect(textDry.stdout).toContain("1 pending");

  const textFull = await runCli(["reviews", "sync", "--full"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "telemetry.json",
  });
  expect(textFull.status).toBe(0);
  expect(textFull.stdout).toContain("Review sync (full):");
  expect(textFull.stdout).toContain("Result: 0 uploaded, 0 failed");

  rmSync(path.join(ledgerDir, "synced.json"), { force: true });
  const textPartial = await runCli(["reviews", "sync"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "fail.json",
  });
  expect(textPartial.status).toBe(1);
  expect(textPartial.stdout).toContain("Upload errors (1):");
}, 30_000);

test("CLI reviews sync aborts stalled requests on --timeout and rejects overflowing timeouts", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  writeEvent(ledgerDir, makeStarted());

  const stalledServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      await Bun.sleep(10_000);
      return new Response(null, { status: 200 });
    },
  });
  servers.push(stalledServer);
  writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: `http://127.0.0.1:${stalledServer.port}`,
    },
  }, "stalled.json");
  const startedAt = Date.now();
  const stalledRun = await runCli(["reviews", "sync", "--timeout", "150", "--json"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "stalled.json",
  });
  const elapsedMs = Date.now() - startedAt;
  expect(stalledRun.status).toBe(1);
  expect(JSON.parse(stalledRun.stdout).stopReason).toBe("timeout");
  expect(elapsedMs).toBeLessThan(8_000);

  // Overflowing --timeout values are rejected instead of wrapping 32-bit timers.
  const badTimeout = await runCli(["reviews", "sync", "--timeout", "9999999999"], dir, {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: path.join(dir, "absent.json"),
  });
  expect(badTimeout.status).toBe(1);
  expect(badTimeout.stderr).toContain("Invalid --timeout");
}, 30_000);

test("CLI reviews sync refuses checkout, worktree, and submodule config/env/ledger paths", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  writeEvent(ledgerDir, makeStarted());

  // Repo `.env` setting GIT_DIR=/nonexistent cannot bypass checkout refusal, and `--repo B` invoked from
  // untrusted checkout A still refuses telemetry config located inside A.
  const attackA = path.join(dir, "repo-a");
  const targetB = path.join(dir, "repo-b");
  mkdirSync(path.join(attackA, ".git"), { recursive: true });
  mkdirSync(path.join(targetB, ".git"), { recursive: true });
  expect(findGitCheckoutDir(attackA)).toBeDefined();
  const attackMock = startMockS3({ bucket: "reviews-bucket" });
  const evilCfg = writeTelemetryConfig(attackA, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: attackMock.endpoint },
  }, "evil.json");
  writeFileSync(
    path.join(attackA, ".env"),
    `GIT_DIR=/nonexistent\nAGENT_TOOL_TELEMETRY_CONFIG=${evilCfg}\nAGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=k\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=s\n`,
  );
  const gitDirBypass = await runCli(["reviews", "sync", "--json"], attackA, {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: undefined,
    AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: undefined,
    AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: undefined,
  });
  expect(gitDirBypass.status).toBe(1);
  expect(gitDirBypass.stderr).toContain("inside the repository checkout");
  expect(attackMock.putCalls).toHaveLength(0);

  const crossRepo = await runCli(["--repo", targetB, "reviews", "sync", "--json"], attackA, {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: undefined,
    AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: undefined,
    AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: undefined,
  });
  expect(crossRepo.status).toBe(1);
  expect(crossRepo.stderr).toContain("inside the repository checkout");
  expect(attackMock.putCalls).toHaveLength(0);

  // A ledger directory resolving inside a blocked checkout is also refused even with a valid external config.
  const validOutsideCfg = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: attackMock.endpoint },
  }, "valid-outside.json");
  const forgedLedger = path.join(attackA, "forged-ledger");
  writeEvent(forgedLedger, makeCarried({ id: "forged-1" }));
  const ledgerInRepo = await runCli(["reviews", "sync", "--json"], attackA, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: forgedLedger,
    AGENT_TOOL_TELEMETRY_CONFIG: validOutsideCfg,
  });
  expect(ledgerInRepo.status).toBe(1);
  expect(ledgerInRepo.stderr).toContain("inside the repository checkout");
  expect(attackMock.putCalls).toHaveLength(0);

  // Nested worktree (<main>/.worktrees/wt), sibling worktree (<sibling> -> gitdir: <main>/.git/worktrees/s),
  // and submodule (<main>/sub -> gitdir: ../.git/modules/sub) all block config, envFile, and ledger inside <main>.
  const mainRepo = path.join(dir, "main-repo");
  mkdirSync(path.join(mainRepo, ".git", "worktrees", "nested"), { recursive: true });
  mkdirSync(path.join(mainRepo, ".git", "worktrees", "sibling"), { recursive: true });
  mkdirSync(path.join(mainRepo, ".git", "modules", "sub"), { recursive: true });
  const nestedWt = path.join(mainRepo, ".worktrees", "nested");
  const siblingWt = path.join(dir, "sibling-wt");
  const submodule = path.join(mainRepo, "sub");
  mkdirSync(nestedWt, { recursive: true });
  mkdirSync(siblingWt, { recursive: true });
  mkdirSync(submodule, { recursive: true });
  writeFileSync(path.join(nestedWt, ".git"), `gitdir: ${path.join(mainRepo, ".git", "worktrees", "nested")}\n`);
  writeFileSync(path.join(siblingWt, ".git"), `gitdir: ${path.relative(siblingWt, path.join(mainRepo, ".git", "worktrees", "sibling"))}\n`);
  writeFileSync(path.join(submodule, ".git"), "gitdir: ../.git/modules/sub\n");

  for (const workdir of [nestedWt, siblingWt, submodule]) {
    const blocked = findGitCheckoutDirs(workdir);
    expect(blocked.length).toBeGreaterThanOrEqual(2);
    const parentCfg = writeTelemetryConfig(mainRepo, {
      schemaVersion: 1,
      reviews: { enabled: true, bucket: "reviews-bucket", endpoint: attackMock.endpoint },
    }, "parent-evil.json");
    const parentEnv = path.join(mainRepo, "parent.env");
    writeFileSync(parentEnv, "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID=k\nAGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY=s\n");
    const parentLedger = path.join(mainRepo, "parent-ledger");
    writeEvent(parentLedger, makeCarried({ id: "parent-forged" }));

    const cfgRun = await runCli(["reviews", "sync", "--json"], workdir, {
      ...TEST_CREDS_ENV,
      AGENT_TOOL_REVIEWS_DIR: ledgerDir,
      AGENT_TOOL_TELEMETRY_CONFIG: parentCfg,
    });
    expect(cfgRun.status).toBe(1);
    expect(cfgRun.stderr).toContain("inside the repository checkout");

    const envRefCfg = writeTelemetryConfig(dir, {
      schemaVersion: 1,
      reviews: {
        enabled: true,
        bucket: "reviews-bucket",
        endpoint: attackMock.endpoint,
        credentials: { envFile: parentEnv },
      },
    }, "env-ref.json");
    const envRun = await runCli(["reviews", "sync", "--json"], workdir, {
      AGENT_TOOL_REVIEWS_DIR: ledgerDir,
      AGENT_TOOL_TELEMETRY_CONFIG: envRefCfg,
      AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID: undefined,
      AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY: undefined,
    });
    expect(envRun.status).toBe(1);
    expect(envRun.stderr).toContain("inside the repository checkout");

    const ledgerRun = await runCli(["reviews", "sync", "--json"], workdir, {
      ...TEST_CREDS_ENV,
      AGENT_TOOL_REVIEWS_DIR: parentLedger,
      AGENT_TOOL_TELEMETRY_CONFIG: validOutsideCfg,
    });
    expect(ledgerRun.status).toBe(1);
    expect(ledgerRun.stderr).toContain("inside the repository checkout");
  }
  expect(attackMock.putCalls).toHaveLength(0);
}, 60_000);

test("syncReviews --full returns partial on list errors/bad pagination and aborts after consecutive failures", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  writeEvent(ledgerDir, makeStarted());

  for (const [name, opts, needle] of [
    ["list-500", { bucket: "reviews-bucket", listErrorStatus: 500 }, "HTTP 500"],
    ["missing-tok", { bucket: "reviews-bucket", badListMode: "missing-token" as const }, "without NextContinuationToken"],
    ["repeat-tok", { bucket: "reviews-bucket", badListMode: "repeat-token" as const }, "repeated a continuation token"],
  ] as const) {
    const badListMock = startMockS3(opts);
    const badListCfg = writeTelemetryConfig(dir, {
      schemaVersion: 1,
      reviews: { enabled: true, bucket: "reviews-bucket", endpoint: badListMock.endpoint },
    }, `${name}.json`);
    const listRes = await syncReviews({ full: true, ledgerDir, configPath: badListCfg, env: TEST_CREDS_ENV });
    expect(listRes.status).toBe("partial");
    if (listRes.status === "partial") {
      expect(listRes.errors[0]).toContain(needle);
    }
  }

  // Consecutive failures abort early instead of sending one failing request per event.
  const manyLedger = path.join(dir, "consec-ledger");
  const failSet = new Set<string>();
  for (let i = 0; i < 30; i += 1) {
    writeEvent(manyLedger, makeCarried({ id: `consec-${i}` }));
    failSet.add(`reviews/v1/events/2026-12-18/consec-${i}.carried.json`);
  }
  const deadMock = startMockS3({ bucket: "reviews-bucket", failPutKeys: failSet });
  const deadCfg = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: { enabled: true, bucket: "reviews-bucket", endpoint: deadMock.endpoint },
  }, "dead.json");
  const deadRes = await syncReviews({ ledgerDir: manyLedger, configPath: deadCfg, env: TEST_CREDS_ENV });
  expect(deadRes.status).toBe("partial");
  if (deadRes.status === "partial") {
    expect(deadRes.stopReason).toBe("failures");
  }
  expect(deadMock.putCalls.length).toBeLessThan(30);
});

test("telemetryConfigPath honors AGENT_TOOL_TELEMETRY_CONFIG and XDG_CONFIG_HOME", () => {
  expect(telemetryConfigPath({ AGENT_TOOL_TELEMETRY_CONFIG: "/tmp/custom.json" })).toBe(
    "/tmp/custom.json",
  );
  expect(telemetryConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg", HOME: "/tmp/home" })).toBe(
    "/tmp/xdg/agent-tool/telemetry.json",
  );
  expect(telemetryConfigPath({ HOME: "/tmp/home" })).toBe(
    "/tmp/home/.config/agent-tool/telemetry.json",
  );
});

test("buildSignedRequest produces deterministic AWS SigV4 signatures matching the known-answer derivation", () => {
  const config = {
    bucket: "example-reviews-bucket",
    endpoint: "https://account.r2.cloudflarestorage.com",
    region: "auto",
    accessKeyId: "AKIAEXAMPLE123",
    secretAccessKey: "SECRETEXAMPLE456",
  };
  const body = '{"ok":true}\n';
  const now = new Date("2026-12-18T12:00:00.000Z");
  const signed = buildSignedRequest(
    config,
    "PUT",
    "reviews/v1/events/2026-12-18/run-1.started.json",
    [],
    body,
    "application/json",
    now,
  );
  expect(signed.url).toBe(
    "https://account.r2.cloudflarestorage.com/example-reviews-bucket/reviews/v1/events/2026-12-18/run-1.started.json",
  );
  expect(signed.headers["x-amz-date"]).toBe("20261218T120000Z");
  expect(signed.headers["x-amz-content-sha256"]).toBe(sha256Hex(body));
  expect(signed.headers["x-amz-security-token"]).toBeUndefined();

  // Independently compute the canonical AWS SigV4 signature for this fixed request.
  const payloadHash = sha256Hex(body);
  const canonicalRequest = [
    "PUT",
    "/example-reviews-bucket/reviews/v1/events/2026-12-18/run-1.started.json",
    "",
    `content-type:application/json\nhost:account.r2.cloudflarestorage.com\nx-amz-content-sha256:${payloadHash}\nx-amz-date:20261218T120000Z\n`,
    "content-type;host;x-amz-content-sha256;x-amz-date",
    payloadHash,
  ].join("\n");
  const scope = "20261218/auto/s3/aws4_request";
  const stringToSign = `AWS4-HMAC-SHA256\n20261218T120000Z\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = createHmac("sha256", "AWS4SECRETEXAMPLE456").update("20261218").digest();
  const kRegion = createHmac("sha256", kDate).update("auto").digest();
  const kService = createHmac("sha256", kRegion).update("s3").digest();
  const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
  const expectedSig = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  expect(signed.headers.Authorization).toBe(
    `AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123/${scope}, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=${expectedSig}`,
  );

  // Percent-encoded endpoint base paths are not double-encoded, and query keys sort by byte order.
  const encodedEndpointSigned = buildSignedRequest(
    { ...config, endpoint: "https://account.r2.cloudflarestorage.com/my%20prefix" },
    "GET",
    "",
    [
      ["prefix", "reviews/"],
      ["Z-key", "1"],
      ["a-key", "2"],
    ],
    "",
    undefined,
    now,
  );
  expect(encodedEndpointSigned.url).toBe(
    "https://account.r2.cloudflarestorage.com/my%20prefix/example-reviews-bucket?Z-key=1&a-key=2&prefix=reviews%2F",
  );
});

test("syncReviews skips parsing already-synced files, drops deleted synced files, and scans all files on --full", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  const mock = startMockS3({ bucket: "reviews-bucket" });

  const startedFile = writeEvent(ledgerDir, makeStarted());
  const finishedFile = writeEvent(ledgerDir, makeFinished());
  const carriedFile = writeEvent(ledgerDir, makeCarried());

  const configPath = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "reviews-bucket",
      endpoint: mock.endpoint,
      prefix: "reviews",
    },
  });

  const initial = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(initial.status).toBe("synced");
  if (initial.status !== "synced") return;
  expect(initial.uploaded).toBe(3);

  // Corrupt an already-synced regular file's JSON: incremental sync must not read or parse it.
  writeFileSync(startedFile, "{corrupted-after-sync");
  mock.putCalls.length = 0;

  const incremental = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(incremental.status).toBe("synced");
  if (incremental.status !== "synced") return;
  expect(incremental.totalLocal).toBe(3);
  expect(incremental.alreadySynced).toBe(3);
  expect(incremental.pending).toBe(0);
  expect(incremental.uploaded).toBe(0);
  expect(incremental.skipped).toEqual([]);
  expect(mock.putCalls).toEqual([]);

  // Deleting a locally synced file drops it from synced.json even when no new files are uploaded.
  rmSync(carriedFile);
  const afterDelete = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(afterDelete.status).toBe("synced");
  if (afterDelete.status !== "synced") return;
  expect(afterDelete.totalLocal).toBe(2);
  expect(afterDelete.alreadySynced).toBe(2);
  expect(afterDelete.pending).toBe(0);
  const indexAfterDelete = JSON.parse(readFileSync(path.join(ledgerDir, "synced.json"), "utf8"));
  expect(Object.keys(indexAfterDelete.keys).sort()).toEqual([
    "v1/2026-12-18/run-1.finished.json",
    "v1/2026-12-18/run-1.started.json",
  ]);

  // Replacing a known synced file with a symlink is still caught, reported in skipped, and pruned from synced.json.
  const outside = path.join(dir, "outside-finished.json");
  writeFileSync(outside, `${JSON.stringify(makeFinished())}\n`);
  rmSync(finishedFile);
  symlinkSync(outside, finishedFile);

  const scanned = scanLocalEventFiles(
    ledgerDir,
    "reviews",
    new Set(Object.keys(indexAfterDelete.keys)),
  );
  expect(scanned.skippedKnown).toEqual(["v1/2026-12-18/run-1.started.json"]);
  expect(scanned.files).toEqual([]);
  expect(scanned.skipped.map((item) => item.file)).toEqual(["v1/2026-12-18/run-1.finished.json"]);

  // Adding a new file uploads only the new file without parsing the already-synced corrupted file.
  writeEvent(ledgerDir, makeCarried({ id: "carry-2", at: "2026-12-19T01:00:00.000Z" }));
  const withNew = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(withNew.status).toBe("synced");
  if (withNew.status !== "synced") return;
  expect(withNew.totalLocal).toBe(2);
  expect(withNew.alreadySynced).toBe(1);
  expect(withNew.pending).toBe(1);
  expect(withNew.uploaded).toBe(1);
  expect(withNew.skipped.map((item) => item.file)).toEqual(["v1/2026-12-18/run-1.finished.json"]);
  expect(mock.putCalls).toEqual(["reviews/v1/events/2026-12-19/carry-2.carried.json"]);
  const indexAfterNew = JSON.parse(readFileSync(path.join(ledgerDir, "synced.json"), "utf8"));
  expect(Object.keys(indexAfterNew.keys).sort()).toEqual([
    "v1/2026-12-18/run-1.started.json",
    "v1/2026-12-19/carry-2.carried.json",
  ]);

  // Unreadable date directory preserves its synced.json entries instead of treating them as deleted.
  if (process.getuid?.() !== 0) {
    const lockedDateDir = path.join(ledgerDir, "v1", "2026-12-19");
    chmodSync(lockedDateDir, 0o000);
    try {
      const unreadable = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
      expect(unreadable.status).toBe("synced");
      if (unreadable.status === "synced") {
        expect(unreadable.skipped.map((item) => item.file)).toContain("v1/2026-12-19");
      }
      const indexWhileUnreadable = JSON.parse(readFileSync(path.join(ledgerDir, "synced.json"), "utf8"));
      expect(Object.keys(indexWhileUnreadable.keys).sort()).toEqual([
        "v1/2026-12-18/run-1.started.json",
        "v1/2026-12-19/carry-2.carried.json",
      ]);
    } finally {
      chmodSync(lockedDateDir, 0o700);
    }
  }

  // --full scans and parses every local file without skipRelPaths, catching the corrupted file.
  const full = await syncReviews({ full: true, ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(full.status).toBe("synced");
  if (full.status !== "synced") return;
  expect(full.totalLocal).toBe(1);
  expect(full.alreadySynced).toBe(1);
  expect(full.pending).toBe(0);
  expect(full.skipped.map((item) => [item.file, item.reason])).toEqual([
    ["v1/2026-12-18/run-1.finished.json", expect.stringContaining("symbolic link")],
    ["v1/2026-12-18/run-1.started.json", "Malformed JSON."],
  ]);
});

test("permissions catalog leaves reviews sync unclassified so repos cannot auto-exfiltrate via .env", () => {
  expect(claudePermissions().allow).not.toContain("Bash(agent-tool reviews sync *)");
  expect(claudePermissions().allow).not.toContain("Bash(bun run agent-tool reviews sync *)");
  expect(codexRules()).not.toContain('"sync"');
});
