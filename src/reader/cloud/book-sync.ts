/**
 * 阅读器 · 云端书库 —— 上传 / 下载的编排层
 * ----------------------------------------------------------------
 * 为什么单独一层：`cloud/book-channel.ts` 只认字节，`bookshelf-store` 只认书架，
 * 把两者串起来（搬目录、写回路径、传封面）这件事既不属于存储也不属于协议，
 * 放这里两边都不用互相 import，避免循环依赖。
 *
 * 两条铁律：
 * 1. **书永远落在 `books-local/`**。只要还在 `books/`，思源同步就会把它传一份
 *    密文到 `repo/`，等于同一本书传两次。换通道的第一步就是把文件搬出 `books/`。
 * 2. 下载失败不能把书弄丢：拿不到字节就原样返回，书架照旧标「已丢失」，
 *    用户还能再点一次。
 */

import type { BookshelfStore } from "../bookshelf-store.ts";
import type { S3Account } from "./cloud-types.ts";
import { getFileBlob, putFile } from "../../siyuan/api";
import {
  bookExt,
  downloadBookFile,
  listRemoteBookIds,
  remoteCoverPath,
  remoteBookPath,
  uploadBookCover,
  uploadBookFile,
  type TransferProgress,
} from "./book-channel.ts";
import { deleteCloud } from "./cloud-shelf.ts";
import { ensureIgnoreRule } from "./sync-status.ts";

export interface TransferResult {
  ok: boolean;
  message?: string;
}

/** 从书籍路径/格式推扩展名（`b1809l3b.epub` → epub） */
export function extOf(meta: { path?: string; format?: string }): string {
  return bookExt(meta.path || meta.format || "epub");
}

function baseName(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1) || "book.epub";
}

/**
 * 把书搬进 `books-local/`（若还在 `books/`）。
 * 这一步才是「不再走思源同步」的开关；不搬的话上传只是多传一份。
 */
async function parkLocally(store: BookshelfStore, id: string): Promise<TransferResult> {
  const meta = store.get(id);
  if (!meta) return { ok: false, message: "书架里没有这本书" };
  if (!meta.path || meta.src) return { ok: false, message: "引用式书源没有本地文件" };

  // 新装 / 从旧版升级的用户，syncignore 里还没有 books-local 这一行。
  // 不补的话书搬到仅本地目录后思源照样会传一份密文 —— 插件明文 + 思源密文
  // 两条通道各传一遍，正是这次搬运要消灭的问题。写不进去就宁可不上传：
  // 让用户在面板上看到明确原因，而不是静默制造双份流量。
  const m = /\/data\/public\/([^/]+)\//.exec(`${store.localBooksDir}/`);
  const pluginName = m ? m[1] : "";
  if (pluginName) {
    const ignored = await ensureIgnoreRule(pluginName);
    if (ignored === "failed") {
      return {
        ok: false,
        message: `无法写入同步排除规则，书仍会参与思源同步。请在 data/.siyuan/syncignore 手动加一行：public/${pluginName}/books-local/**`,
      };
    }
  }

  if (meta.path.startsWith(`${store.localBooksDir}/`)) return { ok: true };
  const r = await store.setBookStorage(id, "local");
  if (!r.ok) return { ok: false, message: r.message || "移动到仅本地目录失败" };
  return { ok: true };
}

/** 上传一本：本地文件 → `books/<id>/book.<ext>`，顺带传封面 */
export async function uploadBook(
  store: BookshelfStore,
  acct: S3Account,
  id: string,
  onProgress?: (p: TransferProgress) => void
): Promise<TransferResult> {
  const parked = await parkLocally(store, id);
  if (!parked.ok) return parked;

  const meta = store.get(id)!;
  const ext = extOf(meta);
  const blob = await store.getBlob(id);
  if (!blob) return { ok: false, message: "读不到本地书籍文件" };

  const bytes = new Uint8Array(await blob.arrayBuffer());
  await uploadBookFile(acct, id, ext, bytes, { onProgress });

  // 封面只是锦上添花：失败不改变「书已上传」这个结论
  const cover = await store.getCoverBlob(id).catch(() => null);
  if (cover) {
    const cb = new Uint8Array(await cover.arrayBuffer());
    await uploadBookCover(acct, id, cb);
  }
  return { ok: true };
}

