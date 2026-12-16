/**
 * 页面锚（2026-12-12）
 * ================================================================
 * 背景：用户报「拖动改窗口大小后页码变了、位置不准」「退出重进（保留 tab）后
 * 位置偏」，要「准确定位到页」。
 *
 * 根因不是存储丢了，而是**位置单位选错了**：
 *   EPUB 的「页」是**视口产物** —— 列宽（窗口宽 / 栏数）、字号、行高、边距
 *   任一变化都会重新分页，同一段文字落到不同页码、总页数也变。所以
 *   `page` / `fraction` 只是「某一时刻某一版式下的坐标」，版式变一次就失真；
 *   而 `cfi` 是元素级内容坐标，能抗版式变化，却只到「元素」，元素跨页时会落到
 *   该元素的**起始处**（视觉上偏移几行甚至半页）。
 *
 * 本模块补上第三种锚：**当前视口第一段文字**（≤28 字的内容指纹）。
 *   它既是内容坐标（与版式无关），又带页内偏移（从哪儿开始看），
 *   恢复时先按 cfi/fraction 落位，再用指纹核对；不一致就在本章里找到该串，
 *   重新落到同一段文字。整条链路只依赖文本，不需要重新分页后的页数。
 */

/** 指纹长度上限（再长就可能跨段，比对反而失真） */
export const ANCHOR_MAX_CHARS = 28;
/** 比对只取前若干字：分栏可能把首行从中间断开，整串比对会假阴性 */
export const ANCHOR_MATCH_PREFIX = 10;
/** 至少要这么多字才认为指纹可信（太短（如单个标点）会在全章里到处命中） */
const ANCHOR_MIN_KEY = 4;
/** 单章扫描预算（字符数）：超大章节（几十万字）也只扫前一段，避免卡住开书 */
const SCAN_BUDGET = 400_000;

const SHOW_TEXT = 4;
const REJECT_TEXT_PARENTS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

/** 空白折叠成单空格并截断 —— 中文书里常有换行/全角空格，指纹必须与版式无关 */
export function normalizeAnchorText(raw: string): string {
  return String(raw ?? "")
    .replace(/[\s\u00a0\u3000]+/g, " ")
    .trim()
    .slice(0, ANCHOR_MAX_CHARS);
}

/** 用于比对的键：去空白后取前 N 字 */
export function anchorKey(text: string, n: number = ANCHOR_MATCH_PREFIX): string {
  const flat = String(text ?? "").replace(/[\s\u00a0\u3000]+/g, "");
  return flat.slice(0, Math.max(1, n));
}

/**
 * 两个指纹是否「同一段文字」。
 * 只比前缀，因为用户停的位置可能在同一段里往后挪了几行；
 * 只要首行是同一句，就算回到了同一页。
 */
export function sameAnchorText(a: string, b: string, n: number = ANCHOR_MATCH_PREFIX): boolean {
  const x = anchorKey(a, n);
  const y = anchorKey(b, n);
  if (x.length < ANCHOR_MIN_KEY || y.length < ANCHOR_MIN_KEY) return false;
  const k = Math.min(n, x.length, y.length);
  return x.slice(0, k) === y.slice(0, k);
}

function acceptText(node: Node): number {
  const parent = (node as any)?.parentElement as Element | null;
  if (!parent) return 1;
  return REJECT_TEXT_PARENTS.has(parent.tagName) ? 2 : 1;
}

/**
 * 从 range 起点往后取一小段文字（跨文本节点拼接，跳过 script/style）。
 * 用于把 foliate relocate 的 `detail.range` 变成指纹 —— 不做坐标扫描，
 * 所以每次翻页都能以极低成本拿到。
 */
export function textFromRange(range: Range | null | undefined, max: number = ANCHOR_MAX_CHARS): string {
  if (!range) return "";
  const start: any = range.startContainer;
  const doc: Document | null = start?.ownerDocument ?? null;
  if (!doc?.body || !doc.createTreeWalker) return "";
  try {
    const walker = doc.createTreeWalker(doc.body, SHOW_TEXT, acceptText as any);
    let node: Node | null;
    let from = 0;
    if (start.nodeType === 3) {
      node = start;
      from = Math.min(range.startOffset || 0, String(start.nodeValue ?? "").length);
      try { walker.currentNode = start; } catch { /* 跨文档 / 已卸载 */ }
    } else {
      try { walker.currentNode = start; } catch { /* 同上 */ }
      node = walker.nextNode();
    }
    let out = "";
    let first = true;
    while (node && out.length < max) {
      const s = String((node as any).nodeValue ?? "");
      const cut = first ? from : 0;
      out += s.slice(cut, cut + (max - out.length));
      first = false;
      node = walker.nextNode();
    }
    return normalizeAnchorText(out);
  } catch {
    return "";
  }
}

/** 收集「从 (node, offset) 起，最多 len 个原始字符」的拼接文本，并给出终点 */
function readFromNode(doc: Document, node: Node, offset: number, len: number) {
  const walker = doc.createTreeWalker(doc.body, SHOW_TEXT, acceptText as any);
  try { walker.currentNode = node; } catch { return null; }
  let cur: Node | null = node;
  let from = offset;
  let text = "";
  let endNode: Node | null = node;
  let endOffset = offset;
  while (cur && text.length < len) {
    const s = String((cur as any).nodeValue ?? "");
    const chunk = s.slice(from, from + (len - text.length));
    if (chunk) {
      text += chunk;
      endNode = cur;
      endOffset = from + chunk.length;
    }
    from = 0;
    cur = walker.nextNode();
  }
  return text ? { text, endNode, endOffset } : null;
}

/** 建一个非塌缩 range（foliate 只认非塌缩 range，塌缩区间没有 client rects） */
function makeRange(doc: Document, node: Node, offset: number, endNode: Node, endOffset: number): Range | null {
  try {
    const r = doc.createRange();
    r.setStart(node, offset);
    r.setEnd(endNode, endOffset);
    return r.collapsed ? null : r;
  } catch {
    return null;
  }
}

/**
 * 在文档里按指纹找 range（恢复纠偏用）。
 *
 * 做法：单遍遍历文本节点，只看「与指纹首字相同」的位置，再从该点读窗口比对。
 * 直接做全文 indexOf 会因为空白差异（换行 / 缩进 / 全角空格）失配，所以
 * 一律走 `anchorKey` 归一化后比前缀。
 */
export function findTextRange(doc: Document | null | undefined, text: string): Range | null {
  if (!doc?.body || !doc.createTreeWalker) return null;
  const key = anchorKey(text);
  if (key.length < ANCHOR_MIN_KEY) return null;
  const head = key[0];
  const wantLen = Math.max(key.length * 2, ANCHOR_MAX_CHARS);
  try {
    const walker = doc.createTreeWalker(doc.body, SHOW_TEXT, acceptText as any);
    let node: Node | null = walker.nextNode();
    let scanned = 0;
    while (node && scanned < SCAN_BUDGET) {
      const s = String((node as any).nodeValue ?? "");
      scanned += s.length;
      for (let i = 0; i < s.length; i++) {
        if (s[i] !== head) continue;
        const got = readFromNode(doc, node, i, wantLen);
        if (!got) continue;
        if (anchorKey(got.text) !== key) continue;
        const r = makeRange(doc, node, i, got.endNode, got.endOffset);
        if (r) return r;
      }
      node = walker.nextNode();
    }
  } catch {
    return null;
  }
  return null;
}
