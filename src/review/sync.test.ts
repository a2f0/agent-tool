import { afterEach, expect, test } from "bun:test";
import {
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
import { syncReviews, syncReviewsBestEffort } from "./sync";
import {
  DEFAULT_ACCESS_KEY_ID_ENV,
  DEFAULT_SECRET_ACCESS_KEY_ENV,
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
  readonly failPutKeys?: ReadonlySet<string>;
}

interface MockS3 {
  readonly endpoint: string;
  readonly objects: Map<string, string>;
  putCalls: string[];
  listCalls: number;
}

function startMockS3(options: MockS3Options): MockS3 {
  const objects = new Map<string, string>();
  const putCalls: string[] = [];
  let listCalls = 0;
  const pageSize = options.pageSize ?? 1000;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const bucketPrefix = `/${options.bucket}`;
      if (url.pathname !== bucketPrefix && !url.pathname.startsWith(`${bucketPrefix}/`)) {
        return new Response("NoSuchBucket", { status: 404 });
      }
      const key = decodeURIComponent(url.pathname.slice(bucketPrefix.length).replace(/^\/+/, ""));

      if (req.method === "PUT") {
        if (options.putDelayMs) await Bun.sleep(options.putDelayMs);
        putCalls.push(key);
        if (options.failPutKeys?.has(key)) {
          return new Response("InternalError", { status: 500 });
        }
        objects.set(key, await req.text());
        return new Response(null, { status: 200, headers: { ETag: '"mock-etag"' } });
      }

      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        listCalls += 1;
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
      bucket: "tearleads-reviews-prod",
      endpoint: "https://example.r2.cloudflarestorage.com",
      accessKeyId: "nope",
    },
  }, "raw-creds.json");
  expect(() => loadTelemetryConfig(rawCreds)).toThrow(/must not store raw credentials/);

  const nestedSecret = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "tearleads-reviews-prod",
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
      bucket: "tearleads-reviews-prod",
      endpoint: "http://example.r2.cloudflarestorage.com",
    },
  }, "http.json");
  expect(() => loadTelemetryConfig(plainHttp)).toThrow(/must use https/);

  const urlQuery = writeTelemetryConfig(dir, {
    schemaVersion: 1,
    reviews: {
      enabled: true,
      bucket: "tearleads-reviews-prod",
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
      bucket: "tearleads-reviews-prod",
      endpoint: "https://example.r2.cloudflarestorage.com",
      credentials: { accessKeyIdEnv: "GITHUB_TOKEN" },
    },
  }, "disallowed-env.json");
  expect(() => loadTelemetryConfig(disallowedEnv)).toThrow(/AGENT_TOOL_REVIEWS_/);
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
      bucket: "tearleads-reviews-prod",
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
  // ignoring ambient AWS/S3 session token variables.
  const first = await syncReviews({
    ledgerDir,
    configPath,
    env: { ...TEST_CREDS_ENV, AWS_SESSION_TOKEN: "ambient-aws", S3_SESSION_TOKEN: "ambient-s3" },
  });
  expect(first.status).toBe("synced");
  if (first.status === "disabled") return;
  expect(first.uploaded).toBe(3);
  expect(first.alreadySynced).toBe(0);
  expect(first.failed).toBe(0);
  expect(mock.objects.size).toBe(3);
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
  if (second.status === "disabled") return;
  expect(second.alreadySynced).toBe(3);
  expect(second.pending).toBe(0);
  expect(second.uploaded).toBe(0);
  expect(mock.putCalls).toHaveLength(0);
  expect(mock.listCalls).toBe(0);

  // Adding one new event uploads only that event.
  writeEvent(ledgerDir, makeCarried({ id: "carry-2", at: "2026-12-19T01:00:00.000Z" }));
  const third = await syncReviews({ ledgerDir, configPath, env: TEST_CREDS_ENV });
  expect(third.status).toBe("synced");
  if (third.status === "disabled") return;
  expect(third.totalLocal).toBe(4);
  expect(third.alreadySynced).toBe(3);
  expect(third.pending).toBe(1);
  expect(third.uploaded).toBe(1);
  expect(mock.putCalls).toEqual(["reviews/v1/events/2026-12-19/carry-2.carried.json"]);
});

test("syncReviews --full reconciles paginated remote listings and re-uploads missing keys", async () => {
  const dir = makeTempDir();
  const ledgerDir = path.join(dir, "ledger");
  const mock = startMockS3({ bucket: "reviews-bucket", pageSize: 2 });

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
  if (full.status === "disabled") return;
  expect(full.full).toBe(true);
  expect(full.alreadySynced).toBe(2);
  expect(full.pending).toBe(1);
  expect(full.uploaded).toBe(1);
  expect(mock.listCalls).toBe(1);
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
  if (switched.status === "disabled") return;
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
  if (partial.status === "disabled") return;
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
  if (timedOut.status === "disabled") return;
  expect(timedOut.timedOut).toBe(true);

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
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd,
    env: { ...process.env, ...env },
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

  // Stalled server aborts the in-flight request so the CLI process exits on time rather than hanging.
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
  rmSync(path.join(ledgerDir, "synced.json"), { force: true });
  const startedAt = Date.now();
  const stalledRun = await runCli(["reviews", "sync", "--timeout", "150", "--json"], dir, {
    ...TEST_CREDS_ENV,
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: "stalled.json",
  });
  const elapsedMs = Date.now() - startedAt;
  expect(stalledRun.status).toBe(1);
  expect(JSON.parse(stalledRun.stdout).timedOut).toBe(true);
  expect(elapsedMs).toBeLessThan(3_000);

  // Overflowing --timeout values are rejected instead of wrapping 32-bit timers.
  const badTimeout = await runCli(["reviews", "sync", "--timeout", "9999999999"], dir, {
    AGENT_TOOL_REVIEWS_DIR: ledgerDir,
    AGENT_TOOL_TELEMETRY_CONFIG: path.join(dir, "absent.json"),
  });
  expect(badTimeout.status).toBe(1);
  expect(badTimeout.stderr).toContain("Invalid --timeout");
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

test("permissions catalog leaves reviews sync unclassified so repos cannot auto-exfiltrate via .env", () => {
  expect(claudePermissions().allow).not.toContain("Bash(agent-tool reviews sync *)");
  expect(claudePermissions().allow).not.toContain("Bash(bun run agent-tool reviews sync *)");
  expect(codexRules()).not.toContain('"sync"');
});
