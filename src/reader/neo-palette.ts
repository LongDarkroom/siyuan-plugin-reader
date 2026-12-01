/**
 * Neo 主题配色对接（2026-12-01）
 * ----------------------------------------------------------------
 * 需求原话：「让内置主题配色与当前思源的 Neo 主题设置同步变化」。
 *
 * ## Neo 的配色是怎么挂上去的（实测，勿再猜）
 * Neo-Plus 启动时把**全部 40 套**配色规则一次性注入到一个
 * `<style data-neo-css="base">` 里，形如：
 *
 *     .neo-palette-oldmagazine.neo-mode-light { --b3-theme-background: #f5f1e8; … }
 *
 * 当前生效哪一套只看 `<html>` 上的三个类：
 * `neo-enabled` / `neo-mode-light|dark` / `neo-palette-<key>`。
 *
 * 于是「某套配色到底是什么色」不需要我们抄表 —— 只要临时挂上它的类，
 * 让浏览器的样式引擎自己算，读完再摘掉（Neo-Plus 自己渲染色卡用的也是这招）。
 * 这才叫**同步**：用户装的 Neo 更新了配色表，阅读器立刻跟着变，
 * 而不是拿着我们抄的一份 2026-12 的快照慢慢漂移。
 *
 * ## 为什么要留「静态兜底」
 * 没装 Neo、或装了但没启用时，`.neo-palette-*` 规则根本不存在。
 * 此时探针读到的会是**宿主（思源）当前**的色值 —— 看起来「读成功」，
 * 实际把「旧杂志」渲染成了思源的配色，是最坏的那种静默错误。
 * 所以探针前先确认样式表在（`neoPaletteReady()`），不在就整份放弃，
 * 由 `THEME_PRESETS` 里的内置快照顶上。
 *
 * 本模块保持**无 DOM 依赖**：真正的隐藏容器由调用方注入（`NeoProbeHost`），
 * 于是逻辑可在 Node 里单测，DOM 细节留在 ReaderView 一处。
 */

/**
 * 内置精选的 Neo 配色（2026-12-01 由 3 套扩到 9 套）。
 * 键名与 Neo 的 `neo-palette-<key>` 逐字一致，顺序即色板顺序。
 * 这里是**配色键名的唯一真源**：`ReaderTheme` 与 `THEME_PRESETS` 都由它派生。
 */
export const NEO_PALETTE_KEYS = [
  "oldmagazine",
  "lavender",
  "voyage",
  "gingko",
  "tundra",
  "oxygen",
  "opalite",
  "midnight",
  "lakeside",
] as const;
export type NeoPaletteKey = (typeof NEO_PALETTE_KEYS)[number];

/** 探针读到的一套 Neo 配色（全部为浏览器可解析的颜色字符串） */
export interface NeoPaletteColors {
  bg: string;
  fg: string;
  fg2: string;
  surface: string;
  border: string;
}

/* ================= 实时色值缓存 =================
 *
 * 探针要在浏览器里跑（ReaderView 提供隐藏容器），而色卡预览的取值逻辑在
 * `reader-settings.presetSwatch()`（Node 可测）。两边靠这份缓存对接：
 * ReaderView 采样 → 写缓存 → 色卡读到与「点下去」同一份色值。
 *
 * 缓存为空 = 没采样过（Node 单测、未装 Neo、Neo 未启用）⇒ 调用方用内置快照，
 * 于是「预览与结果不一致」只在 Neo 真的在跑时才可能被打破，且那时两边都是 Neo 真值。
 */
const livePaletteCache = new Map<string, NeoPaletteColors | null>();
const cacheKeyOf = (key: NeoPaletteKey, isDark: boolean) => `${key}|${isDark ? "dark" : "light"}`;

export function getLiveNeoPalette(
  key: NeoPaletteKey,
  isDark: boolean,
): NeoPaletteColors | null {
  return livePaletteCache.get(cacheKeyOf(key, isDark)) ?? null;
}

/**
 * 是否已采样过（与 `getLiveNeoPalette` 的区别：后者分不出「没采过」和「采过但读不到」）。
 * 探针要动 DOM，靠这个判据避免每次重绘都重探一遍。
 */
export function hasLiveNeoPalette(key: NeoPaletteKey, isDark: boolean): boolean {
  return livePaletteCache.has(cacheKeyOf(key, isDark));
}

export function setLiveNeoPalette(
  key: NeoPaletteKey,
  isDark: boolean,
  colors: NeoPaletteColors | null,
): void {
  livePaletteCache.set(cacheKeyOf(key, isDark), colors);
}

/** 宿主主题/配色变了就把缓存作废，否则色卡会一直显示旧配色 */
export function clearLiveNeoPalettes(): void {
  livePaletteCache.clear();
}

/**
 * Neo 的接入状态（2026-12-01，决定色板是否走实时值 + 是否显示引导行）。
 *
 * ⚠️ 「装了 Neo 主题」与「配色表可用」是两件事：色值由 **Neo+ 配套插件**运行时注入，
 * 只启用主题而不启用插件时探针读不到规则。引导文案要分开说这两件事，
 * 否则用户装完主题发现「没变化」，等于白引导。
 *
 * @returns enabled=Neo 主题在跑；paletteReady=Neo+ 已注入配色表（实时同步可用）
 */
