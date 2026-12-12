/**
 * 批注正文「文本 → 思源块」前置规范化（2026-12-12）
 * ------------------------------------------------------------------
 * 为什么需要这一层（三条都是实测/真机取证，不是猜）：
 *
 *  1) **粘贴进来的常常不是 markdown，而是网页 HTML**。
 *     库里那条批注 noteFormat 写着 kramdown，内容却是
 *     `<div contenteditable="false" spellcheck="true">…<span data-type="strong">…</span></div>`。
 *     结构信息在复制那一刻就丢了，任何 markdown 引擎都变不出列表 —— 必须先洗。
 *
 *  2) **标题被写进列表项里会挤成一团**（用户 2026-12-12 截图）。
 *     输入 `1. ### 身份与称谓…` 时 Lute 产出
 *     `<div class="list"><div class="li"><div class="protyle-action">1.</div>
 *      <div class="h3" data-type="NodeHeading">…`  —— 列表项里嵌了一个块级标题。
 *     380px 卡片 + 1.25em 标题 + 列表缩进 ⇒ 长句折两三行挤在缩进线上。
 *     这里把标题提成独立块（编号并入标题文字，不丢信息）。
 *
 *  3) **`**…**` 紧邻中文弯引号时 Lute 解析失败**（离线实测 `lute.min.js`）：
 *     `**被排斥的“边缘人”**在小说` → 原样输出星号；
 *     `**…斥**在` / `**…** 在`（后接空格）正常；实体引号、零宽空格、`__` 全部无效。
 *     ⇒ 块结构仍交给 Lute（它产的块 Protyle 100% 认），行内强调在 DOM 层补一次。
 *
 * 结论：本模块只做**前置规范化** + **DOM 层行内修补**，不自己造块。
 * 这样编辑态零风险（真块、真格式栏），也不会把 Lute 那套 IAL / 块 id / 选项矩阵引进来。
 */

/** 思源自己序列化出来的行内标记（`BlockDOM2Md` 的产物）→ markdown 简写 */
function spansToMd(s: string): string {
  return s
    .replace(/<span[^>]*data-type="strong"[^>]*>([\s\S]*?)<\/span>/g, "**$1**")
    .replace(/<span[^>]*data-type="em"[^>]*>([\s\S]*?)<\/span>/g, "*$1*")
    .replace(/<span[^>]*data-type="code"[^>]*>([\s\S]*?)<\/span>/g, "`$1`")
    .replace(/<span[^>]*data-type="s"[^>]*>([\s\S]*?)<\/span>/g, "~~$1~~")
    .replace(/<span[^>]*data-type="mark"[^>]*>([\s\S]*?)<\/span>/g, "==$1==")
    .replace(/<span[^>]*data-type="sup"[^>]*>([\s\S]*?)<\/span>/g, "^$1^")
    .replace(/<span[^>]*data-type="sub"[^>]*>([\s\S]*?)<\/span>/g, "~$1~")
    // 下划线在 kramdown 里没有简写；留着标签会被 Lute 当成 HTML 块（整段失去结构），
    // 宁可变纯文本 —— 丢一条下划线 < 塌一整段。
    .replace(/<u[^>]*>([\s\S]*?)<\/u>/g, "$1");
}

const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", hellip: "…", mdash: "—", ndash: "–",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, key: string) => {
    if (key[0] === "#") {
      const code = key[1] === "x" || key[1] === "X" ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[key.toLowerCase()] ?? m;
  });
}

/** HTML 片段 → 纯文本 markdown 骨架（块级标签转换行，其余剥离） */
function htmlToPlainMd(html: string): string {
  return decodeEntities(
    spansToMd(html)
      .replace(/\r\n?/g, "\n")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\s*\/\s*(div|p|section|article|blockquote|tr|ul|ol|pre|h[1-6])\s*>/gi, "\n\n")
      .replace(/<li[^>]*>/gi, "\n- ")
      .replace(/<h([1-6])[^>]*>/gi, (_m: string, n: string) => `\n\n${"#".repeat(Number(n))} `)
      .replace(/<[^>]+>/g, ""),
  );
}

/** 是否像 HTML 片段（有真正的标签，不是正文里的 `a < b`） */
export function looksLikeHtml(s: string): boolean {
  return /<\/?(?:div|p|span|br|li|ul|ol|h[1-6]|strong|em|code|pre|blockquote|table|tr|td)\b[^>]*>/i.test(s);
}

/** 折叠空行：段间最多一个空行（kramdown 口径），去掉行尾空白与零宽字符 */
function collapseBlank(text: string): string {
  return text
    .replace(/\u200b/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

const RE_LIST_ITEM = /^(\s*)([-*+]|\d+[.)、])\s+(.*)$/;
const RE_HEADING = /^\s*(#{1,6})\s+(.*)$/;
const RE_FENCE = /^\s*(```|~~~)/;

/**
 * 网页粘贴的中文常带「硬换行」：每行一句、句尾是中文标点，中间没有空行。
 * Lute 会把它们当同一段的软换行 ⇒ 渲染成一个长块、看起来「挤成一团」。
 * 只在**明确的 HTML 来源**下才拆（手打的软换行要保留原样）。
 */
function splitHardWrappedSentences(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i];
    if (RE_FENCE.test(cur)) inFence = !inFence;
    out.push(cur);
    if (inFence) continue;
    if (!/[。！？；：]$/.test(cur.trim())) continue;
    const next = lines[i + 1];
    if (next === undefined) continue;
    const t = next.trim();
    if (!t) continue;
    // 下一行是块级标记 ⇒ 本来就该独立，别插空行（避免把列表/标题/引用拆散）
    if (RE_LIST_ITEM.test(next) || RE_HEADING.test(next) || /^\s*(>|\||```|~~~)/.test(next)) continue;
    if (out[out.length - 1] !== "") out.push("");
  }
  return out.join("\n");
}

