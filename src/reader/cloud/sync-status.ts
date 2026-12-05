/**
 * 阅读器 · 同步状态（复用思源自己的同步）
 * ----------------------------------------------------------------
 * 定位：给「同步」面板提供**事实**，不做任何自己的上传。
 *
 * 设计取舍（2026-12-05）：用户要的是「逐本看得见、能选着传」，但把整套
 * S3/WebDAV 写通道再实现一遍既有双写冲突、又要用户另配一份密钥。而书本来
 * 就躺在 `data/public/<plugin>/books` 里，思源同步已经在传它 —— 缺的只是
 * 「哪本传上去了」这个可见性。
 *
 * 事实来源是思源自己的本地索引 `repo/file-state-v1.json`：
 * `files` 的键是 data 相对路径（`/public/…`），值是 `{id, size, updated}`，
 * 只要有条目就说明这本书已被同步引擎接管（传过或从云端拉过）。
 * 该文件位于 data 之外，但 `/api/file/getFile` 允许读工作空间内路径
 * （`../repo/…` 会被 403 拒掉，用 `/repo/…` 才行 —— 2026-12-05 实测）。
 *
 * 读不到就返回 null，界面降级为「状态未知」而不是把所有书误判成未上传。
 */

import { getFile, putFile, request } from "../../siyuan/api";

/** 思源同步的本地索引（工作空间根，非 data 内） */
const STATE_PATH = "/repo/file-state-v1.json";
/** 同步忽略规则（写在 data/.siyuan 下，按设备生效） */
const IGNORE_PATH = "/data/.siyuan/syncignore";

/** 只有-local 的书库目录：与 books/ 并列，靠 syncignore 挡在同步之外 */
export const LOCAL_BOOKS_SUBDIR = "books-local";

export interface SyncInfo {
  /** 上次同步完成时间（ms） */
  synced: number;
  /** 上次同步统计文本（HTML 片段，可能为空） */
  stat: string;
}

/** BookMeta.path（`/data/public/…`）→ 同步索引键（`/public/…`） */
export function toSyncKey(path: string): string {
  const p = (path || "").replace(/\\/g, "/");
  if (!p) return "";
  return p.startsWith("/data/") ? p.slice("/data".length) : p;
}

/**
 * 读取同步索引。失败返回 null（调用方据此区分「没上传」与「不知道」）。
 * 只取键集合，不保留 size：书体积一律用本地 BookMeta.size，避免两边不一致。
 */
export async function readSyncIndex(): Promise<Set<string> | null> {
  try {
    const raw: any = await getFile(STATE_PATH);
    if (!raw || typeof raw !== "object" || !raw.files || typeof raw.files !== "object") return null;
    return new Set<string>(Object.keys(raw.files));
  } catch {
    return null;
  }
}

/** 这本书当前在不在同步索引里（索引不可用时返回 null = 未知） */
export function isIndexed(index: Set<string> | null, bookPath: string): boolean | null {
  if (!index) return null;
  if (!bookPath) return false;
  return index.has(toSyncKey(bookPath));
}

/** 上次同步时间与统计 */
export async function readSyncInfo(): Promise<SyncInfo | null> {
  try {
    const d: any = await request("/api/sync/getSyncInfo", {});
    if (!d) return null;
    return { synced: Number(d.synced) || 0, stat: String(d.stat || "") };
  } catch {
    return null;
  }
}

/**
 * 触发一次完整同步（上传方向）。
 *
 * `performSync` 在同步进行中是**阻塞**的（首次 665 MB 那次 292 秒才返回），
 * 所以调用方必须先把 `syncing` 置真再 await，否则界面看着像没反应。
 * 返回 false 只表示内核拒绝了这次调用，不代表同步失败。
 */
export async function triggerSync(): Promise<boolean> {
  try {
    const r: any = await request("/api/sync/performSync", { upload: true }, "response");
    return r?.code === 0;
  } catch {
    return false;
  }
}

/** 同步是否被用户关掉了（关掉时 getSyncInfo 仍返回旧时间，会误显示「刚同步」） */
export async function isSyncEnabled(): Promise<boolean> {
  try {
    const d: any = await request("/api/system/getConf", {});
    const conf = d?.conf ?? d;
    return Boolean(conf?.sync?.enabled);
  } catch {
    return true;
  }
}

/** 同步忽略规则里应出现的那一行（相对 data，不带前导斜杠） */
export function localBooksIgnoreRule(pluginName: string): string {
  return `public/${pluginName}/${LOCAL_BOOKS_SUBDIR}/**`;
}

/**
 * 确保「仅本地」目录被排除在同步之外。
 *
 * 不写这一行的后果：文件只是搬进了另一个子目录，思源照样会把它们传上去，
 * 「仅本地」就成了假话。写入是幂等的（已存在则不动），失败不阻断搬书，
 * 由调用方提示「仍会参与同步」。
 */
export async function ensureIgnoreRule(pluginName: string): Promise<"added" | "present" | "failed"> {
  const rule = localBooksIgnoreRule(pluginName);
  const banner = "# ── 仅本地书籍（RE 阅读器「同步」面板里选为不上传的）──";
  try {
    const raw: any = await getFile(IGNORE_PATH);
    const text = typeof raw === "string" ? raw : "";
    if (text.split(/\r?\n/).some((line) => line.trim() === rule)) return "present";
    // 追加而不是覆盖：这份文件里还有用户自己的规则，动了就是数据事故
    const parts: string[] = [];
    if (text.trim()) parts.push(text.replace(/\s*$/, ""));
    if (!text.includes("仅本地书籍")) parts.push(banner);
    parts.push(rule);
    const next = `${parts.join("\n")}\n`;
    const ok = await putFile(IGNORE_PATH, false, new Blob([next], { type: "text/plain" }));
    return ok ? "added" : "failed";
  } catch {
    return "failed";
  }
}

/** 「3 分钟前」这类相对时间；跨天用日期，避免出现「1440 分钟前」 */
export function relativeTime(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return new Date(ms).toLocaleDateString();
}
