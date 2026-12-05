/**
 * 阅读器 · 云端书库 —— S3 兼容 provider
 * ----------------------------------------------------------------
 * 2026-11-15 实测：签名头（Authorization / x-amz-date / x-amz-content-sha256）、
 * 查询串、HEAD/GET/DELETE、302 跟随全部经 `forwardProxy` 原样透传；
 * Range 分片能拿到 206 且字节可拼接 —— 所以 32 MiB 单响应上限不构成文件上限。
 *
 * ## 2026-12-04 起支持写入
 * 原先这里写着"只读，因为 payload 是字符串会把二进制改坏"。那个判断是对的，
 * 但漏了内核的 `payloadEncoding` 参数：传 `base64-std` 时内核先解码再作请求体。
 * 实测 8/16/20 MB 往返 sha256 一致，24 MB 撞 `request body is too large`
 * ⇒ 单次上限取 `MAX_UPLOAD_BYTES`(16 MB)，更大的走 multipart。
 *
 * 写入的三个 API：`putS3`（单片）、`putS3Multipart`（自动选路 + 进度 + 可取消）、
 * `deleteS3`（幂等，404 当成功）。书库同步引擎只用 `putS3Multipart` 就够。
 */

import { cloudFetch, pickHeader, CloudError, MAX_UPLOAD_BYTES } from "./cloud-http.ts";
import { buildSignedRequest, EMPTY_PAYLOAD_SHA256 } from "./sigv4.ts";
import { normalizeS3Prefix, type RemoteEntry, type S3Account } from "./cloud-types.ts";

/** 列举分页数上限：1000 条/页 × 50 = 5 万对象，再多就是配错了前缀 */
const MAX_PAGES = 50;

export function isAwsEndpoint(host: string): boolean {
  return /(^|\.)amazonaws\.com$/i.test(host.split(":")[0]);
}

/** endpoint → {scheme, host(含端口)} */
export function endpointParts(acct: S3Account): { scheme: "http" | "https"; host: string } {
  const u = new URL(acct.endpoint);
  return { scheme: u.protocol.replace(":", "") as "http" | "https", host: u.host };
}

/**
 * 寻址风格：AWS 用 virtual-hosted（bucket 进 host），自建端点（MinIO / rclone /
 * 群晖）基本只认 path-style。用户显式勾选优先，没勾就按 host 自动判。
 */
export function resolvePathStyle(acct: S3Account): boolean {
  if (typeof acct.pathStyle === "boolean") return acct.pathStyle;
  return !isAwsEndpoint(endpointParts(acct).host);
}

/** 对象/列举的 host 与路径前缀 */
export function s3Address(acct: S3Account): { scheme: "http" | "https"; host: string; basePath: string } {
  const { scheme, host } = endpointParts(acct);
  const pathStyle = resolvePathStyle(acct);
  if (pathStyle) return { scheme, host, basePath: `/${acct.bucket}` };
  return { scheme, host: `${acct.bucket}.${host}`, basePath: "/" };
}

/** 完整对象 key：账号 prefix + 面板里的相对路径 */
export function s3ObjectKey(acct: S3Account, relPath: string): string {
  const prefix = normalizeS3Prefix(acct.prefix);
  const rel = (relPath || "").replace(/^\/+/, "");
  return `${prefix}${rel}`;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, "&"); // 必须最后做，否则 &amp;lt; 会解错
}

/**
 * 解析 ListBucketResult（V2）。
 * CommonPrefixes → 目录，Contents → 文件；名字都按当前 prefix 剥。
 */
export function parseListBucketResult(xml: string, currentPrefix: string): {
  entries: RemoteEntry[];
  truncated: boolean;
  nextToken: string;
} {
  const grab = (tag: string, from: string) => from.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] || "";

  const entries: RemoteEntry[] = [];

  for (const cp of xml.match(/<CommonPrefixes>[\s\S]*?<\/CommonPrefixes>/g) || []) {
    const key = decodeXmlEntities(grab("Prefix", cp));
    const name = key.slice(currentPrefix.length).replace(/\/+$/, "");
    if (name) entries.push({ name, path: `${name}/`, isDir: true, size: 0 });
  }

  for (const c of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || []) {
    const key = decodeXmlEntities(grab("Key", c));
    const name = key.slice(currentPrefix.length);
    if (!name || name.endsWith("/")) continue; // 目录占位对象（0 字节 key/）
    entries.push({
      name,
      path: name,
      isDir: false,
      size: Number(grab("Size", c)) || 0,
      mtime: grab("LastModified", c) || undefined,
      etag: grab("ETag", c).replace(/^"|"$/g, "") || undefined,
    });
  }

  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
  return { entries, truncated, nextToken: truncated ? decodeXmlEntities(grab("NextContinuationToken", xml)) : "" };
}

