import { afterEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyTarball } from "./commands";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function artifact() {
  const root = mkdtempSync(path.join(tmpdir(), "release-artifact-")); roots.push(root);
  mkdirSync(path.join(root, "package")); writeFileSync(path.join(root, "package/package.json"), JSON.stringify({ name: "@owner/package", version: "1.2.3" }));
  execFileSync("tar", ["-czf", "package.tgz", "package"], { cwd: root });
  const archive = readFileSync(path.join(root, "package.tgz"));
  return { archive, metadata: { name: "@owner/package", version: "1.2.3", dist: { tarball: "https://registry.npmjs.org/@owner/package/-/package-1.2.3.tgz", integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") } } };
}
test("published tarballs require matching integrity and embedded package identity", async () => {
  const { archive, metadata } = artifact();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(archive), { preconnect() {} }));
  try {
    expect(await verifyTarball(metadata)).toEqual(metadata.dist);
    await expect(verifyTarball({ ...metadata, version: "1.2.4" })).rejects.toThrow("manifest does not match");
    await expect(verifyTarball({ ...metadata, dist: { ...metadata.dist, integrity: "sha512-AAAA" } })).rejects.toThrow("integrity does not match");
    await expect(verifyTarball({ ...metadata, dist: { ...metadata.dist, tarball: "https://other.example/package.tgz" } })).rejects.toThrow("HTTPS npm registry");
  } finally { fetch.mockRestore(); }
});

import { createReleasePoller, inspectRelease, TransientRegistryError, type ReleaseRun } from "./commands";
import { poll } from "../workflows/core";

test("release polling waits for exact workflow and npm propagation, retries transient npm errors, and fails terminal errors", async () => {
  const expected = { name: "@owner/package", version: "1.2.3", commit: "a".repeat(40) };
  const run: ReleaseRun = { databaseId: 2, headSha: expected.commit, status: "completed", conclusion: "success", url: "https://example.com/run/2" };
  let calls = 0;
  const metadata = { name: expected.name, version: expected.version, gitHead: expected.commit, dist: { tarball: "verified", integrity: "verified" } };
  const responses: (() => Response)[] = [
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 429 }),
    () => { throw new TypeError("fetch failed"); },
    () => Response.json(metadata),
  ];
  const read = async () => responses[calls++]!();
  const result = await poll(() => inspectRelease([run], expected, read, async value => value.dist), { timeoutMs: 1000, intervalMs: 1 });
  expect(result.ok).toBe(true); expect(calls).toBe(5);
  expect((await inspectRelease([{ ...run, headSha: "b".repeat(40) }], expected)).done).toBe(false);
  expect((await inspectRelease([{ ...run, status: "in_progress" }], expected)).done).toBe(false);
  for (const conclusion of ["failure", "cancelled", "skipped"]) await expect(inspectRelease([{ ...run, conclusion }], expected)).rejects.toThrow("Publishing workflow failed");
  await expect(inspectRelease([run], expected, async () => Response.json({ ...metadata, gitHead: "b".repeat(40) }))).rejects.toThrow("gitHead differs");
  for (const status of [400, 403]) {
    await expect(inspectRelease([run], expected, async () => new Response(null, { status }))).rejects.toThrow(`HTTP ${status}`);
  }
  await expect(inspectRelease([run], expected, async () => new Response("not-json", { status: 200 }))).rejects.toThrow(SyntaxError);
  for (const status of [429, 500, 502, 503, 504]) {
    const transient = await inspectRelease([run], expected, async () => new Response(null, { status }));
    expect(transient).toEqual({ done: false, value: { ok: false, reason: `npm registry returned HTTP ${status}.`, run } });
  }
  const netErr = await inspectRelease([run], expected, async () => { throw new TypeError("connection reset"); });
  expect(netErr).toEqual({ done: false, value: { ok: false, reason: "npm registry request failed: connection reset", run } });
  await expect(poll(() => inspectRelease([run], expected, async () => new Response(null, { status: 503 })), { timeoutMs: 30, intervalMs: 5 })).rejects.toThrow("npm registry returned HTTP 503.");
});

