import { createHash, createHmac } from "node:crypto";

export interface S3RequestConfig {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface S3ListPage {
  readonly keys: readonly string[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken?: string;
}

export class S3HttpError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePathSegments(rawPath: string): string {
  return rawPath
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function compareBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildCanonicalQuery(params: ReadonlyArray<readonly [string, string]>): string {
  return [...params]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => compareBytes(a[0], b[0]) || compareBytes(a[1], b[1]))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

/** Build an AWS SigV4-signed URL and headers for an S3-compatible request. */
export function buildSignedRequest(
  config: S3RequestConfig,
  method: "GET" | "PUT",
  objectKey: string,
  queryParams: ReadonlyArray<readonly [string, string]>,
  body: string,
  contentType?: string,
  now: Date = new Date(),
  extraHeaders: ReadonlyArray<readonly [string, string]> = [],
): { readonly url: string; readonly headers: Record<string, string> } {
  const base = new URL(config.endpoint);
  const decodedBasePath = decodeURIComponent(base.pathname).replace(/\/+$/, "");
  const suffix = objectKey ? `/${config.bucket}/${objectKey}` : `/${config.bucket}`;
  const canonicalUri = encodePathSegments(`${decodedBasePath}${suffix}`);
  const canonicalQuery = buildCanonicalQuery(queryParams);
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = sha256Hex(body);

  const signedEntries: Array<[string, string]> = [
    ...(contentType ? ([["content-type", contentType]] as Array<[string, string]>) : []),
    ...extraHeaders.map(([k, v]) => [k.toLowerCase(), v.trim()] as [string, string]),
    ["host", base.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amzDate],
  ];
  signedEntries.sort((a, b) => compareBytes(a[0], b[0]));

  const canonicalHeaders = signedEntries.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = signedEntries.map(([k]) => k).join(";");
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const headers: Record<string, string> = {
    ...(contentType ? { "Content-Type": contentType } : {}),
    ...Object.fromEntries(extraHeaders),
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  const url = `${base.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  return { url, headers };
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseListBucketXml(xml: string): S3ListPage {
  const keys: string[] = [];
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  for (let match = contentsRe.exec(xml); match; match = contentsRe.exec(xml)) {
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(match[1]!);
    if (keyMatch) keys.push(decodeXmlEntities(keyMatch[1]!));
  }
  const truncatedMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const isTruncated = truncatedMatch?.[1]?.toLowerCase() === "true";
  const tokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  const nextContinuationToken =
    isTruncated && tokenMatch ? decodeXmlEntities(tokenMatch[1]!) : undefined;
  return { keys, isTruncated, nextContinuationToken };
}

/**
 * Upload one immutable JSON object to an S3-compatible bucket using explicit
 * SigV4 signing, `If-None-Match: *` write-once semantics, and cancellable `fetch`.
 * Returns `"exists"` on HTTP 412 (object already written remotely).
 */
export async function s3PutObject(
  config: S3RequestConfig,
  key: string,
  body: string,
  signal?: AbortSignal,
): Promise<"uploaded" | "exists"> {
  const { url, headers } = buildSignedRequest(
    config,
    "PUT",
    key,
    [],
    body,
    "application/json",
    undefined,
    [["If-None-Match", "*"]],
  );
  const response = await fetch(url, {
    method: "PUT",
    headers,
    body,
    redirect: "error",
    tls: { rejectUnauthorized: true },
    signal,
  } as RequestInit);
  if (response.status === 412) {
    await response.body?.cancel().catch(() => {});
    return "exists";
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 160);
    throw new S3HttpError(response.status, detail);
  }
  return "uploaded";
}

/** List object keys via S3 ListObjectsV2 using explicit SigV4 signing and cancellable `fetch`. */
export async function s3ListObjectsV2(
  config: S3RequestConfig,
  prefix: string,
  continuationToken: string | undefined,
  signal?: AbortSignal,
): Promise<S3ListPage> {
  const params: Array<[string, string]> = [
    ["list-type", "2"],
    ["prefix", prefix],
    ...(continuationToken ? ([["continuation-token", continuationToken]] as Array<[string, string]>) : []),
  ];
  const { url, headers } = buildSignedRequest(config, "GET", "", params, "");
  const response = await fetch(url, {
    method: "GET",
    headers,
    redirect: "error",
    tls: { rejectUnauthorized: true },
    signal,
  } as RequestInit);
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 160);
    throw new S3HttpError(response.status, detail);
  }
  return parseListBucketXml(await response.text());
}
