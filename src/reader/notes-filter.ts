/**
 * 笔记卡片 · 纯逻辑层（2026-12-16）
 * ==================================================================
 * 把「批注记录 + 书架元信息」映射成卡片，并负责筛选 / 排序 / 分面计数。
 * 不碰 DOM、不碰 Svelte、不写盘 —— 组件只做渲染与交互，测试只测这里。
 *
 * 与 demo（`笔记卡片-界面demo-2026-12-15.html`）口径一致：
 *  · 颜色固定 5 色顺序（明黄→翠绿→青蓝→玫粉→紫罗兰），与 WHALE_COLORS 同值；
 *  · 时间桶按实时时间（今天 / 近 7 天 / 近 30 天 / 更早），不写死日期；
 *  · 分面计数 =「除自身维度外全部条件命中」的条数（接近闪卡体验）；
 *  · 有笔记 / 纯划线：note 为空或等于 selectedText 即纯划线（与 isPureHighlight 同口径）。
 */
import type { AnnotationItem, AnnotationOrigin, AnnotationStyle } from "../annotation/annotation-store.ts";
import type { BookMeta, BookStatus } from "./library/library-types.ts";
import { normalizeNoteText } from "../annotation/note-md.ts";

export type NotesColorKey = "orange" | "green" | "blue" | "pink" | "purple";
export type NotesTypeKey = "highlight" | "note";
export type NotesDim = "book" | "type" | "style" | "color" | "time" | "source" | "status";
export type NotesTimeBucket = "today" | "d7" | "d30" | "older";
export type NotesSortKey = "created" | "hasNote" | "book" | "type" | "style" | "color" | "length";
export type NotesView = "card" | "table";

export interface NotesColorDef {
  key: NotesColorKey;
  name: string;
  hex: string;
}

/** 固定色序（与批注调色板同值；顺序即侧栏与排序里的色序） */
export const NOTES_COLORS: readonly NotesColorDef[] = [
  { key: "orange", name: "明黄", hex: "#fec06b" },
  { key: "green", name: "翠绿", hex: "#61cd6f" },
  { key: "blue", name: "青蓝", hex: "#62a2ff" },
  { key: "pink", name: "玫粉", hex: "#fc798b" },
  { key: "purple", name: "紫罗兰", hex: "#a988ff" },
] as const;

/** 旧版淡彩色值 → 现色 key（历史数据兜底） */
const LEGACY_HEX: Record<string, NotesColorKey> = {
  "#fce2c8": "orange",
  "#cfe8da": "green",
  "#c8e2fd": "blue",
  "#fcd0da": "pink",
  "#e7d8fc": "purple",
};

const HEX_TO_KEY: Record<string, NotesColorKey> = Object.fromEntries(
  NOTES_COLORS.map((c) => [c.hex.toLowerCase(), c.key]),
);

export const NOTES_STYLE_KEYS: readonly AnnotationStyle[] = ["highlight", "solid", "wavy"];
export const NOTES_TIME_KEYS: readonly NotesTimeBucket[] = ["today", "d7", "d30", "older"];
export const NOTES_SOURCE_KEYS: readonly AnnotationOrigin[] = ["manual", "ai"];
export const NOTES_STATUS_KEYS: readonly BookStatus[] = ["unread", "reading", "finished"];
export const NOTES_SORT_KEYS: readonly NotesSortKey[] = [
  "created", "hasNote", "book", "type", "style", "color", "length",
];
export const NOTES_DIMS: readonly NotesDim[] = [
  "book", "type", "style", "color", "time", "source", "status",
];

/** 一张笔记卡片（组件渲染所需的最小字段集） */
export interface NoteCard {
  id: string;
  bookId: string;
  bookTitle: string;
  bookShort: string;
  /** 原文摘录（纯文本，用于卡片/表格展示与搜索） */
  selected: string;
  sentence: string;
  /** 笔记原文（规范化后的 kramdown，编辑时回填） */
  note: string;
  /** 笔记纯文本（表格摘要、搜索、排序用） */
  notePlain: string;
  hasNote: boolean;
  /** 无原文锚点的独立笔记 */
  noteOnly: boolean;
  style: AnnotationStyle;
  color: NotesColorKey;
  origin: AnnotationOrigin;
  status: BookStatus;
  createdAt: string;
}