/** 一次带签名的请求：返回可直接给 cloudFetch 的 url + headers */
export async function s3Signed(
  acct: S3Account,
  method: string,
  key: string,
  query?: Record<string, string>,
  payloadHash = EMPTY_PAYLOAD_SHA256,
  date?: Date
): Promise<{ url: string; headers: Record<string, string> }> {
  const { scheme, host, basePath } = s3Address(acct);
  const path = key ? `${basePath === "/" ? "" : basePath}/${key}` : basePath;
  const signed = await buildSignedRequest({
    method,
    host,
    scheme,
    path,
    query,
    payloadHash,
    accessKeyId: acct.accessKeyId,
    secretAccessKey: acct.secretAccessKey,
    region: acct.region || "us-east-1",
    service: "s3",
    date,
  });
  return { url: signed.url, headers: signed.headers };
}

/** 列一个"目录"（其实是 prefix + delimiter） */
export async function listS3Dir(acct: S3Account, relDir: string): Promise<RemoteEntry[]> {
  const basePrefix = normalizeS3Prefix(acct.prefix);
  const rel = (relDir || "").replace(/^\/+|\/+$/g, "");
  const currentPrefix = `${basePrefix}${rel ? `${rel}/` : ""}`;

  const all: RemoteEntry[] = [];
  let token = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const query: Record<string, string> = { "list-type": "2", prefix: currentPrefix, delimiter: "/" };
    if (token) query["continuation-token"] = token;
    const req = await s3Signed(acct, "GET", "", query);
    const r = await cloudFetch({ url: req.url, method: "GET", headers: req.headers, timeoutMs: 60000 });
    const parsed = parseListBucketResult(r.text, currentPrefix);
    all.push(...parsed.entries);
    if (!parsed.truncated || !parsed.nextToken) break;
    token = parsed.nextToken;
    if (page === MAX_PAGES - 1) {
      throw new CloudError(`对象数量超过 ${MAX_PAGES * 1000} 条，请把书库收到更具体的前缀下`, 0, "too_many");
    }
  }

  return all.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, "zh") : a.isDir ? -1 : 1));
}

/** 对象大小（分块下载前要的大小） */
export async function statS3(acct: S3Account, relPath: string): Promise<{ size: number; etag: string }> {
  const req = await s3Signed(acct, "HEAD", s3ObjectKey(acct, relPath));
  const r = await cloudFetch({ url: req.url, method: "HEAD", headers: req.headers, timeoutMs: 30000 });
  return {
    size: Number(pickHeader(r.headers, "content-length") || 0),
    etag: pickHeader(r.headers, "etag").replace(/^"|"$/g, ""),
  };
}

/**
 * 分片下载用的头部工厂：每片重新签名一次。
 * Range 不进签名头，所以每片只是换时间戳 —— 一本书下满 15 分钟仍会撞
 * `RequestTimeTooSkewed`，逐片重签才是稳的。
 */
export function makeS3HeaderFactory(acct: S3Account, relPath: string) {
  const key = s3ObjectKey(acct, relPath);
  return async (): Promise<{ url: string; headers: Record<string, string> }> => {
    const signed = await s3Signed(acct, "GET", key);
    return { url: signed.url, headers: signed.headers };
  };
}

/* ============================================================
 * 写入（2026-12-04 新增）
 *
 * 全部经内核 forwardProxy + `payloadEncoding: "base64-std"`。
 * 单次上限 16 MB（实测得出），更大的自动走 multipart。
 * ============================================================ */

async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  let out = "";
  const view = new Uint8Array(buf);
  for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, "0");
  return out;
}

export interface S3PutResult {
  etag: string;
  size: number;
}

/** 单片 PUT（调用方须保证 ≤ MAX_UPLOAD_BYTES）。ETag 去引号返回 */
export async function putS3(
  acct: S3Account,
  relPath: string,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
  timeoutMs = 180000
): Promise<S3PutResult> {
  const key = s3ObjectKey(acct, relPath);
  const hash = await sha256HexOf(bytes);
  const signed = await s3Signed(acct, "PUT", key, undefined, hash);
  const r = await cloudFetch({
    url: signed.url,
    method: "PUT",
    headers: signed.headers,
    payloadBytes: bytes,
    contentType,
    timeoutMs,
  });
  return { etag: pickHeader(r.headers, "etag").replace(/^"|"$/g, ""), size: bytes.length };
}

/** 删除对象。404 视为成功（幂等），否则重试逻辑由调用方负责 */
export async function deleteS3(acct: S3Account, relPath: string): Promise<void> {
  const key = s3ObjectKey(acct, relPath);
  const signed = await s3Signed(acct, "DELETE", key);
  try {
    await cloudFetch({ url: signed.url, method: "DELETE", headers: signed.headers, timeoutMs: 60000 });
  } catch (e) {
    if (e instanceof CloudError && e.status === 404) return;
    throw e;
  }
}

