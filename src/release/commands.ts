import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { decidePublish, readRegistryState } from "./npm";
import { assert, flag, json, oid, option, output, poll, repository, timeoutOptions } from "../workflows/core";

function packageName(name: unknown): asserts name is string { assert(typeof name === "string" && /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name), "Invalid npm package name."); }
export const RELEASE_TIMEOUT_SECONDS = 3600;
export interface ReleaseRun { databaseId: number; status: string; conclusion: string; headSha: string; url: string }

/** Transient npm registry HTTP 429/5xx or network error retryable during verification. */
export class TransientRegistryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransientRegistryError";
  }
}

function isTransientRegistryStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = Reflect.get(error, "code");
  const cause = error.cause;
  const causeCode = typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined;
  const causeMessage = cause instanceof Error ? cause.message : "";
  return code === "UnexpectedRedirect"
    || code === "ERR_UNEXPECTED_REDIRECT"
    || causeCode === "UnexpectedRedirect"
    || causeCode === "ERR_UNEXPECTED_REDIRECT"
    || /^unexpected redirect$/i.test(causeMessage);
}

/**
 * Downloads and checks the published tarball. Resolves null only when the
 * registry answers 404 or 410: npm can list a version minutes before its
 * tarball is served, so absence is a propagation delay. Throws
 * `TransientRegistryError` on HTTP 429/5xx or network errors so verification
 * can keep polling. Any other failure, including a tarball that downloads but
 * does not match, throws a terminal Error.
 */
export async function verifyTarball(metadata: { name: string; version: string; dist: { tarball: string; integrity: string } }): Promise<{ tarball: string; integrity: string } | null> {
  const url = new URL(metadata.dist.tarball);
  assert(url.protocol === "https:" && url.hostname === "registry.npmjs.org", "Expected an HTTPS npm registry tarball.");
  const integrity = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(metadata.dist.integrity);
  assert(integrity, "Package must have SHA-512 tarball integrity.");
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: "error" });
  } catch (error) {
    if (isRedirectError(error)) throw error;
    throw new TransientRegistryError(`npm registry tarball request failed: ${errorMessage(error)}`, { cause: error });
  }
  if (response.status === 404 || response.status === 410) { await response.body?.cancel(); return null; }
  if (isTransientRegistryStatus(response.status)) {
    await response.body?.cancel();
    throw new TransientRegistryError(`npm registry returned HTTP ${response.status} while downloading the published tarball.`);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not download the published tarball (HTTP ${response.status}).`);
  }
  const chunks: Uint8Array[] = []; let size = 0;
  const limitError = new Error("Tarball exceeds the 100 MiB verification limit.");
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 100 * 1024 * 1024) throw limitError;
      chunks.push(chunk);
    }
  } catch (error) {
    if (error === limitError) throw error;
    throw new TransientRegistryError(`Failed to download the published tarball: ${errorMessage(error)}`, { cause: error });
  }
  const archive = Buffer.concat(chunks);
  assert(createHash("sha512").update(archive).digest("base64") === integrity[1], "Published tarball integrity does not match registry metadata.");
  // Read one member to stdout: do not extract untrusted archive paths to disk.
  const manifest = JSON.parse(execFileSync("tar", ["-xzOf", "-", "package/package.json"], { input: archive, encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 30_000 }));
  assert(manifest.name === metadata.name && manifest.version === metadata.version, "Published tarball manifest does not match the requested package/version.");
  return { tarball: url.href, integrity: metadata.dist.integrity };
}

export async function inspectRelease(
  runs: ReleaseRun[],
  expected: { name: string; version: string; commit: string },
  readMetadata = () => fetch(`https://registry.npmjs.org/${encodeURIComponent(expected.name)}/${expected.version}`, { signal: AbortSignal.timeout(30_000), redirect: "error" }),
  checkArtifact = verifyTarball,
) {
  const run = runs.filter(run => run.headSha === expected.commit).sort((a, b) => b.databaseId - a.databaseId)[0];
  if (!run || run.status !== "completed") return { done: false, value: { ok: false, reason: "Publishing workflow has not completed.", run: run ?? null } };
  assert(run.conclusion === "success", `Publishing workflow failed: ${run.url} (${run.conclusion}).`);
  let response: Response;
  try {
    response = await readMetadata();
  } catch (error) {
    if (isRedirectError(error)) throw error;
    return { done: false, value: { ok: false, reason: `npm registry request failed: ${errorMessage(error)}`, run } };
  }
  if (response.status === 404) { await response.body?.cancel(); return { done: false, value: { ok: false, reason: "Version has not propagated to npm.", run } }; }
  if (isTransientRegistryStatus(response.status)) {
    await response.body?.cancel();
    return { done: false, value: { ok: false, reason: `npm registry returned HTTP ${response.status}.`, run } };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`npm registry returned HTTP ${response.status}.`);
  }
  let metadata: { name: string; version: string; gitHead?: string; dist: { tarball: string; integrity: string } };
  try {
    metadata = await response.json() as typeof metadata;
  } catch (error) {
    if (error instanceof SyntaxError) throw error;
    return { done: false, value: { ok: false, reason: `npm registry response failed: ${errorMessage(error)}`, run } };
  }
  assert(metadata.name === expected.name && metadata.version === expected.version, "Registry returned a different package version.");
  assert(!metadata.gitHead || metadata.gitHead === expected.commit, "Registry gitHead differs from the publishing merge commit.");
  let artifact: { tarball: string; integrity: string } | null;
  try {
    artifact = await checkArtifact(metadata);
  } catch (error) {
    if (error instanceof TransientRegistryError) return { done: false, value: { ok: false, reason: error.message, run } };
    throw error;
  }
  if (!artifact) return { done: false, value: { ok: false, reason: "Tarball has not propagated to npm.", run } };
  return { done: true, value: { ok: true, reason: "Workflow and published tarball verified.", run, ...artifact, gitHead: metadata.gitHead ?? null } };
}

