/**
 * 阅读器 · 云端书库 —— 书文件的远端通道（S3 前缀 books/）
 * ----------------------------------------------------------------
 * 远端布局（一个书一个目录，人眼可读）：
 *
 *   books/<bookId>/book.epub
 *   books/<bookId>/cover.jpg      （可选，几十 KB）
 *
 * `<bookId>` 用书架里已有的 id（形如 `b1809l3b`），重新导入同一本书 id 不变，
 * 所以远端不会出现两份同名书。
 *
 * 这里只做「书二进制」的搬运：进度 / 批注继续走思源同步（`storage/petal/…`，
 * 全书架才几十 KB）。两套通道各负责一件事，避免两个程序同时写同一份数据。
 */

import type { S3Account } from "./cloud-types.ts";
import { deleteCloud, downloadCloud, listCloud, putCloudBytes, statCloud } from "./cloud-shelf.ts";
import { CloudError } from "./cloud-http.ts";

export interface RemoteBookIdSet {
  /** 远端存在的 bookId */
  ids: Set<string>;
  /** 远端有但读不出来（权限 / 网络），界面要显示「状态未知」而不是「未上传」 */
  failed: boolean;
}

const EXT_RE = /\.([a-z0-9]{1,8})$/i;

/** 从本地路径或 format 推出扩展名，兜底 epub */
export function bookExt(pathOrFormat: string): string {
  const s = String(pathOrFormat || "").trim();
  const m = EXT_RE.exec(s);
  if (m) return m[1].toLowerCase();
  if (/^[a-z0-9]{1,8}$/i.test(s)) return s.toLowerCase();
  return "epub";
}

/** 远端相对路径（相对账号前缀 books/） */
export function remoteBookPath(id: string, ext: string): string {
  return `${id}/book.${bookExt(ext)}`;
}

export function remoteCoverPath(id: string): string {
  return `${id}/cover.jpg`;
}

/**
 * 远端有哪些书。
 *
 * 只列一级目录（`books/<id>/`），一次请求拿全，不需要逐本 HEAD。
 * 失败返回 `failed: true` —— 绝不能退化成空集，否则界面会把全部书标成「待上传」。
 */
export async function listRemoteBookIds(acct: S3Account): Promise<RemoteBookIdSet> {
  try {
    const entries = await listCloud(acct, "");
    const ids = new Set<string>();
    for (const e of entries) {
      if (e.isDir && e.name) ids.add(e.name.replace(/\/$/, ""));
      // 兼容「有人把书直接平铺在 books/ 下」：
      // 这类条目没有 bookId 目录，按扩展名文件处理，取文件名去扩展名当 id。
      else if (!e.isDir && /\.(epub|pdf|mobi|azw3|fb2|cbz|txt|md)$/i.test(e.name)) {
        ids.add(e.name.replace(EXT_RE, ""));
      }
    }
    return { ids, failed: false };
  } catch {
    return { ids: new Set(), failed: true };
  }
}

export type BookCloudState = "cloud" | "pending" | "onlyRemote" | "unknown";

/**
 * 四态判定（纯函数，单测逐行钉死）：
 * - cloud     远端有、本机有
 * - pending   远端没有、本机有 → 可上传
 * - onlyRemote 远端有、本机没有 → 可下载（手机端常见）
 * - unknown   远端读不出来
 */
export function bookCloudState(
  remote: RemoteBookIdSet | null,
  id: string,
  localHas: boolean
): BookCloudState {
  if (!remote || remote.failed) return "unknown";
  const onRemote = remote.ids.has(id);
  if (onRemote) return localHas ? "cloud" : "onlyRemote";
  return localHas ? "pending" : "unknown";
}

export interface TransferProgress {
  loaded: number;
  total: number;
}

/** 上传一本书（>16 MB 自动 multipart） */
export async function uploadBookFile(
  acct: S3Account,
  id: string,
  ext: string,
  bytes: Uint8Array,
  opts: { onProgress?: (p: TransferProgress) => void; shouldAbort?: () => boolean } = {}
): Promise<void> {
  await putCloudBytes(acct, remoteBookPath(id, ext), bytes, contentTypeOf(ext), {
    onProgress: (p) => opts.onProgress?.({ loaded: p.loaded, total: p.total }),
    shouldAbort: opts.shouldAbort,
  });
}

/** 顺带把封面传上去（失败不影响书本身） */
export async function uploadBookCover(
  acct: S3Account,
  id: string,
  bytes: Uint8Array
): Promise<boolean> {
  try {
    await putCloudBytes(acct, remoteCoverPath(id), bytes, "image/jpeg");
    return true;
  } catch {
    return false;
  }
}

/** 下载一本书为 File（服务端不给大小时退化为整取） */
export async function downloadBookFile(
  acct: S3Account,
  id: string,
  ext: string,
  opts: { onProgress?: (p: TransferProgress) => void; shouldAbort?: () => boolean } = {}
): Promise<File> {
  const rel = remoteBookPath(id, ext);
  let size = 0;
  try {
    size = await statCloud(acct, rel);
  } catch (e) {
    if (e instanceof CloudError && e.status === 404) {
      throw new CloudError("云端没有这本书的文件", 404, "not_found");
    }
    // 拿不到大小不致命：downloadChunked 会退化为整取
  }
  return downloadCloud(
    acct,
    { name: `book.${bookExt(ext)}`, path: rel, isDir: false, size },
    { onProgress: (loaded, total) => opts.onProgress?.({ loaded, total }), shouldAbort: opts.shouldAbort }
  );
}

/** 从云端删除一本书（幂等；只动书和封面，不碰别的） */
export async function deleteRemoteBook(acct: S3Account, id: string, ext: string): Promise<void> {
  for (const rel of [remoteBookPath(id, ext), remoteCoverPath(id)]) {
    try {
      await deleteCloud(acct, rel);
    } catch (e) {
      if (e instanceof CloudError && e.status === 404) continue;
      throw e;
    }
  }
}

function contentTypeOf(ext: string): string {
  switch (bookExt(ext)) {
    case "epub":
      return "application/epub+zip";
    case "pdf":
      return "application/pdf";
    case "mobi":
      return "application/x-mobipocket-ebook";
    case "azw3":
      return "application/vnd.amazon.ebook";
    case "txt":
      return "text/plain; charset=utf-8";
    case "md":
    case "markdown":
      return "text/markdown; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}