/** 发起分片上传，返回 uploadId */
export async function createMultipartS3(
  acct: S3Account,
  relPath: string,
  contentType = "application/octet-stream"
): Promise<string> {
  const key = s3ObjectKey(acct, relPath);
  const signed = await s3Signed(acct, "POST", key, { uploads: "" });
  const r = await cloudFetch({
    url: signed.url,
    method: "POST",
    headers: signed.headers,
    contentType,
    timeoutMs: 60000,
  });
  const uploadId = r.text.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
  if (!uploadId) {
    throw new CloudError("发起分片上传失败：响应里没有 UploadId", 0, "no_upload_id", r.text.slice(0, 600));
  }
  return uploadId;
}

/** 上传一片。返回的 ETag **保留引号** —— complete 要求原值 */
export async function uploadPartS3(
  acct: S3Account,
  relPath: string,
  uploadId: string,
  partNumber: number,
  bytes: Uint8Array
): Promise<string> {
  const key = s3ObjectKey(acct, relPath);
  const hash = await sha256HexOf(bytes);
  const signed = await s3Signed(acct, "PUT", key, { partNumber: String(partNumber), uploadId }, hash);
  const r = await cloudFetch({
    url: signed.url,
    method: "PUT",
    headers: signed.headers,
    payloadBytes: bytes,
    timeoutMs: 300000,
  });
  const etag = pickHeader(r.headers, "etag");
  if (!etag) throw new CloudError(`分片 ${partNumber} 没有返回 ETag`, 0, "no_etag");
  return etag;
}

/** 合并分片。注意 S3 的怪癖：可能 200 但 body 是 <Error> */
export async function completeMultipartS3(
  acct: S3Account,
  relPath: string,
  uploadId: string,
  parts: { partNumber: number; etag: string }[]
): Promise<void> {
  const key = s3ObjectKey(acct, relPath);
  const xml =
    "<CompleteMultipartUpload>" +
    parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("") +
    "</CompleteMultipartUpload>";
  const hash = await sha256HexOf(new TextEncoder().encode(xml));
  const signed = await s3Signed(acct, "POST", key, { uploadId }, hash);
  const r = await cloudFetch({
    url: signed.url,
    method: "POST",
    headers: signed.headers,
    payload: xml,
    contentType: "application/xml",
    timeoutMs: 180000,
  });
  if (/<Error[\s>]/i.test(r.text)) {
    throw new CloudError("合并分片失败", 0, "complete_error", r.text.slice(0, 800));
  }
}

/** 放弃分片上传（失败/取消时清理，避免桶里留垃圾分片） */
export async function abortMultipartS3(acct: S3Account, relPath: string, uploadId: string): Promise<void> {
  const key = s3ObjectKey(acct, relPath);
  const signed = await s3Signed(acct, "DELETE", key, { uploadId });
  await cloudFetch({ url: signed.url, method: "DELETE", headers: signed.headers, timeoutMs: 60000 });
}

export interface UploadProgress {
  loaded: number;
  total: number;
  part: number;
  parts: number;
}

export interface UploadOptions {
  contentType?: string;
  partSize?: number;
  onProgress?: (p: UploadProgress) => void;
  shouldAbort?: () => boolean;
}

/**
 * 高层上传：≤16 MB 单片，更大自动 multipart。
 * 取消/失败都会 abort 掉未完成的分片上传，不在桶里留垃圾。
 */
export async function putS3Multipart(
  acct: S3Account,
  relPath: string,
  bytes: Uint8Array,
  opts: UploadOptions = {}
): Promise<S3PutResult> {
  const total = bytes.length;
  const contentType = opts.contentType || "application/octet-stream";

  if (total <= MAX_UPLOAD_BYTES) {
    const r = await putS3(acct, relPath, bytes, contentType);
    opts.onProgress?.({ loaded: total, total, part: 1, parts: 1 });
    return r;
  }

  const partSize = Math.min(opts.partSize ?? MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES);
  const parts = Math.ceil(total / partSize);
  const uploadId = await createMultipartS3(acct, relPath, contentType);
  const done: { partNumber: number; etag: string }[] = [];

  try {
    for (let i = 0; i < parts; i++) {
      if (opts.shouldAbort?.()) throw new CloudError("上传已取消", 0, "aborted");
      const from = i * partSize;
      const chunk = bytes.subarray(from, Math.min(from + partSize, total));
      const etag = await uploadPartS3(acct, relPath, uploadId, i + 1, chunk);
      done.push({ partNumber: i + 1, etag });
      opts.onProgress?.({ loaded: Math.min(from + partSize, total), total, part: i + 1, parts });
    }
    await completeMultipartS3(acct, relPath, uploadId, done);
    return { etag: "", size: total };
  } catch (e) {
    await abortMultipartS3(acct, relPath, uploadId).catch(() => {});
    throw e;
  }
}
