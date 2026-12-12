/**
 * 统一定位服务（2026-12-09）
 * ================================================================
 * 背景：定位入口一度散成 10+ 条并行链路 —— 目录走 goToc(href)、书签走 goTo(cfi)、
 * 搜索走 goTo(cfi)、进度条走 goToFraction、PDF 页码走 goPdfPage(三套兜底)、
 * 脚注走 goTo(href) + renderer.goTo 兜底……每个入口各自决定「用哪种锚点」和
 * 「失败怎么降级」，改一处容易漏掉另一处，也看不出全貌。
 *
 * 本模块把「去往某个位置」收敛为**一次调用**：
 *   1. 调用方只描述**语义目标**（LocatorTarget）—— cfi / href / fraction / page / section；
 *   2. buildNavPlan 负责翻译成 foliate 的三种原语（纯函数，可单测）；
 *   3. goToLocator 负责执行 + 吞异常，返回真实走的分支。
 *
 * 刻意**不做**的事（避免把风险引进这次收敛）：
 *   - 不改变既有跳转语义：page 仍优先用 goToFraction（与改前一致），
 *     没有总页数时才退 renderer.goTo 按 section 下标精确落页；
 *   - 不接管 prevSection/nextSection（相对翻章不是「目标定位」）；
 *   - 不接管开书恢复（view.init 的 lastLocation 是另一套生命周期）。
 */

/** 语义定位目标（调用方只关心「去哪」，不关心用哪种原语） */
export type LocatorTarget =
  /** EPUB CFI，元素级最精确 */
  | { kind: "cfi"; cfi: string }
  /** 书内 href（可带 #anchor），目录 / 内链 / 脚注用 */
  | { kind: "href"; href: string }
  /** 全书进度 0~1 */
  | { kind: "fraction"; fraction: number }
  /** 全书百分比 0~100（UI 输入用） */
  | { kind: "percent"; percent: number }
  /** 页码（1-based，PDF 专用） */
  | { kind: "page"; page: number }
  /** 直接给 section 下标（可带 anchor 函数/偏移），脚注兜底用 */
  | { kind: "section"; index: number; anchor?: any };

/** 定位上下文：只放「书本身决定了什么」，不放组件状态 */
export interface LocatorContext {
  /** PDF 总页数（0 / 缺省 = 未知） */
  totalPages?: number;
  /** 总 section 数（EPUB 分节 / PDF 页数共用） */
  totalSections?: number;
}

/** 翻译后的 foliate 原语 */
export type NavPlan =
  | { via: "goTo"; arg: string | { fraction: number } }
  | { via: "goToFraction"; fraction: number }
  | { via: "rendererGoTo"; index: number; anchor?: any }
  | { via: "none"; reason: "empty-target" | "no-plan" };

export type LocatorVia = NavPlan["via"];

