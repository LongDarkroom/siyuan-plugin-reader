/**
 * 模型名分类（2026-11-29）
 * ------------------------------------------------------------------
 * OpenAI 兼容端点的 /v1/models 返回的是「平台目录」：同一个列表里混着
 * 对话模型、向量模型（bge / embedding）、重排（rerank）、语音（whisper / tts）、
 * 生图（FLUX / SDXL）与视频模型。全部塞进「模型列表」会让切换器变得不可用。
 *
 * 这里只按模型 id 的命名惯例做启发式分类，不联网、不猜平台：
 *  - 命中明确的非对话关键字 → 归入对应类别；
 *  - 其余一律视为对话模型（宁可多留，也不误删用户的自定义/网关模型）。
 */

export type ModelKind = "chat" | "embedding" | "rerank" | "audio" | "image" | "video" | "moderation";

interface Rule {
  kind: Exclude<ModelKind, "chat">;
  re: RegExp;
}

/** 顺序有讲究：先判「明确不是对话」的类别，最后才落回 chat */
const RULES: Rule[] = [
  // rerank 必须排在 embedding 前面：bge-reranker 也带 bge 前缀
  { kind: "rerank", re: /rerank/i },
  {
    kind: "embedding",
    // BAAI/bge-m3 · Qwen/Qwen3-Embedding-8B · text-embedding-3-small · jina-embeddings-v3
    re: /(?:^|[/_.\- ])(?:bge|gte|m3e|e5|text2vec|embed|embedding|embeddings|jina-(?:clip|embeddings?)|nomic-embed)(?:[/_.\- ]|$)/i,
  },
  {
    kind: "audio",
    // whisper · CosyVoice2 · SenseVoice · fish-speech · gpt-4o-audio · tts / asr
    re: /(?:whisper|cosyvoice|sensevoice|paraformer|fish-?speech|gpt-sovits|(?:^|[/_.\- ])(?:tts|asr|audio|speech|voice)(?:[/_.\- ]|$))/i,
  },
  {
    kind: "image",
    // FLUX.1 · stable-diffusion-xl · SDXL · Kolors · DALL·E · gpt-image · Imagen · 超分
    re: /(?:flux|stable-?diffusion|sdxl|kolors|dall-?e|gpt-image|(?:^|[/_.\- ])imagen(?:[/_.\- ]|$)|midjourney|nano-?banana|upscale|esrgan|kandinsky|(?:^|[/_.\- ])sd[0-9](?:[._\-]|$))/i,
  },
  {
    kind: "video",
    // Sora · Kling · CogVideoX · Wan2.1-T2V · 图生视频
    re: /(?:sora|kling|cogvideo|hunyuan-video|(?:^|[/_.\- ])wan2(?:[._\-]|$)|(?:^|[/_.\- ])(?:t2v|i2v)(?:[/_.\- ]|$))/i,
  },
  {
    kind: "moderation",
    // text-moderation-latest · Llama-Guard · OCR
    re: /(?:moderation|llama-guard|guardrails?|(?:^|[/_.\- ])ocr(?:[/_.\- ]|$))/i,
  },
];

export function classifyModel(id: string): ModelKind {
  const name = String(id || "");
  if (!name) return "chat";
  for (const rule of RULES) {
    if (rule.re.test(name)) return rule.kind;
  }
  return "chat";
}

export function isChatModel(id: string): boolean {
  return classifyModel(id) === "chat";
}

/** 取平台前缀（如 Qwen / deepseek-ai）；无前缀返回空串 */
export function modelVendor(id: string): string {
  const s = String(id || "");
  const i = s.indexOf("/");
  return i > 0 ? s.slice(0, i) : "";
}

/**
 * 过滤掉非对话模型，保持原顺序。
 * keep 指定的模型永远保留（用户可能用自定义命名的模型，不能清掉当前在用的）。
 */
export function cleanupNonChatModels(models: string[], keep?: string): string[] {
  const keepName = String(keep || "").trim();
  return models.filter((m) => m === keepName || isChatModel(m));
}

/** 目录分组：对话模型在前，其余按类别顺序 */
export function partitionCatalog(list: string[]): { chat: string[]; other: string[] } {
  const chat: string[] = [];
  const other: string[] = [];
  for (const m of list) {
    if (isChatModel(m)) chat.push(m);
    else other.push(m);
  }
  return { chat, other };
}
