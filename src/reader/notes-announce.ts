/**
 * 笔记卡片 · 新功能提示状态（2026-12-16，v0.16.0 首发引导）
 * ==================================================================
 * 两件事需要跨会话记住：
 *  1. 首次锚定气泡是否已经看过（按版本号记，下个新功能可换版本号再提示一次）；
 *  2. 入口「新」角标是否已读（用户打开过笔记卡片后消失）。
 *
 * 持久层用 **cookie**（host 级），不用 localStorage —— 思源桌面端每次启动换
 * 随机本地端口，localStorage 按 origin（含端口）隔离，每次启动都像新用户，
 * 气泡会天天弹（与 notes-prefs.ts / ai-quick-size.ts 同一条根因）。
 * 也不写入设置档：提示是「这台设备上是否看过」，不该跨设备同步。
 */

export const NOTES_ANNOUNCE_COOKIE = "re-notes-announce-v1";
export const NOTES_BADGE_COOKIE = "re-notes-badge-v1";
/** 记在 cookie 里的「已提示版本」；发新功能的引导时递增它即可再次提示 */
export const NOTES_ANNOUNCE_VERSION = "0.16.0";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 730; // 两年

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
    /* 隐私模式 / 沙箱 iframe：当作没看过（宁可多指引一次） */
  }
  return null;
}

function cookieSet(name: string, val: string): void {
  try {
    if (typeof document === "undefined") return;
    document.cookie = `${name}=${encodeURIComponent(val)}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`;
  } catch {
    /* 写不进去也不影响本次使用 */
  }
}

/** 当前版本的新功能气泡还没关闭过 → 需要展示 */
export function shouldShowNotesAnnounce(): boolean {
  return cookieGet(NOTES_ANNOUNCE_COOKIE) !== NOTES_ANNOUNCE_VERSION;
}

/** 用户还没打开过笔记卡片 → 入口保留「新」角标 */
export function shouldShowNotesBadge(): boolean {
  return cookieGet(NOTES_BADGE_COOKIE) !== "1";
}

/** 气泡已关闭（稍后 / 关闭 / 打开）——本版本不再提示；角标另行决定 */
export function markNotesAnnounceSeen(): void {
  cookieSet(NOTES_ANNOUNCE_COOKIE, NOTES_ANNOUNCE_VERSION);
}

/** 用户已打开笔记卡片（任意入口）——气泡不再提示、角标收起 */
export function markNotesOpened(): void {
  cookieSet(NOTES_ANNOUNCE_COOKIE, NOTES_ANNOUNCE_VERSION);
  cookieSet(NOTES_BADGE_COOKIE, "1");
}