export function detectNeo(html?: Element | null, doc?: Document | null): {
  enabled: boolean;
  paletteReady: boolean;
} {
  const h = html ?? (typeof document !== "undefined" ? document.documentElement : null);
  let enabled = !!h?.classList?.contains?.("neo-enabled");
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!enabled && d && typeof d.querySelectorAll === "function") {
    // 自定义主题是以 `<link>` 挂 themes/<名>/theme.css 的形式加载的，
    // 这条兜住「Neo 主题在跑但 neo-enabled 类尚未挂上」的启动早期。
    try {
      for (const el of Array.from(d.querySelectorAll("link[rel='stylesheet']"))) {
        if (/\/themes\/Neo\/theme\.css/i.test((el as HTMLLinkElement).href || "")) {
          enabled = true;
          break;
        }
      }
    } catch {
      /* 读不到 link 不影响其它判据 */
    }
  }
  return { enabled, paletteReady: neoPaletteReady(d) };
}

/**
 * 隐藏容器工厂：调用方在**宿主文档**里建一个不可见节点并挂上给定类名，
 * 返回「读令牌 → 已解析颜色」与「拆掉」两个动作。
 */
export interface NeoProbeHost {
  open(classes: string[]): {
    /**
     * 读某个 CSS 令牌在该容器上下文里**解析后**的颜色。
     *
     * 为什么不是 `getPropertyValue`：Neo 的取值可能是
     * `oklch(from var(--b3-theme-accent) calc(…) h)`，直接拿到的是表达式，
     * 换个上下文就失效。让子节点把它当 `color` 用一次，浏览器会算成绝对色值。
     */
    color(token: string, fallback: string): string;
    close(): void;
  };
}

/**
 * 当前生效的 Neo 配色键。
 *
 * @returns 命中 `NEO_PALETTE_KEYS` 之一时返回该键；未启用 Neo / 用的是别的配色 → null
 */
export function currentNeoPalette(html?: Element | null): NeoPaletteKey | null {
  const el = html ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!el || !el.classList) return null;
  // 只有 neo-enabled 才说明主题真的在跑（类名残留/别的插件同名类都不算）
  if (!el.classList.contains("neo-enabled")) return null;
  for (const k of NEO_PALETTE_KEYS) {
    if (el.classList.contains(`neo-palette-${k}`)) return k;
  }
  return null;
}

/**
 * Neo 的配色表是否已注入。
 *
 * `style[data-neo-css="base"]` 是 Neo-Plus 全量注入那 40 套规则的标记元素；
 * 它在 → 探针有意义；不在 → 探针只会读到宿主色，必须放弃。
 */
export function neoPaletteReady(doc?: Document | null): boolean {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!d || typeof d.querySelector !== "function") return false;
  try {
    return !!d.querySelector('style[data-neo-css="base"]');
  } catch {
    return false;
  }
}

/**
 * 批量采样全部精选配色并写入实时缓存（2026-12-01，供色卡预览）。
 *
 * 九套 × 明暗两档，逐个点开才采样会让色卡先闪快照再跳真值，
 * 所以入口放在「打开设置弹窗 / 明暗档变化 / Neo 换配色」这几处一次性算完。
 * 读不到时缓存 null（不是不写），`presetSwatch` 据此回落内置快照。
 */
export function sampleNeoPalettes(isDark: boolean, host: NeoProbeHost): void {
  for (const k of NEO_PALETTE_KEYS) {
    setLiveNeoPalette(k, isDark, readNeoPalette(k, isDark, host));
  }
}

/**
 * 读一套 Neo 配色在某明暗档下的真实色值。
 *
 * @param key   配色键（与 `neo-palette-*` 一致）
 * @param isDark 取深色档还是亮色档（Neo 每套都有成对的两档）
 * @param host  隐藏容器工厂
 * @returns 读不到时 null（调用方回落到内置快照）
 */
export function readNeoPalette(
  key: NeoPaletteKey,
  isDark: boolean,
  host: NeoProbeHost,
): NeoPaletteColors | null {
  let probe: ReturnType<NeoProbeHost["open"]> | null = null;
  try {
    probe = host.open([
      "neo-enabled",
      `neo-mode-${isDark ? "dark" : "light"}`,
      `neo-palette-${key}`,
    ]);
    // 背景是唯一硬性要求：读不到就说明这套规则没生效（样式表缺失/键名改了），
    // 其余四项允许为空，由调用方回落快照或交给 chromeTokensOf 混色补齐。
    const bg = probe.color("--b3-theme-background", "");
    if (!bg) return null;
    // fg2 的空兜底必须是空串而不是 bg：Neo 的配色表**不定义** `--b3-theme-on-surface`，
    // 拿 bg 兜底会让次级文字（页码/作者/注脚）与底色同色 = 隐形。
    return {
      bg,
      fg: probe.color("--b3-theme-on-background", ""),
      fg2: probe.color("--b3-theme-on-surface", ""),
      surface: probe.color("--b3-theme-surface", ""),
      border: probe.color("--b3-border-color", ""),
    };
  } catch {
    return null;
  } finally {
    try {
      probe?.close();
    } catch {
      /* 拆不掉不影响结果：容器 position:absolute 且 0×0，不会留下可见痕迹 */
    }
  }
}
