/**
 * 引用式书源的字节加载（2026-11-25 C 期，2026-12-01 加 `local`）
 * ---------------------------------------------------------------
 * 只做一件事：把 `{kind, uri}` 变成 Blob。失败一律返回 null
 * （上层据此标「文件丢失」并给重新导入入口，不抛错打断开书流程）。
 *
 * 为什么要单独一层：`book-ref.ts` 是纯解析（可在 Node 里直接测），
 * 这里要碰 fetch / 内核 API / 本机 fs，测试需要注入桩，所以拆开。
 */
import { getFileBlob } from "../siyuan/api";
import * as fs from "../core/shims/fs.ts";
import { bookRefUrl, isBookRefKind, type BookRefKind } from "./book-ref.ts";

/** 按扩展名给 MIME（foliate / pdf.js 靠它决定解析器，别一律 octet-stream） */
const MIME: Record<string, string> = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.ebook",
  fb2: "application/x-fictionbook+xml",
  cbz: "application/vnd.comicbook+zip",
  txt: "text/plain;charset=utf-8",
  md: "text/markdown;charset=utf-8",
  markdown: "text/markdown;charset=utf-8",
};

/**
 * 本机文件 → Blob（桌面端走 Node fs；移动端 shim 的 existsSync 恒 false ⇒ null）。
 * ⚠️ 整本读进内存是刻意的：fs 没有 Range 语义，引用式书源本来也要整本交给解析器，
 *    大书由 store 的 fileCache 预算兜底（关页签即释放）。
 */
function readLocalBlob(uri: string): Blob | null {
  try {
    if (!fs.existsSync(uri)) return null;
    const raw = fs.readFileSync(uri) as unknown;
    let bytes: Uint8Array | null = null;
    if (raw instanceof Uint8Array) bytes = raw;
    else if (typeof raw === "string") bytes = new TextEncoder().encode(raw);
    if (!bytes || !bytes.byteLength) return null;
    const ext = (uri.match(/\.([a-z0-9]+)$/i)?.[1] ?? "").toLowerCase();
    return new Blob([bytes as BlobPart], { type: MIME[ext] ?? "application/octet-stream" });
  } catch {
    return null;
  }
}

export async function loadRefBlob(uri: string, kind: BookRefKind): Promise<Blob | null> {
  // 不认识的 kind（未来版本写进来的书源，老版本保留但不猜怎么读）→ null，
  // 上层据此标「文件丢失」并给重新导入入口。绝不在这里瞎猜成 http/path。
  if (!isBookRefKind(kind)) return null;
  if (kind === "local") return readLocalBlob(uri);
  const url = bookRefUrl({ kind, uri });
  if (!url) {
    // 落在 /data 里、但不在 public 下的文件：内核 API 整本读（无 Range 可用）
    try {
      return await getFileBlob(uri);
    } catch {
      return null;
    }
  }
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) return null;
    return await res.blob();
  } catch {
    return null;
  }
}

/** 本机引用是否存在（导入前预检；移动端恒 false —— 调用方据此给「仅桌面端」提示） */
export function localRefExists(uri: string): boolean {
  try {
    return fs.existsSync(uri);
  } catch {
    return false;
  }
}