export interface NotesFilterState {
  book: string;
  type: NotesTypeKey | "all";
  style: AnnotationStyle | "all";
  color: NotesColorKey | "all";
  time: NotesTimeBucket | "all";
  source: AnnotationOrigin | "all";
  status: BookStatus | "all";
  q: string;
  sort: NotesSortKey;
  dir: "asc" | "desc";
  view: NotesView;
}

export function defaultNotesFilter(): NotesFilterState {
  return {
    book: "all",
    type: "all",
    style: "all",
    color: "all",
    time: "all",
    source: "all",
    status: "all",
    q: "",
    sort: "created",
    dir: "desc",
    view: "card",
  };
}

/** 默认排序方向：时间 / 有无笔记 降序，其余升序 */
export function defaultDirForSort(key: NotesSortKey): "asc" | "desc" {
  return key === "created" || key === "hasNote" ? "desc" : "asc";
}

/** 批注色值（饱和原色 / 旧淡彩 / 默认）→ 5 色 key */
export function colorKeyOf(hex: string | undefined): NotesColorKey {
  const h = String(hex || "").trim().toLowerCase();
  if (HEX_TO_KEY[h]) return HEX_TO_KEY[h];
  if (LEGACY_HEX[h]) return LEGACY_HEX[h];
  return "blue";
}

export function colorHexOf(key: NotesColorKey): string {
  return NOTES_COLORS.find((c) => c.key === key)?.hex || "#62a2ff";
}