test("a listed version whose tarball is missing or transiently failing keeps polling, while permanent errors fail at once", async () => {
  const { archive, metadata } = artifact();
  const expected = { name: metadata.name, version: metadata.version, commit: "a".repeat(40) };
  const run: ReleaseRun = { databaseId: 2, headSha: expected.commit, status: "completed", conclusion: "success", url: "https://example.com/run/2" };
  const read = async () => Response.json(metadata);
  let tarballs = 0;
  let serve: (call: number) => Response = (call) => {
    if (call === 1) return new Response("Not Found", { status: 404 });
    if (call === 2) return new Response(null, { status: 503 });
    if (call === 3) return new Response(null, { status: 429 });
    if (call === 4) throw new TypeError("socket closed");
    return new Response(archive);
  };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => serve(++tarballs), { preconnect() {} }));
  try {
    expect(await poll(() => inspectRelease([run], expected, read), { timeoutMs: 1000, intervalMs: 1 })).toMatchObject({ ok: true, ...metadata.dist });
    expect(tarballs).toBe(5);

    tarballs = 0; serve = call => new Response(null, { status: call % 2 ? 404 : 410 });
    expect(await verifyTarball(metadata)).toBeNull();
    await expect(poll(() => inspectRelease([run], expected, read), { timeoutMs: 50, intervalMs: 5 })).rejects.toThrow("Timed out waiting: " + JSON.stringify({ ok: false, reason: "Tarball has not propagated to npm.", run }));
    expect(tarballs).toBeGreaterThan(2);

    tarballs = 0; serve = () => new Response(null, { status: 503 });
    await expect(verifyTarball(metadata)).rejects.toThrow(TransientRegistryError);
    await expect(poll(() => inspectRelease([run], expected, read), { timeoutMs: 50, intervalMs: 5 })).rejects.toThrow("npm registry returned HTTP 503 while downloading the published tarball.");
    expect(tarballs).toBeGreaterThan(2);

    tarballs = 0; serve = () => new Response(archive);
    const mismatched = { ...metadata, dist: { ...metadata.dist, integrity: "sha512-AAAA" } };
    await expect(poll(() => inspectRelease([run], expected, async () => Response.json(mismatched)), { timeoutMs: 1000, intervalMs: 1 })).rejects.toThrow("integrity does not match");
    expect(tarballs).toBe(1);

    tarballs = 0; serve = () => new Response(null, { status: 403 });
    await expect(poll(() => inspectRelease([run], expected, read), { timeoutMs: 1000, intervalMs: 1 })).rejects.toThrow("Could not download the published tarball (HTTP 403).");
    expect(tarballs).toBe(1);

    // A transient error whose message mentions a package named "redirect" still retries instead of failing fatally.
    let namedCalls = 0;
    const namedResult = await poll(
      () => inspectRelease([run], expected, async () => {
        if (++namedCalls === 1) throw new TypeError("fetch failed for https://registry.npmjs.org/redirect-helper/1.2.3");
        return Response.json(metadata);
      }, async value => value.dist),
      { timeoutMs: 1000, intervalMs: 1 },
    );
    expect(namedResult.ok).toBe(true);
    expect(namedCalls).toBe(2);
  } finally { fetch.mockRestore(); }

  // A real HTTP redirect from fetch(..., { redirect: "error" }) fails immediately without retrying.
  const redirectServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.redirect("https://example.invalid/redirected", 302),
  });
  try {
    let redirectCalls = 0;
    await expect(poll(
      () => inspectRelease([run], expected, () => {
        redirectCalls++;
        return fetch(`http://127.0.0.1:${redirectServer.port}/pkg/1.2.3`, { redirect: "error" });
      }),
      { timeoutMs: 1000, intervalMs: 1 },
    )).rejects.toThrow();
    expect(redirectCalls).toBe(1);
  } finally {
    redirectServer.stop(true);
  }
});

test("createReleasePoller stops polling GitHub Actions once the publish workflow succeeds", async () => {
  const expected = { name: "@owner/package", version: "1.2.3", commit: "a".repeat(40) };
  const baseRun: ReleaseRun = { databaseId: 7, headSha: expected.commit, status: "in_progress", conclusion: "", url: "https://example.com/run/7" };
  let ghCalls = 0;
  let npmCalls = 0;
  const listRuns = () => {
    ghCalls++;
    return [{ ...baseRun, status: ghCalls >= 2 ? "completed" : "in_progress", conclusion: ghCalls >= 2 ? "success" : "" }];
  };
  const metadata = { name: expected.name, version: expected.version, gitHead: expected.commit, dist: { tarball: "https://registry.npmjs.org/p.tgz", integrity: "sha512-ok" } };
  const readMetadata = async () => {
    npmCalls++;
    if (npmCalls === 1) return new Response(null, { status: 404 });
    if (npmCalls === 2) return new Response(null, { status: 503 });
    return Response.json(metadata);
  };
  let tarballCalls = 0;
  const checkArtifact = async () => {
    tarballCalls++;
    return tarballCalls === 1 ? null : metadata.dist;
  };
  const result = await poll(createReleasePoller(listRuns, expected, readMetadata, checkArtifact), { timeoutMs: 1000, intervalMs: 1 });
  expect(result).toMatchObject({ ok: true, run: { databaseId: 7, status: "completed", conclusion: "success" } });
  // Poll 1: in_progress; Poll 2: completed+success + npm 404 (cached!); Polls 3-5: npm only, zero extra gh calls.
  expect(ghCalls).toBe(2);
  expect(npmCalls).toBe(4);
  expect(tarballCalls).toBe(2);
});
