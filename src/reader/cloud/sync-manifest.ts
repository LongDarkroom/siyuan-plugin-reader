/**
 * 阅读器 · 书库同步 —— 云端清单（library.json）
 * ----------------------------------------------------------------
 * 清单是云端的唯一真相：引擎永远先读它，再决定要不要 HEAD 校验某个对象。
 * 原因很实际 —— WebDAV 不保证顺序、S3 要分页、列目录还可能因为目录占位对象
 * 多出一堆噪音；而一个 JSON 文件里的集合是确定的。
 *
 * ## 三条约定
 * 1. **并集 + 墓碑**，不做真正的 CRDT。书是只增集合，两台设备各加一本，
 *    合并后就是两本，冲突面比"协作编辑"小两个数量级。
 * 2. **删书只转墓碑，不删对象**。手动"清理云端"才真删 —— 误删一本书的代价
 *    远大于多留几个孤儿目录。
 * 3. **坏 JSON 不炸整库**。解析失败返回空库并带 `ok:false`，让引擎决定
 *    "是当成首次使用，还是中止同步保护云端现有数据"（当前策略：中止，只在
 *    用户明确点"重建清单"时覆盖）。
 */
import { getCloudText, putCloudBytes } from "./cloud-shelf.ts";
import type { CloudAccount } from "./cloud-types.ts";
import type { RemoteBookEntry, RemoteLibrary } from "./sync-types.ts";

export const MANIFEST_PATH = "library.json";
export const BOOKS_DIR = "books";

export function emptyLibrary(now = Date.now()): RemoteLibrary {
  return { version: 1, updatedAt: now, books: [], tombstones: [] };
}

export interface ParsedLibrary {
  library: RemoteLibrary;
  ok: boolean;
  error?: string;
}

function isEntry(x: any): x is RemoteBookEntry {
  return (
    !!x &&
    typeof x.bookId === "string" &&
    x.bookId.length > 0 &&
    typeof x.fileName === "string" &&
    typeof x.rev === "number" &&
    typeof x.size === "number"
  );
}

/** 宽容解析：坏条目丢弃，坏 JSON 返回空库 */
export function parseLibrary(text: string): ParsedLibrary {
  if (!text || !text.trim()) return { library: emptyLibrary(), ok: true };
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (e: any) {
    return { library: emptyLibrary(), ok: false, error: `清单不是合法 JSON：${e?.message || e}` };
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.books)) {
    return { library: emptyLibrary(), ok: false, error: "清单结构不对（缺 books 数组）" };
  }
  const books = raw.books.filter(isEntry).map((b: RemoteBookEntry) => ({
    ...b,
    configRev: typeof b.configRev === "number" ? b.configRev : 0,
    hasCover: !!b.hasCover,
    updatedAt: typeof b.updatedAt === "number" ? b.updatedAt : 0,
  }));
  const tombstones = Array.isArray(raw.tombstones)
    ? raw.tombstones.filter((t: any) => t && typeof t.bookId === "string")
    : [];
  return {
    library: {
      version: 1,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
      books,
      tombstones,
    },
    ok: true,
  };
}

/** 序列化：按 bookId 排序 + 紧凑 JSON（清单会被频繁重写，少一个字节都算） */
export function serializeLibrary(lib: RemoteLibrary): Uint8Array {
  const books = [...lib.books].sort((a, b) => a.bookId.localeCompare(b.bookId));
  const tombstones = [...lib.tombstones].sort((a, b) => a.bookId.localeCompare(b.bookId));
  const out = JSON.stringify({ version: 1, updatedAt: lib.updatedAt, books, tombstones });
  return new TextEncoder().encode(out);
}

/**
 * 并集合并。同一本书两侧都在时，**取 rev 大的那侧**；
 * rev 相同取 configRev 大的；再相同取 updatedAt 晚的。
 * 这里刻意不比设备时钟 —— 只在完全平手时才用 updatedAt 做最后裁决。
 */
export function mergeLibraries(a: RemoteLibrary, b: RemoteLibrary): RemoteLibrary {
  const map = new Map<string, RemoteBookEntry>();
  for (const e of [...a.books, ...b.books]) {
    const cur = map.get(e.bookId);
    if (!cur) {
      map.set(e.bookId, e);
      continue;
    }
    const better =
      e.rev !== cur.rev
        ? e.rev > cur.rev
        : e.configRev !== cur.configRev
          ? e.configRev > cur.configRev
          : (e.updatedAt || 0) > (cur.updatedAt || 0);
    if (better) map.set(e.bookId, e);
  }

  const tomb = new Map<string, { bookId: string; at: number }>();
  for (const t of [...a.tombstones, ...b.tombstones]) {
    const cur = tomb.get(t.bookId);
    if (!cur || (t.at || 0) > (cur.at || 0)) tomb.set(t.bookId, t);
  }

  return {
    version: 1,
    updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0),
    books: [...map.values()],
    tombstones: [...tomb.values()],
  };
}

export function findBook(lib: RemoteLibrary, bookId: string): RemoteBookEntry | undefined {
  return lib.books.find((b) => b.bookId === bookId);
}

/** 写入或更新一本书（不可变，返回新库）。墓碑里的同 id 会被清掉 —— 重新上传即复活 */
export function upsertBook(lib: RemoteLibrary, entry: RemoteBookEntry): RemoteLibrary {
  const books = lib.books.filter((b) => b.bookId !== entry.bookId);
  books.push(entry);
  return {
    version: 1,
    updatedAt: Math.max(lib.updatedAt || 0, entry.updatedAt || 0),
    books,
    tombstones: lib.tombstones.filter((t) => t.bookId !== entry.bookId),
  };
}

/** 移出云端：从 books 里摘掉，写墓碑，**不删对象** */
export function tombstoneBook(lib: RemoteLibrary, bookId: string, at = Date.now()): RemoteLibrary {
  const tomb = new Map(lib.tombstones.map((t) => [t.bookId, t]));
  tomb.set(bookId, { bookId, at });
  return {
    version: 1,
    updatedAt: Math.max(lib.updatedAt || 0, at),
    books: lib.books.filter((b) => b.bookId !== bookId),
    tombstones: [...tomb.values()],
  };
}

/** 云端对象路径。刻意不带书名 —— 书名里的 `/`、emoji、Windows 保留字都是坑 */
export function bookPaths(bookId: string, fileName: string) {
  const dir = `${BOOKS_DIR}/${bookId}`;
  const ext = (fileName.split(".").pop() || "epub").toLowerCase().replace(/[^a-z0-9]/g, "") || "epub";
  return {
    dir,
    book: `${dir}/book.${ext}`,
    cover: `${dir}/cover.jpg`,
    config: `${dir}/config.json`,
  };
}

/* ============================================================
 * IO
 * ============================================================ */

export async function readManifest(
  acct: CloudAccount,
  relPath = MANIFEST_PATH
): Promise<{ library: RemoteLibrary; etag: string; exists: boolean; ok: boolean; error?: string }> {
  const r = await getCloudText(acct, relPath, 60000);
  if (!r.exists) return { library: emptyLibrary(), etag: "", exists: false, ok: true };
  const parsed = parseLibrary(r.text);
  return { ...parsed, etag: r.etag, exists: true };
}

export async function writeManifest(
  acct: CloudAccount,
  library: RemoteLibrary,
  relPath = MANIFEST_PATH
): Promise<{ etag: string }> {
  const bytes = serializeLibrary({ ...library, updatedAt: Math.max(library.updatedAt || 0, Date.now()) });
  return putCloudBytes(acct, relPath, bytes, "application/json");
}
