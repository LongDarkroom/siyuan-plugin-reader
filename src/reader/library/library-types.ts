/**
 * 书库类型与常量（library/ 层）
 * ---------------------------------------------------------------
 * 从 bookshelf-store.ts 原位抽取而来，保持形状 100% 不变以保证老数据兼容。
 * 新增条目校验器 isValidBookMeta / isValidBookGroup，供 library-persist 的
 * 安全恢复（坏条 quarantine）使用。
 *
 * 对应 Readest 蓝图：本文件 ≈ Readest libs/library.ts 的「类型与常量」部分。
 */

import { type BookType } from "../reader-mode.ts";

/** 阅读进度：cfi（EPUB 定位）/ fraction（通用比例定位 0-1）/ index（章节或页码 0-based） */
export interface ReadingProgress {
  cfi?: string;
  fraction?: number;
  index?: number;
  // [REword patch 2026-08-29] PDF 缩放状态（仅 PDF 用，optional 字段，老数据兼容）
  zoom?: ZoomState;
  // 2026-09-09 PDF 阅读进度修复：显式页码（1-based）。
  // foliate fixed-layout 上报 size:1 → 保存的 fraction 是「页尾边界」，getSection
  // 反解会落到下一页（每次会话 +1 页累积漂移）；PDF 恢复改用页码精确换算。
  page?: number;
  /**
   * 已读章节 href 列表（2026-10-09 新增，目录「已读 N/M」的落盘依据）
   *
   * 🔴 为什么用 `string[]` 而不是 `string[]` 的 Set / 数字位图：
   * 本文件是**纯类型 + 常量**模块（被 iOS/桌面/小程序多处import），
   * 不能引 JS 运行时结构；而 href 字符串数组天然是 JSON 友好的。
   *
   * 存储形态是数组（可序列化），运行时用 `new Set(数组)` 还原去重查询。
   *
   * ⚠️ 容量上限见 `ReaderView.VISITED_MAX` —— 大书（数百章）的 href 很长，
   *   全量落盘会让 progress 体积膨胀到影响 `save()` 写盘速度。
   */
  visitedHrefs?: string[];
  /**
   * 视口第一段文字的指纹（2026-12-12 新增，≤28 字，只存不带样式）。
   *
   * 为什么 position 已经存了 cfi/fraction 还要它：
   *   「页」是**视口产物** —— 窗口宽、栏数、字号、行高、边距任一变化都会重新分页，
   *   同一 fraction 落到别的字上；cfi 抗版式变化但只到元素级，元素跨页时只能回到
   *   元素起点。指纹是内容坐标 + 页内偏移，恢复时拿它核对、不一致就按它纠偏。
   *
   * 老数据没有这个字段 ⇒ 走原来的 cfi/fraction 恢复，行为不变。
   */
  anchorText?: string;
}

/** PDF 缩放状态（per-file 持久化） */
export type ZoomState =
  | { kind: "fit-width" }
  | { kind: "fit-page" }
  | { kind: "custom"; scale: number }; // 0.25 - 4.0

/** 缩放预设档位（Zoom in/out 步进用，参考 Obsidian PDF++） */
export const ZOOM_PRESETS: readonly number[] = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0] as const;

/* ================================================================
 * 2026-08-29 书架 P0/P1：阅读状态 / 分组 / 标签 / 排序 / 筛选
 * ================================================================ */

/** 阅读状态：想读（未开始）/ 在读 / 读完 */
export type BookStatus = "unread" | "reading" | "finished";

/* ================================================================
 * 2026-08-29 书架 P2：macOS 风格 7 色 token
 * - 用于 BookGroup.color / BookMeta.color / BookFilter.color
 * - 不用裸 hex 存储,token 化便于未来扩展自定义色 + 主题适配
 * - 与 docs/bookshelf-interaction-refinement.md §2.1 保持一致
 * ================================================================ */

/** 7 色 token（与 macOS Finder 6 色 + 灰色归档对齐,沿用用户截图） */
export type BookColor = "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "gray";

/** 7 色字典:UI swatch 渲染 / 排序时反查索引 / 任意模块查找 token 用 */
export const BOOK_COLORS: readonly { token: BookColor; label: string; hex: string }[] = [
  { token: "red", label: "红", hex: "#ff453a" },
  { token: "orange", label: "橙", hex: "#ff9f0a" },
  { token: "yellow", label: "黄", hex: "#ffd60a" },
  { token: "green", label: "绿", hex: "#34c759" },
  { token: "blue", label: "蓝", hex: "#0a84ff" },
  { token: "purple", label: "紫", hex: "#bf5af2" },
  { token: "gray", label: "灰", hex: "#8e8e93" },
] as const;

