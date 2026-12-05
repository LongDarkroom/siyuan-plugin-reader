/**
 * 阅读器 · 云端书库 —— 复用思源自己的 S3 凭据
 * ----------------------------------------------------------------
 * 2026-12-05：用户要求「在七牛上能看到一个 books 文件夹」。
 *
 * 思源同步永远只往 `repo/` 写密文分块（`repo/objects/<哈希>`），不会写任何
 * 带文件名的目录。所以「看得见」只有一条路：**由插件自己把书传到一个独立前缀**。
 *
 * 但用户不该为此再配一份密钥。思源的同步配置（`conf.sync.s3`）里已经有
 * endpoint / bucket / accessKey / secretKey，`/api/system/getConf` 在插件里可读
 * （2026-12-05 实测），于是直接派生一个只用于书文件的账号：
 *
 *   同一 bucket，前缀 `books/`，路径 `books/<bookId>/book.epub`
 *
 * 与思源自己的 `repo/` 完全隔离：它不认这个前缀，我们也不碰它的对象。
 *
 * ⚠️ 这里放的是**明文** epub（思源那边是加密的）。桶必须保持私有读，
 * 换公共读就等于把书公开。
 */

import { request } from "../../siyuan/api";
import type { S3Account } from "./cloud-types.ts";

/** 云端书库在桶里的前缀（必须带结尾斜杠，normalizeS3Prefix 会再兜一次） */
export const CLOUD_BOOKS_PREFIX = "books/";

/** 缓存：`undefined` = 还没问过，`null` = 问过了但没有可用凭据 */
let cached: S3Account | null | undefined;

/** 只在测试/换桶时清缓存 */
export function resetKernelCloudCache(): void {
  cached = undefined;
}

function str(v: any): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * 把思源的 sync 配置翻成 S3Account。
 *
 * 纯函数：不碰网络，方便单测。provider=2 是 S3（0 未启用 / 1 WebDAV），
 * 也接受「provider 缺失但 s3 段齐全」的情况 —— 不同版本字段写法有差异。
 */
export function accountFromConf(conf: any): S3Account | null {
  const sync = conf?.sync ?? conf?.conf?.sync ?? {};
  const s3 = sync?.s3 ?? {};
  const endpoint = str(s3.endpoint);
  const bucket = str(s3.bucket);
  const accessKeyId = str(s3.accessKey) || str(s3.accessKeyId);
  const secretAccessKey = str(s3.secretKey) || str(s3.secretAccessKey);
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    id: "kernel-s3",
    name: "思源同步桶",
    kind: "s3",
    endpoint,
    region: str(s3.region),
    bucket,
    accessKeyId,
    secretAccessKey,
    prefix: CLOUD_BOOKS_PREFIX,
    // 七牛 / MinIO / 群晖都只认 path-style；AWS 才用 virtual-hosted。
    // 这里走自动判定（S3Account.pathStyle 为 undefined）。
    pathStyle: undefined as unknown as boolean,
  };
}

/** 读一次内核配置并缓存结果 */
export async function kernelCloud(): Promise<S3Account | null> {
  if (cached !== undefined) return cached;
  try {
    const d: any = await request("/api/system/getConf", {});
    cached = accountFromConf(d?.conf ?? d);
  } catch {
    cached = null;
  }
  return cached;
}
