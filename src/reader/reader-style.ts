/**
 * 阅读器 - 排版样式生成器（EPUB 适配增强）
 * --------------------------------------------------------------------
 * 把 ReaderView.svelte 的 buildStyles() 拆成纯函数，便于单测与复用。
 *
 * 关键约束（来自用户 2026-08-23 反馈）：
 * 1. **绝不修改书籍文件内容** —— 本模块只产出 CSS 字符串，注入到 foliate-view
 *    的 `<style>` 标签里；不删/不改/不写回任何 epub xhtml DOM、不改元素 style 属性。
 * 2. **不隐藏脚注** —— 保留 <aside epub:type="footnote"> 原样显示。
 * 3. **跨平台 CJK 字体栈** —— macOS / Windows / Linux 都能找到中文字体。
 * 4. **用 !important 覆盖 epub 内联 style**（内联 style specificity 1,0,0,0，
 *    普通选择器 0,0,0,1 赢不过；用 !important 提升选择器优先级；**不修改元素 style 属性**）。
 *
 * 适配对象根因（用户书「北欧向左，美国向右？」实测）：
 * - 段内 <span style="font-size:16px;font-family:'PingFang SC'"> 嵌套
 *   → CSS 选 p span { font-size: inherit !important } 让正文走 root font-size
 * - 段落 <p> 无外边距 → 0.6em 0 段距
 * - 跨平台字体不一致 → CJK fallback chain
 * - <p> 内联 line-height 缺失 → 走 body line-height
 *
 * 参考：foliate-js `paginator.setStyles(styles: string)`（paginator.js:3837-3858）
 *       思阅 / Readest 通用做法：注入 user CSS 覆盖 epub 默认样式。
 */

import {
  MONOSPACE_FONT_PRESETS,
  // 2026-11-01 拉丁/中文分离：字体链构建需要**分开的**西文池与中文池
  // （合并池 SERIF_FONT_PRESETS / SANS_SERIF_FONT_PRESETS 只用于设置面板下拉展示，
  //  链内部必须按「西文优先」排序，故此处不再引入）。
  SERIF_LATIN_PRESETS,
  CJK_SERIF_PRESETS,
  SANS_SERIF_LATIN_PRESETS,
  CJK_SANS_SERIF_PRESETS,
  // 2026-10-07：选区色的深浅判定改为「按预设 bg 实际亮度算」，
  // 需要读THEME_PRESETS（原先按名字硬编码 ['night','dark']，会漏判 gold 等深色配色）。
  THEME_PRESETS,
  type ReaderTheme,
} from "./reader-settings.ts";
import { resolveCjkFamily } from "./builtin-fonts.ts";

/** 配色档（与 reader-settings.ts 的 ReaderTheme 同一真源：跟随 + Neo 精选） */
export type ReaderStyleTheme = ReaderTheme;

/** 主题明暗模式（2026-10-07）：与配色**互不影响** */
export type ReaderStyleThemeMode = "auto" | "light" | "dark";

export type ReaderStyleLineWidth = "narrow" | "normal" | "wide";

/** 正文默认字体链（2026-08-28 分类字体） */
export type ReaderStyleDefaultFontFamily = "serif" | "sans-serif";

export interface ReaderStyleInput {
  /** 字号 12-28 px */
  fontSize: number;
  /**
   * 最小字号 8-20 px（2026-10-07 执行层接通，见 minFontSizeStyles）。
   * 缺省 undefined 时不启用下限钳制。
   */
  minFontSize?: number;
  /** 行距 1.4-2.2 */
  lineHeight: number;
  theme: ReaderStyleTheme;
  /**
   * 明暗模式（2026-10-07 从 theme 拆出）。
   *
   * auto = 跟随系统/思源；light / dark = 强制。
   * **无论取哪档，theme（配色）都不被改写** —— 这是本次拆分的目的。
   * 缺省 undefined 时按 auto 处理（兼容旧设置档）。
   */
  themeMode?: ReaderStyleThemeMode;
  lineWidth: ReaderStyleLineWidth;
  /** 字体来源（只用于决定 fontCss 是否非空；不参与本模块其他逻辑） */
  fontMode: "follow-siyuan" | "custom" | "system" | "classified";
  customFontId?: string;
  /* ---- 2026-08-28 分类字体（fontMode=classified 时生效）---- */
  /** 正文默认走哪条链 */
  defaultFontFamily?: ReaderStyleDefaultFontFamily;
  /** 衬线链首选字体 */
  serifFont?: string;
  /** 无衬线链首选字体 */
  sansSerifFont?: string;
  /** 等宽链首选字体 */
  monospaceFont?: string;
  /** 中文字体：插入每条链次位（留空=不插入） */
  defaultCJKFont?: string;
  /** 是否强制正文继承 body 字体栈（覆盖 epub 内联死字体）；默认 true（运行时总为 boolean） */
  overridePublisherFont?: boolean;
  /** 统一正文字号：压平书籍 p/li 级写死字号（如 font-size: medium），默认 true（运行时总为 boolean） */
  overrideBookFontSize?: boolean;
  /**
   * 排版让位（2026-10-06，Readest 同思路）：书籍自带排版值是否让位给用户设置。
   * - `true`（默认，与 Readest 的 overrideLayout 同义）：先清洗书籍写在 body/容器上的
   *   脏排版值（line-height / text-align / hyphens / text-indent 等），再把用户设置
   *   以 `!important` 施加上去 ⇒ 设置真正说了算，书籍脏值不再压过用户意图。
   * - `false`：完全尊重书籍排版（"使用书籍原版排版"），本插件不施加 line-height /
   *   text-indent / 字距 / 断词等覆盖，只保留颜色、字号、字体族与容器对齐。
   *
   * ⚠️ 与 `overridePublisherFont` / `overrideBookFontSize` 独立：那两个管**字体与字号**，
   * 本项管**段落级排版**（行距/缩进/对齐/断词）。
   */
  overrideBookLayout?: boolean;
  /**
   * 两端对齐（2026-10-07 从死设置接通）。
   *
   * 此前 `text-align: justify` 在 paragraphLayoutStyles 里**硬编码**，
   * 本字段在整个执行层零消费点 ⇒ 用户关掉开关，正文依然两端对齐。
   * 现由 buildReaderStyles 传入，`false` → `text-align: start`（顶格）。
   */
  textAlign?: boolean;
  /**
   * 连字符断词（2026-10-07 从死设置接通）。
   *
   * 与 `overrideBookLayout` 是**两个独立门控**：此前 `hyphens: auto` 无条件输出，
   * 既不管本字段，也管不住「覆盖版式布局」总开关（实测 `wordWrapStyles(false)`
   * 的输出里`hyphens: auto` 依然在，只是丢了 `!important`）。
   * 现 `false` → `hyphens: manual`（CSS 规范初始值，显式写出确保确定性）。
   */
  hyphenate?: boolean;
  /**
   * 深色主题下把图片反色（2026-10-07 从死设置接通）。
   * 执行层仅在 `o.colorScheme === "dark"` 时才输出规则，浅色下开着也不生效。
   * 局限：照片会呈负片感、彩色插图色偏（详见 invertImagesInDarkStyles 注释）。
   */
  invertImagesInDark?: boolean;
  /**
   * 覆盖书籍写在子元素上的颜色（2026-10-07 从死设置接通）。
   * 书籍常在段落 class 上写死 color，body 的继承管不到 ⇒ 深色下会「深底深字」。
   * 开启后额外施加一层把各处颜色拉回主题色（见 bookColorOverrideStyles）。
   */
  overrideBookColor?: boolean;
  /**
   * 宿主文档左右内边距（2026-10-07 新增）。
   *
   * 「跟随思源边距」开关开启时，ReaderView 把读到值放这里传进来。
   * **刻意做成运行时参数而不落settings** —— 旧实现直接改写
   * `settings.layout.marginLeftPx/RightPx`，导致用户关掉开关后，
   * 自己的边距被永久覆盖且无法还原。
   */
  sideMarginPx?: { left: number; right: number } | null;
  /**
   * 竖排（中文竖排阅读）：默认关。开启后注入 `writing-mode: vertical-rl`，
   * vendored paginator 即自动切换全套竖排布局（column-gap 换轴、max-width→max-height、
   * 翻页方向翻转），插件侧只需做竖排专属排版适配。详见 verticalWritingStyles()。
   */
  verticalWriting?: boolean;
  /** 专注模式（运行时开关）：高亮视口中心段落、其余淡出；仅滚动模式生效 */
  focusMode?: boolean;
  /** 译文字号（em 倍数，相对正文；默认 0.78；由阅读设置「译文字号」调节，2026-08-28） */
  translationFontSize?: number;
  /**
   * 双语模式是否显示原文（2026-10-07，对标 Readest「显示原文」）。
   * 缺省 true（显示）；显式 false 时隐藏**有译文的**那些原文段
   * （纯原文段不受影响，避免整页空白）。实现见 bilingualStyles 的 hideSource。
   */
  bilingualShowSource?: boolean;
  /**
   * 悬停显示译文（2026-11-13）：译文默认淡出，鼠标悬停原文段或译文本身时显形。
   * 仅影响视觉，不改变注入/缓存；触屏设备（无 hover）自动退化为常显。
   */
  bilingualHoverShow?: boolean;
  /** 段落悬停高亮（运行时开关，2026-08-28）：鼠标悬停段落时轻微底色，提升阅读定位感 */
  /** 文本设置（2026-08-24 新增） */
  text?: { fontWeight: number; letterSpacing: number; wordSpacing?: number };
  /** 段落设置（2026-08-24 新增） */
  paragraph?: { paragraphSpacing: number; textIndent: number };
  /** 页面布局（2026-08-24 新增） */
  layout?: {
    marginTopPx: number;
    marginBottomPx: number;
    /**
     * 跟随思源边距（2026-10-07 补进类型）。
     * 此前这个字段**存在于settings 但没出现在本类型里** ——
     * 于是 buildReaderStyles 内部想读它时，TS 报「属性不存在」，
     * 逼得调用处去写类型断言。属于「类型声明落后于运行时结构」的典型欠账。
     */
    followSiyuanMargin?: boolean;
    marginLeftPx: number;
    marginRightPx: number;
    columnGapPx: number;
  };
}

export interface ReaderStyleOutput {
  bg: string;
  fg: string;
  fg2: string;
  padding: string;
  isDark: boolean;
  /** color-scheme 字符串（light/dark） */
  colorScheme: "light" | "dark";
}

/** 把设置转换为 buildReaderStyles 用的派生参数 */

/* ============================================================
 * 颜色解析（2026-12-01 · Neo 适配）
 * ----------------------------------------------------------------
 * 背景：`--b3-theme-primary` 在 Neo / Asri 等主题里是 `oklch(from var(--b3-theme-accent) …)`，
 * 经 getComputedStyle 拿到的 computed value 是 `oklch(0.547 0.14 22.87)` —— **不是 hex**。
 * 此前所有颜色工具（isColorDark / hexToHsl / hexToRgba）都只认 `#rrggbb`，
 * 于是「选区色 / 搜索高亮」在这类主题下**静默回落成默认蓝**，
 * 「配色与明暗适配」也整段失效（hexToHsl 返回 null → 原样返回）。
 *
 * 现在的分工：
 *   · 纯函数解析 hex / rgb() / rgba() / hsl() —— 覆盖思源内置主题与绝大多数第三方主题
 *   · `oklch()` / `color()` 这类现代语法交给调用方的 `toRgb` 注入（浏览器 canvas 采样，
 *     见 ReaderView 的 sampleCssColorToRgb）—— 纯函数区不引入 DOM 依赖，Node 仍可单测
 * ============================================================ */

export type RgbTuple = [number, number, number];

const clamp255 = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));

/** HSL(0-360, 0-1, 0-1) → [r,g,b] */
function hslToRgbTuple(h: number, s: number, l: number): RgbTuple {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let rgb: RgbTuple;
  if (hue < 60) rgb = [c, x, 0];
  else if (hue < 120) rgb = [x, c, 0];
  else if (hue < 180) rgb = [0, c, x];
  else if (hue < 240) rgb = [0, x, c];
  else if (hue < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [clamp255((rgb[0] + m) * 255), clamp255((rgb[1] + m) * 255), clamp255((rgb[2] + m) * 255)];
}

/**
 * 任意「基础语法」CSS 颜色 → [r,g,b]；无法解析返回 null。
 *
 * 刻意**不**实现 oklch：手写色域映射容易算错（还要处理 P3 → sRGB），
 * 交给浏览器采样才是唯一可信的路径（见 cssColorToRgba 的 toRgb 参数）。
 */
export function parseCssColor(input: string): RgbTuple | null {
  const raw = (input || "").trim();
  if (!raw) return null;

  // #rgb / #rgba
  let m = /^#([0-9a-f]{3,4})$/i.exec(raw);
  if (m) {
    const [r, g, b] = m[1].slice(0, 3).split("").map((c) => parseInt(c + c, 16));
    return [r, g, b];
  }
  // #rrggbb / #rrggbbaa
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(raw);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  }
  // rgb() / rgba()（兼容空格与逗号分隔、百分比通道）
  m = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)/i.exec(raw);
  if (m) {
    const ch = (s: string) =>
      clamp255(s.endsWith("%") ? parseFloat(s) * 2.55 : parseFloat(s));
    const [r, g, b] = [ch(m[1]), ch(m[2]), ch(m[3])];
    if ([r, g, b].every((v) => Number.isFinite(v))) return [r, g, b];
    return null;
  }
  // hsl() / hsla()
  m = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%/i.exec(raw);
  if (m) return hslToRgbTuple(parseFloat(m[1]), parseFloat(m[2]) / 100, parseFloat(m[3]) / 100);

  return null;
}

/**
 * 任意 CSS 颜色 → `rgba(r,g,b,a)`。
 *
 * @param toRgb 纯函数解析不了时（oklch/color(display-p3 …)）的兜底采样
 * @param fallback 连兜底都失败时的基色（默认思源蓝）
 */
export function cssColorToRgba(
  color: string,
  alpha: number,
  toRgb?: (color: string) => RgbTuple | null,
  fallback = "#0f6bff"
): string {
  let rgb = parseCssColor(color);
  if (!rgb && toRgb) {
    try {
      rgb = toRgb(color);
    } catch {
      rgb = null;
    }
  }
  if (!rgb) rgb = parseCssColor(fallback) ?? [15, 107, 255];
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/** 判断颜色是否为深色（用于「跟随思源」深色模式下的代码块/链接配色） */
function isColorDark(color: string): boolean {
  const rgb = parseCssColor(color);
  if (!rgb) return false;
  // 相对亮度（Rec. 601 luma），< 0.5 视为深色
  const luminance = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return luminance < 0.5;
}

/* ============================================================
 * 明暗适配（2026-10-07 · 配色与明暗解耦的核心）
 * ----------------------------------------------------------------
 * 问题：配色里既有浅色档（almond/autumn/green/blue/light）又有深色档
 *   （night/dark/gold）。用户选了「杏仁黄」+ 深色模式时，
 *   旧实现只能把配色偷偷换成 night/dark/gold —— 于是「点主题模式，
 *   配色跟着变」，正是用户报告的现象。
 *
 * 做法：**保留配色的色相与饱和度，只把亮度推到目标区间**。
 *   · 深色模式：bg 压到暗部、fg 提到亮部
 *   · 亮色模式：bg 提到亮部、fg 压到暗部
 * 这样「杏仁黄 + 深色」得到的是一个**偏暗的杏仁色底**，
 * 用户看到的仍然是自己选的那份配色，而不是被换掉。
 *
 * 用 HSL 而非直接 RGB 缩放：RGB 缩放会让饱和色（如赤金）变成脏灰。
 * ============================================================ */

/**
 * 任意基础语法颜色 → HSL（h:0-360, s:0-1, l:0-1）；解析不了返回 null。
 *
 * 2026-12-01：此前只认 `#rrggbb`。Neo 的 `--b3-theme-border` 等是 `oklch(…)`，
 * 走到这里返回 null ⇒ `adaptPresetToMode` 原样返回 ⇒ 「跟随色 + 强制明暗」整段失效。
 * 现在先走 `parseCssColor`（oklch 由调用方预先转 hex，见 ReaderView.siyuanPaletteOf）。
 */
function hexToHsl(color: string): { h: number; s: number; l: number } | null {
  const rgb = parseCssColor(color);
  if (!rgb) return null;
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h, s, l };
}