/** 反查 token → 索引(用于颜色排序),O(1) 字典 */
export const BOOK_COLOR_INDEX: Record<BookColor, number> = (() => {
  const out = {} as Record<BookColor, number>;
  BOOK_COLORS.forEach((c, i) => (out[c.token] = i));
  return out;
})();

/** 校验颜色 token 合法性,用于 API 入口的脏数据防御 */
export function isValidBookColor(s: unknown): s is BookColor {
  return typeof s === "string" && s in BOOK_COLOR_INDEX;
}

/** 用户自建分组（书架「文件夹」），独立索引文件持久化 */
export interface BookGroup {
  id: string;
  name: string;
  createdAt: number;
  /** 2026-08-29 新增:macOS 风格 7 色 token,见 BOOK_COLORS 字典;缺省 = 无色 */
  color?: BookColor;
}

/** 排序键 */
export type BookSortKey =
  | "lastRead"
  | "addedAt"
  | "title"
  | "author"
  | "progress"
  | "readingTime"
  | "rating"
  | "size"
  | "color";

/** 排序方向 */
export type SortDir = "asc" | "desc";

/** 书架筛选条件（全部 optional，缺省 = 不限） */
export interface BookFilter {
  /** 关键词：匹配书名 / 作者 / 标签 / 丛书 */
  keyword?: string;
  /** 阅读状态；"all" 或缺省 = 不限 */
  status?: BookStatus | "all";
  /** 格式（小写，如 epub/pdf）；"all" 或缺省 = 不限 */
  format?: string;
  /** 单标签精确匹配 */
  tag?: string;
  /** 分组：具体 id / "ungrouped" 未分组 / "all" 不限 */
  groupId?: string;
  /** 仅看收藏 */
  favoriteOnly?: boolean;
  /** 最低评分（1-5） */
  minRating?: number;
  /** 2026-08-29 新增:单色精确匹配;缺省 = 不限 */
  color?: BookColor;
}

/** 阅读书签（2026-08-29 新增：对齐 Obsidian weave 的「书签 / 参考阅读点」） */
export interface BookMark {
  id: string;
  /** foliate CFI 锚点（PDF 时为 foliate 自派发的锚点串） */
  cfi: string;
  /** 用户可改的书签名；缺省时 UI 回退显示章节名 */
  label?: string;
  /** 书签处的正文摘录（前若干字，便于列表里辨认位置） */
  excerpt?: string;
  createdAt: number;
  /** 2026-09-03 新增：媒体类型双保险（pdf/epub/other）。渲染「我的标记」抽屉时按当前书籍过滤，防止跨格式串味 */
  bookType?: BookType;
}

export interface BookMeta {
  id: string;
  title: string;
  author?: string;
  /** EPUB 语言（dc:language） */
  language?: string;
  /** epub / mobi / azw3 / fb2 / cbz / pdf / txt / md */
  format: string;
  /**
   * 思源 data 内路径（书库副本）。
   *
   * ⚠️ 引用式书源（`src` 存在）时这里是**空串**：书不在书库里，只存指针。
   * 判断「书在哪」请用 `src` 而不是 `path` 是否为空 —— 空 path 的唯一含义
   * 就是「这本书没有副本」。
   */
  path: string;
  /**
   * 引用式书源（2026-11-25 C 期）：只存引用不复制文件。
   * 缺省 = 老数据（书库副本，见 `path`）。
   */
  src?: {
    kind: "asset" | "http" | "path" | "local";
    /**
     * asset: 相对 data/assets；http: 完整 URL；path: /data/ 开头的工作区路径；
     * local: 本机绝对路径（桌面端 fs 读；移动端读不到，会标「已丢失」）
     */
    uri: string;
  };
  /** 封面图路径（EPUB 提取；TXT/MD 无） */
  cover?: string;
  size: number;
  addedAt: number;
  lastReadAt?: number;
  /** 累计阅读时长（毫秒） */
  readingTimeMs?: number;
  /** 按本地日期分桶的阅读时长（毫秒），键为 YYYY-MM-DD，用于日历热力图 */
  readingLog?: Record<string, number>;
  progress?: ReadingProgress;
  /* ---- 2026-08-29 书架 P0/P1 新增字段（全 optional，老数据兼容） ---- */
  /** 阅读状态；缺省视为 unread */
  status?: BookStatus;
  /** 评分 0-5；0/缺省 = 未评分 */
  rating?: number;
  /** 收藏星标 */
  favorite?: boolean;
  /** 标签 */
  tags?: string[];
  /** 丛书 / 系列名 */
  series?: string;
  /** 所属用户分组 id；缺省 = 未分组 */
  groupId?: string;
  /** 2026-08-29 新增：本书书签（按 createdAt 升序；老数据无此字段，缺省空数组） */
  bookmarks?: BookMark[];
  /** 2026-08-29 P2 新增:macOS 风格 7 色 token,见 BOOK_COLORS 字典;缺省 = 无色 */
  color?: BookColor;
  /** 2026-08-29 P2 新增:同组内手动排序用(数字小 = 靠前),缺省 = 跟随 query 排序 */
  order?: number;

