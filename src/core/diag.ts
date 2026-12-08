/**
 * 【临时诊断模块 · 验完即删】iPad 环境探测
 * ------------------------------------------------------------------
 * 用途：在 iPad 思源 App 里执行「RE 阅读器：环境诊断」命令，弹窗显示
 * getFrontend()/getBackend()/UA/触摸点/屏幕尺寸等原始信号，以及 reader
 * 自己的 isMobile()/getDeviceClass() 判定结果。用来坐实「iPad 上
 * getFrontend() 到底返回什么」这个决定性前提。
 *
 * 不改任何正常启动逻辑；验完把本文件与 index.ts 的 diag 命令一起删掉。
 */
import { Dialog, getBackend } from "siyuan";
import { currentFrontend, isMobile, isTouchDevice, getDeviceClass, isIOS, isAndroid } from "./env.ts";
import {
  layoutWidth,
  layoutHeight,
  visualWidth,
  visualHeight,
  viewportWidth,
  isSoftKeyboardOpen,
  keyboardInset,
} from "./responsive.ts";
// 2026-12-08 页宽来源诊断：只读调用 store 的诊断接口，不写任何设置
import { getGlobalSettingsStore, formatWidthDiag } from "../reader/reader-settings.ts";

function widthDiagLines(): string {
  const store = getGlobalSettingsStore();
  if (!store) return "设置 store 未初始化";
  const out: string[] = [];
  for (const scope of ["book", "pdf"] as const) {
    const d = store.getWidthDiag?.(scope);
    out.push(`${scope}: ${d ? formatWidthDiag(d) : "不可用"}`);
  }
  return out.join("\n  ");
}

/* ------------------------------------------------------------------
 * 【临时诊断 · 2026-12-05】批注卡「键盘弹起后自己收」真机取证
 * ------------------------------------------------------------------
 * 桌面无法复现（只有安卓/鸿蒙的 WebView 会把布局视口跟着键盘一起缩），
 * onRelocate 的伪 relocate 闸门加了以后仍然报障 ⇒ 不再靠推断，改成让手机
 * 自己把链路吐出来：谁关了卡片、关的那一刻闸门三要素各是什么。
 * 读取方式：命令面板「RE 阅读器：环境诊断」→ 弹窗底部链路（带复制钮）。
 * 验完随本文件一起删。
 * ------------------------------------------------------------------ */
const TRACE_LIMIT = 60;
const noteTrace: string[] = [];

export function pushNoteTrace(line: string): void {
  try {
    noteTrace.push(`${(performance.now() / 1000).toFixed(2)}s ${line}`);
    if (noteTrace.length > TRACE_LIMIT) noteTrace.splice(0, noteTrace.length - TRACE_LIMIT);
    // 控制台调试也能直接取：__reNoteTrace
    (window as any).__reNoteTrace = noteTrace;
  } catch {
    /* 诊断自身绝不能再造出一个故障 */
  }
}

/* ------------------------------------------------------------------
 * 【临时诊断 · 2026-12-06 P1】触屏手势分支取证
 * ------------------------------------------------------------------
 * 「滑动翻页时上下栏被唤出」的因果链是从代码推出来的，桌面 CDP 合成触摸又
 * 驱动不了 paginator，所以真机上到底走了哪条分支只能让它自己说。
 * 每段手势（touchend 时）记一行：分支名 + 位移 + 时长 + moved/dirty/tapZone。
 * 读取方式：命令面板「RE 阅读器：环境诊断」→ 弹窗底部「手势判定」，或控制台
 * 直接取 `window.__reGestureTrace`。
 * 验完随本文件一起删。
 * ------------------------------------------------------------------ */
export interface GestureTraceEntry {
  /** 秒，与 note trace 同口径 */
  at: number;
  /** 命中的分支：moved / pinch / selection / dirty / no-touch-id / double-tap /
   *  tap-dismiss / tap-prev / tap-next / tap-toggle */
  branch: string;
  dx: number;
  dy: number;
  /** 毫秒（touchstart → touchend） */
  dt: number;
  moved: boolean;
  dirty: boolean;
  /** 本次手势是不是「点按左右两侧翻页」模式 */
  tapZone: boolean;
  /** 有没有登记合成 click 抑制表 */
  guard: boolean;
}
const GESTURE_TRACE_LIMIT = 20;
const gestureTrace: GestureTraceEntry[] = [];