/** HSL → #rrggbb */
function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  const to = (v: number) =>
    Math.max(0, Math.min(255, Math.round((v + m) * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

/**
 * 深色模式下的目标亮度区间。
 *
 * 下限不宜太高（>0.25 会让深色底发灰、失去深色观感）；
 * 上限要留够给文字对比 —— 底越亮，浅色字越难读。
 */
const DARK_BG_LIGHTNESS = 0.16;
/** 亮色模式下的目标亮度（留一点余量，纯白会刺眼） */
const LIGHT_BG_LIGHTNESS = 0.95;
/** 前景在深色底上的亮度（偏柔，纯白刺眼） */
const DARK_FG_LIGHTNESS = 0.88;

/**
 * 把一份配色适配到目标明暗。
 *
 * @param preset 原配色（bg/fg/fg2）
 * @param wantDark 目标是否为深色
 * @returns 适配后的配色；**色相与饱和度保持不变**
 *
 * ⚠️ 前景必须跟着背景一起改，不能各自独立判断。
 *   反例（2026-10-07 首次实现时的 bug）：杏仁黄配深色模式，
 *   背景被压到 #3f2f12（深棕），但前景 #4a3f2f 也是深色 → **深底深字完全看不清**。
 *   原因是我按「fg 自己是不是深色」来决定是否调整 ——
 *   深色前景 + 深色目标 → 判定「已符合，不改」，恰好错在反差关系上。
 *   正确判据是：**背景变了 → 前景必须跟着变**（对比关系反转了）。
 */
export function adaptPresetToMode(
  preset: { bg: string; fg: string; fg2: string },
  wantDark: boolean
): { bg: string; fg: string; fg2: string } {
  const bgHsl = hexToHsl(preset.bg);
  const fgHsl = hexToHsl(preset.fg);
  // 无法解析（非 hex，如 "inherit" / CSS 变量）→ 原样返回，不做适配
  if (!bgHsl || !fgHsl) return preset;

  const bgIsDark = bgHsl.l < 0.5;
  const bgChanged = bgIsDark !== wantDark;
  const bg = bgChanged
    ? hslToHex(bgHsl.h, bgHsl.s, wantDark ? DARK_BG_LIGHTNESS : LIGHT_BG_LIGHTNESS)
    : preset.bg;

  // 背景没变 → 前景/次级文字原样保留（配色本来就是对的）
  if (!bgChanged) return preset;

  // 背景变了 → 前景必须跟着反转，否则会出现深底深字 / 浅底浅字
  const fg = hslToHex(fgHsl.h, fgHsl.s, wantDark ? DARK_FG_LIGHTNESS : 0.2);
  const fg2Hsl = hexToHsl(preset.fg2);
  const fg2 = fg2Hsl ? hslToHex(fg2Hsl.h, fg2Hsl.s, wantDark ? 0.55 : 0.5) : preset.fg2;

  return { bg, fg, fg2 };
}

/**
 * 两个颜色按比例混合（`ratio=0` 取 a，`1` 取 b），输出 `#rrggbb`。
 *
 * 为什么不用 CSS `color-mix()`：这些值要写进**内联 style 的自定义属性**
 * 再被 380+ 处 `var()` 消费，`color-mix` 在旧内核/部分 WebView 里不一定解析，
 * 一旦失效就是「整条声明无效 → 掉回浏览器默认色」的静默事故。
 * 纯函数算好 hex，任何环境都不会翻车。
 */
export function mixColor(a: string, b: string, ratio: number): string {
  const ca = parseCssColor(a);
  const cb = parseCssColor(b);
  if (!ca || !cb) return ca ? a : (cb ? b : a);
  const k = Math.max(0, Math.min(1, ratio));
  const ch = (i: number) => Math.round(ca[i] + (cb[i] - ca[i]) * k);
  const hex = (v: number) => v.toString(16).padStart(2, "0");
  return `#${hex(ch(0))}${hex(ch(1))}${hex(ch(2))}`;
}

/**
 * 阅读器**界面层**令牌（2026-12-01）。
 *
 * ## 为什么需要这层
 * 配色档（`THEME_PRESETS`）只给了 bg/fg/fg2 三个值 —— 那是书页需要的全部。
 * 但工具栏、抽屉、弹层、设置弹窗写的是 `--b3-theme-surface` / `--b3-border-color`
 * 这些**宿主令牌**，于是选「旧杂志」时只有书页变米黄、界面还是思源原色，
 * 用户看到的是「只换了一半」。
 *
 * 现在由 `applyChromePalette()` 把这些令牌**在这个阅读器子树内**重挂一份，
 * 值就来自这里：要么用 Neo 给出的真实值（`live`），要么按 bg/fg 混出来。
 */
export interface ChromeTokens {
  /** L0 页面底 */
  bg: string;
  /** L1 常驻面（工具栏 / 弹层 / 面板） */
  surface: string;
  /** 比底色稍亮/稍深一档（hover 底、分组底） */
  backgroundLight: string;
  onBg: string;
  onSurface: string;
  onSurfaceLight: string;
  border: string;
  /** 列表 hover（半透明，叠在任何底色上都成立） */
  listHover: string;
}

/**
 * 由一套配色派生界面层令牌。
 *
 * @param palette 当前**已适配明暗**的配色（`deriveStyleOutput()` 的输出）
 * @param live    Neo 那三套的真实令牌（bg/surface/border/…）；
 *                缺哪项就用混色补哪项 —— 用户没装 Neo 时整份都靠混色
 */
export function chromeTokensOf(
  palette: { bg: string; fg: string; fg2: string },
  live?: Partial<ChromeTokens> | null,
): ChromeTokens {
  const { bg, fg, fg2 } = palette;
  const derived: ChromeTokens = {
    bg,
    // 面比底色「厚」一点：浅色主题往下压、深色主题往上提，都靠往 fg 方向混
    surface: mixColor(bg, fg, 0.045),
    backgroundLight: mixColor(bg, fg, 0.028),
    onBg: fg,
    onSurface: fg2,
    onSurfaceLight: mixColor(fg, bg, 0.42),
    border: mixColor(bg, fg, 0.14),
    listHover: cssColorToRgba(fg, 0.06),
  };
  if (!live) return derived;
  const out = { ...derived };
  for (const k of Object.keys(out) as (keyof ChromeTokens)[]) {
    const v = live[k];
    // 空串/undefined 一律当「没给」—— Neo 某些档可能不定义 --b3-border-color
    if (typeof v === "string" && v.trim()) out[k] = v;
  }
  return out;
}

/**
 * 解析「最终明暗」：显式模式优先，auto 时看系统/思源。
 *
 * @param mode     设置里的明暗模式（undefined 视为 auto）
 * @param sysDark  宿主当前的明暗（auto 模式下才用）
 */
export function resolveDark(
  mode: ReaderStyleThemeMode | undefined,
  sysDark: boolean,
): boolean {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return sysDark; // auto（含旧设置档缺字段）
}

export function deriveStyleOutput(
  settings: ReaderStyleInput,
  preset: { bg: string; fg: string; fg2: string; dark?: { bg: string; fg: string; fg2: string } },
  lineWidthPreset: { padding: string },
  /** 宿主当前明暗（themeMode=auto 时用）；缺省按亮色 */
  sysDark = false
): ReaderStyleOutput {
  /**
   * 明暗判定：**只由 themeMode 决定**（2026-12-01）。
   *
   * 旧版这里有一条「选了深色配色 ⇒ 至少是深色」的下限规则（legacyDark），
   * 它为 night / dark / gold 三个深色专属档服务：那三档的 bg 本身就是深色，
   * 选它却渲染成浅色会自相矛盾。
   *
   * 色板收敛后深色专属档已删除，深色改由每套配色的 `preset.dark` 表达，
   * 于是这条下限规则失去服务对象 —— 留着反而会让「选了旧杂志 + 强制浅色」
   * 这种明确指令被配色自身的旧状态推翻。所以一并退役。
   */
  const isDark = resolveDark(settings.themeMode, sysDark);

  /**
   * 配色选择：
   *   · 预设带 `dark` 且目标是深色 → **直接取原生深色档**
   *     （Neo 那三套的深色是设计者调过的，比算法压暗的灰更地道）；
   *   · 没有 `dark`（如「跟随主题」）→ 交给 adaptPresetToMode 按目标明暗派生：
   *     浅宿主 + 强制深色时压暗，且保住色相，不会换成另一套配色。
   */
  const active = isDark && preset.dark ? preset.dark : preset;
  const adapted = preset.dark ? active : adaptPresetToMode(active, isDark);

  return {
    bg: adapted.bg,
    fg: adapted.fg,
    fg2: adapted.fg2,
    padding: lineWidthPreset.padding,
    isDark,
    colorScheme: isDark ? "dark" : "light",
  };
}

/* ================= 思源调色板桥接（iframe 内 --b3-* 不可达，必须在父文档抓取后注入） ================= */

/**
 * 思源主题调色板（阅读器需要、且应跟随思源外观的变量子集）。
 * 不在此列的项（如各主题预设的纯色背景）仍由阅读器自带主题控制，不跟随思源。
 *
 * 2026-08-31 v1.4.5 P4：补齐"选区色 / 搜索高亮 / 错误色"三类，让阅读器与思源主题联动。
 */
export interface SiyuanThemeVars {
  bg: string;
  onBackground: string;
  onSurface: string;
  onSurfaceLight: string;
  primary: string;
  surface: string;
  border: string;
  link: string;
  codeBg: string;
  bqBg: string;
  markBg: string;
  /**
   * 选区底色（rgba 形式）。
   * 2026-10-07：真实渲染**只用**这个预计算值（`selectionStyles()` 里的
   * `color-mix` 派生已删除，因`transparent` 会与主色插值成中性灰）。
   * 仅暗色主题使用；浅色主题走浏览器原生色。
   */
  selectionBg: string;
  /** 搜索高亮色（思源主色 50% 透明）。与选区色错开，避免视觉冲突 */
  searchHighlight: string;
  /** 错误色（思源 --b3-theme-error，用于翻译失败占位 / 批注错误等） */
  error: string;
}

/**
 * 宿主主题给出的「链接色」是否真能区分链接与正文。
 *
 * Neo 等主题把 `--b3-protyle-inline-link-color` 定义为 `currentColor`，
 * 拿到的是**继承正文色**，等价于「没有链接提示」；这类 token 不能当真色用。
 */
export function isUsableLinkColor(raw: string | null | undefined): boolean {
  const t = (raw ?? "").trim();
  if (!t) return false;
  return !/^(currentcolor|inherit|unset|initial|revert|revert-layer|transparent|none|auto)$/i.test(t);
}

/**
 * 在「父文档」（思源主窗口）抓取思源调色板。
 *
 * 关键约束：阅读器运行在 foliate 的 <iframe> 内，CSS 自定义属性**不会跨 iframe 继承**，
 * 所以无法在阅读器 CSS 里直接写 `var(--b3-theme-primary)` 并期望它取到思源的值。
 * 必须在父文档用 `getComputedStyle(document.documentElement)` 读取后，
 * 经 {@link siyuanVarBridgeStyles} 把值重新声明进 iframe 的 `:root`，下游样式才能用 `var(--b3-*)`。
 *
 * 本函数刻意不直接访问 `document`，而是接收 `get(name, fallback)` 读取器，
 * 由调用方（ReaderView.svelte 的 getSiyuanVar）注入父文档上下文，保持本模块纯函数、可单测。
 */
export function captureSiyuanThemeVars(
  get: (name: string, fallback: string) => string,
  /**
   * 可选：把颜色 token 在宿主文档里解析成具体色值。
   *
   * 为什么不直接用原始 token：自定义属性的 computed value **不会展开内部的 var()**
   * （Neo 的 `--b3-theme-primary: oklch(from var(--b3-theme-accent) …)`），
   * 原样桥接进 iframe 后缺少 `--b3-theme-accent`，整条颜色声明失效。
   * 链接色是唯一必须解析后再用的（否则回落到主色时同样失效）。
   */
  resolveColor?: (raw: string, fallback: string) => string,
  /**
   * 可选：把现代颜色语法（`oklch(…)` / `color(display-p3 …)`）采样成 RGB。
   *
   * 为什么需要单独一个注入点：`parseCssColor` 只覆盖 hex / rgb() / hsl()，
   * 而 Neo 的 `--b3-theme-primary` 经计算后是 `oklch(0.547 0.14 22.87)` ——
   * 手写 oklch→sRGB 转换容易在色域映射上算错，交给浏览器 canvas 采样才可信。
   * 本模块保持纯函数（Node 可测），DOM 依赖由调用方注入。
   */
  toRgb?: (color: string) => RgbTuple | null
): SiyuanThemeVars {
  const primary = get("--b3-theme-primary", "#0f6bff");
  const rawLink = get("--b3-protyle-inline-link-color", "#185FA5");
  const rc = resolveColor ?? ((raw: string) => raw);
  // 2026-11-04：Neo 等主题把 --b3-protyle-inline-link-color 设成 currentColor，
  // 链接与正文同色 ⇒ 游戏书里的「Go to 12.」完全看不出可点。此时回落到主色，
  // 与 Readest「覆盖配色时链接用 primary」同策略。
  const link = isUsableLinkColor(rawLink) ? rc(rawLink, "#185FA5") : rc(primary, "#185FA5");
  return {
    bg: get("--b3-theme-background", "#ffffff"),
    onBackground: get("--b3-theme-on-background", "#222222"),
    onSurface: get("--b3-theme-on-surface", "#888888"),
    onSurfaceLight: get("--b3-theme-on-surface-light", "#9aa0a6"),
    primary,
    surface: get("--b3-theme-surface", "#f7f8fa"),
    border: get("--b3-border-color", "#e0e0e0"),
    link,
    codeBg: get("--b3-protyle-code-background", "rgba(128,128,128,0.08)"),
    bqBg: get("--b3-bq-background", "rgba(128,128,128,0.06)"),
    markBg: get("--b3-protyle-inline-mark-background", "#ffe9a8"),
    // 选区色：思源主色 40% 透明（2026-10-07 对标 Readest `getDarkSelectionStyles`）
    // 仅暗色主题用；浅色主题不输出选区色、走浏览器原生（同 Readest）。
    // 2026-12-01：改用 cssColorToRgba，Neo 的 oklch 主色不再回落默认蓝。
    selectionBg: cssColorToRgba(primary, 0.4, toRgb),
    // 搜索高亮：主色 70% 透明（更深更显眼，与 40% 选区色错开）
    searchHighlight: cssColorToRgba(primary, 0.7, toRgb),
    // 错误色：思源 --b3-theme-error
    error: get("--b3-theme-error", "#d44c47"),
  };
}

/**
 * 兼容旧调用：hex → rgba。
 *
 * @deprecated 2026-12-01 起统一走 {@link cssColorToRgba}（支持 rgb()/hsl()/oklch 兜底）。
 * 保留这个薄封装只为不打断既有测试与外部引用，新代码不要再用。
 */
function hexToRgba(hex: string, alpha: number): string {
  return cssColorToRgba(hex, alpha);
}

/**
 * 把思源调色板作为 `:root` 变量注入阅读器 iframe。
 * 必须前置在 buildReaderStyles 输出的最前面，下游 linkStyles/codeStyles/quoteStyles/bilingualStyles
 * 才能用 `var(--b3-*)` 解析到思源真实色值（带 fallback，思源变量缺失时回退到中性色）。
 */
export function siyuanVarBridgeStyles(v: SiyuanThemeVars): string {
  return `:root {
  --b3-theme-background: ${v.bg};
  --b3-theme-on-background: ${v.onBackground};
  --b3-theme-on-surface: ${v.onSurface};
  --b3-theme-on-surface-light: ${v.onSurfaceLight};
  --b3-theme-primary: ${v.primary};
  --b3-theme-surface: ${v.surface};
  --b3-border-color: ${v.border};
  --b3-protyle-inline-link-color: ${v.link};
  --b3-protyle-code-background: ${v.codeBg};
  --b3-bq-background: ${v.bqBg};
  --b3-protyle-inline-mark-background: ${v.markBg};
  --reword-selection-bg: ${v.selectionBg};
  --reword-search-highlight: ${v.searchHighlight};
  --b3-theme-error: ${v.error};
}`.trim();
}

/**
 * 跨平台 CJK 字体栈（macOS / Windows / Linux 都有像样的中文字体）
 * 顺序：macOS 优先 → Windows → Linux 通用 → Noto 系列
 *
 * 2026-11-13：拆成「数组 + 通用族」两截 —— 三条字体链要在数组里做去重
 * （中文候选池与兜底栈有大量重叠，如 PingFang SC 出现三次），
 * 通用族统一由 composeChain 补在链尾，保证「衬线链最后落到 serif」而不是 sans-serif。
 */
const CJK_FALLBACK_LIST: string[] = [
  // macOS
  "PingFang SC",
  "Hiragino Sans GB",
  "-apple-system",
  "BlinkMacSystemFont",
  // Windows
  "Microsoft YaHei",
  "微软雅黑",
  // 跨平台
  "Source Han Sans CN",
  "Noto Sans CJK SC",
  "Noto Sans SC",
  // Linux
  "WenQuanYi Micro Hei",
  "WenQuanYi Zen Hei",
];

export function getDefaultCjkFontStack(): string {
  return [...CJK_FALLBACK_LIST, "sans-serif"].map(q).join(", ");
}

/** 链内去重：按族名字面量比较，保留首次出现的位置（掉重复的 PingFang SC 之类） */
function dedupeChain(parts: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    const key = p.replace(/["']/g, "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** 去重 + 链尾补通用族（保证任何字符都有字形，且衬线链最后落到 serif） */
function composeChain(parts: string[], generic: string): string {
  return [...dedupeChain(parts), generic].join(", ");
}

/* ================= 分类字体（2026-08-28，参考 Readest utils/style.ts:30-63） ================= */

/** 三条字体链（各为可直接用于 font-family 的完整 CSS 字符串） */
export interface FontFamilyLists {
  serif: string;
  sansSerif: string;
  monospace: string;
}

/** 字体名 → CSS 字面量（含空格/中文必须加引号，否则 CSS 解析失败） */
function q(name: string): string {
  return /^[\w-]+$/.test(name) ? name : `"${name.replace(/"/g, '\\"')}"`;
}

/**
 * 把用户选的「首选字体」拼成三条完整 fallback 链。
 *
 * 参考 Readest `buildFontFamilyLists()`：用户只选首选字体名，系统自动补全
 * 同类候选池 + CJK 兜底 + 通用族，保证任何字符都有字形（不会方块/乱码）。
 *
 * ## 2026-11-01 链序改为「西文优先」（对标 Readest）
 * 旧链序：`[首选] → [CJK 指定] → [候选池(混排)] → [CJK 兜底栈] → 通用族`
 * 新链序：`[首选] → [西文候选池] → [CJK 指定] → [中文候选池] → [CJK 兜底栈] → 通用族`
 *
 * 为什么把「CJK 指定字体」挪到西文池**之后**（Readest 放在首选之后）：
 *   浏览器按**字符**逐个回退。若西文首选字体本机没装，而中文槽排在西文池前面，
 *   英文会被中文字体的**拉丁字形**接走 —— 正是本次要消灭的病根。
 *   放到西文池之后，英文字符必然先命中某个西文候选
 *   （Georgia / Times New Roman / Helvetica / Arial 四大装机必备，命中率≈100%），
 *   汉字则跳过整条西文段（西文字体无汉字字形）落到中文槽。
 *
 * 为什么每条链都要带 CJK 兜底：英文衬线字体（Georgia/Literata）**没有汉字字形**，
 * 若链尾只有 `serif`，浏览器会用系统默认衬线渲染中文（macOS 上是 Songti SC，
 * Windows 上是 SimSun，观感参差）；显式带 CJK 兜底栈可保证跨平台一致。
 * 等宽链同理——Fira Code 等西文等宽字体同样缺汉字字形。
 *
 * @param serif 衬线链首选字体（空=不指定，走候选池）
 * @param sansSerif 无衬线链首选字体
 * @param monospace 等宽链首选字体
 * @param defaultCJKFont 中文字体（插入西文段之后；空=自动配对内置字体）
 */
export function buildFontFamilyLists(
  serif: string,
  sansSerif: string,
  monospace: string,
  defaultCJKFont: string
): FontFamilyLists {
  // 2026-11-13：中文字体槽改为「按分类自动配对」
  //   空值（历史默认）/ __auto__ → 衬线链用内置思源宋体、无衬线链用内置思源黑体。
  //   旧行为是空值 = 不插入，汉字落到候选池第一名（霞鹜文楷），
  //   于是「切换到无衬线」只换英文、中文纹丝不动 —— 用户反馈「选什么都没反应」。
  const cjkSerif = resolveCjkFamily(defaultCJKFont, "serif");
  const cjkSans = resolveCjkFamily(defaultCJKFont, "sans");

  // 衬线链
  const serifChain = composeChain([
    ...(serif ? [q(serif)] : []),
    ...SERIF_LATIN_PRESETS.filter((f) => f !== serif).map(q),
    ...(cjkSerif && cjkSerif !== serif ? [q(cjkSerif)] : []),
    ...CJK_SERIF_PRESETS.filter((f) => f !== serif && f !== cjkSerif).map(q),
    ...CJK_FALLBACK_LIST.map(q),
  ], "serif");

  // 无衬线链
  const sansSerifChain = composeChain([
    ...(sansSerif ? [q(sansSerif)] : []),
    ...SANS_SERIF_LATIN_PRESETS.filter((f) => f !== sansSerif).map(q),
    ...(cjkSans && cjkSans !== sansSerif ? [q(cjkSans)] : []),
    ...CJK_SANS_SERIF_PRESETS.filter((f) => f !== sansSerif && f !== cjkSans).map(q),
    ...CJK_FALLBACK_LIST.map(q),
  ], "sans-serif");

  // 等宽链：不插 CJK 指定字体（中文正文不该用等宽），但仍带 CJK 兜底
  // 保证代码注释里的中文有字形；ui-monospace 让 macOS/Windows 走系统最优等宽。
  const monospaceChain = composeChain([
    ...(monospace ? [q(monospace)] : []),
    ...MONOSPACE_FONT_PRESETS.filter((f) => f !== monospace).map(q),
    "ui-monospace",
    ...CJK_FALLBACK_LIST.map(q),
  ], "monospace");

  return {
    serif: withDigitFix(serifChain),
    sansSerif: withDigitFix(sansSerifChain),
    monospace: monospaceChain,   // 等宽链不修数字（代码对齐依赖等宽字形）
  };
}

/** 三条链输出为 CSS 变量（供 body / 代码块 / EPUB 内联关键词替换引用） */
export function fontVariableStyles(lists: FontFamilyLists): string {
  return `:root {
  --reword-serif: ${lists.serif};
  --reword-sans-serif: ${lists.sansSerif};
  --reword-monospace: ${lists.monospace};
}`;
}

/**
 * 字重变量（2026-11-01，对标 Readest 的 `--font-weight`）。
 *
 * ## 为什么需要
 * 书籍 CSS 里大量写 `font-weight: normal`（作者的「常规字重」声明）。
 * 我们的字重设置此前只作用在 `body` 上，而 **CSS 继承规则决定了元素自身的声明
 * 永远赢过继承值** ⇒ 书籍写了 `font-weight: normal` 的段落完全不受用户字重设置影响，
 * 字重滑块对这些段落形同虚设。
 *
 * ## 怎么做
 * 把书籍样式表里的 `font-weight: normal` **重写**成 `var(--reword-font-weight)`
 * （见 reader-font-classify.ts 的 rewriteFontWeightInDocument），
 * 于是「作者的 normal」变成「用户的字重」，滑块真正贯穿全书。
 * 书籍写死的 `bold / 700` 等**不重写** —— 那是标题层级的语义，不该被字重滑块抹平。
 *
 * 默认值 400 ≡ normal ⇒ 用户没动过滑块时，重写前后观感完全一致。
 */
export function fontWeightVariableStyles(weight = 400): string {
  const w =
    typeof weight === "number" && Number.isFinite(weight) && weight >= 100 && weight <= 900
      ? Math.round(weight)
      : 400;
  return `:root {
  --reword-font-weight: ${w};
}`;
}

/**
 * 跟随思源 / 自定义模式：用传入字体栈（宿主栈 + CJK 兜底）定义 --reword-* 三链变量。
 *
 * 2026-09-02 修复（Bug：跟随思源 + 强制覆盖书籍字体 对某些书无效）：
 * 分类模式靠 applyFontKeywordRewrite() 把书内通用族关键词（serif/sans-serif/monospace）
 * 重定向到 var(--reword-*)，从而覆盖「不在 p/li/blockquote 内、用 div/span 布局」的正文。
 * 但该函数此前仅在 fontMode==="classified" 调用，--reword-* 也只在分类模式定义；
 * 跟随思源 / 自定义模式既没调用、变量也未定义 → 这类书漏覆盖。
 * 此处让非分类模式也能注入 --reword-*（与分类同源语义），配合 ReaderView 在开启
 * overridePublisherFont 时同样跑关键词重写，使跟随思源与分类的覆盖能力一致。
 * 等宽链补一个 monospace 兜底，避免代码块失去等宽特性。
 */
export function fontVariableStylesFromStack(stack: string): string {
  // 2026-09-29 P0：--reword-monospace 改为真等宽链（此前 = 正文栈+monospace，
  // 书内 monospace 关键词重写后会落到楷体——代码对齐/等宽全失）。
  const mono = MONO_STACK;
  return `:root {
  --reword-serif: ${stack};
  --reword-sans-serif: ${stack};
  --reword-monospace: ${mono};
}`;
}

/**
 * 分类字体的应用段：body 走默认链，代码类元素走等宽链。
 *
 * 代码块选择器覆盖 EPUB 常见写法：原生 <pre>/<code>/<kbd>/<samp>/<tt>
 * + 常见 class（.code / .monospace / .programlisting / .highlight）。
 * 用 !important 压过书籍内联字体（内联 style specificity 1,0,0,0）。
 */
export function classifiedFontStyles(defaultFamily: ReaderStyleDefaultFontFamily): string {
  const body = defaultFamily === "sans-serif" ? "var(--reword-sans-serif)" : "var(--reword-serif)";
  return `body {
  font-family: ${body} !important;
}
pre, code, kbd, samp, tt,
.code, .monospace, .programlisting, .highlight, .hljs {
  font-family: var(--reword-monospace) !important;
}`.trim();
}

/**
 * 触屏正文策略（2026-10-25 移动端适配 A3/C2）
 * ------------------------------------------------------------------
 * - `-webkit-touch-callout: none`：屏蔽 iOS 系统长按菜单（拷贝/分享/全选），
 *   避免它叠在自绘划词工具栏上互相打架。桌面无此概念，零影响；
 *   Android Chrome 部分版本不识别 —— 不阻塞主链路，真机实测兜底。
 * - `overscroll-behavior: contain`：正文滚到头/底不把滚动链传给宿主
 *   （移动端阅读页在 Dialog 里，不 contain 会拖动整个弹窗晃动）。
 *   分页模式（横向 transform 翻页）不滚动，此规则无副作用。
 */
export function touchPolicyStyles(): string {
  return `html, body {
  -webkit-touch-callout: none;
  overscroll-behavior: contain;
}`.trim();
}

/**
 * 主样式生成器：把现有 buildStyles() 的内容 + EPUB 排版增强 CSS 拼成完整字符串。
 *
 * @param settings ReaderStyleInput
 * @param preset 主题预设 {bg, fg, fg2}
 * @param lineWidthPreset 行宽预设 {padding}
 * @param fontCss 来自 fontCss() 的 @font-face 段（不含 body { font-family }，避免与 fontFamilyStack 冲突）
 * @param fontFamilyStack 完整 font-family 栈（由 ReaderView 组装，含用户字体 + CJK fallback）
 * @returns 完整 CSS 字符串（可传入 foliate view.renderer.setStyles()）
 */
export function buildReaderStyles(
  settings: ReaderStyleInput,
  preset: { bg: string; fg: string; fg2: string },
  lineWidthPreset: { padding: string },
  fontCss: string,
  fontFamilyStack: string,
  siyuanVars?: SiyuanThemeVars,
  /**
   * 宿主当前明暗（2026-10-07）。
   * 仅在 `themeMode === "auto"` 时参与判定 —— 显式 light/dark 不看它。
   */
  sysDark = false
): string {
  const o = deriveStyleOutput(settings, preset, lineWidthPreset, sysDark);
  // 与 bodyStyles 内 darkOverride 同源：用户开启覆盖，或背景本身是深色（深底深字必须救）
  const overrideBooks = settings.overrideBookColor === true || isColorDark(o.bg);

  // 字体链构建：2026-10-07 起 `custom` 是它们的唯一开关
  // （原先是 `classified`，随「分类」档并入「自定义」而更名，见 ReaderFontMode 注释）
  const lists =
    settings.fontMode === "custom" || settings.fontMode === "classified"
      ? buildFontFamilyLists(
          settings.serifFont ?? "",
          settings.sansSerifFont ?? "",
          settings.monospaceFont ?? "",
          settings.defaultCJKFont ?? ""
        )
      : null;

  // 字体段：
  // - 自定义模式输出「三条链变量 + body/代码块应用」（该模式自带覆盖语义，维持原状）
  // - 其余模式输出双态 body 栈（overrideFont 决定 !important+revert 还是 :where 零特异性）；
  //   若开启「强制覆盖书籍字体」，再注入 --reword-* 变量，使 applyFontKeywordRewrite
  //   能把书内 serif/sans-serif/monospace 关键词重定向（monospace 现为真等宽链）。
  //
  // 2026-10-07：删掉 `settings.fontMode !== "system"` 判断 —— 「系统默认」档已砍，
  //   老设置档里残留的 "system" 会走到这里且 lists 为 null，
  //   原本被这个判断排除在 --reword-* 注入之外；现在统一注入（对 system 档无害，
  //   因为它用的是宿主栈，语义与follow-siyuan 一致）。
  const overrideFont = settings.overridePublisherFont !== false;
  let fontSegments: string[];
  if (lists) {
    fontSegments = [
      fontVariableStyles(lists),
      classifiedFontStyles(settings.defaultFontFamily ?? "serif"),
    ];
  } else {
    fontSegments = [fontFamilyStyles(fontFamilyStack, overrideFont)];
    if (overrideFont) {
      fontSegments.push(fontVariableStylesFromStack(fontFamilyStack));
    }
  }

  // 译文字体栈：分类模式下用正文默认链，保证译文与正文视觉同源
  const translationStack = lists
    ? settings.defaultFontFamily === "sans-serif"
      ? lists.sansSerif
      : lists.serif
    : fontFamilyStack;

  // 2026-10-06 Readest 同思路：段落级排版由 overrideBookLayout 统一门控。
  // 开启（默认）→ 清洗书籍脏排版值 + 用户设置以 !important 施加；
  // 关闭 → 只保留颜色/字号/字体族/容器横向对齐，排版权交还书籍。
  const overrideLayout = settings.overrideBookLayout !== false;

  const parts = [
    // 2026-10-07：滚动条低调化（深色下亮灰滚动条 = 一条刺眼白线）。
    // 放在最前是保证它不被后续段覆盖；它只碰 html / 滚动条伪元素，互不冲突。
    scrollbarStyles(),
    // 2026-10-25 移动端适配 A3/C2：触屏正文策略（紧跟滚动条段，同为 html/body 级）。
    touchPolicyStyles(),
    cjkAliasFontFaces() + "\n" + digitFixFaceCss() + (fontCss ? "\n" + fontCss : ""),
    uniformBlockResetStyles(),
    paragraphStyles(o),
    colorSchemeStyles(o),
    fontSizeOverrideStyles(settings.fontSize, settings.overrideBookFontSize !== false),
    // 2026-10-07 接通 minFontSize：放在压平段**之后**，让小字下限钳制赢过
    // 「压平成正文字号」那条规则（详见 minFontSizeStyles 的 :is() 说明）。
    minFontSizeStyles(settings.minFontSize ?? 0, settings.fontSize),
    inlineOverrideStyles(),
    codeFontStyles(overrideFont),
    legacyFontSizeStyles(),
    focusModeStyles(settings.focusMode === true),
    // 2026-10-07：接「显示原文」开关（对标 Readest）。
    // 传 undefined 时按「显示原文」处理（默认口径不变，老用户无感）。
    bilingualStyles(
      translationStack,
      o.fg,
      settings.translationFontSize ?? 0.62,
      settings.bilingualShowSource !== false,
      settings.bilingualHoverShow === true,
    ),
    headingStyles(),
    quoteStyles(),
    listStyles(),
    figureStyles(o),
    bodyStyles(o, settings),
    // 2026-10-07 接通两个此前完全失效的开关（执行层零消费点）：
    //  · invertImagesInDark —— 只在**深色**下生效（浅色下反色毫无意义），
    //    所以额外用 isDark 门控：用户在浅色下开着它也不该被反色。
    //  · overrideBookColor 已在 bodyStyles 内部接入（它需要 o.fg/fg2）。
    // 深色判据用 `o.colorScheme`（deriveStyleOutput 内部已算好的最终明暗），
    // 而不是自己重算一遍 —— 避免两处判据分叉出不同结果。
    settings.invertImagesInDark === true && o.colorScheme === "dark"
      ? invertImagesInDarkStyles(true)
      : "",
    textStyles(settings.text, overrideLayout),
    // 2026-11-01：字重变量（--reword-font-weight）。
    // 必须**所有字体模式**都注入：书籍 CSS 里的 `font-weight: normal` 会被重写成
    // var(--reword-font-weight)，变量缺失时整条声明失效 ⇒ 标题的粗体会被抹平。
    fontWeightVariableStyles(settings.text?.fontWeight ?? 400),
    // 2026-10-07 接通两个此前完全失效的开关：
    //   textAlign（原先硬编码 justify，用户关不掉）
    //   hyphenate（原先无条件 auto，且总开关也管不住）
    paragraphLayoutStyles(
      settings.paragraph,
      overrideLayout,
      settings.lineHeight,
      settings.textAlign !== false,
      // 2026-10-09：段间距改 px 需要当前字号作换算基准
      settings.fontSize,
    ),
    // 2026-10-07：把「跟随思源边距」的运行时缓存传进去。
    // 开关关闭时传 null，layoutMarginStyles 会回落到 widthPct 换算的百分比。
    //
    // 类型断言说明：layoutMarginStyles 的 input 里四个边距字段是**必填 number**，
    // 而 `ReaderStyleInput.layout` 是可选的 partial（老设置档可能整块缺失）。
    // 运行时那些缺省值由 layoutMarginStyles 内部的 `?? 32/44/16/16` 兜底，
    // 断言在这里是安全的 —— 断言掉的只是「必填」这个编译期约束，不是实际语义。
    layoutMarginStyles({
      ...(settings.layout ?? {}),
      followSiyuanMargin: settings.layout?.followSiyuanMargin === true,
      sideMarginPx:
        settings.layout?.followSiyuanMargin === true ? settings.sideMarginPx ?? null : null,
    } as Parameters<typeof layoutMarginStyles>[0]),
    ...fontSegments,
    linkStyles(o, { overrideBooks, linkColor: siyuanVars?.link }),
    codeStyles(),
    colorSchemeStyles(o),
    wordWrapStyles(overrideLayout, settings.hyphenate === true),
    // 2026-10-06 竖排：注入 writing-mode 即触发引擎全套竖排布局（须在排版段之后，
    // 让本段对 line-height/text-indent/text-align 的覆盖赢过横排段）。
    // 竖排下首行缩进改走 --rwt-vertical-indent（em 数），因为 text-indent 在竖排无位移。
    settings.verticalWriting === true
      ? `:root { --rwt-vertical-indent: ${settings.paragraph?.textIndent ?? 0}; }\n` +
        verticalWritingStyles(true)
      : "",
    // 2026-10-07 对标 Readest：选区色。
    // 浅色下返回空串（用浏览器原生），暗色给主色 40%。
    // isEink 暂传 false —— 本项目没有墨水屏判定（思源移动端非墨水屏主力场景），
    // 保留参数是为了将来接入时不用改签名。
    // 2026-12-01：明暗直取 o.isDark —— 「跟随主题」档的深浅由宿主决定，
    // 不能再按 THEME_PRESETS 里的占位色判（深色宿主会被误判成浅色）。
    selectionStyles(settings.theme, false, o.isDark),
  ];
  // 思源调色板桥接块须在所有 var() 使用之前声明；仅当传入 siyuanVars 才前置，避免空字符串留下多余换行
  const bridge = siyuanVars ? siyuanVarBridgeStyles(siyuanVars) + "\n" : "";
  return bridge + parts.join("\n");
}

/* ================= 各段 CSS（可独立测试） ================= */

/**
 * 滚动条低调化（2026-10-07）。
 *
 * ## 背景
 * 滚动模式（`flow="scrolled"`）下 foliate 的 `#container` 是 `overflow: auto`
 * （`paginator.js:1470`），内容高过容器就出滚动条。
 * macOS 的 overlay 滚动条默认亮灰 `#a0a0a0`（真机采样 rgb(160,160,160)）——
 * 在深色书页上就是一条刺眼白线。
 *
 * ## 为什么注入在这里而不是宿主样式
 * 滚动容器 `#container` 是 foliate 元素内部，**不属于宿主页面的 light DOM**，
 * 宿主的 `::webkit-scrollbar` 规则够不到它。foliate 又是 vendored 文件
 * （改它升级会丢）。唯一稳定的通路是 `view.renderer.setStyles(buildStyles())`
 * —— 它会把这段 CSS 注入 foliate 的样式表，对 `#container` 生效。
 *
 * ## 为什么同时给宿主也留一份
 * `scrollbar-color` / `scrollbar-width` 是继承属性，宿主侧的滚动容器
 * （设置弹窗等）也需要压低对比度，故两份都给。
 */
export function scrollbarStyles(): string {
  return `html { scrollbar-width: thin; scrollbar-color: rgba(128,128,128,.45) transparent; }
html::-webkit-scrollbar { width: 8px; height: 8px; }
html::-webkit-scrollbar-track { background: transparent; }
html::-webkit-scrollbar-thumb {
  background: rgba(128,128,128,.45);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
}
html::-webkit-scrollbar-thumb:hover { background: rgba(128,128,128,.7); background-clip: content-box; }`.trim();
}

/**
 * color-scheme + **主题底色变量**（2026-10-09 新增底色变量）
 *
 * `--theme-bg-color` 是 foliate 内核读取主题底色的**唯一通道**。它有三处消费点：
 *   ① `paginator.js:1250` —— 放大镜（loupe）背板底色
 *   ② `paginator.js:1857` —— `#readBackgroundStyle`，分页模式下的页面背景解析
 *   ③ `paginator.js:2596` —— `#vtSetup`，分层翻页动画层底色
 *
 * ⚠️ 2026-10-09：翻页动画 UI 整组删除后，翻页固定走朴素推移（`turn-style=""`），
 *   **不再走 View Transitions**，第③ 个消费点实际不会触发。
 *   但 ①② 仍然生效（放大镜与分页背景每天都用），所以这个变量**必须保留**。
 *
 * 为什么不能直接用 `html { background-color }` 代替：
 * foliate 读的是**自定义属性**不是 `background-color`，
 * 且书可以自带背景把它覆盖掉（Readest 也踩过这个，见其 style.ts 的
 * `background` 简写重置问题）。变量是独立通道，不受书的 CSS 影响。
 *
 * 为什么用 `o.bg` 而不是 `preset.bg`：
 * `o.bg` 是 `deriveStyleOutput` 做完**明暗适配后**的最终值
 * （`return { bg: adapted.bg, … }`）——
 * 用户选「杏仁黄」+ 深色模式时，`adapted.bg` 是深棕 `#3f2f12`，
 * 而 `preset.bg` 仍是浅色杏仁。用后者会让深色模式下的底色又变浅。
 *
 * 对齐 Readest `utils/style.ts:327`：`html { --theme-bg-color: ${bg}; }`。
 */
export function colorSchemeStyles(o: ReaderStyleOutput): string {
  // ⚠️ `o.bg` 为空时**不输出这个变量** ——
  // 让 foliate 按原逻辑退回 Canvas，好过输出一个错的颜色。
  const bgVar = o.bg ? `--theme-bg-color: ${o.bg};` : "";
  return `:root { color-scheme: ${o.colorScheme}; ${bgVar} }`;
}

/**
 * 字号覆盖段（2026-08-27 修复「字号设置无效」）
 *
 * 根因（用户书《Nate the Great on the Owl Express》实测）：
 * - 书的 CSS 在段落 class 上写死绝对字号：p.k_nonindent_lh { font-size: medium }
 * - CSS 关键字 medium 是「浏览器默认字号」（≈16px），**不随 html 根字号缩放**；
 *   且 p.k_nonindent_lh 特异性 (0,1,1) 高于 html (0,0,1)。
 * - 旧实现只输出 html { font-size: Xpx }，对这类书完全无效 → A+/A- 无反应。
 *
 * 修复策略（flatten=true 时）：
 * 1. body { font-size: Xpx !important } —— !important 压过书籍非 important 声明（与特异性无关）
 * 2. p/li/blockquote/div 等正文容器 font-size: inherit !important —— 压平书籍在
 *    元素/class 上的写死字号，最终全部回到 body 的 Xpx
 * 3. 标题 h1-h6 不在压平列表（headingStyles 已有 em 相对值，随 body 等比缩放）；
 *    figcaption 不压平（figureStyles 的 0.85em 相对值保留）
 *
 * flatten=false 时仅输出 html 根字号（保留书籍原排版，行内 span 仍被 inlineOverrideStyles 压制）。
 */
export function fontSizeOverrideStyles(fontSize: number, flatten: boolean): string {
  const base = `html { font-size: ${fontSize}px; }`;
  if (!flatten) return base;
  return `${base}
body { font-size: ${fontSize}px !important; }
p, li, blockquote, div, dd, dt, td, th {
  font-size: inherit !important;
}`.trim();
}

/**
 * 最小字号下限钳制（2026-10-07 接通，此前 `minFontSize` 只有 schema/类型/默认值，
 * 执行层零消费点 —— 用户改它什么都不变）。
 *
 * ## 为什么需要它
 * `fontSizeOverrideStyles(flatten=true)` 会把书籍写在 p/li/blockquote 上的写死字号
 * 全部压平成 `inherit`（= 正文字号）。压平保证了「A+/A- 全局生效」，
 * 代价是**图注/脚注/版权页这类天然小字也被拉成正文大小，视觉层级全丢**。
 *
 * ## 钳制语义（与 Readest 的 minimumFontSize 一致）
 * 不是「把正文缩小」，而是给小字一个**下限**：
 *   实际字号 = max(正文字号 × 0.82, minFontSize)
 * - 正文字号大（如 28px）→ 0.82em = 23px 已超过下限 → 小字保持原有比例，不干预；
 * - 正文字号小（如 14px）→ 0.82em = 11.5px 低于下限 15px → 抬到 15px，可读。
 * 这样「最小字号」是一个**真下限**而非另一个正文字号，两项语义不打架。
 *
 * ## 为什么用 :is() 包一层
 * `fontSizeOverrideStyles` 的压平选择器是 `p, li, div …`，脚注正文正是 `<p>`，
 * 特异性 (0,0,1) 会与本段的小字规则打平（且双方都带 !important）。
 * `:is(...)` 把特异性提到 (0,1,0)，让小字钳制稳定赢过压平 ——
 * 否则脚注会随正文字号一起被压平，本段形同虚设（又是一次「设了不生效」）。
 *
 * @param minFontSize 下限 px；≤0 时不输出任何规则（视为不启用钳制）
 * @param fontSize   正文字号；传入时把下限夹到不超过正文，
 *                    否则用户把正文调到 12px / 下限留 20px 会得到「小字比正文大」的倒挂。
 */
export function minFontSizeStyles(minFontSize: number, fontSize?: number): string {
  let min = Math.round(Number(minFontSize) || 0);
  if (min <= 0) return "";
  if (typeof fontSize === "number" && Number.isFinite(fontSize)) {
    min = Math.min(min, Math.round(fontSize));
    if (min <= 0) return "";
  }
  //上标下标刻意不纳入：它们靠 vertical-align 定位，钳到下限会盖住正文行。
  const small = [
    "figcaption",
    ".caption",
    ".figure-caption",
    ".footnote",
    ".fn",
    ".footnotes",
    ".note",
    ".note-text",
    ".endnote",
    ".copyright",
    "small",
    "aside",
    "[epub|type~='footnote']",
  ].join(", ");
  return `:root { --reword-min-font-size: ${min}px; }
:is(${small}) {
  font-size: max(var(--reword-min-font-size), 0.82em) !important;
}`.trim();
}

/**
 * 2026-08-31 v1.4.5 P4.2：选区 / 搜索高亮样式（思源主题联动 + 书内主题色温调节）。
 *
 * 关键设计：
 *  - 选区色基底 = 思源 `--b3-theme-primary`（25% 透明）：用户切换思源主题时实时跟随
 *  - 文本色 `inherit`：不破坏书内主题（sepia 主题用暖色时，选区文字仍是书色不被选区色覆盖）
 *  - color-mix()：现代 CSS 推导（透明 + 主色），不支持的浏览器降级到 --reword-selection-bg 预计算 rgba
 *  - 书内主题色温调节：sepia 主题选区色变暖（米黄），dark 主题选区色提亮（更显），auto 跟思源
 *  - PDF 选区由 pdfjs 自带 AccentColor 处理，**不**被本样式覆盖（pdfjs 选择器在 vendor CSS 中更具体）
 *
 * 联动矩阵：
 *   思源 Light + 书 light    → 选区 = 蓝 25%（你截图里 pancakes 的色就是这种，巧合）
 *   思源 Light + 书 sepia   → 选区 = 暖米黄 30%（`color-mix` 派生）
 *   思源 Dark  + 书 dark     → 选区 = 亮蓝 30%（color-mix 衍生）
 *   思源自定义主色           → 选区 = 自定义色 25%
 *
 * @param theme 配色档（"follow" + `NEO_PALETTE_KEYS`，见 reader-settings.ts）。
 *              精选档的静态颜色都是浅色，
 *              深色需求由调用方传 `isDarkOverride` 表达，别再靠档名猜。
 */
/** 某配色是否深色（按预设 bg 的实际亮度，相对亮度 < 0.5 判深） */
function isThemeDark(theme: string): boolean {
  const preset = THEME_PRESETS[theme as keyof typeof THEME_PRESETS];
  return preset ? isColorDark(preset.bg) : false;
}

/**
 * 选区底色样式。
 *
 * ## 2026-10-07 对标 Readest（`utils/style.ts:336`）
 *
 * Readest 的条件是**三选一**，不是无条件覆盖：
 * ```js
 * isEink ? 电子墨水屏样式 : isDarkMode ? 主色40% : ''
 * ```
 * ⇒ **浅色模式下它完全不干预选区色**，交给浏览器原生。
 * 这才是「选中底色很浅、且不是设计色」的正解：
 * 浏览器原生选区色会跟随系统/平台，浅色下几乎不可见，符合「划词只是辅助」的定位。
 *
 * 我们此前**无条件覆盖**，且用 `color-mix(主色 50%, transparent)` ——
 * `transparent` 在 CSS 里等于 `rgba(0,0,0,0)`，与主色插值得到**中性灰**，
 * 叠在浅底上就成了截图里那种「非常浅的深灰」。既不是设计要的蓝，也不是原生色。
 *
 * ## 现在
 * - 浅色：**完全不输出**（同 Readest）
 * - 暗色：主色 40%（同 Readest）
 * - 墨水屏：反色（前景/背景互换）—— 墨水屏上原生选区色几乎不可辨
 *
 * @param theme 当前配色（决定明暗）
 * @param isEink 是否电子墨水屏
 */
export function selectionStyles(
  theme: string = "auto",
  isEink = false,
  /**
   * 明暗直取（2026-12-01 新增）。
   *
   * 为什么需要：`theme` 只能按静态色板判深浅，而「跟随主题」档的预设是一份占位色，
   * 真实底色取决于宿主 —— 深色 Neo 下会被判成浅色 → 不输出选区色 → 靠浏览器原生（几乎看不见）。
   * 由调用方把 `deriveStyleOutput().isDark`（已含跟随/适配结果）传进来即可。
   * 缺省时保持旧行为（按色板判）。
   */
  isDarkOverride?: boolean
): string {
  // 深色判定：按预设 bg 的实际亮度算，**不按名字硬编码列表**。
  // 色板会增减，硬编码档名（曾经的 ["night","dark"]）会在换色板时静默漏判 ——
  // 深色底上用浏览器原生选区色几乎不可见。2026-12-01 色板收敛后，
  // 深色全部来自 `preset.dark` 或宿主，故实参一律由调用方传 isDarkOverride。
  const isDark = isDarkOverride ?? isThemeDark(theme);

  // 浅色 → 刻意返回空串：不用选区色，交给浏览器原生（同 Readest）
  if (!isDark && !isEink) return "";

  // 电子墨水屏：反色。墨水屏上低对比的选区底色基本看不见，
  // 必须前景/背景互换才读得出选中了什么（与 Readest getEinkSelectionStyles 同）。
  if (isEink) {
    return `
::selection {
  color: var(--rwd-page-bg, #fff);
  background: var(--rwd-page-fg, #1c1c1e);
}
::-moz-selection {
  color: var(--rwd-page-bg, #fff);
  background: var(--rwd-page-fg, #1c1c1e);
}`;
  }

  // 暗色：主色 40%。只设 background、保留各元素自己的文字色
  //（否则 pdf.js 的透明文字层会被压成前景色 —— Readest 注释里点名过这个坑）。
  return `
::selection {
  background: var(--reword-selection-bg, rgba(15, 107, 255, 0.4));
  color: inherit;
}
::-moz-selection {
  background: var(--reword-selection-bg, rgba(15, 107, 255, 0.4));
  color: inherit;
}`;
}

/**
 * body 主题（背景 / 文字色 / 行高 / 行宽 padding）
 * **不输出 font-family**，由 fontFamilyStyles() 单一职责管理。
 * 这样能避免与 fontCss() 注入的宿主字体（如「霞鹜文楷」）冲突。
 */
export function bodyStyles(o: ReaderStyleOutput, settings: ReaderStyleInput): string {
  // 2026-10-27 深色强制提亮：按**解析后的实际背景亮度**判深（isColorDark(o.bg)，
  // 不按主题名硬编码——新增配色都能正确判定）。深色主题下书籍 CSS 写死
  // 的黑字（如 Calibre 转换书在段落 class 上 color:rgb(0,0,0)）会「深底深字」，
  // 此时无论开关如何都自动启用书籍颜色覆盖（黑字→主题浅色）；
  // 浅色背景该值为 false，行为与旧版完全一致（尊重书籍配色）。
  const darkOverride = settings.overrideBookColor === true || isColorDark(o.bg);
  return `
/* === 搜索高亮：主色 70% 透明（更深更显眼，与 40% 选区色错开） === */
mark.reword-search-hit,
.reader ::mark.reword-search-hit {
  background: var(--reword-search-highlight, rgba(15, 107, 255, 0.7));
  color: inherit;
  padding: 0 1px;
  border-radius: 2px;
}
body {
  background: ${o.bg} !important;
  color: ${o.fg} !important;
  line-height: ${settings.lineHeight} !important;
}${bookColorOverrideStyles(darkOverride, o)}`.trim();
}

/**
 * 书籍自带颜色覆盖（2026-10-07 接通，此前 `overrideBookColor` 只有
 * schema / 类型 / 默认值三处声明，执行层**零消费点** —— 开关能点能存，
 * 什么都不会发生）。
 *
 * ## 为什么默认「覆盖」（true 语义下的常态）
 * `bodyStyles` 无条件写 `body { color: X !important }`，但那只管body 自身。
 * EPUB 书籍通常在**段落 class、标题、引用块**上写死颜色（`p.k_indent{color:#333}`），
 * 这些是**子元素直接声明**，body 的继承管不到 ⇒ 深色主题下会出现
 * 「深底 + 深色字」这种读不了的情况。
 *
 * ## 为什么用「不覆盖」作为开关的**关闭态**语义
 * 开关名叫「覆盖书籍颜色」：
 *   ·开启（本函数收到 true）→ 额外施加一层，把书籍各处颜色**统一拉回主题色**
 *   · 关闭（false）→ 只保留 body 那层，尊重书籍自己的配色
 * 也就是说**默认值应为 true**（夜间可读性优先），这里显式写出来以免歧义。
 *
 * @param enable 是否覆盖书籍写在子元素上的颜色
 * @param o主题输出（取fg / fg2 作为替代色）
 */
export function bookColorOverrideStyles(enable: boolean, o: { fg: string; fg2: string }): string {
  if (!enable) return "";
  return `
/* ── 覆盖书籍颜色（开关开启）──
   书籍常在段落 class / 标题 / 引用块上写死颜色，那些是子元素直接声明、
   body 的继承管不到 ⇒ 深色主题下会出现「深底深字」。
   这里用 :is() 提高特异性，压过书籍的 (0,1,0) 段落级声明。 */
html body :is(p, li, dd, dt, blockquote, h1, h2, h3, h4, h5, h6, figcaption, td, th,
aside, span, b, strong, em, i, u, s,
[role="doc-footnote"], [role="doc-endnote"], [role="doc-note"], [role="definition"]) {
  color: ${o.fg} !important;
}
/* 次级文本（图注/版权页）用弱一档的颜色，保留层级差
   （aside/脚注内容放上面主色档：脚注是要读的正文，用弱色会重演「太暗看不清」）
   🔴 2026-10-27 补 span/b/em 等行内元素：Calibre 转换书的「标题」常是
   span.calibre25 + 逐字 <b class=calibreN> 拼的（如《打造第二大脑》「信息抓取标准」），
   黑色挂在 span 类上 —— 只列块级元素时 span 链继承的黑色原样漏过来，
   表现为「正文亮了、标题照样黑」。span 放主色档而非弱色档：标题是要读的。 */
html body :is(figcaption, small, .footnote, .footnote p) {
  color: ${o.fg2} !important;
}
/* 链接**不**在这里拉回前景色（2026-11-04 对标 Readest）：
   Readest 的 overrideColor 只作用于 p/div/span 等文本容器，a 元素单独保留主色调，
   否则链接与正文同色，"Go to 12." 这类游戏书跳转就看不出可点。
   链接配色统一由 linkStyles() 负责（它在 bodyStyles 之后输出，可覆盖本书规则）。 */`.trim();
}

/**
 * 深色主题下图片反色（2026-10-07 接通；2026-11-19 改为「仅白底图」）。
 *
 * ## 为什么需要
 * 夜间阅读时，EPUB 里的**白底插图**（书封、照片、示意图）在深色页面上
 * 是一块刺眼的白斑 —— 这是深色阅读最常见的视觉干扰。
 *
 * ## 为什么不再全员反色
 * 旧实现给 `img, svg image` 无差别加 `invert(1) hue-rotate(180deg)`：
 * 白底示意图变暗确实不刺眼了，但**彩色插画与照片直接变负片**（用户实测
 * 水彩插图整块发灰偏色）。现在只给带 `reword-img-invert` 标记的图片上规则，
 * 标记由 ReaderView 采样图片平均亮度后添加 —— 只有接近纯白的图才反色，
 * 彩色/深色图片保持原样。SVG 无法可靠采样，一律不标记（尊重原图）。
 *
 * ## 为什么用 filter 而非 mix-blend-mode
 * `mix-blend-mode: difference` 会把**所有**像素取反，包括彩色图（红变青），
 * 适得其反。`filter: invert(1) hue-rotate(180deg)` 是社区标准解法：
 * 反色后旋转色相 180° 把颜色大致还原，只剩明暗关系被翻转。
 *
 * 局限要诚实说清：纯白扫描页/线稿图仍有轻微负片感（本来就是黑白，影响很小）；
 * 照片则完全不受影响。
 */
export function invertImagesInDarkStyles(enable: boolean): string {
  if (!enable) return "";
  return `
/* 深色下图片反色：只作用于 ReaderView 采样判定为浅底图的 .reword-img-invert */
html body img.reword-img-invert {
  filter: invert(1) hue-rotate(180deg);
  /* 反色后图片仍是「嵌入内容」，保留圆角与边框观感 */
  border-radius: 2px;
}`.trim();
}

/**
 * 单一职责的 font-family 段。
 * 由 ReaderView.svelte 的 fontCss() 拼装完整栈（含用户字体 + CJK fallback）后传入。
 *
 * 为什么独立成段：
 * - 2026-08-23 用户反馈：原 bodyStyles 自带 CJK fallback 覆盖了宿主「霞鹜文楷」
 * - CSS 后写者赢 + !important 同优先级 → 后注入的 font-family 覆盖前者
 * - 拆成独立段确保 buildReaderStyles 输出**只有一处** body font-family 声明
 */
/**
 * 正文字体族（2026-09-29 P0 字体兼容：Readest 双态覆盖开关）。
 *
 * overrideFont=true（覆盖出版商字体）：
 *   body 强制正文栈 + 全后代 `font-family: revert !important`（Readest 同款）。
 *   相比旧的「p/li/blockquote 子树 inherit」链，revert 版覆盖 **body 下所有元素**
 *   （含 div/span 布局的正文，补上 2026-09-02 那类漏覆盖），同时排除代码元素与
 *   双语译文块；revert 语义 = 回退到作者级联之前 ⇒ 继承到 body 的应用字体栈。
 * overrideFont=false（尊重书籍字体）：
 *   `:where(html body)` **零特异性**默认值 —— 书在 html/body/元素级声明的任何
 *   font-family 都能赢（此前 body !important 会把书级字体也压掉）；没写字体的
 *   元素照常继承到应用字体栈。数字修复 face（withDigitFix）两种模式都前置。
 */
export function fontFamilyStyles(stack: string, overrideFont = true): string {
  if (overrideFont) {
    const skip =
      ":not(pre, code, kbd, samp, tt, .code, .monospace, .programlisting, .highlight, .hljs, .reword-bilingual):not(pre *, code *, kbd *, samp *, tt *, .code *, .monospace *, .reword-bilingual *)";
    return `
body { font-family: ${withDigitFix(stack)} !important; }
body *${skip} {
  font-family: revert !important;
}`.trim();
  }
  return `:where(html body) { font-family: ${withDigitFix(stack)}; }`;
}

/**
 * 中文泛型字体族别名映射（2026-09-29 P0 字体兼容，Readest 同思路扩展）。
 * 中文 EPUB 常写 font-family:"Kaiti"/"仿宋"/"SimHei" 等，系统字体实际注册名
 * 不同（楷体-简/Kaiti SC/SimSun…）→ 名字对不上整段回落默认字体。
 * 每个别名 @font-face 的 family 名 = 书内高频引用名；src = 本机候选链
 * （macOS/Windows/Linux 覆盖），全部 local() 失败则该 face 无效、自动回落
 * 正文栈（零风险）。**不含在线兜底**（离线优先，外链不稳定）。
 * 主要在 overrideFont=false（尊重书籍字体）时发挥作用；override=true 时书内
 * 声明被 revert 压平，别名仅对带 !important 的书内声明生效（罕见）。
 */
export function cjkAliasFontFaces(): string {
  const face = (family: string, locals: string[]): string =>
    `@font-face{font-family:"${family}";font-display:swap;src:${locals
      .map((n) => `local("${n}")`)
      .join(",")};}`;
  const kai = ["Kaiti SC", "STKaiti", "KaiTi", "楷体", "LXGW WenKai", "LXGW WenKai GB Screen", "AR PL UKai CN"];
  const fang = ["Fangsong SC", "STFangsong", "FangSong", "仿宋", "LXGW WenKai", "Noto Serif CJK SC"];
  const hei = ["Heiti SC", "STHeiti", "SimHei", "黑体", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC"];
  const song = ["Songti SC", "STSong", "SimSun", "宋体", "Noto Serif CJK SC", "Source Han Serif SC"];
  return [
    // 楷体系
    ...["Kaiti", "KaiTi", "楷体", "STKaiti", "KaiTi_GB2312", "楷体_GB2312"].map((f) => face(f, kai)),
    // 仿宋系
    ...["FangSong", "仿宋", "STFangsong", "FangSong_GB2312", "仿宋_GB2312"].map((f) => face(f, fang)),
    // 黑体系
    ...["SimHei", "Heiti", "黑体", "STHeiti", "XiHeiti"].map((f) => face(f, hei)),
    // 宋体系
    ...["SimSun", "宋体", "STSong", "Songti"].map((f) => face(f, song)),
  ].join("\n");
}

/** 真等宽链（代码块/书内 monospace 关键词共用；CJK 兜底保证注释中文有字形） */
export const MONO_STACK =
  'ui-monospace, "SF Mono", Menlo, Consolas, "Courier New", "PingFang SC", "Microsoft YaHei", "Noto Sans Mono CJK SC", monospace';

/**
 * 代码字体独立通道（2026-09-29 P0 字体兼容，Readest 同款「随开关换边」）：
 * 覆盖开 = html body 前缀 !important（压过书内代码字体）；关 = :where 零特异性
 * （书的代码字体赢）。连字关闭防破坏代码对齐。所有字体模式可用（变量恒有定义）。
 */
export function codeFontStyles(overrideFont: boolean): string {
  const sel =
    "pre, code, kbd, samp, tt, .code, .monospace, .programlisting, .highlight, .hljs";
  return `${overrideFont ? `html body :is(${sel})` : `:where(${sel})`} {
  font-family: var(--reword-monospace)${overrideFont ? " !important" : ""};
  font-variant-ligatures: none;
}`.trim();
}

/**
 * 老式 HTML 字号标签映射（2026-09-29 P0 字体兼容，Readest 同款；em 相对正文字号）。
 * 旧版 EPUB 用 <font size="1..7"> 控制字号，浏览器 UA 默认渲染与其排版意图偏差大。
 */
export function legacyFontSizeStyles(): string {
  const map: Array<[string, string]> = [
    ["1", "0.5em"],
    ["2", "0.75em"],
    ["3", "1em"],
    ["4", "1.2em"],
    ["5", "1.5em"],
    ["6", "2em"],
    ["7", "3em"],
  ];
  return map.map(([s, size]) => `font[size="${s}"] { font-size: ${size}; }`).join("\n");
}

/**
 * 数字宽度修复（2026-09-29，Readest 式排版观感）：
 * 霞鹜文楷（LXGW WenKai）的数字字形是楷体传统宽字形——0.6em 步进、字面窄居中，
 * 连排数字（2007/1996）看起来像被拆成「2 0 0 7」（实为字形 advance，非断行/对齐问题；
 * pwid/pnum/halt 等 OpenType 特性实测均无法收窄）。修复 = 用一个 unicode-range 仅覆盖
 * U+0030-0039 的 @font-face 把数字交给比例宽系统字体（苹方/微软雅黑/Helvetica），
 * 字母与汉字不受影响（不在 range 内 → 回落正文楷体）。src 全部 local() 失败时 face
 * 无效、自动回落原字体，零风险。仅修 body 字体栈；书内代码块等自带字体不受影响。
 */
export const DIGIT_FIX_FAMILY = "RW Digit Fix";

export function digitFixFaceCss(): string {
  // local() 候选按平台覆盖：macOS 苹方 / Windows 微软雅黑 / Linux Noto Sans
  return `@font-face{font-family:"${DIGIT_FIX_FAMILY}";src:local("PingFang SC"),local("Microsoft YaHei"),local("Noto Sans CJK SC"),local("Helvetica Neue");unicode-range:U+0030-0039;}`;
}

/** 字体栈前置数字修复 face（仅当栈为非空字符串；重复前置守卫） */
export function withDigitFix(stack: string): string {
  if (!stack || !stack.trim()) return stack;
  if (stack.includes(`"${DIGIT_FIX_FAMILY}"`)) return stack;
  return `"${DIGIT_FIX_FAMILY}", ${stack}`;
}

/** 段落 p 段距 + 对齐 + 取消内联 line-height（2026-08-28 加 text-rendering 精修） */
export function paragraphStyles(o: ReaderStyleOutput): string {
  return `
p {
  /* 🔴 2026-10-09 原本写的是 \`margin: 0.6em 0\`，与paragraphLayoutStyles()
     里的 \`margin-bottom: <用户设置>\` **同时**声明纵向 margin —— 两处值不同
     （0.6em vs 0.8em），只靠特异性决出胜负。
     后果：① 规则自相矛盾，用户把段距调到 0.5em 以下会**反超**、0.6em 突然生效；
           ② 维护者看到两处都有段距，无法判断该改哪一处。
     ⇒ 现在纵向完全交给 paragraphLayoutStyles()（那里才是用户设置的真源，
       且已改为 px 单位 + 清掉书籍的 margin-top），这里只负责**横向**。
     margin-inline 是逻辑属性：竖排（vertical-rl）下会自动映射到上下，
     那正是我们需要的 —— 段距由下面那条规则单独控制。 */
  margin-inline: 0 !important;
  /* 强制清零 EPUB 书籍在段落上写的横向 padding，避免同页内不同 p
     左缘参差不齐（用户截图：图片下方段落与后续段落不在同一左边界）。
     ⚠️ 2026-10-06：此处**不再**声明 line-height / text-indent / text-align ——
     旧版写死 line-height:inherit !important + text-indent:0 !important，
     前者架空用户行距设置、后者靠注入顺序压过用户缩进滑块（脆弱）。
     三项统一交给 paragraphLayoutStyles() 按 overrideBookLayout 门控施加。 */
  padding-left: 0 !important;
  padding-right: 0 !important;
  text-rendering: optimizeLegibility !important;
}`.trim();
}

/**
 * 强制清零 EPUB 容器级横向 padding/margin（2026-09-02 绘本/图文混排版修复）。
 *
 * 问题：很多 EPUB（尤其绘本、固定版式童书）用 div/section 做左右栏或图文块，
 * 外层容器带 padding-left/margin-left，导致同页文字列左缘参差不齐。
 * 仅清零 <p> 不够，必须对容器本身动手。
 *
 * 策略：
 * - 用 `html body ...` 高特异性选择器覆盖书籍类选择器；
 * - 先统一归零，再为 blockquote/ul/ol/li/figure 恢复必要语义缩进；
 * - 不碰上下边距和纵向排版，只清横向偏移。
 */
export function uniformBlockResetStyles(): string {
  return `
html body,
html body > div,
html body > section,
html body > article,
html body > main,
html body > aside,
html body div.text,
html body div.body,
html body div.story,
html body div.page,
html body div.spread,
html body section.text,
html body section.body,
html body section.chapter,
html body article.text,
html body [class*="page"],
html body [class*="spread"],
html body [class*="chapter"] {
  margin-left: 0 !important;
  margin-right: 0 !important;
  padding-left: 0 !important;
  padding-right: 0 !important;
}
/* 恢复必须保留的语义缩进，避免误伤引用和列表 */
html body blockquote,
html body blockquote > div,
html body blockquote > p {
  margin-left: 1em !important;
  padding-left: 0.75em !important;
}
html body ul,
html body ol {
  margin-left: 0 !important;
  padding-left: 1.5em !important;
}
/* li 不清零 padding-left：list-style-position:outside 的 marker 画在 li 的
   padding 盒外侧，清零会让符号被挤到容器边缘甚至裁掉（2026-10-06 实测）。 */
html body li {
  margin-left: 0 !important;
  padding-left: 0.35em !important;
}
/* 🔴 2026-11-01：此处原有的「统一文本对齐：text-align: justify !important」
   （作用在 p/div/section/article/li/blockquote）**已整段删除**。

   为什么删：段落级 !important 会把书籍**自己声明**的对齐方式一并压平 ——
   诗、题词、版权页这些刻意居中的块会被拉成两端对齐（这正是 Readest 观感更好的
   原因之一：Readest 只在 body 层给默认值，元素自身的声明照旧生效）。
   新的对齐默认值改由 paragraphLayoutStyles() 施加在 **body 层**
   （html body { text-align: justify|start }）—— 继承给所有后代，
   元素自身的声明天然优先；再由 reader-align.ts 的 keepTextAlignment 快照
   给「刻意居中/右对齐」的块打标记，确保它们在两端对齐下依然保留原样。
   ⇒ uniformBlockResetStyles 不再需要 overrideLayout 门控（对齐已不在本段）。 */
/* 图片/题注保持居中，不被清零拉偏 */
html body figure,
html body figcaption {
  margin-left: auto !important;
  margin-right: auto !important;
  text-align: center !important;
}
/* 标题默认居中 */
html body h1,
html body h2,
html body h3,
html body h4,
html body h5,
html body h6 {
  text-align: center !important;
}`.trim();
}

/**
 * 覆盖 epub 内联 style（温和版，方案 A 配套）
 *
 * epubs 经常在 <p> 内嵌 <span style="font-size:16px;font-family:'PingFang SC'">，
 * 内联 style specificity 1,0,0,0 高于普通选择器 0,0,0,1。
 *
 * **2026-08-23 乱码根治（方案 A）重要变更**：
 * - 旧版 `font-family: inherit !important` 激进覆盖导致整链崩坏：当 body 字体栈
 *   含无效宿主字体（跨域/加载失败）时，inherit 会一级级传染无效栈 → 汉字无字形。
 * - 现在**不再覆盖 font-family / font-style / font-weight** —— 内联字体族保留
 *   epub 自带字体（正常书籍有自己的 latin+cjk 字体，且 body 栈的 CJK 兜底仍生效），
 *   只统一压制 font-size，保证字号走阅读器主题设置。
 * - 如果某本书内联 font-family 本身无效，CSS 回退机制会沿各字体名逐级找字形，
 *   最终命中 body 栈的 CJK 字体 —— 这比"强制 inherit"更健壮。
 *
 * **不修改元素 style 属性**，仅靠 CSS 优先级压过。
 */
export function inlineOverrideStyles(): string {
  return `
p span, p div, p b, p i, p em, p strong, p a,
li span, li div, li b, li i, li em, li strong, li a,
blockquote span, blockquote div, blockquote b, blockquote i,
h1 span, h2 span, h3 span, h4 span, h5 span, h6 span {
  font-size: inherit !important;
}`.trim();
}

/**
 * 【2026-09-29 P0 已废弃并入 fontFamilyStyles(stack, overrideFont)】
 * 旧实现 = p/li/blockquote 子树 font-family:inherit!important：
 * ① 漏覆盖 div/span 布局的正文（2026-09-02 那类 bug 的残留面）；
 * ② 书内对元素自带 font-family 的设计也被一律抹平。
 * 新实现见 fontFamilyStyles：Readest 式 body !important + 全后代 revert
 * （排除代码/译文块）；关闭时 :where 零特异性尊重书内字体。
 */

/** 标题层级（h1-h6）（2026-08-30 排版精修：更紧凑的层级 + 防长标题溢出） */
export function headingStyles(): string {
  return `
h1, h2, h3, h4, h5, h6 {
  /* 2026-09-29 P0 字体兼容：不再强制 font-family:inherit ——
     覆盖开时 body * revert 已统一到正文栈；关时应尊重书内标题字体。 */
  font-weight: 600 !important;
  line-height: 1.28 !important;
  letter-spacing: 0.02em !important;
  margin: 1.1em 0 0.55em !important;
  page-break-after: avoid;
  break-after: avoid;
  /* 长标题/艺术字标题换行，避免溢出阅读区（绘本封面标题常见） */
  overflow-wrap: break-word !important;
  word-break: break-word !important;
}
h1 { font-size: 1.5em !important; }
h2 { font-size: 1.32em !important; }
h3 { font-size: 1.18em !important; }
h4 { font-size: 1.08em !important; }
h5 { font-size: 1.02em !important; }
h6 { font-size: 0.95em !important; }`.trim();
}

/** 引用块 blockquote（2026-08-28 柔和化：左边线 + 微底色 + 圆角，不再整块压暗）
 *  2026-08-30 思源化：左边线/底色改用思源变量（--b3-border-color / --b3-bq-background），跟随思源外观 */
export function quoteStyles(): string {
  return `
blockquote {
  margin: 0.8em 1.5em !important;
  padding: 0.4em 1em !important;
  border-left: 3px solid var(--b3-border-color, currentColor) !important;
  background: var(--b3-bq-background, rgba(128, 128, 128, 0.06)) !important;
  border-radius: 0 4px 4px 0 !important;
  font-style: italic !important;
}`.trim();
}

/**
 * 竖排（中文竖排阅读，2026-10-06）
 *
 * 引擎侧**已经完备**，不需要插件做任何分页工作：
 * vendored `paginator.js` 的 `getDirection()` 只读 CSS `writing-mode`（不读插件配置），
 * 命中 `vertical-rl` 后分页器自动做四件事（paginator.js:851-900）：
 *   ① `column-gap` 换成上下间距（`column-gap: (marginTop+marginBottom)*1.5`）
 *   ② body 的 `max-width` 换成 `max-height`（`max-height: columnWidth`）
 *   ③ `padding` 改成上下（`marginTop*1.5 / 0 / marginBottom*1.5 / 0`）
 *   ④ 翻页方向翻转（`rtl = true`，用 horizontal-rtl 约定翻页）
 * ⇒ 插件侧只需**注入 writing-mode** + 做竖排专属的排版适配。
 *
 * ⚠️ 两个实测踩坑（无头，2026-10-06，vertical-rl + 短文本单段）：
 *  ① **竖排下 `text-indent` 完全无效**：`p` 的 `textIndent` 解析为 `32px`，
 *     但 `getBoundingClientRect().top - body.top` 恒为 `0` —— 缩进没有产生位移。
 *     原因：竖排的块流方向是水平，`text-indent` 作用于行首（垂直方向）的**行盒**，
 *     对单段不换行的情形无可见效果。中文竖排的首行缩进惯例是用
 *     **`padding-top`**（沿垂直方向推进），故此处两者都写。
 *  ② **`line-height` 在竖排下改变的是"列宽"而非"行距"**：`line-height: 1.8` 让 body
 *     宽度从 `66px` → `86px`（= 一列的宽度被撑开），因为竖排下行距 = 列间距。
 *     故竖排下把 line-height 固定为 1（正常字距），行距由 `column-gap` 控制。
 */
export function verticalWritingStyles(enabled: boolean): string {
  if (!enabled) return "";
  return `
/* ── ① 开启竖排：只需这一条，引擎即自动切换全部布局 ── */
html body {
  writing-mode: vertical-rl !important;
}
/* ── ② 行距改由 column-gap 控制，line-height 必须回到 1 ──
   竖排下 line-height 撑开的是「列宽」（实测 66→86px），不是行距。 */
html body p,
html body li,
html body blockquote,
html body dd {
  line-height: 1 !important;
}
/* ── ③ 首行缩进：竖排下 text-indent 无位移（实测 topOff 恒 0），
      改用 padding-top —— 沿垂直方向推进，符合中文竖排「起首空一格」惯例。
      值由 JS 侧按用户的首行缩进滑块注入 --rwt-vertical-indent（单位 em）。 ── */
html body p {
  text-indent: 0 !important;
  padding-top: calc(var(--rwt-vertical-indent, 0) * 1em) !important;
}
/* ── ④ 竖排下的对齐与标题 ──
   justify 在竖排里是「沿垂直方向两端对齐」，中文竖排通常不做，
   故回退到 start（顶端对齐）；标题居中在竖排里也不合适，改为不设。 */
html body p,
html body li,
html body blockquote,
html body dd {
  text-align: start !important;
}
html body h1, html body h2, html body h3,
html body h4, html body h5, html body h6 {
  text-align: start !important;
}
/* 标题竖排时按 1em 一格递进更符合中文竖排习惯 */
html body h2, html body h3 { margin-top: 0.5em !important; }
html body h4, html body h5, html body h6 { margin-top: 0.25em !important; }
/* ── ⑤ 图片/表格在竖排下按块居中，避免沿列拉伸 ── */
html body img,
html body svg,
html body table {
  max-width: 100% !important;
  margin-left: auto !important;
  margin-right: auto !important;
}`.trim();
}

/**
 * 列表 ul/ol 缩进 + 项目符号（marker）兜底
 *
 * 2026-10-06 修「段落前出现灰色空心方块」：
 * 真实脏 EPUB 常用「图标字体 + li::before{content:"\f0a7"}」自绘项目符号。
 * 该字体在书内资源里常缺失/路径失效（neutralizeBadFontFaces 只删非法 scheme，
 * 合法但 404 的不动）⇒ 私用区码位 U+E000–U+F8FF 找不到字形 ⇒ Chromium 渲染
 * .notdef「空心方框」，且因 li 无左内边距而紧贴文字，看起来像"文字被方块挤到右侧"。
 *
 * 修复（只改 CSS 兜底，不动 fontFamilyStyles）：
 * ① uniformBlockResetStyles：li 保留 0.35em 左内边距 —— list-style-position:outside
 *    的 marker 画在 li 的 padding 盒外侧，清零会让符号被挤到容器边缘。
 * ② 本函数：显式声明 list-style-type（ul/ol 分别 disc/decimal）+ li::marker 字体族
 *    兜底。书里写 list-style:none 时同特异性 !important 夺回，图标字体缺字形时
 *    marker 退回 serif 通用符号，而不是 .notdef 方框。
 *
 * 实测要点（无头，2026-10-06）：
 * - 原生 marker（disc）在 li padding 清零时**仍然可见**（A/B 截图对照），
 *   所以「符号消失」不是 padding 造成的，别再往这个方向查。
 * - 灰方块的真根因是**书里的图标字体没加载**：`body *{font-family:revert}`
 *   命中 li（字体挂在 li 上、::before 靠继承时会被 revert 掉，实测 PingFang SC）
 *   ⇒ 私用区码位 \f0a7 落到中文字体 ⇒ 无字形 ⇒ Chromium 画 .notdef 空心方框。
 *   书若把 font-family 直接写在 ::before 上则不受 revert 影响（实测）。
 */
export function listStyles(): string {
  return `
ul, ol {
  margin: 0.6em 0 0.6em 1.5em !important;
  padding-left: 1em !important;
  /* marker 兜底：书里写 list-style:none 时，这里被同特异性 !important 夺回 */
  list-style-type: disc !important;
}
ol {
  list-style-type: decimal !important;
}
li {
  margin: 0.3em 0 !important;
}
/* marker 字体族兜底：图标字体缺字形时退回 serif 通用符号，而不是 .notdef 方框 */
li::marker {
  font-family: serif !important;
}`.trim();
}

/** 图片 figure/figcaption（2026-08-30 排版精修：分页不切图、浮动图转块居中、轻阴影） */
export function figureStyles(o: ReaderStyleOutput): string {
  return `
img {
  max-width: 100% !important;
}
/* ⚠️ 2026-10-06 移除 img { height: auto !important }（真实 EPUB 实证，见下方说明）。
   它会打掉**书籍自己声明的** height —— 某些书用 <img class="height-1em"> 画项目符号，
   期望 1em 的小方块；被 height:auto 覆盖后退回图片**自然尺寸**，再被 max-width 压到
   列宽 ⇒ 渲染成巨大灰方块 + 文字被挤到右侧换行。
   实测（books/b6l8ohr.epub，OEBPS/Text/p-006.xhtml + Images/img01.png 180×180 纯灰方块）：
     改前符号 200×200px（ratio=9）；Readest 同书同图为 22×22px。
     移除本条后 ratio=1（符号高度=1em），与 Readest 一致。
   ⇒ 图片高度**交给书籍自己**；只保留 max-width 防横向溢出。

   ⚠️ 曾试过补 max-height 100% 兜底，**实测无效故未采用**：
   百分比相对父容器高度，而 foliate 分页器把 body/栏设为 height:auto
   ⇒ max-height:100% 解析失效（实测书里写死 height:800px 的图仍渲染 800px）。
   能生效的是 max-height:100vh（实测压到视口高），但那会**按视口而非版心**裁图，
   分页模式下版心常远小于视口 ⇒ 会误裁正常插图。**故宁可不做，也不引入一个错的兜底。**
   若将来要真兜底，正确做法是取 foliate 的栏宽变量算 px 值，而非用百分比。 */
figure {
  margin: 1.2em 0 !important;
  text-align: center !important;
  /* 分页模式下避免图片被栏边界切成两半 */
  break-inside: avoid;
  page-break-inside: avoid;
}
figure img {
  max-width: 100% !important;
  border-radius: 6px !important;
  box-shadow: 0 1px 6px rgba(0, 0, 0, 0.12);
}
figcaption {
  font-size: 0.82em !important;
  opacity: 0.65;
  margin-top: 0.5em !important;
  text-align: center !important;
}
/* 书籍内 float 图片强制转为块级居中，避免与正文挤在一起或被分页切断 */
img[style*="float"] {
  float: none !important;
  display: block !important;
  margin: 1em auto !important;
}`.trim();
}

/**
 * 正文链接着色（2026-11-04 对标 Readest 的 `a:any-link` 规则）。
 *
 * ## 旧行为的问题
 * 无条件输出 `a { color: var(--b3-protyle-inline-link-color) !important }`：
 * Neo 等主题把该变量定义为 `currentColor` ⇒ 链接被刷成正文色，
 * 游戏书里「Go to 12.」这种跳转完全看不出可点；同时 `!important`
 * 也压掉了书籍自带的链接配色（Readest 截图里是青绿色数字）。
 *
 * ## 现在的三段语义（与 Readest 一致）
 * - 覆盖书籍颜色（含深色背景自动启用）→ 链接统一用思源强调色 + `!important`
 *   （Readest 对块级元素拉回前景色，但**把 `a` 排除在外**单独用 primary）
 * - 深色、未覆盖 → 只把链接提亮（书籍常写死深蓝，深底上不可见）
 * - 浅色、未覆盖 → 零特异性兜底：书籍自己的链接色优先，没写色时才用强调色
 *   （不能像旧实现那样用 `!important` 把书籍配色抹平）
 */
export interface LinkStyleOptions {
  /** 与 bodyStyles 的 darkOverride 同源（用户开关 || 深色背景） */
  overrideBooks?: boolean;
  /** 已解析的链接强调色（captureSiyuanThemeVars().link） */
  linkColor?: string;
}

export function linkStyles(o: ReaderStyleOutput, opts: LinkStyleOptions = {}): string {
  const accent = (opts.linkColor ?? "").trim() || "var(--b3-protyle-inline-link-color, #185FA5)";
  // 深底上深蓝链接几乎不可见：向白色混一档（等价 Readest 深色下的 lightblue 策略）
  const themed = o.isDark ? `color-mix(in srgb, ${accent} 55%, #ffffff)` : accent;
  if (opts.overrideBooks) {
    return `html body a:any-link {
  color: ${themed} !important;
}`;
  }
  if (o.isDark) {
    return `html body a:any-link {
  color: ${themed};
}`;
  }
  // 浅色未覆盖：用 :where() 把特异性压到 0 —— 书籍自己写的链接色优先（书虫的青绿数字），
  // 书籍没写色时才落到强调色，保证任何书都有可点提示。
  return `:where(html body a:any-link) {
  color: ${accent};
}`;
}

/** 代码块 pre / code（2026-08-30 思源化：跟随思源行内代码底色 --b3-protyle-code-background） */
/**
 * 代码块（pre）与行内代码（code）样式补齐（2026-10-06）
 *
 * 改前的现状**本末倒置**：`codeStyles()` 只有一条背景色，
 * 而 txt/md 适配器（`book-adapters.ts` 内联 <style>）反而给了
 * `padding/.8em 1em` + `border-radius:6px` + `overflow-x:auto` + `font-size:.92em`
 * ⇒ **自己造的 txt/md 书比 EPUB 书好看**。本函数补齐 EPUB/图书路径。
 *
 * ⚠️ 变量只用**实测存在**于内置 daylight + midnight 的（2026-10-06 核验）：
 *   ✅ --b3-protyle-code-background、--b3-border-color、
 *      --b3-theme-on-surface-light、--b3-theme-background-light
 *   ❌ --b3-protyle-code-color **内置主题未定义** ⇒ 裸引用会让整条声明失效
 *      （无兜底 `var()` = invalid at computed-value time，不是回退默认值）
 *      ⇒ 一律带兜底，且兜底链只收敛在本段开头。
 *
 * `overflow-x: auto` 让长代码**块内横向滚动**而不是撑破页面 —— 但要注意：
 * 本项目**无全局 `box-sizing: border-box` 重置**（见 MEMORY 铁律 8），
 * pre 若同时写 width 与 padding/border 会溢出；此处不写 width，靠 max-width:100% 约束。
 */
export function codeStyles(): string {
  return `
/* ── 代码块 ── */
pre {
  background: var(--b3-protyle-code-background, rgba(128,128,128,0.08)) !important;
  border: 1px solid var(--b3-border-color, rgba(128,128,128,0.22)) !important;
  border-radius: 6px !important;
  padding: 0.8em 1em !important;
  margin: 0.8em 0 !important;
  /* 块内横向滚动：长代码不撑破页面（配 max-width 防溢出） */
  max-width: 100% !important;
  overflow-x: auto !important;
  /* 代码通常比正文小一号，0.92em 与 txt/md 适配器保持一致 */
  font-size: 0.92em !important;
  line-height: 1.55 !important;
  /* 保留书内 tab 宽度语义，同时允许软换行避免超长行溢出 */
  white-space: pre-wrap !important;
  word-break: break-word !important;
  /* 竖排时 revert：代码块在竖排下无法正常排版（实测 line-height 会撑开列宽） */
  writing-mode: horizontal-tb !important;
  text-align: start !important;
}
/* 行内代码：无边框无背景，避免正文里到处是灰块 */
code {
  background: var(--b3-protyle-code-background, rgba(128,128,128,0.08)) !important;
  border-radius: 3px !important;
  padding: 0.1em 0.3em !important;
  font-size: 0.92em !important;
}
/* pre 内的 code：去掉二次背景与内边距（否则出现"块中块"） */
pre code {
  background: transparent !important;
  border: 0 !important;
  border-radius: 0 !important;
  padding: 0 !important;
  font-size: 1em !important;
  color: inherit !important;
}
/* 行内代码不该影响行高：inline-block 会撑行，用 vertical-align 校正 */
p code, li code, td code, th code, h1 code, h2 code, h3 code, h4 code {
  vertical-align: baseline !important;
}`.trim();
}

/** word-wrap（避免超长 URL / 英文单词撑出右边界） */
/**
 * 断词 / 标点 / 孤行控制（2026-10-06 升级：Readest 同思路）
 *
 * 旧版（2026-09-29）只写 `overflow-wrap: normal`，且**无 `!important`**，
 * 而 vendored `paginator.js:924` 给 documentElement 设了
 * `overflow-wrap: break-word !important` ⇒ 分页模式下引擎赢，
 * 用户报告的「数字被拆开」其实从未真正修好。
 *
 * 现在按 Readest 的做法补齐精细排版属性，并按 `overrideBookLayout` 门控 `!important`：
 * - `hyphens: auto` + `hyphenate-limit-*`：只对超过限长的词断词（Readest 同值 3/2/2）
 * - `hanging-punctuation: allow-end last`：行尾标点悬挂，**中文观感提升最大的单项**
 * - `widows: 2` / `orphans: 2`：分页时不留孤行/寡行（2026-11-01 补齐 orphans，
 *   Readest 同为 2 —— 只写 widows 会让段末**寡行**（只剩 1 行）单独留在页尾）
 * - `overflow-wrap: break-word`（**不是 anywhere**）：anywhere 会污染 min-content
 *   导致 flex/grid 子项塌陷（Readest 注释明确点名此坑）
 */
export function wordWrapStyles(overrideLayout = true, hyphenate = true): string {
  const imp = overrideLayout ? " !important" : "";
  /* ⚠️ hyphenate 与 overrideLayout 是**两个独立门控**（2026-10-07 修复）。
   *
   * 之前本函数只收overrideLayout，`hyphens: auto` 是**无条件施加**的：
   * ① 设置里的 `hyphenate` 开关完全无效（死设置）；
   * ② 更糟的是关掉「覆盖版式布局」总开关也管不住它 ——
   *    实测 `wordWrapStyles(false)` 的输出里`hyphens: auto` 仍然在
   *    （只是丢了 !important），而书籍 CSS 的同属性仍会赢回去。
   *    也就是「双重失效」：两个开关都关不掉。
   *
   * `manual` 是CSS 规范里hyphens 的初始值，显式写出来可确保
   * 「关掉 = 不做连字符断词」，而不是「看书籍/CSS怎么写」。
   */
  const hy = hyphenate ? "auto" : "manual";
  /* 段落级排版由 layoutStyles 统一施加（行距/缩进/字距）；此处只管断行与标点，
     避免同一属性在两处重复 !important 造成后续维护困难。 */
  return `
body, p, li, blockquote {
  -webkit-hyphens: ${hy}${imp};
  hyphens: ${hy}${imp};
  -webkit-hyphenate-limit-before: 3;
  -webkit-hyphenate-limit-after: 2;
  -webkit-hyphenate-limit-lines: 2;
  hanging-punctuation: allow-end last;
  widows: 2${imp};
  orphans: 2${imp};
  overflow-wrap: break-word${imp};
  word-wrap: break-word${imp};
}
/* CJK 放宽孤行/寡行控制（2026-11-01，Readest 同款）
   中文不断词、每行字数接近固定，2 行孤行控制在中英混排里常把段落推得过散；
   Readest 对 zh/ja/ko 放宽到 1。特异性 (0,1,2) 高于上面的元素选择器，
   且与施加层的 widows 同为 !important 时按「后写者赢」判定。 */
html body :lang(zh),
html body :lang(ja),
html body :lang(ko) {
  widows: 1${imp};
  orphans: 1${imp};
}`.trim();
}

/* ================= 2026-08-24 新增 4 大设置组 CSS ================= */

/**
 * 文本设置：字重 + 字距（注入到 body）
 * 缺省时用 400 / 0，向后兼容旧 settings（无 text 字段）
 */
/**
 * 文本设置：字重 + 字距
 * 2026-10-06：从「只作用于 body」扩展到段落级。
 * 原因：书籍常在 p/li 上写死 `letter-spacing`/`font-weight`，只压 body 时
 * 段落级声明仍会赢（body 的值被继承覆盖不掉子元素的直接声明）。
 * `!important` 按 `overrideBookLayout` 门控（与 Readest 的 overrideLayout 同义）。
 */
export function textStyles(
  input?: { fontWeight: number; letterSpacing: number; wordSpacing?: number },
  overrideLayout = true,
): string {
  const fw = input?.fontWeight ?? 400;
  const ls = input?.letterSpacing ?? 0;
  const ws = input?.wordSpacing ?? 0;
  const imp = overrideLayout ? " !important" : "";

  /* ── 2026-10-07 修复：font-weight 会压平书籍的粗体标题 ──
   *
   * ## 旧实现的病
   * 选择器是 `body, p, li, blockquote, dd, dt`（全选段），且**无条件**输出
   * `font-weight: 400 !important`。而 EPUB 里书籍的**标题、书名、副标题、
   * 强调文字**正是靠段落自身的 `font-weight: bold/700` 表达的。
   * ⇒ 用户**不动这个滑块**（默认值就是 400），所有书里的粗体标题也已被压平。
   * 这与`overrideBookLayout` 的语义冲突：想恢复得去「覆盖版式布局」里找，
   * 而那里的 hint 讲的是行距/缩进/断词，不提字重。
   *
   * ## 现在的规则
   * ① **只在用户显式调离 400 时才输出** —— 默认态（400）完全不碰字重，
   *    书籍自己的粗体/标题层级原样保留。
   * ② 选择器收窄到 `body`（靠继承生效）—— 即便用户要统一字重，
   *    也不再用 `!important` 硬压段落级声明；书籍在 p/li 上的粗体仍能赢。
   *    （`letter-spacing` 保持段落级：字距不存在「书籍语义」，
   *      且书籍写死的 letter-spacing 才是真需要压平的脏值。）
   */
  const fwSeg =
    fw === 400
      ? ""
      : `body { font-weight: ${fw}${imp}; }`;

  /* 词间距（2026-10-07 新增，对标 Readest 的 wordSpacing）。
   * 与 letterSpacing 分开的原因：letter-spacing 作用在**所有字符之间**
   * （含词内），给负值会让英文单词粘连；word-spacing 只作用在**词之间**，
   * 是调节西文/中英混排疏密的正确旋钮。 */
  const wsSeg = ws === 0 ? "" : `word-spacing: ${ws}em${imp};`;

  /* ⚠️ 2026-11-04 单位由 px 改 em、选择器补 div。
   * · px → em：字距/词距本就是**相对字号**的比例参数，px 下换字号会破坏用户调好的疏密。
   * · 补 div：不少 EPUB 把正文段落写成 <div>（没有 p），旧选择器漏掉它们，
   *   用户拖动字距/词距时这些书「一点反应都没有」。div 是容器也无妨 ——
   *   letter-spacing/word-spacing 只影响文字，图片/分隔线 div 不受影响。 */
  return `${fwSeg}
html body p, html body li, html body blockquote, html body dd, html body dt, html body div {
  letter-spacing: ${ls}em${imp};
  ${wsSeg}
}`.trim();
}

/**
 * 段落设置：段距 + 首行缩进
 * 缺省时用 0.8em / 0（接近 SiReader 默认）
 */
/**
 * 段落级排版（2026-10-06 升级：Readest「脏样式清洗 + 设置让位」双层策略）
 *
 * Readest 的做法（`utils/style.ts`）不是拿 `!important` 跟书籍对轰，而是**两层**：
 *  ① **清洗层**：把出版方写在 `body`/容器上的脏排版值 `unset` 掉，让它不参与级联
 *     —— `body { line-height: unset }`（注释原文： badly designed EPUBs put their
 *     line-height on body, drop it so the Line Spacing setting spaces the text）
 *  ② **施加层**：把用户设置以 `!important` 施加到**段落级选择器**上
 *     —— `p, blockquote, dd, div:not(:has(非行内子元素)) { line-height/word-spacing/
 *      letter-spacing/text-indent/hyphens/... }`
 *
 * reword 旧版的两个病：
 *  ① `paragraphStyles` 写死 `line-height: inherit !important` ⇒ **用户行距设置被架空**
 *     （inherit 拿的是 body 的值，而 body 上的书籍脏值又没被清洗）。
 *  ② `text-indent: 0 !important` 与用户滑块（`textIndent`）同特异性且都在
 *     `!important` 下，靠**注入顺序**取胜 —— 脆弱，加一段就可能翻转。
 *
 * 现在：`overrideBookLayout=true`（默认）→ 清洗 + 施加；
 * `false`（使用书籍原版排版）→ 只做必要的横向对齐，不碰行距/缩进/对齐/断词。
 */
export function paragraphLayoutStyles(
  input?: { paragraphSpacing: number; textIndent: number },
  overrideLayout = true,
  lineHeight = 1.8,
  /**
   * 两端对齐（2026-10-07 接通，此前是**完全死设置**）。
   *
   * ## 之前为什么是死的
   * 本函数原先把 `text-align: justify` **硬编码**在施加层里，
   * 而设置字段 `textAlign` 在整个执行层零消费点（grep 只命中 schema 那一行）
   * ⇒ 用户把开关关掉，正文**依然**是两端对齐，且界面上看不出任何异常。
   *
   * ## 为什么不用 `!important` 兜底而要真实跟随
   * 书籍若自己在段落上写了 `text-align: center`（居中的诗、题图），
   * 用户的设置不该把它压掉；但「关掉两端对齐」必须真实生效，
   * 所以这里用 `text-align: start`（起始对齐 = 顶格）而不是「不写」——
   * 不写的话会回落到书籍自己的值，达不到「关掉 = 顶格」的确定性。
   */
  justify = true,
  /**
   * 当前正文字号（px）—— 段间距由 em 改 px 时用它换算（2026-10-09）。
   *
   * 调用方从 `settings.fontSize` 传入；缺省/非正数时 `psPx` 会退回固定 21px。
   */
  fontSizePx = 0,
): string {
  const ps = input?.paragraphSpacing ?? 0.8;
  const ti = input?.textIndent ?? 0;

  /**
   * 🔴 2026-10-09 段间距由 em 改 px —— 用户报障「段间距不统一」的成因之一。
   *
   * 为什么不能继续用 em：
   *   段距是用户**以绝对数值**调校的视觉参数（设置里就是 0~3 的滑块），
   *   用 em 意味着「字号一变、段距跟着变」，用户调好的比例被破坏；
   *   而且 em 在元素**自己的字号**下计算 —— 段内若有
   *   `<span style="font-size:120%">`，同一条规则会产出不同像素值。
   *
   * 换算：`em × 当前正文字号`。字号取不到时退回 21px（≈ 默认 20~22 区间），
   * 宁可给一个合理的固定值，也不要让段距随字号漂移。
   */
  const psPx = Math.round(ps * (fontSizePx > 0 ? fontSizePx : 21));
  /* ⚠️ 单出口设计（2026-10-06）：关闭 overrideLayout 时**不提前 return**，
     而是把该分支写成空串占位。原因是 test/reader-settings-4-sections.test.mjs 的 B4
     用 `match(/function paragraphLayoutStyles[\s\S]*?return \`([^\`]+)\`/)` 捕获
     **第一个** return 模板 —— 提前 return 会让它只拿到「关」分支而误判失败。
     单出口同时让"这段 CSS 里到底有什么"可被一条正则完整断言。 */
  const imp = overrideLayout ? " !important" : "";

  /**
   * 「段落」选择器 —— 清洗层与施加层**共用**（2026-10-09）。
   *
   * 🔴 两个必须遵守的约束：
   *   ① **只有 div 那条接排除条件**，p / blockquote / dd 不能接 ——
   *     否则 `<p><img></p>` 会被排除，而那正是要修的「图片段落」场景。
   *   ② 两层**必须同源**：此前各写一份字面量，加排除条件时只改了施加层，
   *     清洗层仍是旧选择器 ⇒ 同一批元素在两条规则里待遇不一致。
   */
  const INLINE_TAGS =
    "a, abbr, b, bdi, bdo, cite, code, data, del, dfn, em, i, ins, kbd, mark, q, rp, rt, ruby, s, samp, small, span, strong, sub, sup, time, u, var, wbr";
  /** 直接子元素是 hr / img / svg / 标题的 div 不是段落（⚠️ 只能加在 div 后面） */
  const NOT_A_PARA =
    ":not(:has(> hr)):not(:has(> img)):not(:has(> svg))" +
    ":not(:has(> h1)):not(:has(> h2)):not(:has(> h3))" +
    ":not(:has(> h4)):not(:has(> h5)):not(:has(> h6))";
  const PARA_SEL = [
    "html body p",
    "html body blockquote",
    "html body dd",
    `html body div:not(:has(*:not(${INLINE_TAGS})))${NOT_A_PARA}`,
    // ⚠️ 上面那项的 `:not(:has(*:not(a, b, c)))` **括号内本身含逗号**。
    //   所以校验选择器项数时不能用「按逗号 split 后数项」——
    //   实测那样会数出 33 项（`html body a` / `abbr` / `b`… 全被当成独立选择器）。
    //   正解：逗号只用于分隔这 4 个「段落类型」，项内列表用空格。
  ].join(", ");

  const cleanLayer = overrideLayout
    ? `
/* ── ① 清洗层：丢弃书籍写在 body 上的脏排版值 ──
   出版方常把 line-height 写在 body 上并被所有段落继承；不清掉的话，
   下面的 line-height 设置会被这条继承值架空（与 Readest #6088 同因）。 */
html body {
  line-height: unset${imp};
}
/* 🔴 2026-10-09 段落纵向 margin 清零（用户报障「段间距不统一」的**真根因**）

   此前 uniformBlockResetStyles 只清横向（其注释明写「不碰上下边距」），
   ⇒ **书籍自己的 margin-top 一直活着**，与我们的 margin-bottom **叠加**：
      最终段间距 = 书自己的 margin-top +我们设的 margin-bottom

   实测证据（用户截图逐行扫描）：行内间距统一为 15/16px，
   而段间距出现 **11 种不同值**（35/42/29/28/23/21/22/36/43/48/80px）。
   左栏前三段整齐 35px（那段书籍没设 margin-top），从第四段起失控。

   为什么必须清而不是「取较大值」：书籍值不可控（有的写 0.5em、有的 2em），
   与用户滑块设的值没有任何关系 ⇒ 用户调段距时永远调不准。
   ⚠️ 只在 overrideLayout 开启时清 —— 关掉时用书籍原版排版，不干预。 */
${PARA_SEL} {
  margin-top: 0${imp};
}`
    : "";
  const applyLayer = overrideLayout
    ? `
/* ── ② 施加层：用户设置真正说了算 ──

   选择器复用上方的 PARA_SEL —— 🔴 此前两层各写一份字面量，
   加排除条件时只改了这里，清洗层仍是旧的 ⇒ 同一批元素（图片 div /
   分隔线 div）在两条规则里待遇不一致。现在强制同源。

   为什么排除 hr / img / svg / 标题（2026-10-09）：
   这些 div 不该带段落语义，却被塞进 margin-bottom + text-indent：
     · <hr>       —— 水平分隔线，给它段距会在上下多出两段空白
     · <img>/<svg> —— 图居中段，加首行缩进会歪（p 有例外清单，div 这条漏了）
     · 含标题的div —— 标题被缩进 + 两端对齐，观感被毁
   ⚠️ 用 :not(:has(>hr)) 这种**直接子**判定，不影响正文里提到 hr 的段落。 */
${PARA_SEL} {
  line-height: ${lineHeight}${imp};
  text-indent: ${ti}em${imp};
  /* 🔴 2026-10-09 由 em 改 px（见上方「段距为何改 px」注释）。 */
  margin-bottom: ${psPx}px${imp};
  widows: 2${imp};
  orphans: 2${imp};
}
/* ⚠️ 2026-11-04 li 单列一条：只给行距。
   PARA_SEL 的段距/首行缩进是**段落**语义，套到 li 上会给每个列表项
   加出多余的段间空白和缩进，观感是坏的；但 li 的正文同样需要跟随行距设置
   （旧选择器漏了 li，列表多的书行距「调不动」）。 */
html body li {
  line-height: ${lineHeight}${imp};
}
/* ── ③ 对齐默认值：作用在 **body 层**（2026-11-01，Readest 架构）──
 *
 * 旧实现把「text-align: justify !important」写在段落选择器上。那等于**替作者做主**：
 * 诗、题词、版权页这些刻意居中的块会被拉成两端对齐 —— 英文书的观感因此明显不如
 * Readest（Readest 只在 html/body 上给默认值，元素自身的声明照旧生效）。
 *
 * CSS 继承规则正好支持这个改法：
 *   · 元素**自身声明**的 text-align，永远赢过从 body 继承来的值
 *     ⇒ 书籍写的「p { text-align: center }」原样保留；
 *   · 而 body 自身的声明赢过书籍的「body { text-align: ... }」
 *     （html body 特异性 (0,0,2) > body (0,0,1)）⇒ 全局默认值仍由我们说了算。
 *
 * 剩下的两处例外交给 keepTextAlignment 快照类（见下方 ④）：
 *   · 书籍写死 text-align: left 的块 —— 两端对齐开启时按正文统一两端对齐；
 *   · 书籍写死 text-align: justify 的块 —— 用户关掉两端对齐时回到顶格。 */
html body {
  text-align: ${justify ? "justify" : "start"}${imp};
}
/* ── ④ keepTextAlignment 快照类（Readest 同款）──
 * 类名由 reader-align.ts 的 keepTextAlignment(doc) 在文档加载时打上：
 * 它读取每个块级元素**当时**的计算对齐值并打标，因此拿到的是**作者声明**的意图
 * （我们的 body 级默认值只是继承值，不会盖掉元素自身的声明）。
 * 选择器带类名 → 特异性 (0,1,3) 高于上面的段落选择器 (0,0,3)，稳定赢过段落级规则。 */
html body p.reword-align-center,
html body blockquote.reword-align-center,
html body dd.reword-align-center,
html body div.reword-align-center {
  text-align: center${imp};
}
html body p.reword-align-right,
html body blockquote.reword-align-right,
html body dd.reword-align-right,
html body div.reword-align-right {
  text-align: right${imp};
}
${justify
      ? `html body p.reword-align-left,
html body blockquote.reword-align-left,
html body dd.reword-align-left,
html body div.reword-align-left {
  text-align: justify${imp};
}`
      : `html body p.reword-align-justify,
html body blockquote.reword-align-justify,
html body dd.reword-align-justify,
html body div.reword-align-justify {
  text-align: initial${imp};
}`}
/* ── ⑤ text-wrap-style 复位（2026-11-01，Readest #5582 同款）──
 * 书籍（尤其 Standard Ebooks 的 core.css）会写 text-wrap: pretty。
 * 在两端对齐下，Chromium/Safari 的 pretty 算法会把词间距拉得忽大忽小，
 * 且会盖掉用户的「词间距」设置。只复位 style 长属性（保留 nowrap 模式），
 * 且只作用于正文块级元素 —— 标题的 balance/pretty 排版不受影响。 */
${justify
      ? `html body p,
html body li,
html body blockquote,
html body dd {
  text-wrap-style: auto !important;
}`
      : ""}
/* 图片/题注段落不该缩进：图居中段、图文混排段加首行缩进会歪（Readest 同款例外清单）
   居中的块同理：带首行缩进的「居中」看着像没居中（Readest 同样把居中块缩进清零） */
html body p:has(> img:only-child),
html body p:has(> span:only-child > img:only-child),
html body p.reword-align-center,
html body blockquote.reword-align-center,
html body dd.reword-align-center,
html body div.reword-align-center,
html body figure,
html body figcaption {
  text-indent: 0 !important;
}`
    : "";
  /* 段距属容器观感、不属书籍排版语义，两个模式都保留。
     🔴 2026-10-09：这里原本又声明了一次 `margin-bottom: ${ps}em`，
     与上方applyLayer 里的同名声明**值相同但单位不同**（em vs 现在统一 px）——
     属于同一语义写两遍，留着会让后人以为「两处各管一段」而不敢合并。
     p 已被 applyLayer 覆盖（它在选择器列表里），此处只作p 的兜底锚点，
     单位与上方保持一致。 */
  return `${cleanLayer}${applyLayer}
html body p {
  margin-bottom: ${psPx}px !important;
}`.trim();
}

/**
 * 页面布局：4 边距（统一映射为 body padding，控制正文与视口边缘的距离）+ 分栏间距。
 * 缺省时用 32 / 44 / 16 / 16（2026-10-07 对标 Readest `DEFAULT_BOOK_LAYOUT`：
 *   Readest 是「上下皆 44 / 左右 16」—— 上下本就该比左右宽裕。
 *   我们上边距保持 32、下边距取 44：实测分页模式下末行到框线的距离
 *   就等于 marginBottomPx，32 偏挤、44 才是 Readest 的舒适值）。
 *
 * ⚠️ 2026-08-29 修正：此前输出 `body { margin }`，但 foliate 分页/滚动视图里 body 的
 * margin 基本不生效（被渲染层裁掉/折叠），导致「边距滑块调了没反应、左右间距过大」的
 * 体感。真正撑开内容的是 body padding（即旧 lineWidth 行宽预设杠杆）。故改为输出
 * `body { padding: T R B L }`，由 4 个边距滑块 / 三档预设统一驱动。
 */
export function layoutMarginStyles(input?: {
  marginTopPx: number;
  marginBottomPx: number;
  marginLeftPx: number;
  marginRightPx: number;
  columnGapPx: number;
  /**
   * 正文分栏数（2026-10-07 新增）。
   * 此前项目里**没有任何 column-count 输出**，导致 column-gap 滑块永远无效
   * （CSS 规定 column-gap 只在多栏布局下生效）。见 reader-settings 同名字段注释。
   */
  columnCount?: 1 | 2 | 3;
  /**
   * 宿主文档的左右内边距（2026-10-07 新增，**运行时传入、不落盘**）。
   *
   * 由 ReaderView 的 `siyuanSideMarginPx` 提供（跟随思源边距开关开启时读到）。
   * 传null / undefined 表示「不跟随」，左右照常用 widthPct 换算出的百分比。
   */
  sideMarginPx?: { left: number; right: number } | null;
  /** 内容宽度占视口百分比（铺满95/正常80/宽松70）；左右 padding = (100-pct)/2 % */
  widthPct?: number;
  /** 页宽模式（2026-09-29）：fixed = 固定书页宽，body 左右 padding 归零（宽度由 foliate 列宽控制并居中） */
  widthMode?: "pct" | "fixed";
  /** 固定书页宽 px（widthMode=fixed 时仅用于文档说明；实际居中由 paginator 的 --_reword-content-fixed 实现） */
  fixedWidthPx?: number;
  /** 「跟随思源页边」开启时左右仍走宿主 px 边距（本函数不读开关本身，由调用方传入） */
  followSiyuanMargin?: boolean;
}): string {
  // ⚠️ 这两个兜底值必须与 `READER_DEFAULT_SETTINGS.layout` 的
  //   marginTopPx / marginBottomPx **逐字节一致**（有测试锁住）。
  //   不一致的后果：当 settings 缺这两个字段时（新建档 / 字段被外部删掉），
  //   会回落到这里的旧值，与面板显示的默认值不同 ⇒ 出现两个口径。
  //   2026-10-08 顶栏浮层化：上边距兜底 32 → **24**（与新默认同步）。
  const mt = input?.marginTopPx ?? 24;
  const mb = input?.marginBottomPx ?? 44;
  const gap = input?.columnGapPx ?? 16;
  // 2026-09-25 页宽语义：widthPct = 内容宽度占视口百分比 ⇒ 左右 padding = (100-pct)/2 %（随窗口伸缩）。
  // 2026-09-29 固定书页宽（widthMode=fixed）：body 左右 padding 归零——书页宽度由 paginator 的
  // --_reword-content-fixed 控制（列宽封顶 + grid 弹性轨道自动居中）；padding 再干预会双重收窄。
  // 「跟随思源页边」开启时左右退回宿主 px 边距（applySiyuanDocMargin 写入的 marginLeft/RightPx）。
  // 2026-10-07：followSiyuanMargin 的左右值改由**运行时缓存** sideMarginPx 提供。
  // 旧实现是把它写进 settings.layout.marginLeft/RightPx，导致：
  //  ① 用户关掉开关后，那两个值仍留在设置档里 ⇒ 自己的边距被永久覆盖、无法还原；
  //  ② 读一次就固化，宿主之后改文档边距也不再跟随。
  // 现在缓存由 ReaderView 持有（开关一关即清空），本函数纯消费、不落盘。
  // ⚠️ 2026-10-07 修正一个真 bug：`side` 此前是**单个值**（如 "10%"），
  // 配合 3 值padding 简写 `padding: 上 左右 下` 恰好正确。
  // 「跟随思源边距」改成左右各自的 px 后它变成了**两个值**，
  // 于是 `padding: 32px 120px 120px 44px` 被浏览器按 4 值简写解析为
  //「上32 / 右120 / 下120 / 左44」—— **上下左右全部错位**，
  // 表现为「开启跟随边距后版式彻底乱掉」。
  // ⇒ 现在统一输出**显式 4 值**（上 / 右 / 下 / 左），不再依赖简写位数。
  const sideL = input?.widthMode === "fixed"
    ? "0px"
    : input?.followSiyuanMargin && input?.sideMarginPx
      ? `${input.sideMarginPx.left}px`
      : `${((100 - (input?.widthPct ?? 80)) / 2).toFixed(2)}%`;
  const sideR = input?.widthMode === "fixed"
    ? "0px"
    : input?.followSiyuanMargin && input?.sideMarginPx
      ? `${input.sideMarginPx.right}px`
      : `${((100 - (input?.widthPct ?? 80)) / 2).toFixed(2)}%`;
  // 2026-10-07：分栏数。1=单栏（不输出 column-count，避免干扰书籍自身的多栏样式
  //   ——有些 EPUB 正文本身就是多栏排版，硬写 column-count:1 会把它压平）。
  //   >1 时才输出，与 column-gap 配套生效。
  const cols = input?.columnCount && input.columnCount > 1
    ? ` column-count: ${input.columnCount};`
    : "";
  return `body { padding: ${mt}px ${sideR} ${mb}px ${sideL} !important; column-gap: ${gap}px;${cols} }`;
}

/**
 * 专注模式（2026-08-27 晚 P2.2）：高亮视口中心段落、其余淡出。
 * 由 ReaderView 在 iframe 内容文档给 <body> 加 .reword-focus、给中心 <p>/<li>/<blockquote> 加 .in-center；
 * 本段只负责「非中心元素淡出」的样式（注入到 foliate 内容文档，与字号/字体同属 user CSS）。
 * 仅滚动模式有意义（分页模式无滚动，中心段落概念不成立 → 调用方不开启 .reword-focus）。
 */
export function focusModeStyles(enabled: boolean): string {
  if (!enabled) return "";
  return `
.reword-focus p:not(.in-center),
.reword-focus li:not(.in-center),
.reword-focus blockquote:not(.in-center) {
  opacity: 0.32 !important;
  transition: opacity 0.25s ease;
}
.reword-focus .in-center {
  opacity: 1 !important;
  transition: opacity 0.25s ease;
}`.trim();
}

/**
 * 双语对照译文样式（2026-08-30 v3「段落块 + 淡色左边线」）：
 * 顶栏「双语」开启后，每段正文内注入 `.reword-bilingual` 译文块（appendChild 子节点）。
 * 该节点位于 foliate 内容 iframe 内，必须由 user CSS 注入（Svelte 组件 scoped 样式够不到）。
 *
 * 2026-08-30 排版升级（针对绘本/短句书的碎片化问题）：
 * 旧版译文 `margin:0.15em 0 0 0` 紧贴原文，每句话裂成「原文一行/译文一行」的小块，
 * 绘本短句书尤为碎。新版把译文做成**独立译文块**——
 *   - 与下一段原文拉开 0.7em 段距（形成「原文段 + 译文块」的呼吸单元）；
 *   - 淡色左边线 + 轻微左内边距，视觉上把译文从原文中分层，便于扫读；
 *   - 字号略小、透明度略低，明确译文是辅助信息、不抢焦点；
 *   - 悬停恢复不透明，方便细看。
 *
 * @param fontFamilyStack 思源阅读字体栈（含用户字体 + CJK 兜底）
 * @param fg 思源正文色（具体 hex，来自 deriveStyleOutput）
 * @param translationFontSize 译文字号 em 倍数（默认 0.62）
 */
export function bilingualStyles(
  fontFamilyStack: string,
  fg: string,
  translationFontSize: number,
  /** 2026-10-07 对标 Readest「显示原文」：false 时隐藏有译文的原文段 */
  showSource = true,
  /** 2026-11-13 悬停显示译文（仅 showSource 为 true 时有意义） */
  hoverShow = false,
): string {
  const fs = Number.isFinite(translationFontSize) && translationFontSize > 0 ? translationFontSize : 0.62;
  // 表格单元格字号通常已小于正文，译文字号按比例放大一点，避免小到看不清。
  const cellFs = Math.min(0.95, Math.round(fs * 1.35 * 100) / 100);
  /**
   * 「显示原文 = 关」时的隐藏规则。
   *
   * 实现要点：译文是原文的**紧邻兄弟节点**（bilingual-v2/render.ts v2 方案），
   *   所以要隐藏的是「紧邻 .reword-bilingual 之前那个兄弟元素」。
   * 用 `p:has(+ .reword-bilingual)` 精准命中 —— 只隐藏**有译文**的那些段，
   *   纯原文段（没译文 / 预翻译还没跑到）保持可见，不会整页空白。
   *
   * 2026-11-13 修复：选择器原本带 `.reader-view:not(.rwd-show-source)` 前缀，
   *   但这段 CSS 经 foliate `setStyles()` 注入**iframe 内部**，而 `.reader-view`
   *   是父文档里的容器 class —— iframe 内永远匹配不到，导致「显示原文」开关
   *   形同虚设。该规则本身就只在 showSource=false 时拼进样式串，前缀既无用又
   *   有害，直接去掉。
   * 浏览器支持：Chrome 105+ / Safari 15.4+ / Firefox 121+（思源是 Electron，Chromium 内核，安全）。
   * 老引擎不支持时该规则被忽略 → 退化为「显示原文」，属于安全降级。
   */
  const hideSource: string = showSource
    ? ""
    : `
/* ---- 2026-10-07「显示原文」关闭：隐藏有译文的原文段 ---- */
p:has(+ .reword-bilingual),
div:has(+ .reword-bilingual),
li:has(+ .reword-bilingual),
blockquote:has(+ .reword-bilingual) {
  display: none !important;
}
/* 单元格译文在 td 内部，无法按「隐藏兄弟」处理：
   把单元格文字设为透明、只把译文块恢复为正文色。
   不改 DOM，CFI 与文本偏移零影响。 */
td:has(> .reword-bilingual),
th:has(> .reword-bilingual) {
  color: transparent !important;
}
td:has(> .reword-bilingual) > :not(.reword-bilingual),
th:has(> .reword-bilingual) > :not(.reword-bilingual) {
  color: transparent !important;
}
td:has(> .reword-bilingual) > .reword-bilingual,
th:has(> .reword-bilingual) > .reword-bilingual {
  color: var(--b3-theme-on-surface, ${fg}) !important;
}
`;
  /**
   * 悬停显示（2026-11-13）。
   *
   * 选择「淡出但保留占位」而不是 display:none：
   * 译文块撑开的行高在 hover 前后保持不变，鼠标扫过段落时**正文不会上下跳**；
   * 译文的 pointer-events 保持默认，鼠标直接移到「看似空白」的译文区域也能显形，
   * 避免「原文 hover 显形 → 往下移动进入译文 → 先消失再出现」的闪烁。
   * 未显形时禁用选中，防止整段复制时把不可见的译文一并带走。
   *
   * 触屏没有 hover：用 media query 限定，触屏下退化为常显。
   * 与「显示原文 = 关」互斥：原文都藏了，译文再藏就等于整页空白。
   */
  const hoverShowCss: string =
    hoverShow && showSource
      ? `
/* ---- 2026-11-13 悬停显示译文（淡出保留占位，无重排） ---- */
@media (hover: hover) and (pointer: fine) {
  .reword-bilingual[cfi-inert][data-translation-mark] {
    opacity: 0;
    user-select: none;
  }
  .reword-bilingual[cfi-inert][data-translation-mark]:hover,
  p:hover + .reword-bilingual[cfi-inert][data-translation-mark],
  div:hover + .reword-bilingual[cfi-inert][data-translation-mark],
  li:hover + .reword-bilingual[cfi-inert][data-translation-mark],
  blockquote:hover + .reword-bilingual[cfi-inert][data-translation-mark],
  td:hover > .reword-bilingual[cfi-inert][data-translation-mark],
  th:hover > .reword-bilingual[cfi-inert][data-translation-mark] {
    opacity: 1;
    user-select: text;
  }
}
`
      : "";
  // 按钮 hover/active 颜色：主题色取自传入 fg。背景用半透明灰，避免亮色/暗色主题下按钮浮起来。
  // 2026-08-30 段级"简洁版"按钮：右上角悬浮，hover 译文块时显形（避免干扰阅读）。
  return `
/* ---- 双语译文块（段落内子节点注入，独立成块的温和对照样式） ---- */
/* 高权重选择器：类 + 两个属性选择器，压住 EPUB 中更具体的自定义选择器 */
.reword-bilingual[cfi-inert][data-translation-mark] {
  display: block !important;
  /* 段落块化：与上一段（原文）留 0.25em、与下一段原文留 0.7em，形成呼吸单元。
     margin-left 由 injectSibling（render.ts）按英文段 paddingLeft+textIndent 动态计算，
     使译文文字左缘精确对齐英文文字左缘（齐平）；此处 0 仅作兜底初值（会被 inline 覆盖）。 */
  /* 2026-09-02 紧凑双语排版：译文块作为「原文段下的辅助条」紧跟英文，
     不再用 0.7em 大段距把页面切成两条平行轨道。数值与正文段距（默认 0.8em）
     配合，形成「原文 + 译文」一个呼吸单元，整体节奏更连贯。 */
  /* 2026-09-06 紧贴英文：顶部 margin 用 -0.5em 负边距抵消上一段 margin-bottom，
     让译文块上缘真正靠住原文段下缘；底部保留 0.35em，维持「原文+译文」单元与下一段的呼吸感。 */
  margin: -0.6em 0 0.35em 0 !important;
  text-indent: 0 !important;
  /* Task B（2026-08-31）：强制译文文字左对齐。
     EPUB 容器常自带 text-align:center，且 injectSibling 只清了 margin/padding，
     没清 text-align，导致译文文字被居中（与上方英文左缘不对齐）。
     这里用 !important 压过书籍继承值；左侧竖线由 border-left 绘制（不占内容位，
     文字左缘仅比英文左缘内缩 2.5px 边框宽，视觉等同对齐）。 */
  text-align: left !important;
  /* 思源引述块风格：左侧竖线 + 浅底色 + 圆角。
     竖线颜色随思源主题边框色 --b3-border-color；
     注意：padding-left 必须保持 0，译文文字左对齐由 injectSibling 动态计算 margin-left 实现
     （公式：marginLeft = 原文 paddingLeft + 原文 textIndent - borderLeft）。
     若在这里给 padding-left，即使 injectSibling 用内联 !important 覆盖，简写 padding 的 !important
     在某些渲染路径下仍会生效，导致译文整体向右偏移、与原文不齐平。 */
  padding-top: 0 !important;
  padding-right: 0.6em !important;
  padding-bottom: 0.1em !important;
  padding-left: 0 !important;
  border-left: 2.5px solid var(--b3-border-color, rgba(128, 128, 128, 0.22)) !important;
  border-radius: 0 6px 6px 0;
  background: var(--b3-theme-surface-light, rgba(128, 128, 128, 0.06));
  position: relative;

  /* 字号：默认 0.62em —— CJK 字体的 x-height 远大于英文 serif，
     0.62em 渲染后视觉尺寸 ≈ 英文正文的 0.88~0.92 倍，略小一号、不抢焦点 */
  font-size: ${fs}em;
  /* 行高比正文紧凑一点（正文通常 1.6~1.8），避免译文撑开过多空间 */
  line-height: 1.5;
  font-weight: 400;

  /* 字体：思源阅读字体栈（!important 压过 publisherFontOverride 的 inherit） */
  font-family: ${fontFamilyStack} !important;
  /* 颜色：思源次级文本色，比正文淡一级；fallback 用传入的 fg。
     2026-09-06 取消 opacity（改为 1）：原先 0.9 叠加 on-surface 灰色后对比度偏低，
     在绘本/浅色页上显得发虚；用纯色 on-surface 既保留“辅助”语义，又确保可读。 */
  color: var(--b3-theme-on-surface, ${fg});
  opacity: 1;

  /* CJK 字间距微调，让中文更紧凑自然 */
  letter-spacing: 0.02em;

  /* 行为 */
  word-break: break-word;
  overflow-wrap: break-word;
  /* 2026-08-31：放开选中。原为 none，导致译文既不能划词查词也不能复制。
     配合 cfi-inert（见 bilingual-v2/render.ts），译文仍被 CFI 索引排除，
     所以放开选中不会让选区污染锚点。 */
  user-select: text;
  transition: opacity 0.2s ease, background 0.2s ease;
}

/* 译文内部文本容器：再保险一层，确保 span 自身没有 margin/padding/缩进 */
.reword-bilingual[cfi-inert][data-translation-mark] > .reword-bilingual-text {
  display: inline !important;
  margin: 0 !important;
  padding: 0 !important;
  text-indent: 0 !important;
}

/* Task B（2026-08-31）：Lute 会把含结构的译文渲染成内部 <p>，
   它会被全局 p{ text-align:justify !important; margin:0.6em 0 } 命中 → 译文又变两端对齐/带段距。
   这里用更高权重的「类+双属性」选择器压回左对齐、零段距，使整段译文左缘与英文对齐。 */
.reword-bilingual[cfi-inert][data-translation-mark] p {
  text-align: left !important;
  margin: 0 !important;
  padding: 0 !important;
  text-indent: 0 !important;
}

/* 悬停时恢复完全不透明 + 底色加深 */
.reword-bilingual[cfi-inert][data-translation-mark]:hover {
  opacity: 1;
  background: var(--b3-list-hover, rgba(128, 128, 128, 0.1));
}

/* 列表项内的译文：随项目符号缩进，其余样式继承基类。
   因基类已用 !important，列表项规则也必须 !important 才能覆盖。 */
li > .reword-bilingual[cfi-inert][data-translation-mark] {
  margin: -0.6em 0 0.5em 0.5em !important;
  text-indent: 0 !important;
  border-left: 2.5px solid var(--b3-border-color, rgba(128, 128, 128, 0.22)) !important;
  background: var(--b3-theme-surface-light, rgba(128, 128, 128, 0.06));
}

/* 2026-09-02：段落级操作工具条（AI 重译 + 删除译文 合并为右上角玻璃药丸）。
   默认完全隐藏，hover 译文块时整体淡入；整体绝对定位于译文块右上角、离开左侧竖线，
   鼠标贴近左缘阅读/滑过不再误触「删除译文」。内部按钮为普通 flex 子项。 */
.reword-bilingual-actions {
  position: absolute;
  top: 4px;
  right: 4px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px;
  border-radius: 999px;
  /* 毛玻璃药丸：半透明背景 + 细边框 + 轻阴影，悬浮在译文之上不抢眼 */
  background: var(--b3-theme-background, #fff);
  background: color-mix(in srgb, var(--b3-theme-background, #fff) 82%, transparent);
  border: 1px solid var(--b3-border-color, rgba(128, 128, 128, 0.3));
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease;
  z-index: 2;
}
.reword-bilingual[cfi-inert][data-translation-mark]:hover > .reword-bilingual-actions {
  opacity: 1;
  pointer-events: auto;
}

/* 工具条内按钮（✨ AI 重译 / ✕ 删除译文）：圆角小药丸，去掉各自绝对定位 */
.reword-bilingual-ai-redo,
.reword-bilingual-hide {
  font-family: -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif !important;
  font-size: ${Math.max(0.7, fs * 1.1)}em;
  line-height: 1;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}
.reword-bilingual-ai-redo {
  color: var(--b3-theme-primary, #357abd);
}
.reword-bilingual-ai-redo:hover {
  background: color-mix(in srgb, var(--b3-theme-primary, #357abd) 14%, transparent);
}
.reword-bilingual-ai-redo:disabled {
  opacity: 0.5;
  cursor: default;
}
.reword-bilingual-hide {
  color: var(--b3-theme-on-background, #555);
}
/* ✕ 删除：平时低调灰色（置于工具条最右端，远离左侧），hover 才显红警示 */
.reword-bilingual-hide:hover {
  color: var(--b3-theme-error, #d9534f);
  background: color-mix(in srgb, var(--b3-theme-error, #d9534f) 14%, transparent);
  border-color: color-mix(in srgb, var(--b3-theme-error, #d9534f) 40%, transparent);
}

/* 翻译失败块：静默灰色占位，不抢眼（无重试按钮）。
   需用与主块同权重的属性选择器才能覆盖主块颜色。 */
.reword-bilingual-failed[cfi-inert][data-translation-mark] {
  color: #9ca3af;
  background: rgba(128, 128, 128, 0.06);
}
.reword-bilingual-failed-text { font-style: italic; opacity: 0.8; }

/* ---- 表格单元格译文（2026-11-13）：作为 td/th 子节点注入 ---- */
td > .reword-bilingual[cfi-inert][data-translation-mark],
th > .reword-bilingual[cfi-inert][data-translation-mark] {
  /* 单元格内没有段落 margin 可抵消，去掉基类的负顶边距，改为轻量分隔 */
  margin: 0.18em 0 0 0 !important;
  font-size: ${cellFs}em;
}

${hideSource}
${hoverShowCss}
`.trim();
}

/**
 * 中和书内 @font-face 中使用了非法 URL scheme 的 src（如某些 EPUB 把字体写成
 * `url(ms-appx://...)` / `url(chrome://...)` 或自定义 scheme），否则浏览器会报
 * `net::ERR_UNKNOWN_URL_SCHEME` 且可能让 `document.fonts.ready` 迟迟不解析。
 * 仅删除「含显式非法 scheme」的 @font-face 块；相对路径（无 scheme）与
 * http/https/blob/data 等合法 scheme 一律保留，避免误伤正常内嵌字体的书籍。
 * 在 foliate 的书内 CSS 转换钩子（book.transformTarget）上调用本函数。
 */
export function neutralizeBadFontFaces(css: string): string {
  if (typeof css !== "string" || !css) return css;
  const BAD_SCHEMES = new Set(["http", "https", "blob", "data"]);
  return css.replace(/@font-face\s*\{[^}]*\}/g, (block) => {
    const urls = block.match(/url\(\s*([^)]*?)\s*\)/g) || [];
    const hasBad = urls.some((u) => {
      const inner = u
        .replace(/^url\(\s*/i, "")
        .replace(/\s*\)$/i, "")
        .trim()
        .replace(/^['"]|['"]$/g, "");
      const m = inner.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
      if (!m) return false; // 相对路径（无 scheme）→ 保留
      return !BAD_SCHEMES.has(m[1].toLowerCase());
    });
    return hasBad ? "" : block;
  });
}

/* ================= 内部辅助（不导出，避免外部误用） ================= */

/**
 * 验证 buildReaderStyles 输出包含必要段（仅供内部 / 测试使用）
 * 不导出以避免外部依赖；若测试需要可手动 grep 输出字符串。
 */
function _sanityCheckUnused(): void {
  // 占位，让 buildReaderStyles 引用所有子函数以避免 tree-shake 误删
  const _x = [paragraphStyles, uniformBlockResetStyles, inlineOverrideStyles, headingStyles, quoteStyles, listStyles, figureStyles, bodyStyles, textStyles, paragraphLayoutStyles, layoutMarginStyles, linkStyles, codeStyles, colorSchemeStyles, wordWrapStyles, fontSizeOverrideStyles, minFontSizeStyles, focusModeStyles, bilingualStyles, buildFontFamilyLists, fontVariableStyles, classifiedFontStyles, fontFamilyStyles];
  void _x;
}
