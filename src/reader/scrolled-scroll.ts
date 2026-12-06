/**
 * 连续滚动模式（`flow="scrolled"`）的滚动条与滚轮（2026-12-07）。
 *
 * ## 为什么单独一个模块
 * 两件事都**只能**发生在 foliate 的滚动容器 `#container` 上，而它
 *   · 在 paginator 的 shadow root 里（`paginator.js:1472`
 *     `:host([flow="scrolled"]) #container { overflow: auto }`），
 *   · **不在** `setStyles()` 的作用域内 —— 那套样式是写进每个内容 iframe
 *     的 `<style>`（`paginator.js:3947` `setStyles()`），够不到 shadow 里的
 *     `#container`。
 * ⇒ 唯一稳定的通路是往 paginator 的 shadow root 里追加一个 `<style>`。
 *   这条通路与宿主样式、与 vendor 源码都解耦，升级 foliate 不会丢。
 *
 * ## 两个问题是分开的
 *
 * ### ① 观感：右缘那条亮灰滚动条
 * macOS 的 15px 经典滚动条压在书页右缘，深色阅读主题下就是一条刺眼白线。
 * 处理：自定义成 8px，**宽度恒定**（不随显隐变化）——
 *   宽度一变就要重排（滚动条占 layout 宽度，正文宽度跟着变 ⇒ 行末跳位），
 *   所以「隐藏」的含义是 **thumb 透明**，不是 width:0。
 * 静止态 thumb 全透明 ⇒ 视觉干净；滚动时 `.re-sb-live` 让 thumb 浮现，
 * 停 1s 去掉 class ⇒ CSS transition 淡出。全程纯 CSS，零 reflow。
 *
 * ⚠️ `scrollbar-width` 必须是 `auto`。Chrome 里元素一旦有非 auto 的
 *   `scrollbar-width`（含继承来的 `thin`），`::-webkit-scrollbar` 会被
 *   整个忽略并按平台取整（实测 thin → 11px）。`auto` 才让自定义生效。
 *
 * ### ② 功能：滚动模式下滚轮完全失效（真 bug，不是观感问题）
 * 根因：**wheel 事件不跨 iframe 边界**。正文在 iframe 里，滚动容器却是父文档
 * shadow 里的 `#container` —— 指针压在 iframe 上时，wheel 被 iframe 吃掉
 * （它自己没内容可滚），`#container` 永远收不到，于是「滚轮滚不动」。
 *   · 键盘 ↑↓ 正常（事件不进 iframe）
 *   · 实测把 iframe 设 `pointer-events:none` 立刻能滚 ⇒ 根因确认
 *   ⚠️ 但**不能**用 `pointer-events:none` 修 —— 那会废掉划词 / 批注 / 链接点击。
 * 修法：在内容文档上拦 wheel，`preventDefault()` 后手动把增量转给 `#container`
 * （`scrollBy`，浏览器自己钳制边界）。
 *
 * 铁律：**别再加第二套方案**。曾同时留过「自写手势翻页 + foliate 原生滚动」，
 * 结果是「有时翻、有时不翻、有时两页」。
 */

/** 滚动时挂到 `#container` 上的 class（CSS transition 的开关） */
export const SCROLLED_LIVE_CLASS = "re-sb-live";

/** 注入的 `<style>` 的标识属性（重注入时用来复用同一个节点） */
const STYLE_ATTR = "data-re-scrolled-scrollbar";

/** 自绘滚动条宽度（CSS px）。8px = 看得见、又不抢正文的折中 */
export const SCROLLED_SCROLLBAR_WIDTH = 8;

/** 滚动停止后多久淡出（与 CSS transition 一起构成「停 1 秒淡出」） */
export const SCROLLED_LIVE_HOLD_MS = 1000;

const THUMB_LIVE = "rgba(128,128,128,.55)";
const THUMB_HOVER = "rgba(128,128,128,.72)";
const THUMB_IDLE_VISIBLE = "rgba(128,128,128,.42)";
const THUMB_IDLE_HIDDEN = "rgba(128,128,128,0)";

/**
 * 生成注入 paginator shadow root 的滚动条 CSS。
 *
 * @param alwaysVisible 设置项「显示滚动条」：true = 常显；false = 只在滚动时浮现
 */
export function buildScrolledScrollbarCss(alwaysVisible: boolean): string {
  const idle = alwaysVisible ? THUMB_IDLE_VISIBLE : THUMB_IDLE_HIDDEN;
  const w = SCROLLED_SCROLLBAR_WIDTH;
  // 用 `#container` 而不是 `:host(...) #container`：注入的 style 追加在
  // paginator 自己的样式表**之后**，同特异性下后者胜 ⇒ 直接覆盖即可，
  // 不依赖宿主属性（少一个要同步的状态）。
  return `/* REword · 连续滚动滚动条（由插件运行时注入，勿手改） */
#container {
  /* 必须是 auto：thin / none 会让 Chrome 忽略 ::-webkit-scrollbar */
  scrollbar-width: auto;
  scrollbar-color: auto;
}
#container::-webkit-scrollbar {
  width: ${w}px;
  height: ${w}px;
}
#container::-webkit-scrollbar-track,
#container::-webkit-scrollbar-corner {
  background: transparent;
}
#container::-webkit-scrollbar-thumb {
  background-color: ${idle};
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
  transition: background-color 180ms ease;
}
#container.${SCROLLED_LIVE_CLASS}::-webkit-scrollbar-thumb {
  background-color: ${THUMB_LIVE};
}
#container::-webkit-scrollbar-thumb:hover {
  background-color: ${THUMB_HOVER};
}`;
}

