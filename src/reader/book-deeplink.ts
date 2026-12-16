/**
 * 「回原文」深链（2026-12-12）
 * ================================================================
 * 背景：用户报「笔记里的『回原文』点不开」，审计后确认**编码与协议都没坏**，
 * 真正的问题是链接里那个 `bookId` 在书架里不存在 —— 而我们这边
 * `openBookTab()` 不校验、`jumpToReading()` 失败只 warn，用户侧一片沉默。
 *
 * 书 id 是**内容指纹**（`book-fingerprint.ts`：identifier|title|author + size + format），
 * 换文件、换版本、改书名都会算出新 id ⇒ 旧链接**结构上必然过期**。
 * 所以这里给链接加两样东西：
 *   · `title`      —— 按书名在书架里找回同名书（A2 兜底，唯一命中才敢跳）；
 *   · `anchorText` —— 页首文字指纹（复用 `page-anchor.ts`），跨版本也能落到同一段。
 *
 * 编码换 base64url（`?data=b64.<…>`）：
 *   · 旧格式 `encodeURIComponent(JSON)` 会把中文书名放大 9 倍（3 字节 → 9 字符），
 *     链接动辄 200+ 字符，在聊天 / 文档里极易被折断；
 *   · base64url 只有 `A-Za-z0-9-_`，不含 `{}"'()`，也不会被 Markdown / Lute 误处理。
 *   旧链接（percent 编码 / 裸露大括号两种形态）继续按原样解析，**不做迁移**。
 */

import { normalizeAnchorText } from "./page-anchor.ts";

/** 深链 host：必须是插件名（思源 processSiYuanUri 按它 plugins.find()） */
export const DEEP_LINK_PLUGIN = "siyuan-plugin-reader";
/** base64url 载荷前缀（老链接没有这个前缀 ⇒ 走 JSON 分支） */
export const DEEP_LINK_B64_PREFIX = "b64.";

export interface BookDeepLink {
  /** 书架里的内容指纹 id（可能已过期） */
  bookId: string;
  /** 内容坐标：EPUB 是 epubcfi；PDF 矩形标注是 `pdf-rect:<id>` */
  cfi: string;
  /** 书名（bookId 失配时按它找回同名书） */
  title: string;
  /** 页首文字指纹（≤28 字，见 page-anchor.ts） */
  anchorText: string;
}

/* ------------------------------------------------------------------ *
 * base64url（浏览器 / Node 都有 atob/btoa 与 TextEncoder，不引三方库）
 * ------------------------------------------------------------------ */

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
  const bin = atob(b64 + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/* ------------------------------------------------------------------ *
 * 生成端
 * ------------------------------------------------------------------ */

/**
 * 生成深链 URL。`bookId` 缺失时返回空串（调用点据此留空，不留死链）。
 *
 * 注意：**attachLink 开关与「bookId 在不在书架」的自检不在这里做** ——
 * 前者是用户设置、后者要读书架，都由 `ReaderView.buildBookDeepLinkUrl` 收口，
 * 本模块保持纯函数（可单测、可复用）。
 */
export function encodeBookDeepLink(link: Partial<BookDeepLink> | null | undefined): string {
  const bookId = String(link?.bookId ?? "").trim();
  if (!bookId) return "";
  const cfi = String(link?.cfi ?? "").trim();
  const payload: BookDeepLink = {
    bookId,
    cfi,
    title: String(link?.title ?? "").trim(),
    anchorText: normalizeAnchorText(link?.anchorText ?? ""),
  };
  let body = "";
  try {
    body = DEEP_LINK_B64_PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  } catch {
    return "";
  }
  return `siyuan://plugins/${DEEP_LINK_PLUGIN}?data=${body}`;
}

/* ------------------------------------------------------------------ *
 * 接收端
 * ------------------------------------------------------------------ */

/** 从 markdown / 纯文本里抠出第一个 siyuan 深链（用户可能整段粘进 URL 框） */
function cutToDeepLink(raw: string): string {
  const s = String(raw ?? "").trim();
  const at = s.indexOf("siyuan://");
  if (at > 0) return s.slice(at);
  const webAt = s.indexOf("web+siyuan://");
  if (webAt > 0) return s.slice(webAt);
  return s;
}

/**
 * 解析深链。**永不抛错**：坏链接返回 null，调用点据此提示「链接已失效」。
 *
 * 兼容三种历史形态：
 *   1. `?data=b64.<base64url>`（本版）；
 *   2. `?data=<percent 编码的 JSON>`（2026-08 ~ 12 的正式格式）；
 *   3. `?data={…}` 裸露大括号（曾被别的编辑器转义过）＋ `?bookId=&cfi=` 平铺参数。
 */
export function parseBookDeepLink(url: string): BookDeepLink | null {
  const s = cutToDeepLink(url);
  if (!s) return null;
  const hit = parseOnce(s);
  if (hit) return hit;
  // 整段 markdown 粘进来时尾巴会带 `)` / `]`（`[回原文](…)`）。只在首次解析
  // 失败时剥尾巴 —— 老格式的 cfi 里本来就有**成对**的 `()`，不能无条件裁。
  const trimmed = s.replace(/[\s)\]}>]+$/, "");
  return trimmed !== s ? parseOnce(trimmed) : null;
}