export function pushGestureTrace(entry: GestureTraceEntry): void {
  try {
    gestureTrace.push({
      ...entry,
      at: +(performance.now() / 1000).toFixed(2),
      dx: Number.isFinite(entry.dx) ? Math.round(entry.dx) : entry.dx,
      dy: Number.isFinite(entry.dy) ? Math.round(entry.dy) : entry.dy,
      dt: Number.isFinite(entry.dt) ? Math.round(entry.dt) : entry.dt,
    });
    if (gestureTrace.length > GESTURE_TRACE_LIMIT) {
      gestureTrace.splice(0, gestureTrace.length - GESTURE_TRACE_LIMIT);
    }
    (window as any).__reGestureTrace = gestureTrace;
  } catch {
    /* 诊断自身绝不能再造出一个故障 */
  }
}

function formatGestureTrace(): string {
  if (!gestureTrace.length) return "(本次会话没有记录)";
  return gestureTrace
    .slice(-20)
    .map((g) => {
      const d = Number.isFinite(g.dx) ? `${g.dx},${g.dy}` : "-, -";
      const t = Number.isFinite(g.dt) ? `${g.dt}ms` : "-";
      return `${g.at}s ${g.branch} d=${d} t=${t} moved=${g.moved ? 1 : 0} dirty=${g.dirty ? 1 : 0} zone=${g.tapZone ? 1 : 0} guard=${g.guard ? 1 : 0}`;
    })
    .join("\n  ");
}

function safe(fn: () => unknown): string {
  try {
    const v = fn();
    return typeof v === "string" ? v : String(v);
  } catch (e) {
    return "<调用异常: " + (e instanceof Error ? e.message : String(e)) + ">";
  }
}

function collect(): Record<string, string> {
  const nav = window.navigator as any;
  const ua = safe(() => navigator.userAgent);
  return {
    "getFrontend()": safe(() => currentFrontend()),
    "getBackend()": safe(() => getBackend()),
    "isMobile()（reader判定）": safe(() => isMobile()),
    "getDeviceClass()": safe(() => getDeviceClass()),
    "isTouchDevice()": safe(() => isTouchDevice()),
    "isIOS()": safe(() => isIOS()),
    "isAndroid()": safe(() => isAndroid()),
    "platform": safe(() => navigator.platform),
    "maxTouchPoints": safe(() => String(nav.maxTouchPoints ?? "undefined")),
    "ontouchstart in window": safe(() => String("ontouchstart" in window)),
    "innerWidth × innerHeight": safe(() => `${window.innerWidth} × ${window.innerHeight}`),
    "layoutWidth × layoutHeight": safe(() => `${layoutWidth()} × ${layoutHeight()}`),
    "visualWidth × visualHeight": safe(() => `${visualWidth()} × ${visualHeight()}`),
    "viewportWidth()": safe(() => String(viewportWidth())),
    "screen.width × height": safe(() => `${screen.width} × ${screen.height}`),
    "document.body.classList": safe(() => document.body.className || "(空)"),
    "location.href": safe(() => location.href),
    "UA": ua,
    // 键盘判定链路（批注卡误收的三个输入，缺一不可对上）
    "isSoftKeyboardOpen()": safe(() => String(isSoftKeyboardOpen())),
    "keyboardInset()": safe(() => String(keyboardInset())),
    "innerHeight × visualHeight": safe(() => `${window.innerHeight} × ${visualHeight()}`),
    "批注卡关闭链路": noteTrace.length ? noteTrace.slice(-22).join("\n  ") : "(本次会话没有记录)",
    "手势判定（最近 20 段，末行最新）": formatGestureTrace(),
    "页宽来源（book / pdf）": safe(() => widthDiagLines()),
  };
}

/** 打开环境诊断弹窗 */
export function openDiag(): void {
  const rows = collect();
  const lines = Object.entries(rows).map(([k, v]) => `${k}\n  ${v}`);
  const text = lines.join("\n\n");
  const dialog = new Dialog({
    title: "RE 阅读器 · 环境诊断（iPad）",
    content: `
      <div style="padding:12px;font-family:var(--font-mono);font-size:12px;line-height:1.6">
        <div style="margin-bottom:12px;font-family:var(--font-sans);font-size:13px">
          请把下面全部内容截图发我（或长按选中复制）：
        </div>
        <pre id="re-diag-out" style="white-space:pre-wrap;word-break:break-all;user-select:text;-webkit-user-select:text;background:var(--color-background-secondary);padding:12px;border-radius:8px;border:0.5px solid var(--color-border-tertiary)">${escapeHtml(text)}</pre>
      </div>`,
    width: "640px",
  });
  // 复制到剪贴板按钮，方便直接粘贴文本
  try {
    const bar = dialog.element.querySelector(".b3-dialog__action");
    if (bar) {
      const btn = document.createElement("button");
      btn.className = "b3-button b3-button--outline";
      btn.textContent = "复制诊断信息";
      btn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = "已复制";
        } catch {
          btn.textContent = "复制失败，请截图";
        }
      });
      bar.prepend(btn);
    }
  } catch {
    /* 没有 action 栏就算了，截图同样可用 */
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
