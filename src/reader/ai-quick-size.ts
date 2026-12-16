/**
 * 选段「即时解释」小窗 · 尺寸记忆（2026-12-12）
 * ==================================================================
 * 用户把卡片拖大一次，下次开窗就该还是那么大 —— 否则「能拖」这件事等于没发生。
 *
 * ## 为什么是 cookie，不是 localStorage、也不进设置档
 *  · **localStorage 不行**：它按 origin（**含端口**）隔离，而思源桌面端每次启动
 *    换一个随机本地端口 ⇒ 每次都是空桶（2026-12-12 书架 / 页宽两次事故的同一条根因，
 *    详见 `device-scope.ts` 头注释）。cookie 只按 **host** 隔离、不认端口。
 *  · **设置档不行**：`hiword-reader-settings.json` 参与思源同步，桌面拖到 600px 的
 *    窗口尺寸同步到手机 390px 屏上直接超屏。这是「这台机器的观感」，天然属于设备层。
 *  · 体积也对：一个 `460x520` 这样的字符串，一个 cookie 就够，不必为它动
 *    `DEVICE_FIELDS` / schema / 迁移那一整套。
 *
 * ## 存什么
 * 只存用户**拖出来**的尺寸。没拖过 = 没有 cookie = 卡片按默认口径（384px 宽、高度自适应），
 * 所以「清除记忆」= 删 cookie，不需要额外一个 `default` 值去判断。
 */

/** cookie 名（host 级，跨端口） */
export const AIQ_SIZE_COOKIE = "re-aiq-size-v1";

/** 拖拽下限：再小正文就只剩两三字一行，圆角/手柄也会互相压 */
export const AIQ_SIZE_MIN_W = 280;
export const AIQ_SIZE_MIN_H = 160;
/** 拖拽上限：超过这个宽度，一句话横跨 900px 反而难读 */
export const AIQ_SIZE_MAX_W = 760;
export const AIQ_SIZE_MAX_H = 900;

/** 默认宽度（与 `.aiq-card` 的 `min(384px, …)` 同值；高度默认自适应，故不存在默认 h） */
export const AIQ_SIZE_DEFAULT_W = 384;

/** 两年；窗口大小是「这台机器的习惯」，不该过期 */
const COOKIE_MAX_AGE = 60 * 60 * 24 * 730;

export interface QuickCardSize {
  w: number;
  h: number;
}

export interface ViewBox {
  w: number;
  h: number;
}

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * 尺寸夹到「可用区间」。
 * 屏幕（readerView 实测尺寸）给的是**更紧的上限**：笔记本 13 寸上存了 700×800 的卡，
 * 换到半屏窗口时得自己收敛，否则卡片右半截和底栏永远在屏幕外。
 */
export function clampCardSize(size: QuickCardSize, view?: ViewBox): QuickCardSize {
  const maxW = view?.w ? Math.min(AIQ_SIZE_MAX_W, Math.max(AIQ_SIZE_MIN_W, view.w - 24)) : AIQ_SIZE_MAX_W;
  const maxH = view?.h ? Math.min(AIQ_SIZE_MAX_H, Math.max(AIQ_SIZE_MIN_H, view.h - 24)) : AIQ_SIZE_MAX_H;
  return {
    w: clampNum(size.w, AIQ_SIZE_MIN_W, maxW),
    h: clampNum(size.h, AIQ_SIZE_MIN_H, maxH),
  };
}

function cookieGet(name: string): string | null {
  try {
    if (typeof document === "undefined" || !document.cookie) return null;
    for (const part of document.cookie.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() !== name) continue;
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  } catch {
    /* 隐私模式 / 沙箱 iframe：当作没有记忆 */
  }
  return null;
}

function cookieSet(name: string, val: string | null): void {
  try {
    if (typeof document === "undefined") return;
    const base = `${name}=${val == null ? "" : encodeURIComponent(val)}; path=/; SameSite=Lax`;
    document.cookie = val == null ? `${base}; max-age=0` : `${base}; max-age=${COOKIE_MAX_AGE}`;
  } catch {
    /* 写不进去就算了，不影响这次拖拽本身 */
  }
}

/** 读回记忆尺寸；没拖过 / 数据坏了 / 被夹到下限以下 → null（按默认口径走） */
export function readQuickCardSize(): QuickCardSize | null {
  const raw = cookieGet(AIQ_SIZE_COOKIE);
  if (!raw) return null;
  const m = /^(\d{2,4})x(\d{2,4})$/.exec(raw.trim());
  if (!m) return null;
  const size = { w: Number(m[1]), h: Number(m[2]) };
  if (!Number.isFinite(size.w) || !Number.isFinite(size.h)) return null;
  return clampCardSize(size);
}

/** 记住尺寸；传 null = 清掉记忆（回到默认口径，卡片下次自动适配内容高度） */
export function writeQuickCardSize(size: QuickCardSize | null): void {
  if (!size) {
    cookieSet(AIQ_SIZE_COOKIE, null);
    return;
  }
  const s = clampCardSize(size);
  cookieSet(AIQ_SIZE_COOKIE, `${s.w}x${s.h}`);
}

/** `460x520` 这种存档格式（导出给测试/日志用，避免两处各写一遍模板串） */
export function formatCardSize(size: QuickCardSize): string {
  return `${size.w}x${size.h}`;
}
