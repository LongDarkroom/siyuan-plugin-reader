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
 * 模型常见「把答案包一层 JSON」的键名（顺序 = 取用优先级）。
 * 2026-12-12 实测事故：设置里 `jsonMode` 默认 true，请求带了
 * `response_format:{type:"json_object"}`，模型便把整段 markdown 塞进
 * `{"text":"…"}` 里吐回来，卡片直接把花括号和 `\n` 当正文渲染 ⇒ 满屏原始 JSON。
 * 根因在请求侧（runQuickAsk 已显式关掉），这里是不依赖根因的兜底：
 * 换模型 / 换网关 / 网关自己加壳时，卡片仍然只显示正文。
 */
const ANSWER_KEYS = ["text", "content", "answer", "markdown", "md", "result", "message", "explanation"];

/** 解析半截 JSON 字符串体：合法的走 JSON.parse（\n / \" 都能还原），不合法的手工反转义 */
function unescapeJsonBody(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

/** 从任意 JSON 结构里捞出最能当正文的那段字符串 */
function pickAnswer(v: unknown, depth = 0): string {
  if (depth > 3 || v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => pickAnswer(x, depth + 1)).filter(Boolean).join("\n\n");
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    for (const k of ANSWER_KEYS) {
      const hit = pickAnswer(obj[k], depth + 1);
      if (hit) return hit;
    }
    // 认不出键名：只有唯一一段文字时才敢用（多个字段时多半是元信息）
    const vals = Object.values(obj).map((x) => pickAnswer(x, depth + 1)).filter(Boolean);
    if (vals.length === 1) return vals[0];
  }
  return "";
}

/**
 * 答案正文归一：如果模型给了 JSON 外壳，剥掉；本来就是一坨 markdown 则原样返回。
 * 流式期间 JSON 还没闭合也要能「边到边显示」——所以有一条宽松抽取分支。
 */
export function unwrapAnswer(raw: string): string {
  const src = (raw || "").trim();
  if (!src) return "";
  // ```json 围栏：先脱围栏，脱完不是 JSON 就把原文还回去（不能吃掉正常代码块内容）
  const body = /^```/.test(src) ? src.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "").trim() : src;
  if (!/^[{[]/.test(body)) return src;
  try {
    const picked = pickAnswer(JSON.parse(body));
    if (picked.trim()) return picked.trim();
  } catch {
    /* 流式半截 / 脏尾部：交给下面的宽松抽取 */
  }
  const m = /^\{\s*"?(?:text|content|answer|markdown|md|result|message|explanation)"?\s*:\s*"([\s\S]*)$/.exec(body);
  if (m) {
    // 末尾可能已经有 `"`、`"}`、`",` 等收尾碎片，一并剪掉
    const out = unescapeJsonBody(m[1].replace(/"\s*[,}]?\s*\}?\s*$/, ""));
    if (out.trim()) return out.trim();
  }
  return src;
}

/**
 * 把一段 Markdown 渲染进容器。失败（无 Lute / 内核未就绪）时退化为纯文本，
 * 保证小窗在任何环境下都有内容可读，不会白屏。
 */
export function renderAnswer(el: HTMLElement | null, md: string): void {
  if (!el) return;
  const text = normalizeNoteText(unwrapAnswer(md || ""));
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