export interface LocatorResult {
  ok: boolean;
  via: LocatorVia;
  /** 执行期抛出的原始异常（调用方决定记日志还是静默） */
  error?: unknown;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** 1-based 页码 → 0~1 进度。PDF 的 section 与页一一对应，故分母是总页数。 */
export function pdfPageToFraction(page: number, totalPages: number): number {
  if (!Number.isFinite(page) || !Number.isFinite(totalPages) || totalPages <= 0) return 0;
  // 上限 0.999：fraction 恰好 1 会落到「书末之后」，foliate 的 getSection 取不到
  return Math.min(Math.max(0, (page - 1) / totalPages), 0.999);
}

/**
 * 语义目标 → foliate 原语（纯函数，无副作用、不碰 view）。
 *
 * 分支说明：
 * - cfi / href：直接交给 view.goTo（字符串），foliate 内部 resolveNavigation 分流；
 * - fraction / percent：goToFraction（按 section size 累加推算，与进度条一致）；
 * - page：有总页数 → 折成 fraction（与改前 goPdfPage 方案 A 完全一致）；
 *         无总页数但有 section → renderer.goTo({index}) 精确落页（改前是死分支，
 *         因为 foliate 的 view 上并没有 goToPage）；
 * - section：renderer.goTo({index, anchor})，避开 view.goTo 把对象塞进 history。
 */
export function buildNavPlan(target: LocatorTarget, ctx: LocatorContext): NavPlan {
  switch (target.kind) {
    case "cfi": {
      const cfi = String(target.cfi ?? "").trim();
      return cfi ? { via: "goTo", arg: cfi } : { via: "none", reason: "empty-target" };
    }
    case "href": {
      const href = String(target.href ?? "").trim();
      return href ? { via: "goTo", arg: href } : { via: "none", reason: "empty-target" };
    }
    case "fraction":
      return Number.isFinite(target.fraction)
        ? { via: "goToFraction", fraction: clamp01(target.fraction) }
        : { via: "none", reason: "empty-target" };
    case "percent":
      return Number.isFinite(target.percent)
        ? { via: "goToFraction", fraction: clamp01(target.percent / 100) }
        : { via: "none", reason: "empty-target" };
    case "page": {
      if (!Number.isFinite(target.page) || target.page < 1) {
        return { via: "none", reason: "empty-target" };
      }
      const totalPages = Number(ctx.totalPages) || 0;
      if (totalPages > 0) {
        return { via: "goToFraction", fraction: pdfPageToFraction(target.page, totalPages) };
      }
      const totalSections = Number(ctx.totalSections) || 0;
      if (totalSections > 0) {
        return {
          via: "rendererGoTo",
          index: Math.min(target.page - 1, totalSections - 1),
        };
      }
      return { via: "none", reason: "no-plan" };
    }
    case "section": {
      if (!Number.isFinite(target.index) || target.index < 0) {
        return { via: "none", reason: "empty-target" };
      }
      return { via: "rendererGoTo", index: target.index, anchor: target.anchor };
    }
    default:
      return { via: "none", reason: "no-plan" };
  }
}

/** 「去往」输入框：PDF 的纯数字是页码，EPUB 的数字 / 百分比是全书进度。 */
export function parseLocatorInput(input: string, mode: "page" | "percent"): LocatorTarget | null {
  const text = String(input ?? "").trim();
  if (!text) return null;
  if (mode === "page") {
    if (!/^\d+$/.test(text)) return null;
    const page = Number(text);
    return Number.isSafeInteger(page) && page >= 1 ? { kind: "page", page } : null;
  }
  const match = text.match(/^(\d+(?:\.\d+)?)\s*[%％]?$/);
  if (!match) return null;
  const percent = Number(match[1]);
  return percent >= 0 && percent <= 100 ? { kind: "percent", percent } : null;
}

/** 拖动进度条时，在阈值内吸附最近的章节刻度；marks 与返回值均为 0~1。 */
export function snapFractionToMarks(
  fraction: number,
  marks: readonly number[],
  tolerance = 0.004
): number {
  const value = clamp01(fraction);
  let nearest = value;
  let distance = Math.max(0, tolerance);
  for (const mark of marks) {
    if (!Number.isFinite(mark)) continue;
    const d = Math.abs(clamp01(mark) - value);
    if (d <= distance) {
      distance = d;
      nearest = clamp01(mark);
    }
  }
  return nearest;
}

/** 前进 / 后退只操作 foliate 已有历史栈；不可走时明确返回 false。 */
export function goToHistory(view: any, direction: "back" | "forward"): boolean {
  const history = view?.history;
  if (!history) return false;
  if (direction === "back") {
    if (!history.canGoBack || typeof history.back !== "function") return false;
    history.back();
    return true;
  }
  if (!history.canGoForward || typeof history.forward !== "function") return false;
  history.forward();
  return true;
}

/**
 * 执行一次定位。view 未就绪、目标为空、底层原语缺失、执行抛错都返回 ok:false，
 * 绝不向上抛 —— 定位失败不该打断阅读（与 page-turn.ts 的容错口径一致）。
 */
export async function goToLocator(
  view: any,
  target: LocatorTarget,
  ctx: LocatorContext
): Promise<LocatorResult> {
  const plan = buildNavPlan(target, ctx);
  if (!view || plan.via === "none") return { ok: false, via: "none" };
  try {
    switch (plan.via) {
      case "goTo":
        if (typeof view.goTo !== "function") return { ok: false, via: plan.via };
        await view.goTo(plan.arg);
        return { ok: true, via: plan.via };
      case "goToFraction":
        if (typeof view.goToFraction !== "function") return { ok: false, via: plan.via };
        await view.goToFraction(plan.fraction);
        return { ok: true, via: plan.via };
      case "rendererGoTo": {
        const renderer = view.renderer;
        if (typeof renderer?.goTo !== "function") return { ok: false, via: plan.via };
        await renderer.goTo({ index: plan.index, anchor: plan.anchor });
        return { ok: true, via: plan.via };
      }
      default:
        return { ok: false, via: "none" };
    }
  } catch (error) {
    return { ok: false, via: plan.via, error };
  }
}
