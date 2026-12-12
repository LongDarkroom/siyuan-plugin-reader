/**
 * 小窗答案的排版与取段（2026-12-12）
 * ------------------------------------------------------------------
 * 为什么非要走 Lute：小窗里的正文要和批注卡、思源正文长得一样（同一套标题/列表/引用/
 * 行内标记的块结构），否则「看着不像思源」。所以渲染直接借批注卡那条管线：
 *   kramdown → normalizeNoteText → Md2BlockDOM → patchInlineMarks
 * 反过来，挑段存批注时用 BlockDOM2Md 把**单个块**序列化回 kramdown，
 * 保证「看到的」和「存进去的」是同一份结构（存完再打开不会变样）。
 *
 * ⚠️ 这里不碰 Protyle：小窗是只读预览，用 Lute 生成块 DOM 就够；
 *    真正可编辑的地方是批注卡（AnnEditor），那边才有 Protyle。
 */
import { getLute, configureKramdownLute } from "../annotation/lute.ts";
import { normalizeNoteText, patchInlineMarks } from "../annotation/note-md.ts";
import { ensureBlockSeparators, stripIal } from "../annotation/annotation-render.ts";

/** 每个可被「挑段」的块上的标记属性（渲染时打上，取段时按它选） */
export const AIQ_BLOCK_ATTR = "data-aiq-block";

/**
 * 把一段 Markdown 渲染进容器。失败（无 Lute / 内核未就绪）时退化为纯文本，
 * 保证小窗在任何环境下都有内容可读，不会白屏。
 */
export function renderAnswer(el: HTMLElement | null, md: string): void {
  if (!el) return;
  const text = normalizeNoteText(md || "");
  if (!text) {
    el.innerHTML = "";
    return;
  }
  try {
    const lute = getLute();
    if (!lute) throw new Error("lute_unavailable");
    configureKramdownLute(lute);
    // 套一层 .protyle-wysiwyg：思源 base.css 的块样式（列表标记列 / 标题 / 表格 / 引用）
    // 都写在这个祖先下面。不套的话 Md2BlockDOM 出来的只是裸 div，列表连序号都没有。
    el.innerHTML = `<div class="protyle-wysiwyg">${lute.Md2BlockDOM(ensureBlockSeparators(text))}</div>`;
    patchInlineMarks(el);
    // 打标：小窗只对「顶层块」提供挑段手柄（列表的 li 是块内结构，不单独挑）
    const wys = el.firstElementChild;
    for (const child of Array.from(wys?.children ?? [])) {
      (child as HTMLElement).setAttribute(AIQ_BLOCK_ATTR, "");
    }
  } catch (e) {
    el.setAttribute("data-aiq-fallback", "1");
    el.textContent = text;
    console.warn("[REword] 小窗答案渲染失败，退化为纯文本", e);
  }
}

/** 容器里可挑的块（按 DOM 顺序） */
export function answerBlocks(el: HTMLElement | null): HTMLElement[] {
  if (!el) return [];
  return Array.from(el.querySelectorAll<HTMLElement>(`[${AIQ_BLOCK_ATTR}]`));
}

/** 单个块 → kramdown（挑段存批注时用） */
export function blockToMarkdown(el: HTMLElement | null): string {
  if (!el) return "";
  try {
    const lute = getLute();
    if (!lute) throw new Error("lute_unavailable");
    configureKramdownLute(lute);
    const clone = el.cloneNode(true) as HTMLElement;
    // 块属性（IAL 渲染出的 .protyle-attr）与手柄不参与序列化
    clone.querySelectorAll(".protyle-attr, .protyle-action, [data-aiq-handle]").forEach((n) => n.remove());
    const md = lute.BlockDOM2Md(clone.outerHTML) || "";
    return normalizeNoteText(stripIal(md)).trim();
  } catch (e) {
    console.warn("[REword] 挑段序列化失败，退回纯文本", e);
    return (el.textContent || "").trim();
  }
}