/**
 * Poll callback for `release verify`: polls GitHub Actions until the publishing
 * workflow for `expected.commit` completes with `success`, then stops calling
 * `listRuns` and polls only npm on subsequent propagation attempts.
 */
export function createReleasePoller(
  listRuns: () => ReleaseRun[],
  expected: { name: string; version: string; commit: string },
  readMetadata?: () => Promise<Response>,
  checkArtifact?: typeof verifyTarball,
) {
  let verifiedRun: ReleaseRun | null = null;
  return async () => {
    const runs = verifiedRun ? [verifiedRun] : listRuns();
    const result = await inspectRelease(runs, expected, readMetadata, checkArtifact);
    if (!verifiedRun && result.value.run?.status === "completed" && result.value.run.conclusion === "success") {
      verifiedRun = result.value.run;
    }
    return result;
  };
}

export async function releaseCommand(args: string[]): Promise<number> {
  const action = args.shift();
  if (action === "plan") {
    const githubOutput = flag(args, "--github-output");
    const allowPrivateSource = flag(args, "--allow-private-source");
    assert(args.length === 1, "Usage: release plan <package.json> [--github-output] [--allow-private-source]");
    const manifest = JSON.parse(readFileSync(args[0]!, "utf8"));
    packageName(manifest.name);
    assert(manifest.private !== true || allowPrivateSource, "Private source manifest; use --allow-private-source only when the build creates a publishable manifest.");
    const decision = decidePublish(manifest.version, readRegistryState(manifest.name));
    if (githubOutput) { assert(process.env.GITHUB_OUTPUT, "--github-output requires GITHUB_OUTPUT."); appendFileSync(process.env.GITHUB_OUTPUT, `publish=${decision.publish}\n`); }
    output({ name: manifest.name, version: manifest.version, privateSource: manifest.private === true, ...decision }); return 0;
  }
  const workflow = option(args, "--workflow");
  // Publishing runs commonly take 35-45 minutes before npm propagation, so wait an hour unless told otherwise.
  const options = timeoutOptions(args, RELEASE_TIMEOUT_SECONDS);
  assert(action === "verify" && args.length === 3 && workflow, "Usage: release verify <package> <version> <merge-oid> --workflow <name> [--timeout seconds] [--interval seconds]");
  const [name, version, commit] = args as [string, string, string];
  packageName(name); oid(commit);
  assert(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version), "Expected a stable package version.");
  const repo = repository().nameWithOwner;
  const listRuns = () => json<ReleaseRun[]>(["run", "list", "-R", repo, "--workflow", workflow, "--commit", commit, "--limit", "100", "--json", "databaseId,status,conclusion,headSha,url"]);
  const result = await poll(createReleasePoller(listRuns, { name, version, commit }), options);
  output({ repo, name, version, commit, ...result }); return 0;
}
