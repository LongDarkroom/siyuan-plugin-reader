/**
 * 笔记卡片 · 界面偏好持久化（2026-12-16）
 * ==================================================================
 * 存的是「这台机器的界面习惯」：视图（卡片/表格）、侧栏是否收起、排序键与方向。
 *
 * 持久层用 **cookie**（host 级），不用 localStorage —— 思源桌面端每次启动换
 * 随机本地端口，localStorage 按 origin（含端口）隔离，每次启动都像新用户
 * （2026-12-12 书架/页宽/小窗三次事故同一条根因，见 ai-quick-size.ts 头注释）。
 * 也不写进设置档：设置档参与思源同步，桌面收起的侧栏同步到手机上不一定合适。
 */
import {
  NOTES_SORT_KEYS,
  defaultDirForSort,
  type NotesSortKey,
  type NotesView,
} from "./notes-filter.ts";

export const NOTES_PREFS_COOKIE = "re-notes-prefs-v1";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 730; // 两年

/** 侧栏宽度界限（与思源左侧栏手感一致；过宽会挤掉卡片网格，过窄书名全被截断） */
export const NOTES_SIDE_MIN = 184;
export const NOTES_SIDE_MAX = 460;
export const NOTES_SIDE_DEFAULT = 264;

export interface NotesPrefs {
  view: NotesView;
  collapsed: boolean;
  sort: NotesSortKey;
  dir: "asc" | "desc";
  /** 筛选栏宽度（px），桌面端可拖拽中间分隔条调整 */
  sideWidth: number;
}

/** 非数值 / 超界一律收敛到合法区间（缺省回默认宽度） */
export function clampSideWidth(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return NOTES_SIDE_DEFAULT;
  return Math.min(NOTES_SIDE_MAX, Math.max(NOTES_SIDE_MIN, Math.round(v)));
}

export function defaultNotesPrefs(): NotesPrefs {
  return {
    view: "card",
    collapsed: false,
    sort: "created",
    dir: defaultDirForSort("created"),
    sideWidth: NOTES_SIDE_DEFAULT,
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
    /* 写不进去不影响本次使用 */
  }
}

/** 规整任意输入为合法偏好（坏字段逐项回落默认，不整体丢弃） */
export function normalizeNotesPrefs(raw: unknown): NotesPrefs {
  const def = defaultNotesPrefs();
  if (!raw || typeof raw !== "object") return def;
  const r = raw as Record<string, unknown>;
  const view = r.view === "table" ? "table" : "card";
  const collapsed = r.collapsed === true;
  const sort = NOTES_SORT_KEYS.includes(r.sort as NotesSortKey) ? (r.sort as NotesSortKey) : def.sort;
  const dir = r.dir === "asc" || r.dir === "desc" ? r.dir : defaultDirForSort(sort);
  const sideWidth = clampSideWidth(r.sideWidth);
  return { view, collapsed, sort, dir, sideWidth };
}

/** 读回偏好（无 cookie / 数据坏了 → 默认值） */
export function readNotesPrefs(): NotesPrefs {
  const raw = cookieGet(NOTES_PREFS_COOKIE);
  if (!raw) return defaultNotesPrefs();
  try {
    return normalizeNotesPrefs(JSON.parse(raw));
  } catch {
    return defaultNotesPrefs();
  }
}

/** 写入偏好（sanitize 后落 cookie；传 null 清空回到默认） */
export function writeNotesPrefs(prefs: NotesPrefs | null): void {
  if (!prefs) {
    cookieSet(NOTES_PREFS_COOKIE, null);
    return;
  }
  const p = normalizeNotesPrefs(prefs);
  cookieSet(NOTES_PREFS_COOKIE, JSON.stringify(p));
}