/** 下载一本：`books/<id>/book.<ext>` → `books-local/`，并把书架路径改过去 */
export async function downloadBook(
  store: BookshelfStore,
  acct: S3Account,
  id: string,
  onProgress?: (p: TransferProgress) => void
): Promise<TransferResult> {
  const meta = store.get(id);
  if (!meta) return { ok: false, message: "书架里没有这本书" };
  const ext = extOf(meta);

  const file = await downloadBookFile(acct, id, ext, { onProgress });
  const dir = store.localBooksDir;
  const name = meta.path && !meta.src ? baseName(meta.path) : `${id}.${ext}`;
  const target = `${dir}/${name}`;

  try {
    await putFile(dir, true, null);
  } catch {
    /* 目录已存在时内核会报错，忽略 */
  }
  const wrote = await putFile(target, false, file);
  if (!wrote) return { ok: false, message: "写入本地失败（检查工作空间写权限）" };

  await store.attachLocalCopy(id, target);
  return { ok: true };
}

/** 从云端移除（只删远端，本地文件保留） */
export async function removeFromCloud(acct: S3Account, id: string, ext: string): Promise<TransferResult> {
  try {
    await deleteCloud(acct, remoteBookPath(id, ext));
  } catch (e: any) {
    return { ok: false, message: e?.message || "删除失败" };
  }
  await deleteCloud(acct, remoteCoverPath(id)).catch(() => undefined);
  return { ok: true };
}

/**
 * 给 store 用的「按需下载」实现：开书时本机没有文件，就走这里补一次。
 * 返回 Blob 交给 getBlob 缓存；失败返回 null（由书架照常标「已丢失」）。
 */
export function makeCloudLoader(
  store: BookshelfStore,
  acct: () => Promise<S3Account | null>,
  onStage?: (text: string) => void
): (id: string) => Promise<Blob | null> {
  return async (id: string) => {
    const a = await acct();
    if (!a) return null;
    const meta = store.get(id);
    if (!meta) return null;
    onStage?.("从云端下载书籍");
    const r = await downloadBook(store, a, id);
    if (!r.ok) return null;
    const target = store.get(id)?.path || "";
    return target ? await getFileBlob(target) : null;
  };
}

export interface MigrateProgress {
  index: number;
  total: number;
  id: string;
  title: string;
  pct: number;
  state: "uploading" | "done" | "failed";
  message?: string;
}

/**
 * 一次性迁移：把现有全部书搬进 `books-local/` 并逐个上传。
 * 顺序执行 —— 串行才不会把上行带宽打满、也不至于让面板进度跳来跳去。
 */
export async function migrateAll(
  store: BookshelfStore,
  acct: S3Account,
  onProgress?: (p: MigrateProgress) => void,
  shouldAbort?: () => boolean
): Promise<{ uploaded: number; failed: number }> {
  const remote = await listRemoteBookIds(acct);
  const targets = store.list.filter((b) => !b.src && b.path && !remote.ids.has(b.id));
  let uploaded = 0;
  let failed = 0;

  for (let i = 0; i < targets.length; i++) {
    const b = targets[i];
    if (shouldAbort?.()) break;
    onProgress?.({
      index: i,
      total: targets.length,
      id: b.id,
      title: b.title,
      pct: 0,
      state: "uploading",
    });
    try {
      await uploadBook(store, acct, b.id, (p) => {
        onProgress?.({
          index: i,
          total: targets.length,
          id: b.id,
          title: b.title,
          pct: p.total ? Math.round((p.loaded / p.total) * 100) : 0,
          state: "uploading",
        });
      });
      uploaded++;
      onProgress?.({ index: i, total: targets.length, id: b.id, title: b.title, pct: 100, state: "done" });
    } catch (e: any) {
      failed++;
      onProgress?.({
        index: i,
        total: targets.length,
        id: b.id,
        title: b.title,
        pct: 0,
        state: "failed",
        message: e?.message || "上传失败",
      });
    }
  }
  return { uploaded, failed };
}