/**
 * 把滚动条样式注入 / 更新到 paginator 的 shadow root。
 *
 * 幂等：已有 `<style data-re-scrolled-scrollbar>` 时只改 textContent，
 * 内容没变就什么都不做（避免每帧重设样式表）。
 *
 * ⚠️ paginator 只在 **constructor** 里 `#root.innerHTML = …`（`paginator.js:1387`），
 *   之后不再重建 shadow 内容 ⇒ 追加的节点不会丢；换书时 renderer 是同一个
 *   元素、shadow root 也是同一个，仍然有效。若取不到 root 由调用方稍后重试。
 */
export function ensureScrolledScrollbarStyle(
  root: ShadowRoot | null | undefined,
  alwaysVisible: boolean
): void {
  if (!root) return;
  let el = root.querySelector(`style[${STYLE_ATTR}]`) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.setAttribute(STYLE_ATTR, "");
    root.appendChild(el);
  }
  const css = buildScrolledScrollbarCss(alwaysVisible);
  if (el.textContent !== css) el.textContent = css;
}

/**
 * 给滚动容器挂「滚动中浮现」指示：scroll 时加 class，停 `holdMs` 后去掉。
 *
 * 纯 class 切换 + CSS transition —— 不碰 transform / 不动布局，
 * 不会和 foliate 自己的 `#container` 合成层打架。
 *
 * @returns 卸载函数（切回分页模式 / 换书时调用）
 */
export function attachScrolledLiveIndicator(
  container: HTMLElement,
  holdMs: number = SCROLLED_LIVE_HOLD_MS
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onScroll = () => {
    // 已是 live 时不要重复 addClass（避免每帧写 DOM 属性触发样式重算）
    if (!container.classList.contains(SCROLLED_LIVE_CLASS)) {
      container.classList.add(SCROLLED_LIVE_CLASS);
    }
    if (timer != null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      container.classList.remove(SCROLLED_LIVE_CLASS);
    }, holdMs);
  };
  container.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    container.removeEventListener("scroll", onScroll);
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    container.classList.remove(SCROLLED_LIVE_CLASS);
  };
}

/** 把 wheel 的 delta 归一成像素（0=像素 / 1=行 / 2=页） */
export function wheelDeltaPx(e: WheelEvent, viewportHeight: number): { dx: number; dy: number } {
  const unit =
    e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(1, viewportHeight) : 1;
  return { dx: (e.deltaX || 0) * unit, dy: (e.deltaY || 0) * unit };
}

/**
 * 事件路径上是否有「还能沿该方向滚」的内层滚动区（书内 `<pre>`、长表格等）。
 *
 * 有则**必须放行**给元素自己滚 —— 我们在 iframe 里 `preventDefault()` 之后
 * 原生滚动就没了，若还硬转给外层容器，书内的横向代码块/表格就永远滚不动。
 *
 * ⚠️ 必须跳过 `html` / `body`：它们本身就在路径上，滚动模式下内容由外层
 *   `#container` 接管，body 的 `scrollHeight > clientHeight` 恒成立，
 *   不跳过的话每一次滚轮都会被判成「内层可滚」⇒ 转发永久失效。
 * ⚠️ 跨 realm：iframe 里的节点不能用主文档的 `instanceof Element` 判，
 *   只认 `nodeType === 1`；`getComputedStyle` 也用元素自己的 defaultView。
 */
function hasInnerScrollRoom(e: WheelEvent, dx: number, dy: number): boolean {
  let path: any[] = [];
  try {
    path = typeof e.composedPath === "function" ? e.composedPath() : [];
  } catch {
    return false;
  }
  const horizontal = Math.abs(dx) > Math.abs(dy);
  for (const node of path) {
    if (!node || node.nodeType !== 1) continue;
    const el = node as HTMLElement;
    const doc = el.ownerDocument;
    if (!doc) continue;
    if (el === doc.body || el === doc.documentElement) continue;
    // 快速筛：没有任何溢出就跳过（省掉高频 wheel 里的 getComputedStyle）
    const overflowY = el.scrollHeight - el.clientHeight;
    const overflowX = el.scrollWidth - el.clientWidth;
    if (horizontal ? overflowX < 1 : overflowY < 1) continue;
    const view = doc.defaultView;
    if (!view) continue;
    const cs = view.getComputedStyle(el);
    if (horizontal) {
      if (!/(auto|scroll|overlay)/.test(cs.overflowX)) continue;
      const room = dx > 0
        ? el.scrollWidth - el.clientWidth - el.scrollLeft
        : el.scrollLeft;
      if (room > 1) return true;
    } else {
      if (!/(auto|scroll|overlay)/.test(cs.overflowY)) continue;
      const room = dy > 0 ? overflowY - el.scrollTop : el.scrollTop;
      if (room > 1) return true;
    }
  }
  return false;
}

/**
 * 把一次 wheel 事件「转交」给 foliate 的滚动容器。
 *
 * 这是「滚轮滚不动」的修复本体：iframe 里的 wheel 到不了外层 `#container`，
 * 我们在 iframe 里拦下来，自己把增量喂给容器。
 *
 * @returns true = 已消费（调用方应 `preventDefault()`）；false = 放行
 */
export function scrollContainerByWheel(
  container: HTMLElement | null,
  e: WheelEvent
): boolean {
  if (!container) return false;
  const { dx, dy } = wheelDeltaPx(e, container.clientHeight);
  if (!dx && !dy) return false;
  if (hasInnerScrollRoom(e, dx, dy)) return false;
  try {
    // scrollBy 会自己把值钳制在合法范围内（含 RTL 的负向坐标系），
    // 比手写 `scrollTop = clamp(cur + dy)` 少一次强制布局读取。
    container.scrollBy({ left: dx, top: dy, behavior: "auto" });
  } catch {
    container.scrollTop += dy;
    container.scrollLeft += dx;
  }
  return true;
}