/** 剥 IAL（与 annotation-render.stripIal 同口径；复制一份避免拉入 Lute 依赖） */
function stripIal(s: string): string {
  return s ? s.replace(/\{\s*[:.#][^}]*\}/g, "") : s;
}

/** 原文摘录清洗：去标签、折叠空白（原文不做 Markdown 解析） */
export function cleanQuote(raw: string | undefined): string {
  return String(raw || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** 笔记 kramdown → 纯文本（表格摘要 / 搜索 / 排序用；展示仍走 Lute HTML） */
export function mdToPlain(raw: string | undefined): string {
  let s = normalizeNoteText(stripIal(String(raw || "")));
  if (!s) return "";
  s = s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, " ")
    .replace(/[|*_`~=]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

/** 书名短标签（去括号副标题，过长截断） */
export function shortBookTitle(title: string): string {
  const t = String(title || "").replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, " ").trim();
  return t.length > 18 ? t.slice(0, 18) + "…" : t || String(title || "");
}

/** 时间桶（实时口径；非法时间落「更早」） */
export function timeBucketOf(iso: string | undefined, now: number = Date.now()): NotesTimeBucket {
  const t = new Date(String(iso || "")).getTime();
  if (!Number.isFinite(t)) return "older";
  const days = (now - t) / 86400000;
  if (days < 1) return "today";
  if (days < 7) return "d7";
  if (days < 30) return "d30";
  return "older";
}

/** 原文摘录（selectedText 优先，缺省退 sentence） */
export function quoteOf(raw: { selectedText?: string; sentence?: string }): string {
  const sel = cleanQuote(raw.selectedText);
  if (sel) return sel;
  return cleanQuote(raw.sentence);
}

/**
 * 批注列表 + 书架映射 → 卡片列表。
 * 只收录阅读批注（带 bookId）；思源正文块批注不进这个界面。
 */
export function buildNoteCards(
  anns: readonly AnnotationItem[],
  bookOf: (bookId: string) => Pick<BookMeta, "title" | "status"> | undefined,
  now: number = Date.now(),
): NoteCard[] {
  const out: NoteCard[] = [];
  for (const a of anns) {
    if (!a || a.deletedAt || !a.bookId) continue;
    const book = bookOf(a.bookId);
    const title = (book?.title || a.bookId || "").trim();
    const rawNote = String(a.note || "").trim();
    const rawSel = String(a.selectedText || "").trim();
    const hasNote = !!rawNote && rawNote !== rawSel;
    const note = hasNote ? normalizeNoteText(stripIal(rawNote)) : "";
    const selected = quoteOf(a);
    const sentence = cleanQuote(a.sentence);
    out.push({
      id: a.id,
      bookId: a.bookId,
      bookTitle: title,
      bookShort: shortBookTitle(title),
      selected,
      sentence,
      note,
      notePlain: mdToPlain(rawNote),
      hasNote,
      noteOnly: !selected && !sentence,
      style: NOTES_STYLE_KEYS.includes(a.style as AnnotationStyle) ? (a.style as AnnotationStyle) : "highlight",
      color: colorKeyOf(a.color),
      origin: a.origin === "ai" ? "ai" : "manual",
      status: book?.status || "unread",
      createdAt: String(a.createdAt || ""),
    });
  }
  out.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)) || String(x.id).localeCompare(String(y.id)));
  void now;
  return out;
}

/** 取卡片在某一维度的取值 */
export function valueOf(card: NoteCard, dim: NotesDim, now: number = Date.now()): string {
  switch (dim) {
    case "book": return card.bookId;
    case "type": return card.hasNote ? "note" : "highlight";
    case "style": return card.style;
    case "color": return card.color;
    case "time": return timeBucketOf(card.createdAt, now);
    case "source": return card.origin;
    case "status": return card.status;
    default: return "";
  }
}

function haystack(card: NoteCard): string {
  return [card.selected, card.notePlain, card.bookTitle, card.sentence].join(" ").toLowerCase();
}

/** 命中筛选（except 用于分面计数时跳过自身维度） */
export function matchesNotesFilter(
  card: NoteCard,
  state: NotesFilterState,
  except?: NotesDim | "q",
  now: number = Date.now(),
): boolean {
  for (const d of NOTES_DIMS) {
    if (d === except) continue;
    const want = state[d];
    if (want !== "all" && valueOf(card, d, now) !== want) return false;
  }
  const q = state.q.trim().toLowerCase();
  if (q && except !== "q" && !haystack(card).includes(q)) return false;
  return true;
}

export function filterNotesCards(
  cards: readonly NoteCard[],
  state: NotesFilterState,
  now: number = Date.now(),
): NoteCard[] {
  const list = cards.filter((c) => matchesNotesFilter(c, state, undefined, now));
  return sortNotesCards(list, state.sort, state.dir);
}

/** 单个维度的分面计数（除自身维度外全部条件命中） */
export function facetCounts(
  cards: readonly NoteCard[],
  state: NotesFilterState,
  dim: NotesDim,
  now: number = Date.now(),
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of cards) {
    if (!matchesNotesFilter(c, state, dim, now)) continue;
    const k = valueOf(c, dim, now);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

export function allFacets(
  cards: readonly NoteCard[],
  state: NotesFilterState,
  now: number = Date.now(),
): Record<NotesDim, Record<string, number>> {
  const out = {} as Record<NotesDim, Record<string, number>>;
  for (const d of NOTES_DIMS) out[d] = facetCounts(cards, state, d, now);
  return out;
}

/** 排序键 → 可比较值 */
function sortVal(card: NoteCard, key: NotesSortKey): number | string {
  switch (key) {
    case "created": return new Date(card.createdAt || 0).getTime() || 0;
    case "hasNote": return card.hasNote ? 1 : 0;
    case "book": return card.bookTitle;
    case "type": return card.hasNote ? 1 : 0;
    case "style": return NOTES_STYLE_KEYS.indexOf(card.style);
    case "color": return NOTES_COLORS.findIndex((c) => c.key === card.color);
    case "length": return (card.selected || card.notePlain || "").length;
    default: return 0;
  }
}

/** 排序（不改原数组；同值按 createdAt 倒序、id 升序兜底稳定） */
export function sortNotesCards(
  cards: readonly NoteCard[],
  key: NotesSortKey,
  dir: "asc" | "desc",
): NoteCard[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...cards].sort((a, b) => {
    const x = sortVal(a, key);
    const y = sortVal(b, key);
    let c = 0;
    if (typeof x === "number" && typeof y === "number") c = x - y;
    else c = String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
    if (c !== 0) return c * sign;
    const ta = new Date(a.createdAt || 0).getTime() || 0;
    const tb = new Date(b.createdAt || 0).getTime() || 0;
    if (ta !== tb) return tb - ta;
    return String(a.id) < String(b.id) ? -1 : 1;
  });
}

/** 当前生效的筛选条件数量（用于手机端抽屉按钮徽标） */
export function activeFilterCount(state: NotesFilterState): number {
  let n = 0;
  for (const d of NOTES_DIMS) if (state[d] !== "all") n++;
  if (state.q.trim()) n++;
  return n;
}

/** 下拉排序标签（中文文案；英文由组件包一层 t()） */
export const NOTES_SORT_LABELS: Record<NotesSortKey, string> = {
  created: "时间",
  hasNote: "有无笔记",
  book: "书名",
  type: "类型",
  style: "样式",
  color: "颜色",
  length: "原文长度",
};

/** 是否有可跳转的原文锚点（独立笔记没有） */
export function canOpenSource(card: NoteCard): boolean {
  return !card.noteOnly;
}
