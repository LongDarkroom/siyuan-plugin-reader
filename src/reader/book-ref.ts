/**
 * 引用式书源（2026-11-25 C 期）
 * ---------------------------------------------------------------
 * 目的：**只存引用，不复制文件**。
 *
 * 现状：导入 = 把整本书上传进 `petal/<插件>/books/`，于是同一本书在磁盘上
 * 有两份（用户原文件 + 书库副本），换设备还要再同步一遍。用户问题原话是
 * 「多个书籍文件导致内存膨胀」——其中一个来源就是这个「一份变两份」的模型。
 *
 * 引用式导入只记 `{ kind, uri }`：书还在原处，书架只持有指针。
 *
 * 支持的四类引用（都做过可达性验证）：
 *  - `asset`：思源资源，`assets/xxx.epub` → `GET /assets/xxx.epub`（支持 Range，实测 206）
 *  - `http` ：`http(s)://…` 直链（需服务端允许跨域或同源；不支持时回落代理）
 *  - `path` ：工作区内路径 `/data/…`。落在 `/data/public/` 的走 `/public/…`（支持 Range）；
 *             其他位置只能经内核 `getFile` 整本读（内核不允许读工作区外的绝对路径）
 *  - `local`：本机绝对路径（2026-12-01）。**桌面端**经 Node fs 读，移动端读不到；
 *             由「链接导入」从文件选择器直接取得，用户不必再手打路径
 *
 * 本模块只做纯解析/映射，不碰网络与存储，便于 Node 直接单测。
 */

/**
 * 2026-12-01：新增 `local` —— 本机绝对路径。
 *
 * 为什么加：原来只认 `assets/` 与 `/data/` 两种工作区内路径，普通用户
 * 根本不知道该填什么（`assets/` 下没有 `books/`，插件书库又在 `public/`）。
 * 现在「链接导入」直接从文件选择器拿绝对路径，桌面端经 Node fs 读
 * （移动端无 fs，UI 侧会禁用该入口）。
 */
export type BookRefKind = "asset" | "http" | "path" | "local";

/**
 * 运行时判定「这是当前版本认识的 kind 吗」。
 *
 * 🔴 存在的理由（2026-12-12 事故）：书架索引的持久化校验器
 * （library-types.ts `isValidBookMeta`）曾经**自己手抄一份 kind 白名单**，
 * 而 12-01 新增的 `local` 没同步进去 ⇒ 链接导入的书下次加载被判成坏条、
 * 被隔离并随即被 `save()` 覆盖掉（主索引与 .bak 一起没），表现就是
 * 「链接导入用了几天就找不到这本书」。
 *
 * 所以：kind 的**唯一事实源**是这个联合类型 + 这个守卫，校验器只能调它，
 * 不许再写字面量数组。
 */
export function isBookRefKind(v: unknown): v is BookRefKind {
  return v === "asset" || v === "http" || v === "path" || v === "local";
}

export interface BookRef {
  kind: BookRefKind;
  /**
   * asset: 相对 data/assets 的路径；http: 完整 URL；path: 以 /data/ 开头的工作区路径；
   * local: 本机绝对路径（`/Users/…`、`C:\…`），只有桌面端读得到
   */
  uri: string;
}

/** 引用式导入支持的扩展名（与书架 ACCEPT 保持一致） */
export const REF_EXTS = ["epub", "pdf", "mobi", "azw3", "fb2", "cbz", "txt", "md", "markdown"] as const;

function stripQuotes(s: string): string {
  return s.trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
}

/** `file:///Users/me/a.epub` / `file://localhost/Users/...` → 本机绝对路径 */
function decodeFileUrl(raw: string): string {
  let p = raw.replace(/^file:\/\//i, "");
  // file://localhost/... 的 host 段是 localhost；UNC（file:////server/share）保留前导斜杠
  p = p.replace(/^localhost(?=\/)/i, "");
  try {
    p = decodeURIComponent(p);
  } catch {
    /* 保留原样，交给上层报「读不到」 */
  }
  return p;
}

/** 把用户输入解析成引用；无法识别返回 null（UI 据此报错，不猜） */
export function parseBookRef(input: string): BookRef | null {
  const raw = stripQuotes(String(input || ""));
  if (!raw) return null;

  if (/^https?:\/\//i.test(raw)) return { kind: "http", uri: raw };

  // file:// 协议：桌面端直接当本机路径读
  if (/^file:\/\//i.test(raw)) {
    const p = decodeFileUrl(raw);
    return p ? { kind: "local", uri: p } : null;
  }

  // asset://xxx / /assets/xxx / assets/xxx
  const asset = raw
    .replace(/^asset:\/\//i, "")
    .replace(/^\/?assets\//i, "");
  if (asset !== raw) {
    const uri = asset.replace(/^\/+/, "");
    return uri ? { kind: "asset", uri } : null;
  }

  // /data/xxx 或 data/xxx
  if (/^\/?data\//i.test(raw)) {
    return { kind: "path", uri: "/" + raw.replace(/^\/+/, "") };
  }

  // 本机绝对路径：POSIX `/Users/…`、Windows `C:\…` / `C:/…`、UNC `\\server\share\…`
  if (/^\//.test(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || /^\\\\/.test(raw)) {
    return { kind: "local", uri: raw };
  }
  return null;
}

/** 引用 → 可直接 fetch 的 URL；返回 null 表示必须走本地读（fs / 内核 getFile） */
export function bookRefUrl(ref: BookRef): string | null {
  if (ref.kind === "http") return ref.uri;
  // 本机绝对路径不属于任何 URL 空间，只能经 Node fs 读
  if (ref.kind === "local") return null;
  const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  if (ref.kind === "asset") return "/assets/" + encodePath(ref.uri);
  // /data/public/... 是思源的静态目录，可直接当 URL 用（支持 Range）
  if (ref.uri.startsWith("/data/public/")) return "/" + ref.uri.slice("/data/".length).split("/").map(encodeURIComponent).join("/");
  return null;
}

/** 引用指向的文件名（含扩展名，用于类型判定与标题兜底） */
export function bookRefName(ref: BookRef): string {
  const noQuery = ref.uri.split("#")[0].split("?")[0];
  // Windows 路径用反斜杠，两种分隔符都要切（否则 C:\books\a.epub 会整串当文件名）
  const seg = noQuery.split(/[\\/]/).filter(Boolean).pop() || "";
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/** 引用指向的扩展名（小写、无点）；无法判定返回空串 */
export function bookRefExt(ref: BookRef): string {
  const name = bookRefName(ref);
  return (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
}

export function isSupportedRef(ref: BookRef): boolean {
  return (REF_EXTS as readonly string[]).includes(bookRefExt(ref));
}

/** 引用是否可 Range 直读（决定元数据能否「只读几个小文件」拿到） */
export function refSupportsRange(ref: BookRef): boolean {
  return bookRefUrl(ref) !== null;
}

/** 引用是否指向本机文件（只有桌面端 Node fs 读得到，移动端一律 null） */
export function isLocalRef(ref: BookRef): boolean {
  return ref.kind === "local";
}

/** 同一引用的稳定键：用于判重 */
export function bookRefKey(ref: BookRef): string {
  // 大小写不敏感的文件系统（macOS APFS 默认 / Windows）下同一条路径别建成两本
  return ref.kind === "local" ? `${ref.kind}:${ref.uri.toLowerCase()}` : `${ref.kind}:${ref.uri}`;
}