  /* ---- 2026-10-09 每本书独立的笔记发送目标 ---- */
  /**
   * 本书的笔记/摘录**发送目标文档**。
   *
   * ## 为什么放BookMeta 而不是 settings
   *
   * ① 它天然是 per-book 的（与 `bookmarks` / `progress` / `rating` 同级）；
   * ② 复用书架既有的 `updateMeta` / `setStatus` 那套 API，不新增存储层；
   * ③ 老数据无此字段 ⇒ **天然向后兼容，不需要迁移脚本**。
   *
   * ## 为什么不用 `Record<bookId, string>` 独立映射表
   *
   * 那会让书架的导出 / 导入 / `isValidBookMeta` 校验 / 清理逻辑
   * 全部要多处理一个平表，而平表还会与 books 列表产生"两边不一致"的新状态。
   *
   * ## 语义
   *
   * `docId` 为空串 = **解除绑定**（不是"未设置"）——
   * "未设置"由字段本身缺失表达，两者语义不同，不要混。
   */
  notebookTarget?: {
    /** 目标文档 ID（`20260124212504-490vtgy` 形态） */
    docId: string;
    /** 目标文档标题（展示用，避免每次都去查文档名） */
    docTitle?: string;
    /** 所属笔记本名（展示用；拿不到就留空，不猜） */
    notebookName?: string;
    /** 绑定时间（诊断用：判断"是不是这次的"） */
    boundAt?: number;
  };
}

/* ================================================================
 * 2026-09-05 R2 安全恢复：条目校验器
 * - 仅校验「必需字段」，全 optional 字段一律放行（老数据兼容）。
 * - loadLibraryIndex 用它们做坏条 quarantine，绝不因单条损坏而清空整架。
 * ================================================================ */

/** 校验单本 BookMeta 是否可安全加载（必需字段齐全） */
export function isValidBookMeta(x: unknown): x is BookMeta {
  if (!x || typeof x !== "object") return false;
  const m = x as Record<string, unknown>;
  if (typeof m.id !== "string" || !m.id) return false;
  if (typeof m.title !== "string") return false;
  if (typeof m.format !== "string") return false;
  if (typeof m.path !== "string") return false;
  // 引用式书源：path 为空串、src 必须形状合法（老数据无 src，此路不进）
  //
  // 🔴 2026-12-12 事故：这里原先手抄了 `kind !== "asset" && !== "http" && !== "path"`
  // 的白名单，而 12-01 新增的 `local`（本机路径 = 「链接导入」）没同步进来。
  // 后果不是「打不开」而是**整条记录被删**：加载时判成坏条 → 隔离 →
  // bookshelf-store.load() 看到 quarantined 就 save() 写回清洗后的数组，
  // 主索引与 .bak 一起被覆盖 ⇒ 用户过几天发现「链接导入的书找不到了」。
  //
  // 现在的口径：
  //  · 认识的 kind 一律放行（唯一事实源 = book-ref.ts 的 isBookRefKind）；
  //  · **不认识的 kind 也放行** —— 未来版本写进来的新书源，老版本应该
  //    「打不开但留着」，绝不该把用户的记录删掉。打不开的自然后果是
  //    `loadRefBlob` 返回 null → 书架显示「文件丢失」并给重新导入入口。
  if (m.src !== undefined) {
    const s = m.src as Record<string, unknown> | null;
    if (!s || typeof s !== "object") return false;
    if (typeof s.kind !== "string" || !s.kind) return false;
    if (typeof s.uri !== "string" || !s.uri) return false;
  } else if (!m.path) {
    return false; // 既没有副本也没有引用 ⇒ 这条记录没法打开，隔离掉
  }
  if (typeof m.size !== "number") return false;
  if (typeof m.addedAt !== "number") return false;
  // bookmarks：若提供则必须是数组（非数组视为损坏，整条隔离）；老数据多为 undefined，安全放行
  if (m.bookmarks !== undefined && !Array.isArray(m.bookmarks)) return false;
  return true;
}

/** 校验单个用户分组是否可安全加载 */
export function isValidBookGroup(x: unknown): x is BookGroup {
  if (!x || typeof x !== "object") return false;
  const g = x as Record<string, unknown>;
  if (typeof g.id !== "string" || !g.id) return false;
  if (typeof g.name !== "string") return false;
  if (typeof g.createdAt !== "number") return false;
  return true;
}