/** 单次解析（不做尾巴修补） */
function parseOnce(s: string): BookDeepLink | null {
  if (!s) return null;
  const qIdx = s.indexOf("?");
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(qIdx >= 0 ? s.slice(qIdx + 1) : "");
  } catch {
    return null;
  }
  const raw = params.get("data");
  let bookId = "";
  let cfi = "";
  let title = "";
  let anchorText = "";
  if (raw) {
    let json = raw.trim();
    try {
      if (json.startsWith(DEEP_LINK_B64_PREFIX)) {
        json = fromBase64Url(json.slice(DEEP_LINK_B64_PREFIX.length));
      }
      const parsed = JSON.parse(json);
      bookId = String(parsed?.bookId ?? "").trim();
      cfi = String(parsed?.cfi ?? "").trim();
      title = String(parsed?.title ?? "").trim();
      anchorText = normalizeAnchorText(parsed?.anchorText ?? "");
    } catch {
      // 坏载荷：可能只是 ?data= 里塞了半截 JSON —— 继续试平铺参数，不直接放弃
    }
  }
  if (!bookId) bookId = String(params.get("bookId") ?? "").trim();
  if (!cfi) cfi = String(params.get("cfi") ?? "").trim();
  if (!title) title = String(params.get("title") ?? "").trim();
  if (!bookId) return null;
  return { bookId, cfi, title, anchorText };
}

/* ------------------------------------------------------------------ *
 * 书名兜底
 * ------------------------------------------------------------------ */

/**
 * 书名比对键：去空白、去全/半角标点、去《》、小写。
 *
 * 为什么要这么狠：同一本书在不同来源里叫《兄弟》/ 兄弟 / 兄弟 (余华)，
 * 而从旧链接里翻出来的书名可能带排版残留（空格、破折号）。只做「唯一命中
 * 才跳」的严格匹配，宁可不跳，也不跳到一本不相干的书里。
 */
export function bookTitleKey(title: string): string {
  return String(title ?? "")
    .toLowerCase()
    .replace(/[\s\u00a0\u3000]+/g, "")
    .replace(/[《》〈〉「」『』"'“”‘’·、,，.。:：;；!！?？\-—_()（）[\]【】]/g, "")
    .trim();
}

/**
 * 按书名在书架里找**唯一**同名书，返回它的 id；找不到或有歧义返回空串。
 *
 * @param books 书架条目（只要有 id / title 即可，便于单测）
 */
export function matchBookByTitle(books: Array<{ id?: string; title?: string }>, title: string): string {
  const key = bookTitleKey(title);
  if (key.length < 2) return "";
  const hits = books.filter((b) => b?.id && bookTitleKey(String(b.title ?? "")) === key);
  return hits.length === 1 ? String(hits[0].id) : "";
}
