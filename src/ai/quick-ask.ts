/**
 * 选段「即时解释」小窗 · 提问与落字（2026-12-12）
 * ------------------------------------------------------------------
 * 与右栏阅读助手的区别（刻意不共用那套 agent 管线）：
 *  - 小窗只回答**一次**，不进会话、不挂工具、不带全书上下文；
 *  - 所以这里只有一个 system + 一个 user，模型输出直接当排版内容用；
 *  - 换来的是首字快、token 少，也不会把「换上下文范围」「多轮追问」塞进 384px 的卡片。
 *
 * 三件事拆在这个纯模块里，便于单测钉住：
 *  ① buildQuickAskMessages —— 提示词结构（回答风格、长度、Markdown 约束）；
 *  ② composeNoteFromBlocks —— 挑中的段落怎么拼成一条批注（含来源行）；
 *  ③ runQuickAsk —— 薄薄一层，把 requestAIStream 的流式回调接出来。
 */
import { requestAIStream, type AiStreamResult, type AiMessage } from "./ai-client.ts";

/**
 * 请求侧设置的口径以 requestAIStream 为准。
 * 项目里有两套同名 AiSettings（ai/types.ts 是请求面、ai/ai-settings.ts 是持久化面），
 * 直接写名字很容易引错一套，这里从函数签名里取。
 */
export type QuickAskSettings = Parameters<typeof requestAIStream>[0]["settings"];

/** 小窗的系统提示词：一句话结论在前，短、别客套，输出就是卡片正文 */
export const QUICK_ASK_SYSTEM = [
  "你是思源笔记「英语阅读器」里的即时释义助手。用户在读书时选中了一小段文字，想知道它是什么意思。",
  "回答规则：",
  "1. 用中文回答，第一句直接给结论（是什么、什么意思），不要复述问题，不要说「好的」「这段文字的意思是」这类套话。",
  "2. 如果是人名、地名、器物、方言或外语词，先给通行译名/定义，再说它在这句话里的具体含义。",
  "3. 需要时补 2 到 3 条补充（词源、历史用法、在书中起什么作用），用无序列表。",
  "4. 全文控制在 180 字以内；本来就简单就只写一两句，不要凑字数。",
  "5. 只用 **加粗**、短列表、> 引用这三种 Markdown；不要标题、不要代码块、不要表格。",
].join("\n");

/** 一次小窗提问的输入快照（组件打开那一刻就固定，之后选区变了也不影响） */
export interface QuickAskInput {
  /** 选中的文字（已 trim） */
  text: string;
  /** 所在句子 / 段落（可选，来自选区的容器块） */
  context?: string;
  /** 书名（可选） */
  bookTitle?: string;
  /** 章名（可选） */
  chapterTitle?: string;
}

/** 上下文最长字符数：够定语境，又不至于让「解释一个词」变成读整段 */
export const QUICK_ASK_CONTEXT_MAX = 320;

/** 原始输入 → 提示词消息（纯函数，单测直接断言结构） */
export function buildQuickAskMessages(input: QuickAskInput): AiMessage[] {
  const word = (input.text || "").trim();
  const lines: string[] = [`选中：${word}`];
  const ctx = (input.context || "").trim();
  if (ctx) lines.push(`所在句子：${ctx.length > QUICK_ASK_CONTEXT_MAX ? ctx.slice(0, QUICK_ASK_CONTEXT_MAX) + "…" : ctx}`);
  const book = (input.bookTitle || "").trim();
  const chapter = (input.chapterTitle || "").trim();
  if (book || chapter) lines.push(`书：${[book, chapter].filter(Boolean).join(" · ")}`);
  return [
    { role: "system", content: QUICK_ASK_SYSTEM },
    { role: "user", content: lines.join("\n") },
  ];
}

/**
 * 小窗首句标题：用选中的词，去掉换行压成一行，最多 24 字。
 * 卡片头部只有一行位置，长句子截断比换行好（换行会把标题区顶高一倍）。
 */
export function quickAskTitle(text: string, max = 24): string {
  const one = (text || "").replace(/\s+/g, " ").trim();
  if (!one) return "";
  return one.length > max ? one.slice(0, max) + "…" : one;
}

/** 批注末尾的来源行：半年后回看，能分清哪句是自己写的 */
export function aiNoteSourceLine(date: Date = new Date()): string {
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `> AI 解释 · ${mm}-${dd}`;
}

/**
 * 挑中的段落 → 一条批注正文。
 * @param blocks 每段已是 kramdown（见 quick-render.ts 的 blockToMarkdown）
 * @param withSource 是否补来源行（整篇 / 挑段都补，用户可随手删）
 */
export function composeNoteFromBlocks(blocks: string[], withSource = true): string {
  const body = blocks.map((b) => (b || "").trim()).filter(Boolean).join("\n\n");
  if (!body) return "";
  return withSource ? `${body}\n\n${aiNoteSourceLine()}` : body;
}

/** 跑一次小窗提问（流式）。settings 由 ReaderView 的 getAiSettings 注入。 */
export async function runQuickAsk(opts: {
  input: QuickAskInput;
  settings: QuickAskSettings;
  signal?: AbortSignal;
  onToken?: (chunk: string) => void;
  onReasoning?: (chunk: string) => void;
}): Promise<AiStreamResult> {
  return requestAIStream({
    messages: buildQuickAskMessages(opts.input),
    settings: opts.settings,
    /**
     * 🔴 必须显式关掉：持久化设置里 `jsonMode` 默认 true（给「收藏/批注」那种
     * 结构化交互用的），透传下去会在请求里带 `response_format:{type:"json_object"}`，
     * 模型于是把整段回答塞进 `{"text":"…"}` 交回来 —— 2026-12-12 用户截图里的
     * 「满屏花括号 + \n」就是这个。小窗要的是 markdown 直出，不是 JSON。
     */
    jsonMode: false,
    signal: opts.signal,
    onToken: opts.onToken,
    onReasoning: opts.onReasoning,
  });
}