/**
 * 行级规整：拆畸形的「列表项内嵌标题」、给标题补空行、把连续的 `1./2.` 认成有序列表。
 * 代码围栏内一律不动。
 */
function normalizeLines(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/[ \t]+$/g, "");

    if (RE_FENCE.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    // ① 列表项里嵌标题：`1. ### 身份与称谓…` → `### 1. 身份与称谓…`
    //    编号不丢（并入标题文字），标题提成独立块 —— 卡片里不再折在列表缩进上。
    const mListItem = RE_LIST_ITEM.exec(line);
    if (mListItem) {
      const marker = mListItem[2];
      const body = mListItem[3];
      const mInner = /^(#{1,6})\s+(.*)$/.exec(body);
      if (mInner) {
        const num = /\d/.test(marker) ? `${marker.replace(/[、)]$/, ".")} ` : "";
        if (out.length && out[out.length - 1] !== "") out.push("");
        out.push(`${mInner[1]} ${num}${mInner[2]}`);
        out.push("");
        continue;
      }
      out.push(line);
      continue;
    }

    // ② 独立标题：前后各留一个空行（Lute 虽容忍，但空行能让「上一行是正文」的标题稳定识别）
    const mHead = RE_HEADING.exec(line);
    if (mHead) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      out.push(`${mHead[1]} ${mHead[2].trim()}`);
      out.push("");
      continue;
    }

    out.push(line);
  }

  // ③ 连续的 `1.` / `2.` 才认成列表：单独一个 `2.` 可能只是「第2点」或「第2章」，
  //    不转（用户 2026-12-12 拍板：按「连续两条以上」判定）。
  const looksNumbered = (s: string) => /^\s*\d+[.)、]\s+\S/.test(s);
  const isBlockStart = (s: string) =>
    !s.trim() || RE_HEADING.test(s) || RE_FENCE.test(s) || /^\s*(?:>|\||-{3,}|\*{3,})/.test(s) || RE_LIST_ITEM.test(s);
  let i = 0;
  while (i < out.length) {
    if (!looksNumbered(out[i])) { i++; continue; }
    let j = i;
    while (j + 1 < out.length && looksNumbered(out[j + 1])) j++;
    if (j > i) {
      // 两条以上：本来就已是 `N. ` 形式，Lute 能识别成有序列表，补空行隔开上一段即可
      if (i > 0 && out[i - 1] !== "" && !isBlockStart(out[i - 1])) out.splice(i, 0, "");
    }
    i = j + 1;
  }

  return out.join("\n");
}

/**
 * 批注正文规范化：任意输入（网页 HTML / 思源 span 方言 / 松散 markdown）→ 结构合法的 kramdown。
 *
 * @param raw 原始 note 文本
 * @param opts.fromHtml 输入是否来自 HTML 粘贴（决定要不要拆中文硬换行）
 */
export function normalizeNoteText(raw: string, opts?: { fromHtml?: boolean }): string {
  if (!raw || !raw.trim()) return "";
  const src = raw.replace(/\r\n?/g, "\n");
  const hasHtml = looksLikeHtml(src) || opts?.fromHtml === true;
  let text = hasHtml ? htmlToPlainMd(src) : spansToMd(src);
  if (hasHtml) text = splitHardWrappedSentences(text);
  text = normalizeLines(collapseBlank(text));
  return collapseBlank(text);
}

/* ============================================================
 * DOM 层行内修补
 * ============================================================ */

const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;

/**
 * 把 Lute 没解析出来的 `**…**` 就地换成 `<strong>`。
 *
 * 只处理强调这一种：块级结构 Lute 是可靠的，唯一实测失败的是「`**` 紧邻中文弯引号」。
 * 跳过代码块 / 块属性栏，避免动到代码内容。
 *
 * 保存时 `BlockDOM2Md` 会把 `<strong>` 序列化回 `**…**` 或 span 方言，
 * 下次写入再走一遍 normalize + 本函数 —— 闭环自洽。
 */
export function patchInlineMarks(root: HTMLElement): void {
  if (!root) return;
  const doc = root.ownerDocument;
  if (!doc?.createTreeWalker) return;
  let walker: TreeWalker;
  try {
    walker = doc.createTreeWalker(root, SHOW_TEXT);
  } catch {
    return;
  }
  const targets: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = (n as Text).parentElement;
    if (!el) continue;
    if (el.closest("pre, code, .protyle-attr, .protyle-action")) continue;
    if (/\*\*[^*\n]+\*\*/.test(n.nodeValue || "")) targets.push(n as Text);
  }
  for (const tn of targets) {
    const text = tn.nodeValue || "";
    const frag = doc.createDocumentFragment();
    const re = /\*\*([^*\n]+)\*\*/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(doc.createTextNode(text.slice(last, m.index)));
      const strong = doc.createElement("strong");
      strong.textContent = m[1];
      frag.appendChild(strong);
      last = m.index + m[0].length;
    }
    if (!last) continue;
    if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
    tn.parentNode?.replaceChild(frag, tn);
  }
}
