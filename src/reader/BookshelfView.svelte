<script lang="ts">
  /**
   * 阅读器 - 书架面板
   * 封面（EPUB 真实封面 / 占位）、导入（多选 + 拖拽 + 批量进度 + 去重 + 失败汇总重试）、
   * 续读、删除、编辑信息（书名/作者）。
   */
  import { onMount, onDestroy, tick } from "svelte";
  // 2026-10-24 移动端适配 Phase 1/3：响应式视口状态（根节点状态类 + 手机端交互分支）
  import { viewport, isPhoneBreakpoint } from "../core/viewport-store.ts";
  // 2026-11-15：触屏设备判定 —— 决定是否启用 HTML5 拖拽（见下方 touchUI 注释）
  import { isTouchDevice, isMobile } from "../core/env.ts";
  // 2026-12-01：链接导入要拿 File 的本机绝对路径（Electron webUtils，仅桌面端）
  import { nodeObj } from "../core/shims/lazy-node.ts";
  // 2026-11-19 动画：首帧判断手机断点用（常驻侧栏不能再靠 onMount 事后收）
  import { BREAKPOINTS, viewportWidth } from "../core/responsive.ts";
  import type {
    BookshelfStore,
    BookMeta,
    BookGroup,
    BookStatus,
    BookColor,
    BookSortKey,
    SortDir,
  } from "../reader/bookshelf-store";
  import { BOOK_COLORS, isValidBookColor } from "../reader/bookshelf-store";
  import { isSupportedBookFile } from "../reader/book-adapters";
  import ReadingStatsPanel from "./ReadingStatsPanel.svelte";
  import OpdsSearchPanel from "./OpdsSearchPanel.svelte";
  import CloudShelfPanel from "./CloudShelfPanel.svelte";
  import GraphPanel from "./GraphPanel.svelte";
  import BookshelfContextMenu, { type MenuItem } from "./bookshelf-context-menu.svelte";
  // 2026-09-11 多语言：中文原文即 key；t 被局部变量遮蔽的作用域改用别名 T
  import { t, t as T } from "../i18n/index";
  // 2026-10-10：键盘共用层 + 提示面板共用组件（与 ReaderView 共用）
  import { getHintPayload, bindGlobalShortcutHint } from "./keyboard-shared.ts";
  import ReaderHint from "./ReaderHint.svelte";
  // 2026-10-11 美化 P1：书架图标改用与划词工具栏同一张生成表（构建期内联的 Tabler SVG）。
  // emoji 的三个问题：跨平台形状不同、彩色 emoji 不跟主题、笔画粗细不可控。
  import { SEL_ICONS } from "./sel-icons.generated.ts";
  import { kernelCloud } from "./cloud/kernel-cloud.ts";
  // 2026-11-19：顶栏 ⋯ 溢出菜单用的三圆点不在 Tabler 图标库里（`dots` 不存在，
  // gen-sel-icons.mjs 里已注明），只能取 ReaderView 那张手绘表里的 `more`。
  import { ICONS } from "./icons.ts";
  // 2026-12-16：笔记卡片新功能引导（首次气泡 + 入口「新」角标），cookie 持久化在 notes-announce.ts
  import {
    shouldShowNotesAnnounce,
    shouldShowNotesBadge,
    markNotesAnnounceSeen,
    markNotesOpened,
  } from "./notes-announce.ts";

  export let store: BookshelfStore;
  export let onOpen: (bookId: string) => void;
  /**
   * 移动端全屏浮层模式的退出入口（2026-11-22）。
   * 由 `index.ts` → `ReaderDockController.render()` 注入：桌面页签 / 主插件 dock
   * 里不传（思源自己有关闭页签的按钮），只有浮层里才显示顶栏 ✕。
   * 未注入时按钮完全不渲染 —— 组件本身不认识 mobileOverlay，保持依赖倒置。
   */
  export let onClose: (() => void) | undefined = undefined;
  /**
   * 打开「选择笔记发送目标」弹窗（2026-10-09 新增）。
   *
   * 由宿主（`reader-dock.ts`）注入 —— 书架本身不加载思源 API，
   * 也不该知道 settings 从哪来。**依赖倒置**：宿主注入能力，
   * 组件只负责在右键菜单里加一项并把选中的 docId 传回去。
   *
   * ⚠️ 传null 时菜单项显示为不可用（而不是隐藏）——
   *   隐藏会让用户以为"这个功能不存在"。
   */
  export let onPickNotebookTarget:
    | ((bookId: string, done: (t: { docId: string; docTitle?: string; notebookName?: string } | null) => void) => void)
    | null = null;
  /**
   * 按书名自动建档（2026-10-10 新增，方案 B）。
   *
   * 同样**依赖倒置**：由宿主（`reader-dock.ts`）注入，书架只负责在右键菜单
   * 加一项并把 bookId 传回去；建档/落盘由宿主完成。
   * `done(ok)` 在流程结束后回调（宿主据此可刷新/提示）。
   */
  export let onAutoBind: ((bookId: string, done: (ok: boolean) => void) => void) | null = null;
  /** 打开「笔记卡片」跨书汇总页签（2026-12-16）。同样由宿主注入。 */
  export let onOpenNotes: (() => void) | null = null;

  /* ============ 笔记卡片新功能引导（2026-12-16） ============
   * 三件事一起做：首次出现的锚定气泡 + 入口「新」角标 + 保存笔记 Toast 的入口（ReaderView 侧）。
   * 这里只负责书架侧：气泡定位挂 root，避免手机档 header overflow-x 把气泡裁掉。
   * 已读状态写 cookie（notes-announce.ts），桌面端随机端口下 localStorage 每次都空。 */
  let notesAnnounce = false;
  let notesBadge = false;
  let notesAnnounceEl: HTMLDivElement | null = null;
  let notesEntryEl: HTMLButtonElement | null = null;
  let notesMoreEl: HTMLButtonElement | null = null;
  let shelfRootEl: HTMLDivElement | null = null;
  let shelfHeaderEl: HTMLDivElement | null = null;
  let notesAnnounceLeft = 0;
  let notesAnnounceTop = 0;
  let notesArrowLeft = 0;

  /** 气泡锚定「笔记卡片」按钮；手机档该按钮收进 ⋯ 菜单，则改为锚定 ⋯ 按钮 */
  function placeNotesAnnounce(): void {
    if (!shelfRootEl || !shelfHeaderEl) return;
    const target = notesEntryEl && notesEntryEl.offsetParent !== null ? notesEntryEl : notesMoreEl;
    if (!target) return;
    const rr = shelfRootEl.getBoundingClientRect();
    const hr = shelfHeaderEl.getBoundingClientRect();
    const br = target.getBoundingClientRect();
    const rootW = shelfRootEl.clientWidth || rr.width;
    // 首次渲染前 notesAnnounceEl 还不存在：用与 CSS 同口径的宽度（min(352px, 100% - 24px)）先算好位置，
    // 避免气泡先在左上角 (0,0) 闪一帧再跳过去
    const w = notesAnnounceEl?.offsetWidth || Math.min(352, rootW - 24);
    const center = br.left - rr.left + br.width / 2;
    const left = Math.max(12, Math.min(center - 112, Math.max(12, rootW - w - 12)));
    notesAnnounceLeft = Math.round(left);
    notesAnnounceTop = Math.round(hr.bottom - rr.top + 10);
    notesArrowLeft = Math.round(Math.max(16, Math.min(center - left - 6, w - 28)));
  }

  function onNotesAnnounceResize(): void {
    if (notesAnnounce) placeNotesAnnounce();
  }

  function showNotesAnnounceIfNeeded(): void {
    if (!shouldShowNotesAnnounce()) return;
    // 先按预估宽度把位置算好，再挂出气泡（首帧即在正确锚点）
    placeNotesAnnounce();
    notesAnnounce = true;
    // 渲染后再用真实尺寸校准一次；96ms 兜底（字体/脚本加载完可能挤动顶栏）
    void tick().then(() => {
      requestAnimationFrame(placeNotesAnnounce);
      setTimeout(placeNotesAnnounce, 96);
    });
  }

  /** 「稍后」/ ✕ / Esc：本版本不再提示，角标继续保留到用户真正打开笔记卡片 */
  function dismissNotesAnnounce(): void {
    notesAnnounce = false;
    markNotesAnnounceSeen();
  }

  /** 打开笔记卡片（入口按钮 / 气泡主按钮 / ⋯ 菜单）：气泡与角标一并收起 */
  function openNotesFromShelf(): void {
    notesAnnounce = false;
    notesBadge = false;
    markNotesOpened();
    try {
      onOpenNotes?.();
    } catch (e) {
      console.warn("[REword] 打开笔记卡片失败:", e);
    }
  }

  let books: BookMeta[] = [];
  let missingIds = new Set<string>();
  let fileInput: HTMLInputElement;
  let importing = false;
  let importError = "";
  let coverUrls: Record<string, string> = {};
  // [2026-08-29] P2:续读最近一本的 id + 标题(顶栏 ⏵ 按钮用)
  let continueReadId = "";
  let continueReadTitle = "";

  // [2026-08-29] P2:右键菜单(x/y/items;null = 关闭)
  let ctxMenu: { x: number; y: number; items: MenuItem[] } | null = null;
  function openCtxMenu(e: MouseEvent, items: MenuItem[]) {
    e.preventDefault();
    e.stopPropagation();
    ctxMenu = { x: e.clientX, y: e.clientY, items };
  }
  function closeCtxMenu() {
    ctxMenu = null;
  }

  /**
   * 顶栏 ⋯ 溢出菜单（2026-11-19 P1-8）。
   * 手机档把 4 个入口（阅读统计 / OPDS / 云端书库 / 图谱）从 header 收进这里 ——
   * 此前靠 `overflow-x: auto` 兜底，既没有滚动提示也没有渐隐，右侧按钮在用户眼里
   * 等于不存在（审计里「10 个图标按钮 + 工具栏」正是这条）。
   * 复用书架右键菜单组件：它在 ≤600px 会自动变成底部 action sheet（44px 行高），
   * 正好是手机该有的形态，不必另造一套浮层。
   */
  function openHeaderOverflow(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement | null;
    const r = el?.getBoundingClientRect();
    // 桌面：从按钮右下角展开；手机端 CSS 会用 !important 把它压成底部 sheet，这里只是占位
    ctxMenu = {
      x: r ? r.right - 8 : e.clientX,
      y: r ? r.bottom + 6 : e.clientY,
      items: [
        {
          label: t("笔记卡片"),
          icon: SEL_ICONS.annotate,
          badge: notesBadge ? t("新") : undefined,
          onClick: () => openNotesFromShelf(),
        },
        { label: t("阅读统计"), icon: SEL_ICONS.stats, onClick: () => (showStats = true) },
        { label: t("在线书源（OPDS）"), icon: SEL_ICONS.globe, onClick: () => (showOpds = true) },
        { label: t("同步"), icon: SEL_ICONS.cloudShelf, onClick: () => (showCloud = true) },
        { label: t("阅读知识图谱"), icon: SEL_ICONS.graph, onClick: () => (showGraph = true) },
        // 2026-11-22 浏览器实测：390px 屏顶栏 scrollWidth 442，「导入」被裁掉 42px。
        // 与上面 4 个入口同理收进 ⋯；桌面档保留这条（手机改用悬浮胶囊）。
        ...(isPhoneBp
          ? []
          : [{ label: t("导入书架"), icon: SEL_ICONS.add, onClick: () => fileInput?.click() }]),
        // 2026-12-01：原「引用导入…」降级为「粘贴链接导入」——
        // 主路径已改成「导入 → 复制/链接二选一」，这里只给网络直链和
        // 工作区路径留个兜底入口，不再让普通用户面对一个空路径框。
        { label: t("粘贴链接导入…"), icon: SEL_ICONS.cloudFile, onClick: () => (refDialogOpen = true) },
      ],
    };
  }

  /* ================================================================
   * 2026-10-24 移动端适配 Phase 3：书卡触屏化
   * 2026-10-25 防误触改造（C3，真机反馈"滑动不流畅且误触"）：
   *  - **任何位移都取消长按**（旧实现 10px 内的慢速滑动起步会被累计成
   *    "静止 500ms" 弹菜单——误触主源之一）；长按语义收敛为"按住不动"。
   *  - 计时 500→550ms；弹出时轻震反馈（Android；iOS 无 API，静默降级）。
   * ================================================================ */
  $: isPhoneBp = isPhoneBreakpoint($viewport.breakpoint);

  /**
   * 2026-11-15 触屏设备：**必须关掉书卡的 HTML5 拖拽**（真机反馈「书架滑不动」的根因）。
   *
   * 病因链（iOS WKWebView / Android WebView 同一机制）：
   *  · `draggable="true"` 的元素，WebKit 会把该元素上的触摸序列先当作「拖拽候选」，
   *    滚动要等拖拽判定失败后才启动 ⇒ 手指按在任意一张卡上起滑，纵向滚动被吞掉。
   *  · 书架满屏都是卡片，所以「几乎按哪里都滑不动」，而不是某块区域滑不动。
   *  · 封面又是 `<img>`（img 默认 draggable），长按还会弹系统「存储图像」，
   *    进一步打断手势。
   *
   * 拖拽本身是**桌面交互**：触屏已有等价入口（卡片 ⋯ 菜单 / 长按菜单 / 多选移入分组），
   * 所以触屏直接不开 draggable，桌面行为一行不变。
   * 与「思阅」的 `dragEnabled = !isMobile()` 同一取舍（README_zh_CN.md:303）。
   */
  const touchUI = isTouchDevice();

  let lpTimer: ReturnType<typeof setTimeout> | null = null;
  let lpFired = false;
  function onCardTouchStart(e: TouchEvent, items: MenuItem[]) {
    if (!isPhoneBp) return;
    // 2026-11-19：输入框里的长按不弹菜单 —— 分组重命名输入框挂在分组行内部，
    // 按住 550ms 会把菜单弹到正在编辑的输入框上（光标/选区全被盖住）。
    const tag = (e.target as Element | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (lpTimer) clearTimeout(lpTimer);
    lpFired = false;
    const x = e.touches[0]?.clientX ?? 0;
    const y = e.touches[0]?.clientY ?? 0;
    lpTimer = setTimeout(() => {
      lpTimer = null;
      lpFired = true;
      try { navigator.vibrate?.(10); } catch { /* iOS 无此 API */ }
      ctxMenu = { x, y, items };
    }, 550);
  }
  function onCardTouchMove() {
    // 2026-10-25 C3：任何位移立即取消——不再有 10px 容差（慢滑不再误弹菜单）
    if (lpTimer) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
  }
  function onCardTouchEnd(e: TouchEvent) {
    if (lpTimer) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
    // 长按已弹出菜单：吞掉随后的合成 click，避免封面按钮把书打开
    if (lpFired) {
      e.preventDefault();
      lpFired = false;
    }
  }

  /* ================================================================
   * 2026-08-29 书架 P0/P1：搜索 / 排序 / 视图 / 分组 / 标签 / 批量
   * ================================================================ */

  /** UI 偏好持久化（localStorage，与书架数据解耦，坏数据不影响书架） */
  const UI_KEY = "reword-bookshelf-ui";

  let viewMode: "grid" | "list" = "grid";
  let sortKey: BookSortKey = "lastRead";
  let sortDir: SortDir = "desc";

  /**
   * 2026-11-19 动画：首帧就要把「分组栏开/关」定死。
   *
   * 分组栏从「{#if} 挂载/卸载」改成了「常驻 DOM + 宽度过渡」，
   * 于是「首帧状态不对」不再是「闪一下就没」，而是**当着用户的面播一遍收起动画**。
   * 所以这里同步读一次 localStorage（手机端是 overlay 抽屉，直接定成收起），
   * 首帧即最终状态，动画只在用户主动点击时出现。
   */
  function readSidebarOpenPref(): boolean {
    try {
      // 手机端是 overlay 抽屉，默认收起（桌面才记忆上次的开合）
      if (viewportWidth() <= BREAKPOINTS.largePhone) return false;
      const raw = localStorage.getItem(UI_KEY);
      if (!raw) return true;
      const p = JSON.parse(raw);
      return typeof p.sidebarOpen === "boolean" ? p.sidebarOpen : true;
    } catch {
      return true;
    }
  }
  let sidebarOpen = readSidebarOpenPref();

  /**
   * 2026-11-19 动画：首帧之前关掉所有过渡（根节点挂 .no-anim）。
   *
   * 组件初始化时有一批「读偏好 → 改状态」的动作（视图模式、排序、分组栏开合……），
   * 它们在首帧之后才落到 DOM 上。没有这道闸，它们会**在用户眼前播一遍动画**，
   * 看起来像界面自己动了一下。首帧画完再开闸。
   */
  let animReady = false;

  /**
   * 侧栏宽度（可拖拽）。上限不是常量：拖到主区放不下卡片没有意义，
   * clampSideWidth() 会按 .bookshelf-body 实际宽度再收一道。
   */
  const SIDE_W_MIN = 160;
  const SIDE_W_MAX = 360;
  const SIDE_W_DEFAULT = 200;
  /** 拖动时给右侧内容区保留的最小宽度 */
  const SHELF_MAIN_MIN = 240;

  let sideWidth = SIDE_W_DEFAULT;
  let sideResizing = false;
  let shelfBodyEl: HTMLDivElement | undefined;
  let dragStart = { x: 0, w: SIDE_W_DEFAULT };

  let keyword = "";
  let filterStatus: BookStatus | "all" = "all";
  let filterFormat = "all";
  let filterTag = "";
  /** "all" | "ungrouped" | 具体 groupId */
  let filterGroup = "all";
  let favoriteOnly = false;
  /** 2026-08-29 P2:颜色筛选("" = 不限) */
  let filterColor: BookColor | "" = "";
  /** 2026-08-29 P2:丛书筛选("" = 不限) */
  let filterSeries = "";

  /** 侧栏分组折叠状态（仅视觉收起，不影响筛选逻辑） */
  let collapsed: Record<string, boolean> = {};
  function toggleBlock(key: string) {
    collapsed[key] = !collapsed[key];
    collapsed = collapsed;
  }

  /** 阅读统计面板开关（A · 阅读统计可视化） */
  let showStats = false;
  /** OPDS 在线书源面板开关（B · 在线书源 / OPDS 搜书） */
  let showOpds = false;
  /** 云端书库面板开关（WebDAV / S3，读用户自己的网盘目录） */
  let showCloud = false;
  /** 阅读知识图谱面板开关（C · 图谱 / 画布联动） */
  let showGraph = false;

  // 批量选择模式
  let selectMode = false;
  let selectedIds: string[] = [];

  // 拖书入组的高亮目标
  let dropGroupId = "";

  const STATUS_LABEL: Record<BookStatus, string> = {
    unread: t("想读"),
    reading: t("在读"),
    finished: t("读完"),
  };

  /** 状态文本，坏数据兜底防止标签空白 */
  function statusLabel(s: BookStatus | undefined): string {
    return STATUS_LABEL[s ?? "unread"] ?? t("想读");
  }

  /** 状态循环顺序（卡片角标点击 + 侧栏智能分组共用） */
  const STATUS_ORDER: BookStatus[] = ["unread", "reading", "finished"];

  const SORT_OPTIONS: { key: BookSortKey; label: string }[] = [
    { key: "lastRead", label: t("最近阅读") },
    { key: "addedAt", label: t("添加时间") },
    { key: "title", label: t("书名") },
    { key: "author", label: t("作者") },
    { key: "progress", label: t("阅读进度") },
    { key: "readingTime", label: t("阅读时长") },
    { key: "rating", label: t("评分") },
    { key: "size", label: t("文件大小") },
    // [2026-08-29] P2:按颜色排序(色相 HSL 顺序:红→橙→黄→绿→蓝→紫→灰)
    { key: "color", label: t("颜色") },
  ];

  /** 颜色 token → 已本地化色名（BOOK_COLORS.label 是中文显示名，命中不到回退空串） */
  function colorLabel(token: BookColor | undefined): string {
    const hit = BOOK_COLORS.find((x) => x.token === token);
    return hit ? t(hit.label) : "";
  }

  /** 侧栏分面数据：依赖 books 变化重算（单一 helper，避免多个 $: 各自失效） */
  function computeFacets(_b: BookMeta[]) {
    void _b;
    return {
      // 分组计数在此一次算好：模板里直接调 store API 不会被 Svelte 追踪，会显示过期数字
      groups: store.groups.map((g) => ({ ...g, count: store.groupCount(g.id) })),
      tags: store.tagCounts(),
      formats: store.formatCounts(),
      status: store.statusCounts(),
      favorites: store.favoriteCount(),
      ungrouped: store.ungroupedCount(),
      // [2026-08-29] P2:颜色 / 丛书 facets
      colors: store.colorCounts(),
      series: store.seriesCounts(),
    };
  }
  $: facets = computeFacets(books);

  /**
   * 可见书籍：搜索 + 筛选 + 排序
   * 依赖全部以形参显式传入，确保 Svelte 静态分析能追踪到每个依赖
   */
  function computeVisible(
    _b: BookMeta[],
    kw: string,
    st: BookStatus | "all",
    fmt: string,
    tag: string,
    grp: string,
    fav: boolean,
    col: BookColor | "",
    ser: string,
    sk: BookSortKey,
    sd: SortDir
  ): BookMeta[] {
    void _b;
    // [2026-08-29] P2:丛书筛选在 store.query 不支持(避免对 store 内部改),在 UI 层过滤
    let list = store.query(
      {
        keyword: kw,
        status: st,
        format: fmt,
        tag: tag || undefined,
        groupId: grp,
        favoriteOnly: fav,
        color: col || undefined,
      },
      sk,
      sd
    );
    if (ser) list = list.filter((b) => (b.series ?? "").trim() === ser);
    return list;
  }
  $: visible = computeVisible(
    books,
    keyword,
    filterStatus,
    filterFormat,
    filterTag,
    filterGroup,
    favoriteOnly,
    filterColor,
    filterSeries,
    sortKey,
    sortDir
  );

  /** 是否存在任何生效的筛选（用于显示「清除筛选」） */
  $: hasFilter =
    !!keyword.trim() ||
    filterStatus !== "all" ||
    filterFormat !== "all" ||
    !!filterTag ||
    filterGroup !== "all" ||
    !!filterColor ||
    !!filterSeries ||
    favoriteOnly;

  function loadUiPrefs() {
    try {
      const raw = localStorage.getItem(UI_KEY);
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p.viewMode === "grid" || p.viewMode === "list") viewMode = p.viewMode;
      if (typeof p.sortKey === "string" && SORT_OPTIONS.some((o) => o.key === p.sortKey)) sortKey = p.sortKey;
      if (p.sortDir === "asc" || p.sortDir === "desc") sortDir = p.sortDir;
      if (typeof p.sidebarOpen === "boolean") sidebarOpen = p.sidebarOpen;
      if (typeof p.sideWidth === "number" && isFinite(p.sideWidth)) sideWidth = clampSideWidth(p.sideWidth);
      if (typeof p.sideWidth === "number" && isFinite(p.sideWidth)) {
        sideWidth = clampSideWidth(p.sideWidth);
      }
      // 2026-11-05：筛选条件也记忆。只恢复枚举/布尔，脏值一律忽略；
      // 恢复后侧栏「筛选中」胶囊会列出条件，用户随时可单项清除。
      if (p.filterStatus === "unread" || p.filterStatus === "reading" || p.filterStatus === "finished") {
        filterStatus = p.filterStatus;
      }
      if (typeof p.filterFormat === "string" && p.filterFormat) filterFormat = p.filterFormat;
      if (typeof p.filterTag === "string") filterTag = p.filterTag;
      if (typeof p.filterGroup === "string" && p.filterGroup) filterGroup = p.filterGroup;
      if (typeof p.favoriteOnly === "boolean") favoriteOnly = p.favoriteOnly;
      if (["red", "orange", "yellow", "green", "blue", "purple", "gray"].includes(p.filterColor)) {
        filterColor = p.filterColor;
      }
      if (typeof p.filterSeries === "string") filterSeries = p.filterSeries;
    } catch {
      // 坏数据忽略，用默认值
    }
  }

  function saveUiPrefs() {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify({
        viewMode,
        sortKey,
        sortDir,
        sidebarOpen,
        sideWidth,
        filterStatus,
        filterFormat,
        filterTag,
        filterGroup,
        favoriteOnly,
        filterColor,
        filterSeries,
      }));
    } catch {
      // 存储不可用（隐私模式等）不影响功能
    }
  }

  function setViewMode(m: "grid" | "list") {
    viewMode = m;
    saveUiPrefs();
  }

  function toggleSortDir() {
    sortDir = sortDir === "desc" ? "asc" : "desc";
    saveUiPrefs();
  }

  function onSortKeyChange(e: Event) {
    sortKey = (e.target as HTMLSelectElement).value as BookSortKey;
    saveUiPrefs();
  }

  function toggleSidebar() {
    sidebarOpen = !sidebarOpen;
    saveUiPrefs();
  }

  /* ---- 侧栏宽度拖拽（2026-10-11）---- */

  function clampSideWidth(w: number) {
    const avail = shelfBodyEl?.clientWidth ?? 0;
    // avail=0（侧栏收起 / 还没挂载）时只按常量夹
    const max = avail > 0 ? Math.min(SIDE_W_MAX, avail - SHELF_MAIN_MIN) : SIDE_W_MAX;
    return Math.round(Math.min(Math.max(w, SIDE_W_MIN), Math.max(SIDE_W_MIN, max)));
  }

  function sideResizeStart(e: PointerEvent) {
    dragStart = { x: e.clientX, w: sideWidth };
    sideResizing = true;
    const el = e.currentTarget as HTMLElement;
    // 捕获后 move/up 都回到这个把手上，指针滑出 dock 边界也不丢事件
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // 捕获失败就退化成普通拖动
    }
  }

  function sideResizeMove(e: PointerEvent) {
    if (!sideResizing) return;
    sideWidth = clampSideWidth(dragStart.w + (e.clientX - dragStart.x));
  }

  function sideResizeEnd() {
    if (!sideResizing) return;
    sideResizing = false;
    saveUiPrefs();
  }

  function sideResizeKey(e: KeyboardEvent) {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      sideWidth = clampSideWidth(sideWidth + (e.key === "ArrowRight" ? 16 : -16));
      saveUiPrefs();
    } else if (e.key === "Home") {
      e.preventDefault();
      sideWidth = SIDE_W_DEFAULT;
      saveUiPrefs();
    }
  }

  function sideResizeReset() {
    sideWidth = SIDE_W_DEFAULT;
    saveUiPrefs();
  }

  function clearFilters() {
    keyword = "";
    filterStatus = "all";
    filterFormat = "all";
    filterTag = "";
    filterGroup = "all";
    favoriteOnly = false;
    // [2026-08-29] P2:颜色 / 丛书筛选也清
    filterColor = "";
    filterSeries = "";
    saveUiPrefs();
  }

  interface FilterChip {
    key: string;
    /** 直接存 SVG 源码（同右键菜单的 MenuItem.icon），模板里 {@html} 一次到位 */
    icon: string;
    label: string;
    clear: () => void;
  }

  /** 生效中的筛选 → chip 行数据（key 稳定，clear 只清这一项）。
      [2026-10-11 B2] 八处散落的筛选 let 收成一个派生数组 ——
      否则胶囊上 ✕ 的「清掉单个」要把八个 setter 各写一遍。 */
  $: activeFilters = buildActiveFilters();

  function buildActiveFilters(): FilterChip[] {
    const out: FilterChip[] = [];
    if (keyword.trim()) {
      out.push({ key: "kw", icon: SEL_ICONS.search, label: t("搜索：{v}", { v: keyword.trim() }), clear: () => (keyword = "") });
    }
    if (favoriteOnly) {
      out.push({ key: "fav", icon: SEL_ICONS.fav, label: t("收藏"), clear: () => (favoriteOnly = false) });
    }
    if (filterStatus !== "all") {
      out.push({ key: "status", icon: SEL_ICONS.status, label: statusLabel(filterStatus), clear: () => (filterStatus = "all") });
    }
    if (filterGroup !== "all") {
      const g = facets.groups.find((x) => x.id === filterGroup);
      out.push({
        key: "group",
        icon: filterGroup === "ungrouped" ? SEL_ICONS.ungrouped : SEL_ICONS.group,
        label: filterGroup === "ungrouped" ? t("未分组") : g?.name ?? t("我的分组"),
        clear: () => (filterGroup = "all"),
      });
    }
    if (filterTag) {
      out.push({ key: "tag", icon: SEL_ICONS.tags, label: `#${filterTag}`, clear: () => (filterTag = "") });
    }
    if (filterSeries) {
      out.push({
        key: "series",
        icon: SEL_ICONS.allBooks,
        label: t("丛书：{v}", { v: filterSeries }),
        clear: () => (filterSeries = ""),
      });
    }
    if (filterColor) {
      out.push({ key: "color", icon: SEL_ICONS.palette, label: colorLabel(filterColor), clear: () => (filterColor = "") });
    }
    if (filterFormat !== "all") {
      out.push({ key: "format", icon: SEL_ICONS.bookFallback, label: filterFormat.toUpperCase(), clear: () => (filterFormat = "all") });
    }
    return out;
  }

  /** 2026-10-13 书架改版（拍板）：hero 续读卡下线 —— 整架书（含最近在读那本）
      统一进网格，不再占一条横贯全宽的横条；继续读入口留在顶栏 ⏵ 与封面悬停层。 */

  /** 侧栏：选中某个「视图」（互斥切换，避免多条件叠加后一本书都不剩） */
  function pickScope(scope: "all" | "favorite" | "ungrouped") {
    filterGroup = scope === "ungrouped" ? "ungrouped" : "all";
    favoriteOnly = scope === "favorite";
    filterStatus = "all";
    filterTag = "";
    saveUiPrefs();
  }

  function pickStatus(s: BookStatus) {
    filterStatus = filterStatus === s ? "all" : s;
    saveUiPrefs();
  }

  function pickGroup(id: string) {
    filterGroup = filterGroup === id ? "all" : id;
    favoriteOnly = false;
    saveUiPrefs();
  }

  /** [2026-08-29] P2:颜色筛选(互斥切换) */
  function pickColor(c: BookColor) {
    filterColor = filterColor === c ? "" : c;
    saveUiPrefs();
  }

  /** [2026-08-29] P2:丛书筛选(互斥切换) */
  function pickSeries(s: string) {
    filterSeries = filterSeries === s ? "" : s;
    saveUiPrefs();
  }

  function pickTag(t: string) {
    filterTag = filterTag === t ? "" : t;
    saveUiPrefs();
  }

  function pickFormat(f: string) {
    filterFormat = filterFormat === f ? "all" : f;
    saveUiPrefs();
  }

  // 批量导入状态
  let importDone = 0;
  let importTotal = 0;
  let currentName = "";
  let importSkipped = 0;
  let toast = "";

  // 拖拽状态
  let dragCounter = 0;
  let dragging = false;

  // 失败汇总（file 供重试）
  interface ImportFail {
    name: string;
    reason: string;
    file: File;
  }
  let fails: ImportFail[] = [];

  // 编辑信息弹窗
  let editTarget: BookMeta | null = null;
  let editTitle = "";
  let editAuthor = "";
  // [2026-08-29] 扩展字段
  let editSeries = "";
  let editStatus: BookStatus = "unread";
  let editRating = 0;
  let editFavorite = false;
  let editTags: string[] = [];
  let editTagInput = "";
  let editGroupId = "";
  // [2026-08-29] P2:颜色(BookColor | undefined;undefined = 无色)
  let editColor: BookColor | undefined = undefined;
  let coverInput: HTMLInputElement;
  let coverBusy = false;

  // 删除确认弹窗（默认保留源文件）
  let removeTarget: BookMeta | null = null;
  let removeWithFile = false;
  /** 批量删除确认（与单本共用样式，target 为 null 时看这个） */
  let batchRemoveOpen = false;

  // 分组管理弹窗
  let groupDialogOpen = false;
  /* 2026-12-01：导入方式选择（复制导入 / 链接导入）—— 选完文件后弹这个 */
  let pendingFiles: File[] = [];
  let importModeOpen = false;
  let linkBusy = false;
  /* 2026-11-25 C 期：粘贴链接/路径导入（原「引用导入」，现在只做兜底入口） */
  let refDialogOpen = false;
  let refInput = "";
  let refBusy = false;
  let refError = "";  let newGroupName = "";
  let renamingGroupId = "";
  let renamingGroupName = "";
  let renamingInput: HTMLInputElement;
  /** 取消按钮 mousedown 时阻止 blur 提交；click 后再恢复 */
  let renameBlurCommit = true;
  // [2026-08-29] P2:分组色点 popover 状态(id = 当前展开的分组)
  let groupColorPickerId = "";
  function toggleGroupColorPicker(id: string) {
    groupColorPickerId = groupColorPickerId === id ? "" : id;
  }

  // 批量加标签弹窗
  let batchTagOpen = false;
  let batchTagName = "";

  const ACCEPT = ".epub,.mobi,.azw3,.fb2,.cbz,.pdf,.txt,.md,.markdown";
  const MB = 1024 * 1024;

  function fmtSize(n: number): string {
    return n >= MB ? `${(n / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  /**
   * 已加载封面对应的 cover 路径快照
   * 用途：替换封面后路径变化（带时间戳）→ 自动重取，避免显示旧图
   */
  let coverPaths: Record<string, string> = {};

  function loadCovers(list: BookMeta[]) {
    for (const b of list) {
      if (!b.cover) continue;
      if (coverPaths[b.id] === b.cover) continue;
      // 路径变了：先回收旧 URL 防泄漏
      const old = coverUrls[b.id];
      if (old) {
        try {
          URL.revokeObjectURL(old);
        } catch {
          // ignore
        }
      }
      coverPaths = { ...coverPaths, [b.id]: b.cover };
      store
        .getCoverBlob(b.id)
        .then((blob) => {
          if (blob) {
            coverUrls = { ...coverUrls, [b.id]: URL.createObjectURL(blob) };
          }
        })
        .catch(() => {});
    }
  }

  async function refresh() {
    await store.load();
    books = store.list;
    // 加载真实封面（EPUB/PDF 提取或用户替换；TXT/MD 无封面保持首字占位）
    loadCovers(books);
    // [2026-08-29] P2:同步续读最近一本(顶栏 ⏵ 按钮)
    const cid = store.getContinueReadId();
    continueReadId = cid ?? "";
    continueReadTitle = cid ? store.get(cid)?.title ?? "" : "";
  }

  function fmtDate(ms: number | undefined): string {
    if (!ms) return "";
    const d = new Date(ms);
    return t("{m}月{d}日", { m: d.getMonth() + 1, d: d.getDate() });
  }

  /** 手机档副行用的相对日期：整行只有几十像素，「11月20日」读不出远近，
      「3 天前」才知道哪本在晾着。超过一个月退回具体日期，不编造精度。 */
  function fmtRelDay(ms: number | undefined): string {
    if (!ms) return "";
    const now = new Date();
    const d = new Date(ms);
    const dayMs = 86400000;
    // 按「日历天」数差，不按 24h 滚动 —— 昨晚 23 点读的书今天是「昨天」
    const a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const b = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diff = Math.round((a - b) / dayMs);
    if (diff <= 0) return t("今天");
    if (diff === 1) return t("昨天");
    if (diff < 7) return t("{n} 天前", { n: diff });
    if (diff < 31) return t("{n} 周前", { n: Math.round(diff / 7) });
    return fmtDate(ms);
  }

  function fmtPct(frac: number | undefined): string {
    if (typeof frac !== "number" || !isFinite(frac)) return t("未读");
    return `${Math.min(100, Math.round(frac * 100))}%`;
  }

  function showToast(msg: string, ms = 3200) {
    toast = msg;
    setTimeout(() => {
      if (toast === msg) toast = "";
    }, ms);
  }

  /**
   * 打开书籍的唯一入口：文件已丢失时不开阅读器（只会报「书籍不存在」），
   * 直接把文件选择器递给用户，选原文件后按内容指纹恢复到原书目 ——
   * 进度、批注、笔记绑定都还在。
   */
  async function openBook(bookId: string) {
    if (missingIds.has(bookId)) {
      /**
       * 2026-12-05 云端书库：手机上没有这本书的文件是**常态**，不是事故。
       * 先问一句「云端配置在不在」——在就让阅读器按需下载；不在才退回
       * 原来的「选原文件重新导入」。
       */
      const acct = await kernelCloud().catch(() => null);
      if (!acct) {
        showToast(t("书籍文件已丢失，选择原文件重新导入即可恢复阅读进度"));
        fileInput?.click();
        return;
      }
    }
    onOpen(bookId);
  }

  /** 批量导入核心（文件列表 → 逐本导入，推进进度） */
  async function runImport(files: File[]) {
    const list = Array.from(files);
    if (!list.length) return;
    importing = true;
    importError = "";
    importDone = 0;
    importTotal = list.length;
    importSkipped = 0;
    fails = [];
    for (const f of list) {
      currentName = f.name;
      if (!isSupportedBookFile(f.name)) {
        fails.push({ name: f.name, reason: t("不支持的文件类型"), file: f });
        importDone++;
        continue;
      }
      try {
        const meta = await store.importBook(f);
        if (!meta) {
          importSkipped++;
        }
      } catch (e: any) {
        fails.push({ name: f.name, reason: e?.message || String(e), file: f });
      }
      importDone++;
    }
    importing = false;
    currentName = "";
    fileInput.value = "";
    await refresh();
    const ok = importTotal - importSkipped - fails.length;
    const parts: string[] = [];
    const sep = t("，");
    if (ok > 0) parts.push(t("导入 {n} 本", { n: ok }));
    if (importSkipped > 0) parts.push(t("跳过重复 {n} 本", { n: importSkipped }));
    if (fails.length) {
      showToast(parts.join(sep) + t("，失败 {n} 本", { n: fails.length }));
    } else if (parts.length) {
      showToast(parts.join(sep));
    }
  }

  /**
   * 选完文件 → 先问「复制导入 / 链接导入」（2026-12-01，对齐思阅的双入口）。
   *
   * 为什么不再直接导入：复制导入会给每本书再存一份副本（磁盘 ×2、同步 ×2），
   * 而用户的书本来就在本机某个目录里；直接导入等于替用户做了这个决定。
   * 顺带解决了原来「引用导入」要求用户自己填 `assets/books/书名.epub` 的毛病 ——
   * 路径由文件选择器给，用户只需要点一下。
   */
  function onFileChosen() {
    const files = fileInput?.files;
    if (!files || !files.length) return;
    beginImport(Array.from(files));
  }

  /** 选文件 / 拖文件共用：校验扩展名 → 弹「复制导入 / 链接导入」 */
  function beginImport(files: File[]) {
    const list: File[] = [];
    let unsupported = 0;
    for (const f of files) {
      if (isSupportedBookFile(f.name)) list.push(f);
      else unsupported++;
    }
    if (unsupported) showToast(t("跳过 {n} 个不支持的文件", { n: unsupported }));
    if (!list.length) {
      if (fileInput) fileInput.value = "";
      return;
    }
    pendingFiles = list;
    importModeOpen = true;
  }

  /** 关闭方式选择：连 fileInput 一起清空，否则重选同一个文件不触发 change */
  function closeImportMode() {
    importModeOpen = false;
    pendingFiles = [];
    linkBusy = false;
    if (fileInput) fileInput.value = "";
  }

  /** 复制导入：走原来的上传流程（副本进 public/<插件>/books） */
  function doCopyImport() {
    const files = pendingFiles;
    importModeOpen = false;
    pendingFiles = [];
    void runImport(files);
  }

  /**
   * File → 本机绝对路径。
   *
   * Electron 32 起移除了 `File.path`，官方替代是 `webUtils.getPathForFile`
   * （渲染进程 `require("electron")` 可取）；再兜一层旧版 `.path`。
   * 纯浏览器 / 移动端两者都没有 ⇒ 返回空串，由调用方给「请用复制导入」。
   */
  function localPathOf(file: File): string {
    const legacy = (file as unknown as { path?: string }).path;
    if (typeof legacy === "string" && legacy) return legacy;
    try {
      const wu = nodeObj("electron")?.webUtils;
      const p = wu && typeof wu.getPathForFile === "function" ? wu.getPathForFile(file) : "";
      if (typeof p === "string") return p;
    } catch {
      /* 无 Node 运行时（移动端 / 浏览器），走下面的空串 */
    }
    return "";
  }

  /** 链接导入：书架只记绝对路径，文件留在原处（不复制、不占同步） */
  async function doLinkImport() {
    const files = pendingFiles;
    if (!files.length || linkBusy) return;
    linkBusy = true;
    let ok = 0;
    let dup = 0;
    const failed: string[] = [];
    for (const f of files) {
      const p = localPathOf(f);
      if (!p) {
        failed.push(f.name + t("：当前环境拿不到文件路径"));
        continue;
      }
      try {
        const meta = await store.importByRef(p);
        if (meta) ok++;
        else dup++;
      } catch (e: any) {
        failed.push(f.name + "：" + (e?.message || String(e)));
      }
    }
    linkBusy = false;
    closeImportMode();
    await refresh();
    const parts: string[] = [];
    if (ok > 0) parts.push(t("已链接 {n} 本", { n: ok }));
    if (dup > 0) parts.push(t("跳过重复 {n} 本", { n: dup }));
    if (failed.length) {
      parts.push(t("失败 {n} 本", { n: failed.length }));
      showToast(parts.join(t("，")) + " · " + failed[0]);
    } else if (parts.length) {
      showToast(parts.join(t("，")));
    }
  }

  /**
   * 引用式导入（2026-11-25 C 期）：只登记指针，不复制文件。
   *
   * 为什么值得单独一个入口：书架上的书默认都要「上传一份副本」到 petal，
   * 一本 100 MB 的书就变成磁盘两份、同步两份。引用式导入让书留在原处
   * （思源资源 / public / 直链），书架只记 `{kind, uri}`，打开时按引用取。
   *
   * 元数据优先走 Range 只读三个小条目（container/OPF/封面），所以
   * 引用一本 148 MB 的书也**不会为了书名下载整本**。
   */
  async function submitRefImport() {
    const input = refInput.trim();
    if (!input || refBusy) return;
    refBusy = true;
    refError = "";
    try {
      const meta = await store.importByRef(input);
      if (!meta) {
        refError = t("该书源已在书架上");
        return;
      }
      refDialogOpen = false;
      refInput = "";
      await refresh();
      showToast(t("已添加《{title}》", { title: meta.title }));
    } catch (e: any) {
      refError = e?.message || String(e);
    } finally {
      refBusy = false;
    }
  }

  /** 失败项重试 */
  function retryFails() {
    const retryFiles = fails.map((f) => f.file);
    fails = [];
    void runImport(retryFiles);
  }

  /* ================= 拖拽导入 ================= */

  function onDragEnter(e: DragEvent) {
    if (e.dataTransfer?.types?.includes("Files")) {
      dragCounter++;
      dragging = true;
    }
  }

  function onDragOver(e: DragEvent) {
    if (e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  }

  function onDragLeave(e: DragEvent) {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dragging = false;
    void e;
  }

  function onDrop(e: DragEvent) {
    dragCounter = 0;
    dragging = false;
    const files = e.dataTransfer?.files;
    if (files && files.length) {
      e.preventDefault();
      // 2026-12-01：拖进来的文件同样先问「复制 / 链接」，不替用户决定占双份磁盘
      beginImport(Array.from(files));
    }
  }

  /* ================= 编辑信息 ================= */

  function openEdit(b: BookMeta) {
    editTarget = b;
    editTitle = b.title;
    editAuthor = b.author || "";
    editSeries = b.series || "";
    editStatus = b.status ?? "unread";
    editRating = b.rating ?? 0;
    editFavorite = !!b.favorite;
    editTags = [...(b.tags ?? [])];
    editTagInput = "";
    editGroupId = b.groupId || "";
    // [2026-08-29] P2:颜色
    editColor = b.color;
    coverBusy = false;
  }

  async function saveEdit() {
    if (!editTarget) return;
    const id = editTarget.id;
    const ok = await store.updateMeta(id, {
      title: editTitle,
      author: editAuthor,
      series: editSeries,
      status: editStatus,
      rating: editRating,
      favorite: editFavorite,
      tags: editTags,
      groupId: editGroupId,
      // [2026-08-29] P2:颜色(只有变化才落盘,updateMeta 已走 isValidBookColor 校验)
      color: editColor,
    });
    editTarget = null;
    if (ok) {
      showToast(t("已保存"));
      await refresh();
    } else {
      showToast(t("保存失败"));
    }
  }

  /* ---- 编辑弹窗：标签 chip ---- */

  function addEditTag() {
    const t = editTagInput.trim();
    if (!t) return;
    if (!editTags.includes(t)) editTags = [...editTags, t];
    editTagInput = "";
  }

  function onEditTagKey(e: KeyboardEvent) {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      addEditTag();
    } else if (e.key === "Backspace" && !editTagInput && editTags.length) {
      editTags = editTags.slice(0, -1);
    }
  }

  function dropEditTag(t: string) {
    editTags = editTags.filter((x) => x !== t);
  }

  /* ---- 编辑弹窗：封面替换 ---- */

  async function onCoverChosen() {
    const f = coverInput?.files?.[0];
    if (!f || !editTarget) return;
    if (!/^image\//.test(f.type)) {
      showToast(t("请选择图片文件"));
      coverInput.value = "";
      return;
    }
    coverBusy = true;
    const ext = (f.name.match(/\.([a-z0-9]+)$/i)?.[1] ?? "jpg").toLowerCase();
    try {
      const path = await store.replaceCover(editTarget.id, f, ext);
      if (path) {
        showToast(t("封面已替换"));
        await refresh();
        // 弹窗内立即看到新封面
        const fresh = store.get(editTarget.id);
        if (fresh) editTarget = fresh;
      } else {
        showToast(t("封面替换失败"));
      }
    } catch {
      showToast(t("封面替换失败"));
    }
    coverBusy = false;
    coverInput.value = "";
  }

  /* ---- 单本快捷操作 ---- */

  async function toggleFav(b: BookMeta) {
    await store.toggleFavorite(b.id);
    await refresh();
  }

  async function cycleStatus(b: BookMeta) {
    const cur = b.status ?? "unread";
    const next = STATUS_ORDER[(STATUS_ORDER.indexOf(cur) + 1) % STATUS_ORDER.length];
    await store.setStatus(b.id, next);
    await refresh();
    showToast(t("已标记为「{s}」", { s: STATUS_LABEL[next] }));
  }

  /* ---- 分组管理 ---- */

  async function createGroup() {
    const n = newGroupName.trim();
    if (!n) return;
    const g = await store.createGroup(n);
    newGroupName = "";
    await refresh();
    if (g) showToast(t("已创建分组「{name}」", { name: g.name }));
  }

  async function startRenameGroup(g: BookGroup) {
    renamingGroupId = g.id;
    renamingGroupName = g.name;
    groupColorPickerId = "";
    await tick();
    renamingInput?.focus();
    renamingInput?.select();
  }

  /**
   * [2026-08-29] P2:从侧边栏点分组色点 → 打开分组管理弹窗并展开该组的颜色 popover
   * (避免在侧边栏小空间里塞 popover 触发遮挡)
   */
  async function openGroupColorDialog(id: string) {
    groupDialogOpen = true;
    groupColorPickerId = id;
    await refresh();
  }

  /* ============== [2026-08-29] P2:右键菜单构造 ============== */

  /** 书籍右键菜单(高效操作总入口) */
  function buildBookMenu(b: BookMeta): MenuItem[] {
    return [
      {
        icon: b.progress?.fraction ? SEL_ICONS.bookFallback : SEL_ICONS.play,
        label: b.progress?.fraction ? t("续读") : t("开始阅读"),
        onClick: () => openBook(b.id),
      },
      { divider: true },
      // 2026-10-09：本书的笔记发送目标（per-book 绑定的主入口）。
      // 已绑定时把文档名带在标签里，用户右键就能看到"发到哪"，
      // 不用进设置才知道。子菜单里提供「解除绑定」。
      {
        icon: SEL_ICONS.noteBound,
        label: b.notebookTarget?.docId
          ? t("笔记发送目标：{doc}", { doc: b.notebookTarget.docTitle || t("（无标题文档）") })
          : t("笔记发送目标（未设置）"),
        disabled: !onPickNotebookTarget,
        children: [
          {
            label: b.notebookTarget?.docId ? t("换一篇…") : t("选择目标文档…"),
            onClick: () => {
              onPickNotebookTarget?.(b.id, async (picked) => {
                if (!picked) return; // 用户取消
                await store.setNotebookTarget(b.id, picked);
              });
            },
          },
          // 已绑定才给「解除绑定」；没绑定时给一个说明项，避免菜单空荡荡
          b.notebookTarget?.docId
            ? {
                label: t("解除绑定"),
                onClick: () => {
                  void store.setNotebookTarget(b.id, "");
                },
              }
            : { label: t("（未设置时导出摘录会提示去设置）"), disabled: true },
        ],
      },
      // 2026-10-10：按书名自动建档（方案 B）。未绑定时最有用——
      // 一键在固定的「自动建档位置」下建一篇《书名》并绑定，免去逐本手选。
      {
        icon: SEL_ICONS.autoBind,
        label: t("按书名自动建档"),
        disabled: !onAutoBind,
        onClick: () => onAutoBind?.(b.id, () => {}),
      },
      { icon: SEL_ICONS.edit, label: t("编辑信息"), onClick: () => openEdit(b) },
      {
        icon: SEL_ICONS.tags,
        label: t("设置标签…"),
        children: facets.tags.length
          ? [
              ...facets.tags.map((t) => ({
                label: t.tag,
                active: (b.tags ?? []).includes(t.tag),
                onClick: () => {
                  if ((b.tags ?? []).includes(t.tag)) removeTag(b.id, t.tag);
                  else addTag(b.id, t.tag);
                },
              })),
              { divider: true },
              {
                label: t("打开标签管理…"),
                onClick: () => {
                  editTarget = b;
                  editTags = [...(b.tags ?? [])];
                  editTagInput = "";
                },
              },
            ]
          : [{ label: t("(打开编辑弹窗管理标签)"), onClick: () => openEdit(b) }],
      },
      {
        icon: SEL_ICONS.group,
        label: t("移到分组…"),
        children: [
          ...facets.groups.map((g) => ({
            label: g.name,
            active: b.groupId === g.id,
            onClick: () => setGroup(b.id, g.id),
          })),
          { divider: true },
          {
            label: t("(移出分组)"),
            active: !b.groupId,
            onClick: () => setGroup(b.id, undefined),
          },
          { divider: true },
          {
            label: t("管理分组…"),
            onClick: () => (groupDialogOpen = true),
          },
        ],
      },
      {
        icon: SEL_ICONS.fav,
        label: b.favorite ? t("取消收藏") : t("收藏"),
        onClick: () => toggleFav(b),
      },
      {
        icon: SEL_ICONS.status,
        label: t("状态"),
        children: (["unread", "reading", "finished"] as BookStatus[]).map((s) => ({
          label: STATUS_LABEL[s],
          active: (b.status ?? "unread") === s,
          onClick: () => setStatus(b.id, s),
        })),
      },
      {
        icon: SEL_ICONS.fav,
        label: t("评分"),
        children: [
          ...[1, 2, 3, 4, 5].map((n) => ({
            label: `${"★".repeat(n)}${"☆".repeat(5 - n)}`,
            active: b.rating === n,
            onClick: () => setRating(b.id, n),
          })),
          { divider: true },
          { label: t("清除评分"), active: !b.rating, onClick: () => setRating(b.id, 0) },
        ],
      },
      {
        icon: SEL_ICONS.palette,
        label: t("颜色"),
        children: [
          ...BOOK_COLORS.map((c) => ({
            label: t(c.label),
            active: b.color === c.token,
            onClick: () => setBookColor(b.id, c.token === b.color ? undefined : c.token),
          })),
          { divider: true },
          { label: t("移除颜色"), active: !b.color, onClick: () => setBookColor(b.id, undefined) },
        ],
      },
      { divider: true },
      {
        icon: SEL_ICONS.cover,
        label: t("替换封面…"),
        onClick: () => {
          editTarget = b;
          coverInput?.click();
        },
      },
      {
        icon: SEL_ICONS.copy,
        label: t("复制书名"),
        onClick: () => {
          try {
            navigator.clipboard?.writeText(b.title);
            showToast(t("已复制书名"));
          } catch {
            showToast(t("复制失败"));
          }
        },
      },
      { divider: true },
      { icon: SEL_ICONS.trash, label: t("从书架移除…"), danger: true, onClick: () => openRemove(b) },
    ];
  }

  /** 分组右键菜单 */
  function buildGroupMenu(g: BookGroup): MenuItem[] {
    const count = store.groupCount(g.id);
    return [
      { icon: SEL_ICONS.edit, label: t("重命名"), onClick: () => startRenameGroup(g) },
      {
        icon: SEL_ICONS.palette,
        label: t("颜色"),
        children: [
          ...BOOK_COLORS.map((c) => ({
            label: t(c.label),
            active: g.color === c.token,
            onClick: () => setGroupColor(g.id, c.token === g.color ? undefined : c.token),
          })),
          { divider: true },
          { label: t("移除颜色"), active: !g.color, onClick: () => setGroupColor(g.id, undefined) },
        ],
      },
      { divider: true },
      {
        icon: SEL_ICONS.ungrouped,
        label: t("在主区域打开"),
        onClick: () => {
          filterGroup = g.id;
          favoriteOnly = false;
        },
      },
      {
        icon: SEL_ICONS.copy,
        label: t("复制组名"),
        onClick: () => {
          try {
            navigator.clipboard?.writeText(g.name);
            showToast(t("已复制组名"));
          } catch {
            showToast(t("复制失败"));
          }
        },
      },
      { divider: true },
      {
        icon: SEL_ICONS.trash,
        label: t("删除分组"),
        danger: true,
        onClick: () => {
          if (confirm(t("确定删除分组「{name}」?\n组内 {n} 本书将回到「未分组」", { name: g.name, n: count }))) {
            deleteGroup(g);
          }
        },
      },
    ];
  }

  /* ---- 右键菜单触发的 store 动作 wrapper(带 refresh + toast) ---- */
  async function setBookColor(id: string, color: BookColor | undefined) {
    await store.setColor(id, color);
    await refresh();
    showToast(color ? t("已设为{color}", { color: colorLabel(color) }) : t("已移除颜色"));
  }
  async function setGroupColor(id: string, color: BookColor | undefined) {
    await store.setGroupColor(id, color);
    await refresh();
    showToast(color ? t("分组已设为{color}", { color: colorLabel(color) }) : t("分组颜色已移除"));
  }
  async function setStatus(id: string, s: BookStatus) {
    await store.setStatus(id, s);
    await refresh();
    showToast(t("已标记为「{s}」", { s: STATUS_LABEL[s] }));
  }
  async function setRating(id: string, n: number) {
    await store.setRating(id, n);
    await refresh();
    showToast(n > 0 ? t("已评 {n} 星", { n }) : t("已清除评分"));
  }
  async function setGroup(id: string, gid: string | undefined) {
    await store.setGroup(id, gid);
    await refresh();
    showToast(gid ? t("已移入分组") : t("已移出分组"));
  }
  async function addTag(id: string, t: string) {
    await store.addTag(id, t);
    await refresh();
    showToast(T("已添加标签「{tag}」", { tag: t }));
  }
  async function removeTag(id: string, t: string) {
    await store.removeTag(id, t);
    await refresh();
    showToast(T("已移除标签「{tag}」", { tag: t }));
  }

  async function commitRenameGroup() {
    if (!renamingGroupId) return;
    const name = renamingGroupName.trim();
    if (!name) {
      renamingGroupId = "";
      renamingGroupName = "";
      return;
    }
    const ok = await store.renameGroup(renamingGroupId, name);
    renamingGroupId = "";
    renamingGroupName = "";
    if (ok) {
      showToast(t("已重命名为「{name}」", { name }));
      await refresh();
    } else {
      showToast(t("重命名失败"));
    }
  }

  async function deleteGroup(g: BookGroup) {
    await store.deleteGroup(g.id);
    if (filterGroup === g.id) filterGroup = "all";
    await refresh();
    showToast(t("已删除分组「{name}」（书籍保留）", { name: g.name }));
  }

  /* ---- 批量选择 ---- */

  function toggleSelectMode() {
    selectMode = !selectMode;
    if (!selectMode) selectedIds = [];
  }

  function toggleSelect(id: string) {
    selectedIds = selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id];
  }

  function selectAllVisible() {
    selectedIds = visible.map((b) => b.id);
  }

  function clearSelection() {
    selectedIds = [];
  }

  async function batchStatus(e: Event) {
    const v = (e.target as HTMLSelectElement).value as BookStatus | "";
    if (!v || !selectedIds.length) return;
    const n = await store.batchSetStatus(selectedIds, v);
    (e.target as HTMLSelectElement).value = "";
    await refresh();
    showToast(t("已将 {n} 本标记为「{s}」", { n, s: STATUS_LABEL[v] }));
  }

  async function batchGroup(e: Event) {
    const v = (e.target as HTMLSelectElement).value;
    if (!v || !selectedIds.length) return;
    const n = await store.batchSetGroup(selectedIds, v === "__none__" ? undefined : v);
    (e.target as HTMLSelectElement).value = "";
    await refresh();
    showToast(v === "__none__" ? t("已将 {n} 本移出分组", { n }) : t("已将 {n} 本移入分组", { n }));
  }

  /** [2026-08-29] P2:批量设色 */
  async function batchColor(e: Event) {
    const v = (e.target as HTMLSelectElement).value;
    if (!v || !selectedIds.length) return;
    const color = v === "__none__" ? undefined : (v as BookColor);
    if (color && !isValidBookColor(color)) return;
    const n = await store.batchSetColor(selectedIds, color);
    (e.target as HTMLSelectElement).value = "";
    await refresh();
    if (n === 0) showToast(t("所选书已是该颜色"));
    else showToast(color ? t("已将 {n} 本设为{color}", { n, color: colorLabel(color) }) : t("已移除 {n} 本颜色", { n }));
  }

  /** [2026-08-29] P2:批量评分 */
  async function batchRating(e: Event) {
    const raw = (e.target as HTMLSelectElement).value;
    if (raw === "" || !selectedIds.length) return;
    const v = Number(raw);
    if (!Number.isFinite(v)) return;
    const n = await store.batchSetRating(selectedIds, v);
    (e.target as HTMLSelectElement).value = "";
    await refresh();
    showToast(v > 0 ? t("已将 {n} 本评为 {v} 星", { n, v }) : t("已清除 {n} 本评分", { n }));
  }

  /** [2026-08-29] P2:批量收藏 */
  async function batchFavorite(e: Event) {
    const v = (e.target as HTMLSelectElement).value;
    if (v === "" || !selectedIds.length) return;
    const n = await store.batchSetFavorite(selectedIds, v === "1");
    (e.target as HTMLSelectElement).value = "";
    await refresh();
    showToast(v === "1" ? t("已收藏 {n} 本", { n }) : t("已取消收藏 {n} 本", { n }));
  }

  async function commitBatchTag() {
    const t = batchTagName.trim();
    if (!t || !selectedIds.length) return;
    const n = await store.batchAddTag(selectedIds, t);
    batchTagOpen = false;
    batchTagName = "";
    await refresh();
    showToast(T("已为 {n} 本添加标签「{tag}」", { n, tag: t }));
  }

  async function confirmBatchRemove() {
    const ids = [...selectedIds];
    batchRemoveOpen = false;
    try {
      const n = await store.batchRemove(ids, { deleteFile: removeWithFile });
      selectedIds = [];
      selectMode = false;
      await refresh();
      showToast(removeWithFile ? t("已删除 {n} 本及源文件", { n }) : t("已移除 {n} 本（源文件保留）", { n }));
    } catch {
      showToast(t("批量删除失败"));
    }
    removeWithFile = false;
  }

  /* ---- 拖书入组（内部拖拽，与文件拖拽导入用不同 dataTransfer 类型区分） ---- */

  const DRAG_TYPE = "application/x-reword-book";

  function onBookDragStart(e: DragEvent, id: string) {
    if (!e.dataTransfer) return;
    // 选中多本时拖任意一本 = 拖整批
    const ids = selectMode && selectedIds.includes(id) ? selectedIds : [id];
    e.dataTransfer.setData(DRAG_TYPE, ids.join(","));
    e.dataTransfer.effectAllowed = "move";
  }

  function onGroupDragOver(e: DragEvent, gid: string) {
    if (!e.dataTransfer?.types?.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    dropGroupId = gid;
  }

  function onGroupDragLeave(gid: string) {
    if (dropGroupId === gid) dropGroupId = "";
  }

  async function onGroupDrop(e: DragEvent, gid: string) {
    dropGroupId = "";
    const raw = e.dataTransfer?.getData(DRAG_TYPE);
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    const ids = raw.split(",").filter(Boolean);
    if (!ids.length) return;
    const n = await store.batchSetGroup(ids, gid === "__none__" ? undefined : gid);
    await refresh();
    showToast(gid === "__none__" ? t("已移出分组 {n} 本", { n }) : t("已移入分组 {n} 本", { n }));
  }

  function openRemove(b: BookMeta) {
    removeTarget = b;
    removeWithFile = false;
  }

  async function confirmRemove() {
    if (!removeTarget) return;
    const b = removeTarget;
    removeTarget = null;
    try {
      await store.removeBook(b.id, { deleteFile: removeWithFile });
      showToast(removeWithFile ? t("已删除《{title}》及源文件", { title: b.title }) : t("已从书架移除《{title}》（源文件保留）", { title: b.title }));
      await refresh();
    } catch {
      showToast(t("删除失败"));
    }
  }

  function fmtTime(ms: number | undefined): string {
    if (!ms || ms < 60000) return "";
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins}m`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}h${m}m` : `${h}h`;
  }

  /** 书架 store 订阅句柄（阅读器保存进度/时长后书架自动同步） */
  let unsubStore: (() => void) | null = null;
  let unsubMissing: (() => void) | null = null;
  /** 2026-10-10：快捷键提示面板（与 ReaderView 共享，按 ? 唤出） */
  let showHint = false;
  let disposeHintBind: (() => void) | null = null;
  $: hintGroups = getHintPayload(null, isMacPlatformBookshelf());
  function isMacPlatformBookshelf(): boolean {
    try {
      const p = (typeof navigator !== "undefined" ? navigator.platform : "") || "";
      return /mac|iphone|ipad|ipod/i.test(p);
    } catch (__e) {
      return false;
    }
  }

  onMount(() => {
    loadUiPrefs();
    // 2026-10-24 移动端适配 Phase 3：手机端分组侧栏是 overlay 抽屉，默认收起（桌面保持记忆值）
    if (isPhoneBreakpoint($viewport.breakpoint)) sidebarOpen = false;
    // 2026-11-19 动画：首帧画完再开动画闸。
    // 双 rAF —— 单个 rAF 仍在同一帧的绘制之前，那时撤闸等于没撤。
    requestAnimationFrame(() => requestAnimationFrame(() => (animReady = true)));
    void refresh();
    unsubStore = store.subscribe((list) => {
      if (!Array.isArray(list)) return;
      books = [...list];
      loadCovers(books);
    });
    unsubMissing = store.missing.subscribe((set) => {
      missingIds = set instanceof Set ? set : new Set();
    });
    // [2026-08-29] P2 抛光:全局 Esc 关闭任意弹窗/菜单(N1)
    window.addEventListener("keydown", onGlobalKeydown);
    // 2026-12-16：笔记卡片新功能引导（气泡 / 角标），首次进入书架时展示
    notesBadge = shouldShowNotesBadge();
    showNotesAnnounceIfNeeded();
    window.addEventListener("resize", onNotesAnnounceResize);
    // 2026-10-10：注册 ? 提示面板 toggle 到顶层。
    // 与 ReaderView 互斥：两个视图都活着时，**最后调 bindGlobalShortcutHint 的获胜**。
    // 销毁时调 disposeHintBind 把控制权交还给另一个视图。
    disposeHintBind = bindGlobalShortcutHint((force) => {
      showHint = force ?? !showHint;
    });
  });

  onDestroy(() => {
    window.removeEventListener("resize", onNotesAnnounceResize);
    try {
      unsubStore?.();
    } catch {
      // ignore
    }
    unsubStore = null;
    try {
      unsubMissing?.();
    } catch {
      // ignore
    }
    unsubMissing = null;
    // 回收封面 objectURL，防内存泄漏
    for (const url of Object.values(coverUrls)) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    coverUrls = {};
    coverPaths = {};
    window.removeEventListener("keydown", onGlobalKeydown);
    // 2026-10-10：注销顶层 hint 绑定
    try { disposeHintBind?.(); } catch { /* ignore */ }
    disposeHintBind = null;
  });

  /** [2026-08-29] P2 N1:Esc 关闭任意打开的弹窗(优先级:右键菜单 → 编辑 → 重命名 → 移除/批量 → 弹窗栈) */
  function onGlobalKeydown(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    if (e.defaultPrevented) return; // 让上下文菜单组件自己处理
    if (notesAnnounce) {
      dismissNotesAnnounce();
      e.preventDefault();
      return;
    }
    if (ctxMenu) {
      ctxMenu = null;
      e.preventDefault();
      return;
    }
    if (editTarget) {
      editTarget = null;
      e.preventDefault();
      return;
    }
    if (removeTarget) {
      removeTarget = null;
      e.preventDefault();
      return;
    }
    if (batchRemoveOpen) {
      batchRemoveOpen = false;
      e.preventDefault();
      return;
    }
    if (batchTagOpen) {
      batchTagOpen = false;
      e.preventDefault();
      return;
    }
    if (groupDialogOpen) {
      // 重命名中优先
      if (renamingGroupId) {
        renamingGroupId = "";
        renamingGroupName = "";
      } else {
        groupDialogOpen = false;
      }
      e.preventDefault();
      return;
    }
    if (fails.length) {
      fails = [];
      e.preventDefault();
      return;
    }
  }

  /** [2026-08-29] P2 N2:列表视图 J/K 上下移动焦点 + Enter 打开 */
  let rowFocusIdx = -1;
  function onListKeydown(e: KeyboardEvent) {
    // 只在列表视图 + 无输入焦点时生效
    if (viewMode !== "list") return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.target instanceof HTMLSelectElement) return;
    if (e.target instanceof HTMLButtonElement && (e.target as HTMLButtonElement).getAttribute("role") === "menuitem") return;
    if (ctxMenu || editTarget || groupDialogOpen || batchRemoveOpen || batchTagOpen) return;
    if (!visible.length) return;

    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      rowFocusIdx = Math.min(visible.length - 1, rowFocusIdx + 1);
      scrollRowIntoView(rowFocusIdx);
    } else if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      rowFocusIdx = Math.max(0, rowFocusIdx - 1);
      scrollRowIntoView(rowFocusIdx);
    } else if (e.key === "Enter" && rowFocusIdx >= 0 && rowFocusIdx < visible.length) {
      e.preventDefault();
      openBook(visible[rowFocusIdx].id);
    }
  }

  function scrollRowIntoView(idx: number) {
    // 用 setTimeout 等 DOM 更新
    setTimeout(() => {
      const el = document.querySelector(`.shelf-row[data-idx="${idx}"]`) as HTMLElement | null;
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, 0);
  }
</script>

<div
  class="bookshelf-view"
  bind:this={shelfRootEl}
  class:dragging
  class:no-anim={!animReady}
  class:re-phone={$viewport.breakpoint === "phone"}
  class:re-large-phone={$viewport.breakpoint === "largePhone"}
  class:re-tablet={$viewport.breakpoint === "tablet"}
  class:re-narrow={$viewport.width <= BREAKPOINTS.narrowPhone}
  class:re-tiny={$viewport.width <= BREAKPOINTS.tinyPhone}
  on:dragenter={onDragEnter}
  on:dragover={onDragOver}
  on:dragleave={onDragLeave}
  on:keydown={onListKeydown}
  on:drop={onDrop}
>
  <div class="bookshelf-header" bind:this={shelfHeaderEl}>
    <!-- 2026-11-22 移动端浮层的唯一「回到思源」入口。思阅的做法是阅读器
         工具栏末尾放 ✕（handleClose → reader:mobile-close）；我们这里书架
         本身就是最外层，所以 ✕ 放在顶栏第一颗，任何断点都不会被横滑藏掉。 -->
    {#if onClose}
      <button
        class="shelf-icon-btn shelf-close-btn"
        title={t("退出书架")}
        aria-label={t("退出书架")}
        on:click={() => onClose?.()}
      ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.cancel}</span></button>
    {/if}
    <button
      class="shelf-icon-btn shelf-sb-toggle-btn"
      class:active={sidebarOpen}
      title={sidebarOpen ? t("收起分组栏") : t("展开分组栏")}
      on:click={toggleSidebar}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.menu}</span></button>
    <span class="bookshelf-title">{t("书架")}</span>
    <span class="bookshelf-count">
      {#if hasFilter}{t("{a} / {b} 本", { a: visible.length, b: books.length })}{:else}{t("{n} 本", { n: books.length })}{/if}
    </span>
    <span class="bookshelf-spacer"></span>
    <!-- [2026-08-29] P2:续读最近一本(顶栏总入口) -->
    {#if continueReadId}
      <button
        class="shelf-icon-btn shelf-continue"
        title={t("继续读 · {title}", { title: continueReadTitle })}
        on:click={() => continueReadId && openBook(continueReadId)}
      ><span class="reword-shelf-ico reword-shelf-ico--btn reword-shelf-ico--t">{@html SEL_ICONS.play}</span>{t("续读")}</button>
    {/if}
    <button
      class="shelf-icon-btn"
      class:active={selectMode}
      title={selectMode ? t("退出多选") : t("多选")}
      on:click={toggleSelectMode}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.checklist}</span></button>
    <!-- 2026-11-19 P1-8：手机档这 4 个入口收进 ⋯ 溢出菜单。
         此前靠 header 横向滚动兜底 —— 没有滚动提示，右侧按钮在用户眼里「不存在」。 -->
    <button
      class="shelf-icon-btn shelf-hdr-wide shelf-notes-entry"
      class:shelf-notes-entry--hint={notesAnnounce}
      bind:this={notesEntryEl}
      title={t("笔记卡片")}
      aria-label={t("笔记卡片")}
      on:click={openNotesFromShelf}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.annotate}</span>{#if notesBadge}<span class="shelf-new-badge" aria-hidden="true">{t("新")}</span>{/if}</button>
    <button
      class="shelf-icon-btn shelf-hdr-wide"
      title={t("阅读统计")}
      on:click={() => (showStats = true)}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.stats}</span></button>
    <button
      class="shelf-icon-btn shelf-hdr-wide"
      title={t("在线书源（OPDS）")}
      on:click={() => (showOpds = true)}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.globe}</span></button>
    <button
      class="shelf-icon-btn shelf-hdr-wide"
      title={t("同步")}
      on:click={() => (showCloud = true)}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.cloudShelf}</span></button>
    <button
      class="shelf-icon-btn shelf-hdr-wide"
      title={t("阅读知识图谱")}
      on:click={() => (showGraph = true)}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.graph}</span></button>
    <button
      class="shelf-icon-btn shelf-hdr-more"
      bind:this={notesMoreEl}
      title={t("更多")}
      aria-haspopup="menu"
      on:click={openHeaderOverflow}
    ><span class="reword-shelf-ico reword-shelf-ico--btn"><svg viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.more}</svg></span>{#if notesBadge && isPhoneBp}<span class="shelf-new-badge shelf-new-badge--more" aria-hidden="true">{t("新")}</span>{/if}</button>
    <button
      class="bookshelf-import-btn"
      disabled={importing}
      on:click={() => fileInput?.click()}
    >
      {#if !importing}<span class="reword-shelf-ico reword-shelf-ico--btn reword-shelf-ico--t">{@html SEL_ICONS.add}</span>{/if}
      {importing ? t("导入中…") : t("导入")}
    </button>
    <input
      bind:this={fileInput}
      type="file"
      accept={ACCEPT}
      multiple
      style="display:none"
      on:change={onFileChosen}
    />
  </div>

  <!-- 2026-12-16：笔记卡片新功能引导气泡（首次升级进入书架出现一次） -->
  {#if notesAnnounce}
    <div
      class="notes-announce"
      bind:this={notesAnnounceEl}
      style="top:{notesAnnounceTop}px;left:{notesAnnounceLeft}px"
      role="dialog"
      aria-labelledby="shelfNotesAnnounceTitle"
    >
      <div class="na-arrow" style="left:{notesArrowLeft}px" aria-hidden="true"></div>
      <div class="na-head">
        <span class="na-pill">
          <span class="reword-shelf-ico reword-shelf-ico--xs na-pill-ico" aria-hidden="true">{@html SEL_ICONS.ai}</span>
          {t("新功能")}
        </span>
        <button class="na-close" type="button" aria-label={t("关闭")} on:click={dismissNotesAnnounce}>
          <span class="reword-shelf-ico reword-shelf-ico--xs na-close-ico" aria-hidden="true">{@html SEL_ICONS.cancel}</span>
        </button>
      </div>
      <h2 id="shelfNotesAnnounceTitle">{t("笔记卡片")}</h2>
      <p class="na-desc">{t("把每本书的划线和笔记汇总成卡片，跨书筛选、搜索、切换表格视图；点卡片直接跳回原文，默认左右分屏对照。")}</p>
      <div class="na-visual" aria-hidden="true">
        <div class="na-mini">
          <div class="na-mini-top"><i class="na-mini-dot c2"></i><i class="na-mini-tag"></i></div>
          <div class="na-mini-line w1"></div><div class="na-mini-line w2"></div>
          <div class="na-mini-foot"><i></i><i></i><i></i></div>
        </div>
        <div class="na-mini mid">
          <div class="na-mini-top"><i class="na-mini-dot"></i><i class="na-mini-tag"></i></div>
          <div class="na-mini-line w1"></div><div class="na-mini-line" style="width:78%"></div>
          <div class="na-mini-foot"><i></i><i></i><i></i></div>
        </div>
        <div class="na-mini">
          <div class="na-mini-top"><i class="na-mini-dot c3"></i><i class="na-mini-tag"></i></div>
          <div class="na-mini-line w1"></div><div class="na-mini-line w2"></div>
          <div class="na-mini-foot"><i></i><i></i><i></i></div>
        </div>
      </div>
      <div class="na-foot">
        <button class="na-primary" type="button" on:click={openNotesFromShelf}>{t("打开笔记卡片")}</button>
        <button class="na-ghost" type="button" on:click={dismissNotesAnnounce}>{t("稍后")}</button>
        <span class="na-hint">{t("只提示一次")}</span>
      </div>
    </div>
  {/if}

  <!-- [2026-08-29] P0 工具栏：搜索 + 排序 + 视图切换 -->
  <div class="shelf-toolbar">
    <div class="shelf-search">
      <span class="shelf-search-icon reword-shelf-ico reword-shelf-ico--sm">{@html SEL_ICONS.search}</span>
      <input
        class="shelf-search-input"
        type="text"
        placeholder={t("搜索书名 / 作者 / 标签 / 丛书")}
        bind:value={keyword}
      />
      {#if keyword}
        <button class="shelf-search-clear" title={t("清空")} on:click={() => (keyword = "")}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.cancel}</span></button>
      {/if}
    </div>
    <select class="shelf-select" title={t("排序方式")} value={sortKey} on:change={onSortKeyChange}>
      {#each SORT_OPTIONS as o}
        <option value={o.key}>{o.label}</option>
      {/each}
    </select>
    <button
      class="shelf-icon-btn"
      title={sortDir === "desc" ? t("当前：降序（点击切升序）") : t("当前：升序（点击切降序）")}
      on:click={toggleSortDir}
    ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html sortDir === "desc" ? SEL_ICONS.sortDesc : SEL_ICONS.sortAsc}</span></button>
    <div class="shelf-view-toggle" data-view={viewMode}>
      <button
        class="shelf-icon-btn"
        class:active={viewMode === "grid"}
        title={t("封面网格")}
        on:click={() => setViewMode("grid")}
      ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.gridView}</span></button>
      <button
        class="shelf-icon-btn"
        class:active={viewMode === "list"}
        title={t("列表")}
        on:click={() => setViewMode("list")}
      ><span class="reword-shelf-ico reword-shelf-ico--btn">{@html SEL_ICONS.listView}</span></button>
    </div>
  </div>

  {#if selectMode}
    <div class="shelf-batch-bar">
      <span class="shelf-batch-count">{t("已选 {n} 本", { n: selectedIds.length })}</span>
      <button class="shelf-batch-btn" on:click={selectAllVisible}>{t("全选当前")}</button>
      <button class="shelf-batch-btn" on:click={clearSelection}>{t("清空")}</button>
      <span class="bookshelf-spacer"></span>
      <select class="shelf-select" disabled={!selectedIds.length} on:change={batchStatus}>
        <option value="">{t("设为状态…")}</option>
        <option value="unread">{t("想读")}</option>
        <option value="reading">{t("在读")}</option>
        <option value="finished">{t("读完")}</option>
      </select>
      <select class="shelf-select" disabled={!selectedIds.length} on:change={batchGroup}>
        <option value="">{t("移入分组…")}</option>
        {#each facets.groups as g}
          <option value={g.id}>{g.name}</option>
        {/each}
        <option value="__none__">{t("（移出分组）")}</option>
      </select>
      <!-- [2026-08-29] P2:批量设色(7 色 token) -->
      <select class="shelf-select" disabled={!selectedIds.length} on:change={batchColor}>
        <option value="">{t("设颜色…")}</option>
        {#each BOOK_COLORS as c}
          <option value={c.token}>{t(c.label)}</option>
        {/each}
        <option value="__none__">{t("（移除颜色）")}</option>
      </select>
      <!-- [2026-08-29] P2:批量评分 -->
      <select class="shelf-select" disabled={!selectedIds.length} on:change={batchRating}>
        <option value="">{t("设评分…")}</option>
        {#each [1, 2, 3, 4, 5] as n}
          <option value={n}>{t("{n} 星", { n })}</option>
        {/each}
        <option value={0}>{t("（清除）")}</option>
      </select>
      <!-- [2026-08-29] P2:批量收藏 -->
      <select class="shelf-select" disabled={!selectedIds.length} on:change={batchFavorite}>
        <option value="">{t("收藏…")}</option>
        <option value="1">{t("收藏")}</option>
        <option value="0">{t("（取消）")}</option>
      </select>
      <button
        class="shelf-batch-btn"
        disabled={!selectedIds.length}
        on:click={() => {
          batchTagName = "";
          batchTagOpen = true;
        }}>{t("加标签")}</button
      >
      <button
        class="shelf-batch-btn danger"
        disabled={!selectedIds.length}
        on:click={() => {
          removeWithFile = false;
          batchRemoveOpen = true;
        }}>{t("删除")}</button
      >
    </div>
  {/if}

  {#if importError}
    <div class="bookshelf-error">{importError}</div>
  {/if}

  {#if dragging}
    <div class="bookshelf-dropzone">
      <div class="bookshelf-dropzone-inner">
        <div class="bookshelf-dropzone-icon reword-shelf-ico reword-shelf-ico--xl">{@html SEL_ICONS.dropImport}</div>
        <div>{t("松开导入书籍")}</div>
        <div class="bookshelf-dropzone-hint">{t("支持 EPUB / MOBI / AZW3 / FB2 / CBZ / PDF / TXT / Markdown")}</div>
      </div>
    </div>
  {/if}

  {#if importing}
    <div class="import-progress">
      <div class="import-progress-text">
        <span>{t("导入中 {a}/{b}", { a: importDone, b: importTotal })}</span>
        <span class="import-progress-name">{currentName}</span>
      </div>
      <div class="import-progress-track">
        <div
          class="import-progress-bar"
          style="width:{importTotal ? (importDone / importTotal) * 100 : 0}%"
        ></div>
      </div>
    </div>
  {/if}

  {#if toast}
    <div class="import-toast">{toast}</div>
  {/if}

  <div
    class="bookshelf-body"
    class:side-resizing={sideResizing}
    class:sidebar-open={sidebarOpen}
    bind:this={shelfBodyEl}
  >
    <!-- 2026-10-24 移动端适配 Phase 3：手机端分组侧栏是 overlay 抽屉，补一块可点击的遮罩 -->
    <!-- 2026-11-19 动画：遮罩常驻 DOM，靠 opacity 淡入淡出（收起时不是「啪」地消失，
         而是跟着抽屉一起退场）。
         ⚠️ 条件用 `isPhoneBp`，**必须与抽屉样式的选择器严格同步**：
         2026-11-19 P1-1 起 largePhone（481–600）也是抽屉（`.re-large-phone` 已并入
         同一组逗号选择器），所以遮罩跟着扩到 600px。两者一旦错位，就会出现
         「遮罩盖住整屏但侧栏是内联布局」或反过来的老 bug。 -->
    {#if isPhoneBp}
      <div class="shelf-sb-backdrop" class:on={sidebarOpen} on:click={() => (sidebarOpen = false)}></div>
    {/if}
    <!-- [2026-08-29] P1 分组侧栏：用户分组 + 智能分组（状态/标签/格式） -->
    <!-- 2026-11-19 动画：侧栏常驻 DOM（不再用 {#if} 卸载），收起靠 width 过渡；
         内层 .shelf-sb-inner 固定宽度，避免收起过程中文字被压扁换行。 -->
    <aside
      class="shelf-sidebar"
      class:collapsed={!sidebarOpen}
      style="--side-w:{sideWidth}px"
      inert={!sidebarOpen}
    >
      <div class="shelf-sb-inner">
        <div class="shelf-sb-block">
          <button
            class="shelf-sb-item"
            class:active={filterGroup === "all" && !favoriteOnly && filterStatus === "all" && !filterTag}
            on:click={() => pickScope("all")}
          >
            <span class="shelf-sb-label"><span class="reword-shelf-ico reword-shelf-ico--sm reword-shelf-ico--t">{@html SEL_ICONS.allBooks}</span>{t("全部")}</span>
            <span class="shelf-sb-num">{books.length}</span>
          </button>
          <button class="shelf-sb-item" class:active={favoriteOnly} on:click={() => pickScope("favorite")}>
            <span class="shelf-sb-label"><span class="reword-shelf-ico reword-shelf-ico--sm reword-shelf-ico--t">{@html SEL_ICONS.fav}</span>{t("收藏")}</span>
            <span class="shelf-sb-num">{facets.favorites}</span>
          </button>
          <button
            class="shelf-sb-item"
            class:active={filterGroup === "ungrouped"}
            class:dropping={dropGroupId === "__none__"}
            on:click={() => pickScope("ungrouped")}
            on:dragover={(e) => onGroupDragOver(e, "__none__")}
            on:dragleave={() => onGroupDragLeave("__none__")}
            on:drop={(e) => onGroupDrop(e, "__none__")}
          >
            <span class="shelf-sb-label"><span class="reword-shelf-ico reword-shelf-ico--sm reword-shelf-ico--t">{@html SEL_ICONS.ungrouped}</span>{t("未分组")}</span>
            <span class="shelf-sb-num">{facets.ungrouped}</span>
          </button>
        </div>

        <div class="shelf-sb-block">
          <button class="shelf-sb-title toggle" on:click={() => toggleBlock("status")}>
            <span class="shelf-sb-caret" class:closed={collapsed.status}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronDown}</span></span>
            <span class="shelf-sb-title-text">{t("阅读状态")}</span>
          </button>
          {#if !collapsed.status}
            {#each STATUS_ORDER as s}
              <button
                class="shelf-sb-item"
                class:active={filterStatus === s}
                on:click={() => pickStatus(s)}
              >
                <span class="shelf-sb-label">{STATUS_LABEL[s]}</span>
                <span class="shelf-sb-num">{facets.status[s]}</span>
              </button>
            {/each}
          {/if}
        </div>

        <div class="shelf-sb-block">
          <div class="shelf-sb-title">
            <button class="shelf-sb-toggle" on:click={() => toggleBlock("groups")} title={t("折叠/展开")}>
              <span class="shelf-sb-caret" class:closed={collapsed.groups}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronDown}</span></span>
            </button>
            <span class="shelf-sb-title-text" on:click={() => toggleBlock("groups")}>{t("我的分组")}</span>
            <button class="shelf-sb-add" title={t("管理分组")} on:click|stopPropagation={() => (groupDialogOpen = true)}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.add}</span></button>
          </div>
          {#if !collapsed.groups}
            {#each facets.groups as g (g.id)}
              <!-- 2026-11-19 移动端 P0：分组行补触屏长按 + 常显 ⋯（.shelf-sb-more）。
                   触屏**不产生 contextmenu**（iOS 完全没有，Android 只有部分场景），
                   双击又被系统双击缩放抢走 ⇒ 手机上「给分组改名 / 改色 / 删分组」
                   之前完全没有入口。长按逻辑与书卡完全同源（onCardTouchStart 550ms）。 -->
              <div
                class="shelf-sb-item shelf-sb-group"
                class:active={filterGroup === g.id}
                class:dropping={dropGroupId === g.id}
                role="button"
                tabindex="0"
                title={t("点击筛选 · 双击重命名 · 拖书归组 · 右键更多")}
                on:click={() => {
                  if (renamingGroupId !== g.id) pickGroup(g.id);
                }}
                on:dblclick={() => startRenameGroup(g)}
                on:keydown={(e) => (e.key === "Enter" || e.key === " ") && renamingGroupId !== g.id && pickGroup(g.id)}
                on:contextmenu={(e) => openCtxMenu(e, buildGroupMenu(g))}
                on:touchstart={(e) => onCardTouchStart(e, buildGroupMenu(g))}
                on:touchmove|passive={onCardTouchMove}
                on:touchend={onCardTouchEnd}
                on:touchcancel={onCardTouchEnd}
                on:dragover={(e) => onGroupDragOver(e, g.id)}
                on:dragleave={() => onGroupDragLeave(g.id)}
                on:drop={(e) => onGroupDrop(e, g.id)}
              >
                {#if renamingGroupId === g.id && !groupDialogOpen}
                  <input
                    class="group-rename shelf-sb-rename"
                    bind:value={renamingGroupName}
                    bind:this={renamingInput}
                    on:click|stopPropagation
                    on:keydown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitRenameGroup();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        renamingGroupId = "";
                        renamingGroupName = "";
                      }
                    }}
                    on:blur={() => {
                      if (renameBlurCommit) commitRenameGroup();
                      renameBlurCommit = true;
                    }}
                  />
                  <button
                    type="button"
                    class="group-op"
                    on:click|stopPropagation={() => commitRenameGroup()}
                    on:mousedown|preventDefault={() => (renameBlurCommit = true)}
                  >{t("确定")}</button>
                  <button
                    type="button"
                    class="group-op"
                    on:click|stopPropagation={() => { renamingGroupId = ""; renamingGroupName = ""; }}
                    on:mousedown|preventDefault={() => (renameBlurCommit = false)}
                  >{t("取消")}</button>
                {:else}
                  <!-- [2026-08-29] P2:分组色点(无色时透明占位) -->
                  <span
                    class="shelf-sb-color"
                    class:has={!!g.color}
                    style="--swatch-color: {g.color ? BOOK_COLORS.find((c) => c.token === g.color)?.hex : 'transparent'}"
                  ></span>
                  <span class="shelf-sb-label"><span class="reword-shelf-ico reword-shelf-ico--sm reword-shelf-ico--t">{@html SEL_ICONS.group}</span>{g.name}</span>
                  <span class="shelf-sb-num">{g.count}</span>
                  <!-- 2026-11-19 移动端 P0：触屏唯一可见入口（仅 re-phone / re-large-phone 显示）。
                       菜单内容与右键同一份 buildGroupMenu：重命名 / 颜色 / 打开 / 复制组名 / 删除。 -->
                  <button
                    type="button"
                    class="shelf-sb-more"
                    title={t("更多操作")}
                    on:click|stopPropagation={(e) => openCtxMenu(e, buildGroupMenu(g))}
                  >⋯</button>
                  <!-- [2026-08-29] P2:悬停显示重命名 + 颜色 popover 入口 -->
                  <button
                    type="button"
                    class="shelf-sb-edit"
                    title={t("重命名(双击组名也行)")}
                    on:click|stopPropagation={() => startRenameGroup(g)}
                  >
                    <span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.edit}</span>
                  </button>
                  <button
                    type="button"
                    class="shelf-sb-colorbtn"
                    title={t("分组颜色")}
                    on:click|stopPropagation={() => openGroupColorDialog(g.id)}
                  >
                    <span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.palette}</span>
                  </button>
                {/if}
              </div>
            {:else}
              <div class="shelf-sb-hint">{t("还没有分组，点 ＋ 新建")}</div>
            {/each}
          {/if}
        </div>

        {#if facets.tags.length}
          <div class="shelf-sb-block">
            <button class="shelf-sb-title toggle" on:click={() => toggleBlock("tags")}>
              <span class="shelf-sb-caret" class:closed={collapsed.tags}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronDown}</span></span>
              <span class="shelf-sb-title-text">{t("标签")}</span>
            </button>
            {#if !collapsed.tags}
              <div class="shelf-sb-tags">
                {#each facets.tags as t (t.tag)}
                  <button class="shelf-tag-chip" class:active={filterTag === t.tag} on:click={() => pickTag(t.tag)}>
                    {t.tag}<span class="shelf-tag-num">{t.count}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        <!-- [2026-08-29] P2:颜色筛选区块(7 色 swatch + 计数) -->
        {#if facets.colors.length}
          <div class="shelf-sb-block">
            <button class="shelf-sb-title toggle" on:click={() => toggleBlock("colors")}>
              <span class="shelf-sb-caret" class:closed={collapsed.colors}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronDown}</span></span>
              <span class="shelf-sb-title-text">{t("颜色")}</span>
            </button>
            {#if !collapsed.colors}
              <div class="shelf-sb-swatches">
                {#each facets.colors as c (c.color)}
                  <button
                    type="button"
                    class="shelf-sb-swatch"
                    class:on={filterColor === c.color}
                    style="--swatch-color: {BOOK_COLORS.find((x) => x.token === c.color)?.hex}"
                    title={`${colorLabel(c.color)} · ${t("{n} 本", { n: c.count })}`}
                    on:click={() => pickColor(c.color)}
                  >
                    <span class="shelf-sb-swatch-num">{c.count}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        <!-- [2026-08-29] P2:丛书筛选区块(≥ 2 本才显示) -->
        {#if facets.series.length}
          <div class="shelf-sb-block">
            <button class="shelf-sb-title toggle" on:click={() => toggleBlock("series")}>
              <span class="shelf-sb-caret" class:closed={collapsed.series}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronDown}</span></span>
              <span class="shelf-sb-title-text">{t("丛书")}</span>
            </button>
            {#if !collapsed.series}
              <div class="shelf-sb-tags">
                {#each facets.series as s (s.series)}
                  <button class="shelf-tag-chip" class:active={filterSeries === s.series} on:click={() => pickSeries(s.series)}>
                    {s.series}<span class="shelf-tag-num">{s.count}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        {#if facets.formats.length > 1}
          <div class="shelf-sb-block">
            <button class="shelf-sb-title toggle" on:click={() => toggleBlock("formats")}>
              <span class="shelf-sb-caret" class:closed={collapsed.formats}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronDown}</span></span>
              <span class="shelf-sb-title-text">{t("格式")}</span>
            </button>
            {#if !collapsed.formats}
              <div class="shelf-sb-tags">
                {#each facets.formats as f (f.format)}
                  <button
                    class="shelf-tag-chip"
                    class:active={filterFormat === f.format}
                    on:click={() => pickFormat(f.format)}
                  >
                    {f.format.toUpperCase()}<span class="shelf-tag-num">{f.count}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </aside>
    <!-- 侧栏右边那条线就是把手：横拖改宽度，双击恢复默认 -->
    <!-- svelte-ignore a11y-no-noninteractive-element-interactions a11y-no-noninteractive-tabindex
         ARIA 1.2 里「可聚焦的分隔条」就是 role=separator + aria-valuenow + 方向键，
         svelte-check 的角色表还不认这一条，所以两条 a11y 警告是误报。 -->
    <div
      class="shelf-side-resizer"
      class:resizing={sideResizing}
      role="separator"
      aria-orientation="vertical"
      aria-label={t("侧栏宽度")}
      aria-valuenow={sideWidth}
      aria-valuemin={SIDE_W_MIN}
      aria-valuemax={SIDE_W_MAX}
      tabindex="0"
      title={t("拖动调整侧栏宽度，双击恢复默认")}
      on:pointerdown={sideResizeStart}
      on:pointermove={sideResizeMove}
      on:pointerup={sideResizeEnd}
      on:pointercancel={sideResizeEnd}
      on:keydown={sideResizeKey}
      on:dblclick={sideResizeReset}
    ></div>

    <div class="shelf-main">
      <!-- [2026-10-11 B2] 生效筛选摘要：每颗胶囊一个 ✕ 只清自己，右侧「清除全部」。
           数据来自 activeFilters 派生数组，这里不做任何状态判断 —— 加筛选条件时只改那一处。 -->
      {#if hasFilter && books.length > 0}
        <div class="shelf-chips">
          {#each activeFilters as f, fi (f.key)}
            <span class="shelf-chip" style="--i:{fi}">
              <span class="reword-shelf-ico reword-shelf-ico--xs reword-shelf-ico--t">{@html f.icon}</span>
              <span class="shelf-chip-label" title={f.label}>{f.label}</span>
              <button class="shelf-chip-x" title={t("清除")} on:click={f.clear}
                ><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.cancel}</span></button>
            </span>
          {/each}
          <button class="shelf-chips-clear" title={t("清除全部筛选")} on:click={clearFilters}>{t("清除全部")}</button>
        </div>
        {/if}

        {#if books.length === 0}
          <div class="bookshelf-empty">
            <!-- 2026-10-11 B3：空态不再是纯文字 —— 32px 图形（与拖拽遮罩同一枚）先把视线接住 -->
            <div class="bookshelf-empty-icon reword-shelf-ico reword-shelf-ico--xl">{@html SEL_ICONS.dropImport}</div>
            <div class="bookshelf-empty-title">{t("书架是空的")}</div>
            <div class="bookshelf-empty-hint">{t("支持 EPUB / MOBI / AZW3 / FB2 / CBZ / PDF / TXT / Markdown")}</div>
            <div class="bookshelf-empty-hint">{t("直接拖拽文件到这里，或点击下方按钮")}</div>
            <button class="bookshelf-import-btn" on:click={() => fileInput?.click()}>{t("导入第一本书")}</button>
          </div>
        {:else if visible.length === 0}
          <div class="bookshelf-empty">
            <div class="bookshelf-empty-title">{t("没有匹配的书籍")}</div>
            <div class="bookshelf-empty-hint">{t("试着换个关键词，或清除筛选条件")}</div>
            <button class="bookshelf-import-btn" on:click={clearFilters}>{t("清除筛选")}</button>
          </div>
        {:else if viewMode === "grid"}
          <div class="bookshelf-grid">
            {#each visible as book, bi (book.id)}
              <div
                class="book-card"
                class:selected={selectedIds.includes(book.id)}
                class:missing={missingIds.has(book.id) && !isMobile()}
                style="--i:{bi < 18 ? bi : 18}"
                draggable={!touchUI}
                on:dragstart={(e) => onBookDragStart(e, book.id)}
                on:contextmenu={(e) => openCtxMenu(e, buildBookMenu(book))}
                on:touchstart={(e) => onCardTouchStart(e, buildBookMenu(book))}
                on:touchmove|passive={onCardTouchMove}
                on:touchend={onCardTouchEnd}
                on:touchcancel={onCardTouchEnd}
              >
                <div class="book-cover-wrap">
                  <button
                    class="book-cover"
                    on:click={() => (selectMode ? toggleSelect(book.id) : openBook(book.id))}
                  >
                    {#if coverUrls[book.id]}
                      <img class="book-cover-img" draggable="false" loading="lazy" decoding="async" src={coverUrls[book.id]} alt={book.title} />
                    {:else}
                      <span class="book-cover-text">{book.title.slice(0, 2)}</span>
                    {/if}
                  </button>
                  {#if missingIds.has(book.id)}
                    <span
                      class="book-missing-badge"
                      class:cloud={isMobile()}
                      title={isMobile() ? t("本机没有文件，点开会自动从云端下载") : t("文件已丢失，点此重新导入")}
                    >{isMobile() ? t("未下载") : t("文件丢失")}</span>
                  {/if}
                  {#if selectMode}
                    <button
                      class="book-sel"
                      class:on={selectedIds.includes(book.id)}
                      title={t("选择")}
                      on:click|stopPropagation={() => toggleSelect(book.id)}
                    >{#if selectedIds.includes(book.id)}<span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.confirm}</span>{/if}</button>
                  {/if}
                  <!-- [2026-08-29] P2:封面右上色点(hover 显示色名 tooltip)
                       2026-10-11 B1：右上角整块让给收藏星，色点移左下 -->
                  {#if book.color}
                    <span
                      class="book-color-dot"
                      style="--swatch-color: {BOOK_COLORS.find((c) => c.token === book.color)?.hex}"
                      title={t("颜色: {c}", { c: colorLabel(book.color) })}
                    ></span>
                  {/if}
                  <button
                    class="book-fav"
                    class:on={book.favorite}
                    title={book.favorite ? t("取消收藏") : t("收藏")}
                    on:click|stopPropagation={() => toggleFav(book)}
                  ><span class="reword-shelf-ico reword-shelf-ico--sm{book.favorite ? ' reword-shelf-ico--fill' : ''}">{@html SEL_ICONS.fav}</span></button>
                  <!-- 2026-10-24 移动端适配 Phase 3：触屏操作入口（hover 浮层/右键在手机不可达）。
                       仅 re-phone 显示（默认 display:none），弹出与右键同一份菜单。 -->
                  <button
                    class="book-more-btn"
                    title={t("更多操作")}
                    on:click|stopPropagation={(e) => openCtxMenu(e, buildBookMenu(book))}
                  >⋯</button>
                  <!-- 2026-08-29 优化：操作按钮收纳到封面悬停层，卡片信息更简洁 -->
                  <div
                    class="book-cover-overlay"
                    aria-hidden="true"
                    on:click={() => openBook(book.id)}
                  >
                    <button
                      class="book-overlay-primary"
                      title={book.progress?.fraction ? t("继续阅读") : t("开始阅读")}
                      on:click|stopPropagation={() => openBook(book.id)}
                    >
                      {book.progress?.fraction ? t("续读") : t("开始")}
                    </button>
                    <div class="book-overlay-tools">
                      <button
                        class="book-icon-btn"
                        title={t("编辑书籍信息")}
                        on:click|stopPropagation={() => openEdit(book)}
                      ><span class="reword-shelf-ico">{@html SEL_ICONS.edit}</span></button>
                      <button
                        class="book-icon-btn danger"
                        title={t("从书架删除")}
                        on:click|stopPropagation={() => openRemove(book)}
                      ><span class="reword-shelf-ico">{@html SEL_ICONS.trash}</span></button>
                    </div>
                  </div>
                </div>
                <div class="book-info">
                  <div class="book-name" title={book.title}>{book.title}</div>
                  <!-- 2026-10-13 改版：文字区收成两行（对齐参考网格）—— 书名一行 + 状态行：
                       读完 = 绿钉，其余只显示进度（未读 / xx%）。作者、格式、状态胶囊不再是
                       卡片常驻文字；状态改档走列表视图的胶囊与编辑弹窗，笔记目标重绑仍在右键菜单。 -->
                  <div class="book-sub">
                    {#if book.status === "finished"}
                      <span class="book-done">{t("读完")}</span>
                    {:else}
                      <span class="book-progress">{fmtPct(book.progress?.fraction)}</span>
                    {/if}
                    <!-- 2026-10-09：已绑定笔记发送目标的角标。
                         **只显示已绑定** —— 未绑定不做灰色警告，
                         否则整架书都是灰标，等于在报"你还没配置"，压迫感很强。
                         刻意不可点：它只是状态标识，点它去设置反而要再写一套弹窗。
                         2026-10-13 改版：从 meta 行收进 sub 行、右对齐（meta 行已下线）。 -->
                    {#if book.notebookTarget?.docId}
                      <span
                        class="book-note-target"
                        title={t("笔记发送到：{doc}", { doc: book.notebookTarget.docTitle || book.notebookTarget.docId })}
                      ><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.noteBound}</span></span>
                    {/if}
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <!-- [2026-08-29] P0 列表视图：一行看全信息 -->
          <!-- 2026-10-11 B3：改固定列栅格（demo 的八列模板）。
               表头把列义讲清楚 —— 之前每行都是「·」串起来的散句，列与列对不齐，
               同一屏里找「阅读时长」得逐行扫。 -->
          <!-- class:selecting —— 手机档把「色点」那 24px 固定列收成左缘色条（见 CSS），
               只有多选时才需要那一格放勾选框，靠这个类切回三列栅格。 -->
          <div class="shelf-list" class:selecting={selectMode}>
            <div class="shelf-lhead" aria-hidden="true">
              <span></span>
              <span class="lh-title">{t("书名")}</span>
              <span class="lh-author">{t("作者")}</span>
              <span class="lh-format">{t("格式")}</span>
              <span class="lh-progress">{t("进度")}</span>
              <span class="lh-time">{t("阅读时长")}</span>
              <span class="lh-lastread">{t("最近阅读")}</span>
              <span></span>
            </div>
            {#each visible as book, idx (book.id)}
              <div
                class="shelf-row"
                class:focused={rowFocusIdx === idx}
                data-idx={idx}
                class:selected={selectedIds.includes(book.id)}
                style="--i:{idx < 18 ? idx : 18}"
                draggable={!touchUI}
                on:dragstart={(e) => onBookDragStart(e, book.id)}
                on:contextmenu={(e) => openCtxMenu(e, buildBookMenu(book))}
                on:touchstart={(e) => onCardTouchStart(e, buildBookMenu(book))}
                on:touchmove|passive={onCardTouchMove}
                on:touchend={onCardTouchEnd}
                on:touchcancel={onCardTouchEnd}
                on:click={() => isPhoneBp && openBook(book.id)}
              >
                <!-- 第 1 列：多选时是勾选框，否则是色点（同一格，列数不随模式变） -->
                <div class="row-lead">
                  {#if selectMode}
                    <button
                      class="row-sel"
                      class:on={selectedIds.includes(book.id)}
                      title={t("选择")}
                      on:click|stopPropagation={() => toggleSelect(book.id)}
                    >{#if selectedIds.includes(book.id)}<span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.confirm}</span>{/if}</button>
                  {:else if book.color}
                    <span
                      class="row-color-dot"
                      style="--swatch-color: {BOOK_COLORS.find((c) => c.token === book.color)?.hex}"
                      title={t("颜色: {c}", { c: colorLabel(book.color) })}
                    ></span>
                  {/if}
                </div>
                <!-- 第 2 列「书名」：小封面 + 标题行 + 副行（分组/大小/标签） -->
                <div class="row-title-line">
                  <button class="row-cover" title={book.title} on:click|stopPropagation={() => openBook(book.id)}>
                    {#if coverUrls[book.id]}
                      <img class="book-cover-img" draggable="false" loading="lazy" decoding="async" src={coverUrls[book.id]} alt={book.title} />
                    {:else}
                      <span class="row-cover-text">{book.title.slice(0, 1)}</span>
                    {/if}
                  </button>
                  <div class="row-titlecol">
                    <div class="row-title-row">
                      <span class="row-title" title={book.title}>{book.title}</span>
                      {#if missingIds.has(book.id)}
                        <span
                          class="row-missing-chip"
                          class:cloud={isMobile()}
                          title={isMobile() ? t("本机没有文件，点开会自动从云端下载") : t("文件已丢失，点此重新导入")}
                        >{isMobile() ? t("未下载") : t("文件丢失")}</span>
                      {/if}
                      <button
                        class="row-status-chip"
                        class:reading={(book.status ?? "unread") === "reading"}
                        class:done={book.status === "finished"}
                        title={t("点击切换阅读状态")}
                        on:click|stopPropagation={() => cycleStatus(book)}
                      >{statusLabel(book.status)}</button>
                      {#if book.favorite}<span class="row-fav" title={t("收藏")}><span class="reword-shelf-ico reword-shelf-ico--xs reword-shelf-ico--fill">{@html SEL_ICONS.fav}</span></span>{/if}
                    </div>
                    <div class="row-sub">
                      <!-- 2026-12-02 手机端：状态胶囊从书名行挪到这里（原位 display:none）。
                           360 屏上它占 50px，书名只剩 120 ⇒ 只显示 7 个字；
                           挪到第二行后书名拿到整行，且「在读 · 12.8 MB」读起来更像一条状态栏。
                           桌面/平板不显示这份副本，行为与原来一致。 -->
                      <button
                        class="row-status-chip in-sub"
                        class:reading={(book.status ?? "unread") === "reading"}
                        class:done={book.status === "finished"}
                        title={t("点击切换阅读状态")}
                        on:click|stopPropagation={() => cycleStatus(book)}
                      >{statusLabel(book.status)}</button>
                      <!-- [2026-08-29] P2:组 chip(放最前) -->
                      {#if book.groupId}
                        {@const g = facets.groups.find((x) => x.id === book.groupId)}
                        {#if g}
                          <span class="row-group-chip" title={t("分组")}>
                            {#if g.color}<span
                              class="row-group-dot"
                              style="--swatch-color: {BOOK_COLORS.find((c) => c.token === g.color)?.hex}"
                            ></span>{/if}<span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.group}</span>{g.name}
                          </span>
                          <span class="row-dot">·</span>
                        {/if}
                      {/if}
                      <!-- 2026-12-05 手机档 L1 元信息行：格式 · 大小 · 累计时长 · 最近阅读。
                           分组名与标签让位（左侧 3px 色条已经代表分组，分组栏就在旁边），
                           腾出的宽度用来回答「读过多少、上次什么时候碰它」——
                           这两项此前在手机上被 @container(620) 整列砍掉，是「列表太素」的主因。
                           文件丢失的书没有时长/最近阅读可信，不再挤这两段。 -->
                      {#if isPhoneBp}
                        <span>{book.format.toUpperCase()}</span>
                        <span class="row-dot">·</span>
                      {/if}
                      <span>{fmtSize(book.size)}</span>
                      {#if isPhoneBp && !missingIds.has(book.id)}
                        {#if book.readingTimeMs}
                          <span class="row-dot">·</span>
                          <span>{fmtTime(book.readingTimeMs)}</span>
                        {/if}
                        {#if book.lastReadAt}
                          <span class="row-m-lastread">{fmtRelDay(book.lastReadAt)}</span>
                        {/if}
                      {/if}
                      {#if book.tags?.length}
                        <span class="row-tag-chips">
                          {#each book.tags.slice(0, 2) as t}
                            <span class="row-tag">{t}</span>
                          {/each}
                          {#if book.tags.length > 2}
                            <span class="row-tag more">+{book.tags.length - 2}</span>
                          {/if}
                        </span>
                      {/if}
                    </div>
                  </div>
                </div>
                <span class="row-author" title={book.author || ""}>{book.author || t("未知作者")}</span>
                <span class="row-formatcell">{book.format.toUpperCase()}</span>
                <!-- 进度列只放条：62px 里再塞百分比会两边都读不清，精确值挂 title -->
                <span class="row-pbar" title={fmtPct(book.progress?.fraction)}
                  ><i style="width: {Math.round((book.progress?.fraction ?? 0) * 100)}%"></i></span
                >
                <span class="row-time">{fmtTime(book.readingTimeMs) || "—"}</span>
                <!-- 缺「最近阅读」显示 —，不退化成「添加时间」也不显示 0 -->
                <span class="row-lastread">{fmtDate(book.lastReadAt) || "—"}</span>
                <div class="row-actions">
                  <button class="row-btn primary" on:click={() => openBook(book.id)}>
                    {book.progress?.fraction ? t("续读") : t("开始")}
                  </button>
                  <div class="row-actions-extra" aria-hidden="true">
                    <button class="row-icon-btn" title={t("编辑")} on:click={() => openEdit(book)}><span class="reword-shelf-ico">{@html SEL_ICONS.edit}</span></button>
                    <button class="row-icon-btn danger" title={t("删除")} on:click={() => openRemove(book)}><span class="reword-shelf-ico">{@html SEL_ICONS.trash}</span></button>
                  </div>
                  <!-- 2026-10-24 移动端适配 Phase 3：触屏菜单入口（row-actions-extra 是 hover 显示） -->
                  <button
                    class="book-more-btn row-more-btn"
                    title={t("更多操作")}
                    on:click|stopPropagation={(e) => openCtxMenu(e, buildBookMenu(book))}
                  >⋯</button>
                </div>
              </div>
            {/each}
          </div>
        {/if}
        <!-- 2026-12-05 稀疏态引导（仅手机档）：书架只有 1–4 本时整屏大片空白，
             而用户只知道「导入本机文件」这一条来路 —— 在线书源和粘贴链接
             都埋在 ⋯ 菜单里。判据是「整个书架不足 5 本」而不是「当前列表不足 5 本」——
             搜索/筛选出来的少数几本不需要劝用户加书，空书架另有专门空态。 -->
        {#if isPhoneBp && !hasFilter && books.length > 0 && books.length < 5}
          <div class="shelf-guide">
            <div class="shelf-guide-title">{t("想让书架再多几本？")}</div>
            <div class="shelf-guide-hint">{t("三种方式都能把书收进来，进度与批注记在本地")}</div>
            <button class="shelf-guide-card" on:click={() => fileInput?.click()}>
              <span class="reword-shelf-ico reword-shelf-ico--xl">{@html SEL_ICONS.add}</span>
              <span class="shelf-guide-body">
                <span class="shelf-guide-name">{t("导入本机文件")}</span>
                <span class="shelf-guide-desc">{t("EPUB / MOBI / AZW3 / PDF / TXT")}</span>
              </span>
              <span class="shelf-guide-arrow reword-shelf-ico reword-shelf-ico--sm">{@html SEL_ICONS.chevronRight}</span>
            </button>
            <button class="shelf-guide-card" on:click={() => (showOpds = true)}>
              <span class="reword-shelf-ico reword-shelf-ico--xl">{@html SEL_ICONS.globe}</span>
              <span class="shelf-guide-body">
                <span class="shelf-guide-name">{t("在线书源")}</span>
                <span class="shelf-guide-desc">{t("从 OPDS 目录里挑一本直接取")}</span>
              </span>
              <span class="shelf-guide-arrow reword-shelf-ico reword-shelf-ico--sm">{@html SEL_ICONS.chevronRight}</span>
            </button>
            <button class="shelf-guide-card" on:click={() => (refDialogOpen = true)}>
              <span class="reword-shelf-ico reword-shelf-ico--xl">{@html SEL_ICONS.cloudFile}</span>
              <span class="shelf-guide-body">
                <span class="shelf-guide-name">{t("粘贴链接导入")}</span>
                <span class="shelf-guide-desc">{t("网盘直链 / 工作区内已有的文件")}</span>
              </span>
              <span class="shelf-guide-arrow reword-shelf-ico reword-shelf-ico--sm">{@html SEL_ICONS.chevronRight}</span>
            </button>
          </div>
        {/if}
      </div>
  </div>

  <!-- 2026-12-05 手机档「导入」悬浮胶囊（对标微信读书/Kindle 的常驻导入入口）：
       导入是书架最高频的动作之一，此前却藏在 ⋯ 菜单第 5 项 —— 用户找不到，
       顶栏又被实测放不下（390px 屏 scrollWidth 442）。胶囊浮在内容右下角、
       挂在 .bookshelf-view（position:relative）上，不随 .shelf-main 滚动。 -->
  {#if isPhoneBp}
    <button
      class="shelf-import-fab"
      disabled={importing}
      title={t("导入书架")}
      on:click={() => fileInput?.click()}
    >
      <span class="reword-shelf-ico reword-shelf-ico--btn reword-shelf-ico--t">{@html SEL_ICONS.add}</span>
      <span>{importing ? t("导入中…") : t("导入")}</span>
    </button>
  {/if}

  {#if fails.length}
    <div class="import-fail-mask">
      <div class="import-fail-panel">
        <div class="import-fail-title">{t("导入失败 {n} 本", { n: fails.length })}</div>
        <div class="import-fail-list">
          {#each fails as f}
            <div class="import-fail-item">
              <span class="import-fail-name" title={f.name}>{f.name}</span>
              <span class="import-fail-reason">{f.reason}</span>
            </div>
          {/each}
        </div>
        <div class="import-fail-actions">
          <button class="bookshelf-import-btn" on:click={retryFails}>{t("重试失败项")}</button>
          <button class="import-fail-close" on:click={() => (fails = [])}>{t("关闭")}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if importModeOpen}
    <div class="edit-mask" on:click|self={() => !linkBusy && closeImportMode()}>
      <div class="edit-panel import-mode-panel">
        <div class="edit-title">{t("导入 {n} 个文件", { n: pendingFiles.length })}</div>
        <div class="import-mode-list">
          <button class="import-mode-card" disabled={linkBusy} on:click={doCopyImport}>
            <span class="import-mode-name">{t("复制导入")}</span>
            <span class="import-mode-desc">{t("复制一份进书库，换设备也能读；会占双份磁盘与同步空间")}</span>
          </button>
          <button class="import-mode-card" disabled={linkBusy || isMobile()} on:click={doLinkImport}>
            <span class="import-mode-name">
              {t("链接导入")}
              {#if isMobile()}<span class="import-mode-tag">{t("仅桌面端")}</span>{/if}
            </span>
            <span class="import-mode-desc">
              {isMobile()
                ? t("手机端读不到本机文件路径，请用复制导入")
                : t("不复制文件，只记住原文件位置（引用）；文件移动或删除后需要重新指向")}
            </span>
          </button>
        </div>
        <div class="edit-actions">
          <button class="import-fail-close" disabled={linkBusy} on:click={closeImportMode}>{t("取消")}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if refDialogOpen}
    <div class="edit-mask" on:click|self={() => !refBusy && (refDialogOpen = false)}>
      <div class="edit-panel ref-panel">
        <div class="edit-title">{t("粘贴链接导入")}</div>
        <div class="ref-hint">
          {t("粘一个 http / https 直链，或工作区内的文件路径。只在知道确切地址时用；平时直接点「导入」选文件更省事。")}
        </div>
        <!-- svelte-ignore a11y-autofocus -->
        <input
          class="ref-input"
          bind:value={refInput}
          autofocus
          disabled={refBusy}
          placeholder={t("https://example.com/book.epub")}
          on:keydown={(e) => e.key === "Enter" && submitRefImport()}
        />
        {#if refError}<div class="ref-error">{refError}</div>{/if}
        <div class="edit-actions">
          <button class="import-fail-close" disabled={refBusy} on:click={() => (refDialogOpen = false)}>{t("取消")}</button>
          <button class="bookshelf-import-btn" disabled={refBusy} on:click={submitRefImport}>
            {refBusy ? t("读取中…") : t("导入")}
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if removeTarget}
    <div class="edit-mask" on:click|self={() => (removeTarget = null)}>
      <div class="edit-panel">
        <div class="edit-title">{t("从书架移除")}</div>
        <div class="remove-desc">{t("确定将《{title}》从书架移除？", { title: removeTarget.title })}</div>
        <label class="remove-check">
          <input type="checkbox" bind:checked={removeWithFile} />
          <span>{removeTarget.src
            ? t("同时删除封面（引用的源文件不会被删除）")
            : t("同时删除插件目录中的源文件（不可恢复）")}</span>
        </label>
        <div class="edit-actions">
          <button class="bookshelf-import-btn remove-danger" on:click={confirmRemove}>{t("移除")}</button>
          <button class="import-fail-close" on:click={() => (removeTarget = null)}>{t("取消")}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if batchRemoveOpen}
    <div class="edit-mask" on:click|self={() => (batchRemoveOpen = false)}>
      <div class="edit-panel">
        <div class="edit-title">{t("批量移除")}</div>
        <div class="remove-desc">{t("确定将选中的 {n} 本从书架移除？", { n: selectedIds.length })}</div>
        <label class="remove-check">
          <input type="checkbox" bind:checked={removeWithFile} />
          <span>{t("同时删除插件目录中的源文件（不可恢复）")}</span>
        </label>
        <div class="edit-actions">
          <button class="bookshelf-import-btn remove-danger" on:click={confirmBatchRemove}>{t("移除")}</button>
          <button class="import-fail-close" on:click={() => (batchRemoveOpen = false)}>{t("取消")}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if batchTagOpen}
    <div class="edit-mask" on:click|self={() => (batchTagOpen = false)}>
      <div class="edit-panel">
        <div class="edit-title">{t("为 {n} 本添加标签", { n: selectedIds.length })}</div>
        <label class="edit-field">
          <span>{t("标签名")}</span>
          <input bind:value={batchTagName} placeholder={t("如：精读 / 待复习")} />
        </label>
        {#if facets.tags.length}
          <div class="edit-field">
            <span>{t("已有标签（点击填入）")}</span>
            <div class="shelf-sb-tags">
              {#each facets.tags as t (t.tag)}
                <button class="shelf-tag-chip" on:click={() => (batchTagName = t.tag)}>{t.tag}</button>
              {/each}
            </div>
          </div>
        {/if}
        <div class="edit-actions">
          <button class="bookshelf-import-btn" on:click={commitBatchTag}>{t("添加")}</button>
          <button class="import-fail-close" on:click={() => (batchTagOpen = false)}>{t("取消")}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if groupDialogOpen}
    <div class="edit-mask" on:click|self={() => (groupDialogOpen = false)}>
      <div class="edit-panel">
        <div class="edit-title">{t("管理分组")}</div>
        <div class="group-new">
          <input bind:value={newGroupName} placeholder={t("新分组名称")} on:keydown={(e) => e.key === "Enter" && createGroup()} />
          <button class="bookshelf-import-btn" on:click={createGroup}>{t("新建")}</button>
        </div>
        <div class="group-list">
          {#each facets.groups as g (g.id)}
            <div class="group-item">
              {#if renamingGroupId === g.id}
                <input
                  class="group-rename"
                  bind:value={renamingGroupName}
                  on:keydown={(e) => e.key === "Enter" && commitRenameGroup()}
                />
                <button class="group-op" on:click={commitRenameGroup}>{t("确定")}</button>
                <button class="group-op" on:click={() => (renamingGroupId = "")}>{t("取消")}</button>
              {:else}
                <!-- [2026-08-29] P2:分组色点(点击展开 7 色 swatch) -->
                <button
                  type="button"
                  class="group-color-dot"
                  class:has={!!g.color}
                  style="--swatch-color: {g.color ? BOOK_COLORS.find((c) => c.token === g.color)?.hex : 'transparent'}"
                  title={t("分组颜色")}
                  on:click={() => toggleGroupColorPicker(g.id)}
                ></button>
                <span class="group-name"><span class="reword-shelf-ico reword-shelf-ico--sm reword-shelf-ico--t">{@html SEL_ICONS.group}</span>{g.name}</span>
                <span class="group-count">{t("{n} 本", { n: g.count })}</span>
                <button class="group-op" on:click={() => startRenameGroup(g)}>{t("重命名")}</button>
                <button class="group-op danger" on:click={() => deleteGroup(g)}>{t("删除")}</button>
                {#if groupColorPickerId === g.id}
                  <div class="group-color-pop">
                    {#each BOOK_COLORS as c}
                      <button
                        type="button"
                        class="shelf-swatch"
                        class:on={g.color === c.token}
                        style="--swatch-color: {c.hex}"
                        title={t(c.label)}
                        on:click={async () => {
                          await store.setGroupColor(g.id, c.token === g.color ? undefined : c.token);
                          groupColorPickerId = "";
                          await refresh();
                        }}
                      ></button>
                    {/each}
                    <button
                      type="button"
                      class="shelf-swatch-clear"
                      on:click={async () => {
                        await store.setGroupColor(g.id, undefined);
                        groupColorPickerId = "";
                        await refresh();
                      }}
                    ><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.cancel}</span></button>
                  </div>
                {/if}
              {/if}
            </div>
          {:else}
            <div class="shelf-sb-hint">{t("还没有分组")}</div>
          {/each}
        </div>
        <div class="edit-actions">
          <button class="import-fail-close" on:click={() => (groupDialogOpen = false)}>{t("关闭")}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if editTarget}
    <div class="edit-mask" on:click|self={() => (editTarget = null)}>
      <div class="edit-panel wide">
        <div class="edit-title">{t("编辑书籍信息")}</div>
        <div class="edit-scroll">
          <div class="edit-cover-row">
            <div class="edit-cover-preview">
              {#if coverUrls[editTarget.id]}
                <img class="book-cover-img" draggable="false" src={coverUrls[editTarget.id]} alt={editTarget.title} />
              {:else}
                <span class="book-cover-text">{editTitle.slice(0, 2)}</span>
              {/if}
            </div>
            <div class="edit-cover-ops">
              <button class="book-btn" disabled={coverBusy} on:click={() => coverInput?.click()}>
                {coverBusy ? t("上传中…") : t("替换封面")}
              </button>
              <div class="edit-hint">{t("支持 JPG / PNG / WebP，建议 3:4 竖版")}</div>
              <label class="edit-inline-check">
                <input type="checkbox" bind:checked={editFavorite} />
                <span><span class="reword-shelf-ico reword-shelf-ico--sm reword-shelf-ico--t">{@html SEL_ICONS.fav}</span>{t("收藏")}</span>
              </label>
            </div>
          </div>

          <label class="edit-field">
            <span>{t("书名")}</span>
            <input bind:value={editTitle} placeholder={t("书名")} />
          </label>
          <label class="edit-field">
            <span>{t("作者")}</span>
            <input bind:value={editAuthor} placeholder={t("作者")} />
          </label>
          <label class="edit-field">
            <span>{t("丛书 / 系列")}</span>
            <input bind:value={editSeries} placeholder={t("如：哈利·波特")} />
          </label>

          <div class="edit-field">
            <span>{t("阅读状态")}</span>
            <div class="edit-seg">
              {#each STATUS_ORDER as s}
                <button class="edit-seg-btn" class:on={editStatus === s} on:click={() => (editStatus = s)}>
                  {STATUS_LABEL[s]}
                </button>
              {/each}
            </div>
          </div>

          <div class="edit-field">
            <span>{t("评分")}</span>
            <div class="edit-stars">
              {#each [1, 2, 3, 4, 5] as n}
                <button
                  class="edit-star"
                  class:on={editRating >= n}
                  title={t("{n} 星", { n })}
                  on:click={() => (editRating = editRating === n ? 0 : n)}
                ><span class="reword-shelf-ico reword-shelf-ico--sm{editRating >= n ? ' reword-shelf-ico--fill' : ''}">{@html SEL_ICONS.fav}</span></button>
              {/each}
              {#if editRating}
                <button class="edit-star-clear" on:click={() => (editRating = 0)}>{t("清除")}</button>
              {/if}
            </div>
          </div>

          <div class="edit-field">
            <span>{t("分组")}</span>
            <select class="shelf-select" bind:value={editGroupId}>
              <option value="">{t("（未分组）")}</option>
              {#each facets.groups as g (g.id)}
                <option value={g.id}>{g.name}</option>
              {/each}
            </select>
          </div>

          <div class="edit-field">
            <span>{t("标签（回车或逗号添加）")}</span>
            <div class="edit-tag-box">
              {#each editTags as t}
                <span class="edit-tag-chip">
                  {t}
                  <button class="edit-tag-del" title={T("移除")} on:click={() => dropEditTag(t)}><span class="reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.cancel}</span></button>
                </span>
              {/each}
              <input
                class="edit-tag-input"
                bind:value={editTagInput}
                placeholder={editTags.length ? "" : t("输入标签…")}
                on:keydown={onEditTagKey}
                on:blur={addEditTag}
              />
            </div>
            {#if facets.tags.length}
              <div class="shelf-sb-tags">
                {#each facets.tags as t (t.tag)}
                  <button
                    class="shelf-tag-chip"
                    on:click={() => {
                      if (!editTags.includes(t.tag)) editTags = [...editTags, t.tag];
                    }}>{t.tag}</button
                  >
                {/each}
              </div>
            {/if}
          </div>

          <!-- [2026-08-29] P2:macOS 风格 7 色 swatch -->
          <div class="edit-field">
            <span>{t("颜色")}</span>
            <div class="shelf-swatch-row">
              {#each BOOK_COLORS as c}
                <button
                  type="button"
                  class="shelf-swatch"
                  class:on={editColor === c.token}
                  style="--swatch-color: {c.hex}"
                  title={t(c.label)}
                  aria-label={t(c.label)}
                  on:click={() => (editColor = editColor === c.token ? undefined : c.token)}
                ></button>
              {/each}
            </div>
            {#if editColor}
              <button
                type="button"
                class="shelf-swatch-clear"
                on:click={() => (editColor = undefined)}
              ><span class="reword-shelf-ico reword-shelf-ico--xs reword-shelf-ico--t">{@html SEL_ICONS.cancel}</span>{t("移除颜色")}</button>
            {/if}
          </div>
        </div>

        <div class="edit-actions">
          <button class="bookshelf-import-btn" on:click={saveEdit}>{t("保存")}</button>
          <button class="import-fail-close" on:click={() => (editTarget = null)}>{t("取消")}</button>
        </div>
      </div>
    </div>
  {/if}

  <!-- A · 阅读统计可视化：模态面板（自身已含 edit-mask 遮罩） -->
  {#if showStats}
    <ReadingStatsPanel {store} on:close={() => (showStats = false)} />
  {/if}

  <!-- B · 在线书源（OPDS）：模态面板（自身已含 edit-mask 遮罩） -->
  {#if showOpds}
    <OpdsSearchPanel {store} onOpenBook={onOpen} on:close={() => (showOpds = false)} />
  {/if}

  <!-- 同步中心（2026-12-05）：逐本书的云端状态 + 手动上传，配置与远端目录退到二级 -->
  {#if showCloud}
    <CloudShelfPanel {store} on:close={() => (showCloud = false)} />
  {/if}

  <!-- C · 阅读知识图谱 / 画布联动：模态面板（自身已含 edit-mask 遮罩） -->
  {#if showGraph}
    <GraphPanel {store} {onOpen} on:close={() => (showGraph = false)} />
  {/if}

  <!-- 封面替换用的隐藏 input：必须位于主导入 input 之后（源码顺序） -->
  <input
    bind:this={coverInput}
    type="file"
    accept="image/*"
    style="display:none"
    on:change={onCoverChosen}
  />

  <!-- [2026-08-29] P2:右键菜单(单例,按需打开) -->
  {#if ctxMenu}
    <BookshelfContextMenu
      items={ctxMenu.items}
      x={ctxMenu.x}
      y={ctxMenu.y}
      on:close={closeCtxMenu}
    />
  {/if}

  <!-- 2026-10-10：快捷键提示面板（与 ReaderView 共用同一个 ReaderHint.svelte 组件） -->
  <ReaderHint visible={showHint} groups={hintGroups} onClose={() => (showHint = false)} />
</div>

<style>
  .bookshelf-view {
    position: relative;
    /* 自建层叠上下文：内部 z-index（抽屉 30 / 引导气泡 20 / 固定菜单 10000）只在本视图内排序，
     * 不压过思源宿主动态递增的 #commonMenu（与 NotesBrowserView.isolation 同一处理）。 */
    isolation: isolate;
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }
  /* 2026-11-19 P2-14：手机端书架的四边安全区。
     移动端书架跑在 `#re-mobile-overlay`（position:fixed; inset:0）里，
     等于直接铺满物理屏幕 ⇒ iOS 的刘海/Home Indicator、横屏的圆角
     会压住顶栏按钮与最底一行书卡。桌面端不加（思源 tab 自带 padding）。
     `box-sizing:border-box` 必须一起写：根节点是 `height:100%`，
     默认 content-box 会把 padding 撑出容器（底部出现一条空白滚动区）。 */
  .bookshelf-view.re-phone,
  .bookshelf-view.re-large-phone {
    box-sizing: border-box;
    padding-top: env(safe-area-inset-top, 0px);
    padding-bottom: env(safe-area-inset-bottom, 0px);
    padding-left: env(safe-area-inset-left, 0px);
    padding-right: env(safe-area-inset-right, 0px);
  }
  /* ================================================================
   * 2026-11-19 动效基建
   * ================================================================
   * ① .no-anim —— 首帧闸门。
   *    组件初始化有一批「读偏好 → 改状态」的动作落在首帧之后，
   *    没有闸门它们会当着用户的面播一遍动画（界面像自己动了一下）。
   *    挂 .no-anim 把所有过渡/动画按到 0，再在首帧画完后撤掉。
   * ② prefers-reduced-motion —— 系统开了「减弱动态效果」就一步到位，
   *    但**保留状态变化**（侧栏该开还是开），只把过程去掉。 */
  .bookshelf-view.no-anim,
  .bookshelf-view.no-anim *,
  .bookshelf-view.no-anim *::before,
  .bookshelf-view.no-anim *::after {
    transition: none !important;
    animation: none !important;
  }
  @media (prefers-reduced-motion: reduce) {
    .bookshelf-view *,
    .bookshelf-view *::before,
    .bookshelf-view *::after {
      /* delay 也要归零 —— 否则「visibility 延迟 220ms 才隐藏」这种
         靠 delay 编排的过渡会留下一个空白窗口（遮罩先淡完、220ms 后才出现）。 */
      transition-duration: 1ms !important;
      transition-delay: 0ms !important;
      animation-duration: 1ms !important;
      animation-delay: 0ms !important;
      animation-iteration-count: 1 !important;
      scroll-behavior: auto !important;
    }
  }
  .bookshelf-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.1));
    flex-shrink: 0;
  }
  /* 2026-11-23：360dp 顶栏实测 scrollWidth 392 / 宽 360 —— 溢 32px，
     最右侧的 ⋯ 被裁出屏幕（手机上这一段还没有 overflow-x，直接看不见），
     也就是「进得去、退不出、也点不到更多」。
     触屏档的 40px 是可达性下限，不能再缩，只能从间距里扣：
     gap 10 → 4 省 42px，padding 10 → 8 再省 4px ⇒ 346/360，余 14。
     320dp 再让出「29 本」这颗计数（31 + gap ≈ 35）⇒ 311/320，余 9。
     计数只是信息，不是操作 —— 窄屏优先保按钮。 */
  .bookshelf-view.re-narrow .bookshelf-header {
    gap: 4px;
    padding: 8px;
  }
  .bookshelf-view.re-tiny .bookshelf-count {
    display: none;
  }
  .bookshelf-title {
    font-size: 14px;
    font-weight: 500;
    color: var(--b3-theme-on-background, #333);
  }
  .bookshelf-count {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
  }
  .bookshelf-spacer {
    flex: 1;
  }
  .bookshelf-import-btn {
    /* 2026-10-11 P1：按钮里多了内联 SVG，不再是纯文字 —— 必须自己声明居中，
       否则 svg 按基线排，比「导入」两个字矮 2~3px 且贴在一起 */
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
    border: none;
    border-radius: 6px;
    padding: 5px 12px;
    font-size: 13px;
    cursor: pointer;
    flex-shrink: 0;
    transition:
      filter var(--reword-dur-fast) var(--reword-ease),
      opacity var(--reword-dur-fast) var(--reword-ease);
  }
  .bookshelf-import-btn:hover:not(:disabled) {
    filter: brightness(0.94);
  }
  .bookshelf-import-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .bookshelf-error {
    padding: 6px 12px;
    font-size: 12px;
    color: var(--b3-theme-error, #e24b4a);
    white-space: pre-wrap;
    background: var(--b3-theme-error-light, rgba(226, 75, 74, 0.08));
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.1));
  }
  /* 拖拽高亮遮罩 */
  .bookshelf-view.dragging .bookshelf-dropzone {
    position: absolute;
    inset: 6px;
    z-index: 30;
    border: 2px dashed var(--b3-theme-primary, #378add);
    border-radius: 12px;
    background: rgba(55, 138, 221, 0.08);
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }
  .bookshelf-dropzone-inner {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    font-size: 15px;
    font-weight: 500;
    color: var(--b3-theme-primary, #378add);
  }
  /* 尺寸由全局 .reword-shelf-ico--xl（32px）负责，这里只管存在感 */
  .bookshelf-dropzone-icon {
    opacity: 0.55;
  }
  .bookshelf-dropzone-hint {
    font-size: 12px;
    font-weight: 400;
    color: var(--b3-theme-on-surface-light, #888);
  }
  /* 批量进度条 */
  .import-progress {
    /* 2026-11-19 动画：进度条区域淡入 —— 导入是个长过程，
       让它「进来」一下，用户知道进度开始了。
       ⚠️ 这里用纯淡入而不是 .shelf-fade-in：那块里带 scale(0.9)，
       进度条连同文字一起缩放会像镜头在变焦，不像进度条在长。 */
    animation: shelf-fade-only var(--reword-dur-base) var(--reword-ease);
    padding: 8px 12px;
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.08));
    flex-shrink: 0;
  }
  .import-progress-text {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--b3-theme-on-background, #333);
    margin-bottom: 6px;
  }
  .import-progress-name {
    color: var(--b3-theme-on-surface-light, #888);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .import-progress-track {
    height: 5px;
    border-radius: 3px;
    background: var(--b3-theme-background-light, rgba(0, 0, 0, 0.08));
    overflow: hidden;
  }
  .import-progress-bar {
    height: 100%;
    border-radius: 3px;
    background: var(--b3-theme-primary, #378add);
    transition: width 0.2s;
  }
  /* toast */
  /* 2026-11-19 P1-18：toast 补 safe-area 与换行。
     原来 `bottom:14px` 在 iPhone 上被 Home Indicator 压住一截；
     `white-space:nowrap` + 无 max-width ⇒「已导入 3 本，2 本失败」这类文案
     在 360px 屏上直接横向溢出（还被 `overflow:hidden` 的根裁掉右半边）。 */
  .import-toast {
    position: absolute;
    left: 50%;
    bottom: calc(14px + env(safe-area-inset-bottom, 0px));
    transform: translateX(-50%);
    max-width: calc(100vw - 32px);
    box-sizing: border-box;
    text-align: center;
    /* 原 `rgba(30,30,30,.92)` + `#fff` 是**写死的深色**：浅色主题下它是一块突兀的
       黑胶囊，深色主题下又和界面底色糊在一起。改成主题面漆 + 描边，随主题走。 */
    background: var(--b3-theme-surface, #333);
    color: var(--b3-theme-on-background, #333);
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    font-size: 12px;
    padding: 6px 14px;
    border-radius: 8px;
    z-index: 40;
    /* 2026-11-19 P1-18：长文案要能换行（配合上面的 max-width），
       否则「已导入 3 本，2 本失败」在 360px 屏上横向溢出被根节点裁掉。 */
    white-space: normal;
    box-shadow: var(--reword-elev-2, 0 2px 10px rgba(0, 0, 0, 0.18));
    /* 2026-11-19 动画：toast 从下方滑入。
       ⚠️ 关键帧里的 translate 必须带 -50% —— 基础规则用 translateX(-50%) 做居中，
       只写 translateY 会把胶囊的居中偏移弄丢（弹到左边去）。 */
    animation: shelf-toast-in var(--reword-dur-slow) var(--reword-ease);
  }
  @keyframes shelf-toast-in {
    from { opacity: 0; transform: translate(-50%, 12px) scale(0.96); }
    to { opacity: 1; transform: translate(-50%, 0) scale(1); }
  }
  /* ---- [2026-10-11 B2] 生效筛选 chip 行 ---- */
  /* 替代工具栏原来那颗「清除筛选」：这里能看见**清了什么**，✕ 逐项清、右侧一键全清。
     静态胶囊走中性灰底（同 .row-group-chip 的既定决策）—— 语义色由侧栏承载，
     胶囊再染主色会和「选中态」抢语言。
     ⚠️ 这段必须排在下面的 @container 之前：容器查询与基础规则同权重，同权重按顺序后者胜，
     写在后面会让窄容器里的 padding 覆盖失效（.shelf-continue 踩过同一个坑）。 */
  .shelf-chips {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    padding: 10px 18px 0;
    /* 2026-11-19 动画：筛选摘要行淡入下沉 */
    animation: shelf-fade-down var(--reword-dur-slow) var(--reword-ease);
  }
  @keyframes shelf-fade-down {
    from { opacity: 0; transform: translateY(-8px); }
    to { opacity: 1; transform: none; }
  }
  .shelf-chip {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 220px;
    padding: 2px 4px 2px 7px;
    font-size: 11px;
    color: var(--b3-theme-on-surface, #333);
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    border-radius: 999px;
    /* 2026-11-19 动画：逐颗胶囊淡入（配合 --i 的序号延迟） */
    animation: shelf-fade-in var(--reword-dur-base) var(--reword-ease) backwards;
    animation-delay: calc(var(--i, 0) * 36ms);
  }
  @keyframes shelf-fade-in {
    from { opacity: 0; transform: scale(0.9); }
    to { opacity: 1; transform: none; }
  }
  /* 纯淡入：给「整块缩放会失真」的场景用（进度条、宽面板） */
  @keyframes shelf-fade-only {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .shelf-chip-label {
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .shelf-chip-x {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    background: none;
    padding: 0 2px;
    cursor: pointer;
    color: inherit;
    opacity: 0.6;
  }
  .shelf-chip-x:hover {
    opacity: 1;
  }
  .shelf-chips-clear {
    margin-left: auto;
    border: none;
    background: none;
    padding: 2px 4px;
    font-size: 11px;
    cursor: pointer;
    color: var(--b3-theme-primary, #378add);
  }
  .shelf-chips-clear:hover {
    text-decoration: underline;
  }

  .bookshelf-grid {
    /* 2026-11-19 动画：网格 ↔ 列表切换时整块内容淡入。
       换视图是一次「换皮」，不做过渡就像闪屏；
       纯 CSS animation 在元素**重新创建**时自动重播，
       所以 Svelte 换分支就能拿到入场动画，不必写 JS。 */
    animation: shelf-view-in var(--reword-dur-slow) var(--reword-ease);
    display: grid;
    /* 2026-10-13 改版：对齐参考书架的密集网格（宽窗 ~8 列观感）。
       158 → 200：文字区收成两行后信息变少，158 档卡片显碎；间距同步拉大。
       窄容器仍有 88/112 两档覆盖（见下面 @container）。 */
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 36px 30px;
    padding: 16px 18px 28px;
    align-content: start;
  }
  /* 容器查询：右侧主区域变窄时自动缩小封面，避免 1–2 列被拉得很大 */
  /* 2026-11-19 P2-16：88px 档的断点从 360 收到 320。
     360px 手机（iPhone 12/13/14 竖屏主区就是 360）原本落进 88px 档，
     每卡约 104px，书名只放得下 3–4 个字；它其实够用 (321–520) 档的 112px。
     320 以下才是真的放不下（折叠机半屏 / SE 分屏）。 */
  /* ⚠️ 2026-11-23：112 档的下界原本写 361，与上面的 320 **中间空出 321–360**。
     容器查询不连续 = 这一段直接回落到基础规则的 200px 档：
     360dp 安卓（主流机型）auto-fill 只算得出 1 列，一屏一本书、封面 324×482。
     现在 321 接上 320，两档无缝。改这里必须同步 test/smoke-shelf-tokens 的断言。 */
  @container shelf-main (max-width: 320px) {
    .bookshelf-grid {
      grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
      gap: 12px;
      padding: 12px;
    }
    .shelf-chips {
      padding: 8px 12px 0;
    }
    .book-cover {
      border-radius: 8px;
    }
  }
  @container shelf-main (min-width: 321px) and (max-width: 520px) {
    .bookshelf-grid {
      grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
      /* 14 → 12（2026-11-23）：390dp 时可用宽 362，而 3 列需要 112×3+28 = 364，
         差 2px 掉成 2 列 174px 的大封面 —— 与 320/420/458 的 3 列不一致，
         越宽的屏封面反而越大。padding 收到 12 后 390 得 366 ⇒ 稳进 3 列 112.7px；
         360 仍是 2 列（336 < 364），不受影响。 */
      gap: 14px;
      padding: 12px;
    }
    .shelf-chips {
      padding: 8px 12px 0;
    }
  }
  .book-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    /* 2026-12-05 悬停闪烁修复：卡片**盒子本身不再位移**。
       位移下放到封面块与文字块（见下面 @media (hover: hover)），
       因为悬停判定算的是卡片盒子 —— 盒子一动，压在边缘的指针就会
       掉出命中区，hover 反复失效/恢复，看到的就是高频闪烁。 */
    /* 2026-11-19 动画：书卡入场级联。
       书架打开是一屏封面同时「啪」地出现 —— 级联入场把这一下摊开，
       视线有落点、界面像有呼吸。延迟按序号递增并**封顶在 18**：
       不封顶的话 200 本书会排出十几秒的长队。
       fill-mode: backwards —— 延迟期间保持 from 状态（不可见），
       否则 stagger 期间会先闪出一屏再退回起点。 */
    animation: shelf-card-in var(--reword-dur-slow) var(--reword-ease) backwards;
    animation-delay: calc(var(--i, 0) * 18ms);
  }
  @keyframes shelf-card-in {
    from { opacity: 0; transform: translateY(12px) scale(0.98); }
    to { opacity: 1; transform: none; }
  }
  /* 2026-11-15 触屏流畅度：卡片上浮必须只在「真有指针悬停」的设备生效。
     触屏 WebView 会在 touchstart 那一刻命中 :hover，并一直保持到下次点击别处 ——
     手指沿列表滑动时，每经过一张卡它就上浮 3px + 换阴影（触发布局与重绘），
     体感就是「滑得一抖一抖 / 不跟手」。桌面完全不受影响。 */
  /* 抬起动画挂在封面块与文字块上，不挂在卡片盒子：
     盒子一动就会把悬停判定自己踢出去（指针压在边缘时）。 */
  .book-cover-wrap,
  .book-info {
    transition: transform 0.15s ease;
  }
  @media (hover: hover) {
    /* 2026-10-11 B3：-2px → -3px。2px 在密集网格里会被相邻卡片的阴影吃掉，
       看起来像「抖了一下」；3px + L3 阴影才读得出是被抬起来了。
       2026-12-05：改由两个子块各抬 3px —— 视觉结果不变，但卡片盒子（hover
       判定的依据）保持不动，指针压在封面上下边缘时不再进入
       「抬起→指针掉出→弹回→再抬起」的自激循环（真机高频闪烁的成因）。 */
    .book-card:hover .book-cover-wrap,
    .book-card:hover .book-info {
      transform: translateY(-3px);
    }
  }
  .book-cover {
    position: relative;
    /* 2026-12-02：3/4 → 2/3。书封的标准比例是 2:3，容器给 3:4 时
       object-fit: cover 会横向裁掉约 11%，大字封面（Show Your Work、
       如何阅读一本书）的书名/副标题直接被切掉 —— 手机上两列大封面尤其刺眼。
       2/3 下常规书封几乎零裁切，卡片只是略高一点。 */
    aspect-ratio: 2 / 3;
    border-radius: 10px;
    border: none;
    cursor: pointer;
    background: var(--reword-cover-grad, linear-gradient(160deg, #185fa5, #0c447c));
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    /* L2 悬浮物（见 bookshelf-tokens.less）。原来 `0 2px 8px rgba(0,0,0,.12)`
       是这屏唯一的阴影层，四周界面都没有对应层 —— 一张纸浮在桌上看不出来，
       这就是「扁平、没层次」的实测主因之一。 */
    box-shadow: var(--reword-elev-2, 0 2px 8px rgba(0, 0, 0, 0.12));
    transition: box-shadow 0.2s ease;
  }
  @media (hover: hover) {
    .book-card:hover .book-cover {
      /* L3，和 translateY(-2px) 一起抬 */
      box-shadow: var(--reword-elev-3, 0 8px 20px rgba(0, 0, 0, 0.18));
    }
  }
  .book-cover-text {
    font-size: 22px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.92);
  }
  .book-cover-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .book-info {
    min-width: 0;
  }
  .book-name {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.35;
    color: var(--b3-theme-on-background, #333);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* 2026-10-13 改版：文字区第二行 —— 状态/进度。固定一行高（18px）：
     「未读 / xx% / 读完钉」三种形态互换时卡片高度零位移。 */
  .book-sub {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 4px;
    min-height: 18px;
  }
  .book-progress {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
  }
  /* 读完 = 绿钉（对齐参考书架的「已读」形态；底色是同一支绿的淡色） */
  .book-done {
    font-size: 11px;
    line-height: 1.5;
    padding: 0 6px;
    border-radius: 4px;
    background: rgba(58, 166, 117, 0.14);
    color: #3aa675;
  }
  /* 2026-08-29 网格视图：操作按钮收纳到封面悬停层 */
  .book-cover-overlay {
    position: absolute;
    inset: 0;
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 10px;
    background: var(--reword-cover-scrim, linear-gradient(to top, rgba(0, 0, 0, 0.55) 0%, rgba(0, 0, 0, 0.22) 45%, transparent 80%));
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.18s ease;
  }
  .book-card:hover .book-cover-overlay,
  .book-cover-overlay:focus-within {
    opacity: 1;
    pointer-events: auto;
  }
  .book-overlay-primary {
    width: 100%;
    border: none;
    border-radius: 8px;
    padding: 7px 0;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    background: var(--b3-theme-surface, #fff);
    color: var(--b3-theme-on-surface, #222);
    box-shadow: var(--reword-elev-2, 0 2px 6px rgba(0, 0, 0, 0.18));
    transition: transform 0.1s ease, background 0.15s ease;
  }
  .book-overlay-primary:hover {
    background: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
  }
  .book-overlay-primary:active {
    transform: scale(0.98);
  }
  .book-overlay-tools {
    display: flex;
    gap: 8px;
    justify-content: center;
  }
  .book-icon-btn {
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    background: var(--b3-theme-surface, rgba(255, 255, 255, 0.92));
    color: var(--b3-theme-on-surface, #333);
    box-shadow: var(--reword-elev-2, 0 1px 4px rgba(0, 0, 0, 0.18));
    transition: background 0.15s ease, transform 0.1s ease;
  }
  .book-icon-btn:hover {
    background: var(--b3-theme-surface, #fff);
    transform: translateY(-1px);
  }
  .book-icon-btn.danger:hover {
    background: var(--b3-theme-error, #e24b4a);
    color: #fff;
  }
  .book-btn {
    flex: 1;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: none;
    border-radius: 6px;
    padding: 4px 0;
    font-size: 12px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
  }
  .book-btn:hover {
    filter: brightness(0.94);
  }
  .bookshelf-empty {
    grid-column: 1 / -1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 48px 0;
  }
  /* 2026-10-11 B3：空态图形（32px 由 --xl 档负责），与拖拽遮罩同一枚 icon
     同一套「主色 + 0.55 透明」语言 —— 两处出现同一个空书架，样式要说得通。 */
  /* 2026-11-19 动画：空态淡入 —— 空书架是用户第一次看到的东西，
     它「立」在那儿比它「闪」一下更像一个状态。 */
  .bookshelf-empty {
    animation: shelf-fade-in var(--reword-dur-slow) var(--reword-ease);
  }
  .bookshelf-empty-icon {
    opacity: 0.55;
    color: var(--b3-theme-primary, #378add);
    margin-bottom: 2px;
  }
  .bookshelf-empty-title {
    font-size: 14px;
    font-weight: 500;
    color: var(--b3-theme-on-background, #333);
  }
  .bookshelf-empty-hint {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
    text-align: center;
  }
  /* 失败汇总 */
  .import-fail-mask,
  :global(.edit-mask) {
    position: fixed;
    inset: 0;
    /* 2026-11-19 移动端 P0：50 → 150。
       `:global(.edit-mask)` 是六个面板共用的外壳，其中**四个**（阅读统计 / OPDS /
       云端书库 / 图谱）走 `use:portal` 挂到 document.body；而移动端书架跑在
       `#re-mobile-overlay` 里（z-index:100、背景不透明）⇒ 50 < 100 时面板整块被盖住，
       点按钮「什么都不出现」。
       ⚠️ 必须**无条件**提升（不能包 @media）：平板 768px 上手机断点不匹配，包了就白改；
       也不能加 `.bookshelf-view` 前缀 —— portal 出来的元素不在书架子树里。
       150 仍低于思源原生 #sidebar(200)，桌面端相对关系不变。 */
    z-index: 150;
    background: rgba(0, 0, 0, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
    /* 2026-11-19 动画：遮罩淡入。
       ⚠️ 这条 :global(.edit-mask) 是**六个面板共用的外壳**
       （阅读统计 / OPDS / 云端书库 / 图谱 / 删书确认 / 批量删书），
       改一处六处一起生效 —— 也意味着别在这里写只对某一个面板成立的东西。 */
    animation: shelf-mask-in var(--reword-dur-base) var(--reword-ease);
  }
  .import-fail-panel,
  :global(.edit-panel) {
    width: min(320px, 88%);
    max-height: 80%;
    background: var(--b3-theme-background, #fff);
    border-radius: 12px;
    padding: 16px;
    box-shadow: var(--reword-elev-3, 0 8px 32px rgba(0, 0, 0, 0.22));
    display: flex;
    flex-direction: column;
    gap: 12px;
    /* 2026-11-19 动画：面板从 96% 缩放 + 淡入。
       遮罩先淡入、面板后到，视线自然被引到内容上。 */
    animation: shelf-panel-in var(--reword-dur-slow) var(--reword-ease);
  }
  @keyframes shelf-mask-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes shelf-panel-in {
    from { opacity: 0; transform: scale(0.96) translateY(8px); }
    to { opacity: 1; transform: none; }
  }
  .import-fail-title,
  :global(.edit-title) {
    font-size: 14px;
    font-weight: 500;
    color: var(--b3-theme-on-background, #333);
  }
  .import-fail-list {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 240px;
  }
  .import-fail-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
    background: var(--b3-theme-background-light, rgba(0, 0, 0, 0.04));
    border-radius: 6px;
    padding: 6px 8px;
  }
  .import-fail-name {
    font-size: 12px;
    color: var(--b3-theme-on-background, #333);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .import-fail-reason {
    font-size: 11px;
    color: var(--b3-theme-error, #e24b4a);
  }
  .import-fail-actions,
  .edit-actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
  }
  .import-fail-close {
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: none;
    border-radius: 6px;
    padding: 5px 12px;
    font-size: 13px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
  }
  .remove-desc {
    font-size: 13px;
    color: var(--b3-theme-on-background, #333);
  }
  /* 2026-11-25 C 期：引用导入弹窗（书留在原处，只记指针） */
  .ref-hint {
    font-size: 12px;
    line-height: 1.55;
    color: var(--b3-theme-on-surface-light, #888);
    margin: 2px 0 10px;
  }
  .ref-input {
    width: 100%;
    box-sizing: border-box;
    padding: 7px 10px;
    border-radius: 6px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: var(--b3-theme-surface, #fff);
    color: var(--b3-theme-on-surface, #333);
    font-size: 13px;
  }
  .ref-input:focus {
    outline: none;
    border-color: var(--b3-theme-primary, #4285f4);
  }
  .ref-error {
    margin-top: 8px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--b3-theme-error, #e24b4a);
    word-break: break-all;
  }
  /* 2026-12-01：导入方式选择（复制导入 / 链接导入） */
  .import-mode-panel {
    width: min(400px, 92%);
  }
  .import-mode-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .import-mode-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    width: 100%;
    padding: 10px 12px;
    text-align: left;
    border-radius: 8px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.12));
    background: var(--b3-theme-surface, #fff);
    cursor: pointer;
    transition: border-color var(--reword-dur-fast, 120ms) var(--reword-ease, ease),
      background-color var(--reword-dur-fast, 120ms) var(--reword-ease, ease);
  }
  .import-mode-card:hover:not(:disabled) {
    border-color: var(--b3-theme-primary, #4285f4);
    background: var(--b3-theme-primary-lightest, rgba(66, 133, 244, 0.06));
  }
  .import-mode-card:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .import-mode-name {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    font-weight: 500;
    color: var(--b3-theme-on-surface, #333);
  }
  .import-mode-desc {
    font-size: 12px;
    line-height: 1.5;
    color: var(--b3-theme-on-surface-light, #888);
  }
  .import-mode-tag {
    padding: 0 5px;
    font-size: 11px;
    font-weight: 400;
    border-radius: 4px;
    color: var(--b3-theme-on-surface-light, #888);
    background: var(--b3-theme-background-light, rgba(0, 0, 0, 0.05));
  }
  .remove-check {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
    cursor: pointer;
    user-select: none;
  }
  .remove-check input {
    accent-color: var(--b3-theme-error, #e24b4a);
  }
  .remove-danger {
    background: var(--b3-theme-error, #e24b4a);
  }
  .edit-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
  }
  .edit-field input {
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    border-radius: 6px;
    padding: 6px 8px;
    font-size: 13px;
    background: var(--b3-theme-background, #fff);
    color: var(--b3-theme-on-background, #333);
    outline: none;
  }
  .edit-field input:focus {
    border-color: var(--b3-theme-primary, #378add);
  }

  /* ================================================================
   * 2026-08-29 书架 P2：macOS 风格 7 色 swatch / 色点 / 组 chip
   * ================================================================ */

  /* ---- 编辑弹窗 / 分组管理弹窗 swatch 容器 ---- */
  .shelf-swatch-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .shelf-swatch {
    width: 28px;
    height: 28px;
    border-radius: 4px;
    border: 2px solid transparent;
    background: var(--swatch-color, #888);
    cursor: pointer;
    padding: 0;
    transition: transform 0.1s ease, box-shadow 0.1s ease;
  }
  .shelf-swatch:hover {
    transform: scale(1.08);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
  }
  .shelf-swatch.on {
    border-color: var(--b3-theme-primary, #378add);
    box-shadow: 0 0 0 1px #fff inset, 0 2px 6px rgba(0, 0, 0, 0.2);
  }
  .shelf-swatch-clear {
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
    background: none;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    border-radius: 4px;
    padding: 3px 8px;
    cursor: pointer;
  }
  .shelf-swatch-clear:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }

  /* ---- 文件丢失标记（更新/覆盖安装后旧书可能落空） ---- */
  .book-missing-badge {
    position: absolute;
    bottom: 8px;
    left: 50%;
    transform: translateX(-50%);
    max-width: calc(100% - 16px);
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 10px;
    line-height: 16px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: #fff;
    background: var(--b3-theme-error, #d23f31);
    z-index: 3;
    pointer-events: none;
  }
  .book-card.missing .book-cover-img {
    opacity: 0.45;
    filter: grayscale(0.6);
  }
  .row-missing-chip {
    flex: none;
    padding: 0 5px;
    border-radius: 4px;
    font-size: 11px;
    line-height: 16px;
    color: #fff;
    background: var(--b3-theme-error, #d23f31);
    cursor: default;
  }

  /* 2026-12-05 手机端：本机没文件是常态（书在 books/ 云端通道里，点开自动下载）。
     再挂红底「文件丢失」+ 封面灰化，会把「还没下载」误报成「出事了」。
     手机上改成中性的蓝底「未下载」，封面也保持原样。 */
  .book-missing-badge.cloud,
  .row-missing-chip.cloud {
    color: var(--b3-theme-primary, #3370ff);
    background: color-mix(in srgb, var(--b3-theme-primary, #3370ff) 14%, transparent);
  }

  /* ---- 网格卡片色点(左下) ---- */
  /* 2026-10-11 B1：右上整块让给收藏星，色点移到左下；下沿 8px 保持呼吸
     （封面进度条 2026-10-13 已下线，进度只留在文字行）。 */
  .book-color-dot {
    position: absolute;
    bottom: 8px;
    left: 8px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--swatch-color, #888);
    box-shadow: 0 0 0 1px var(--b3-border-color, rgba(0, 0, 0, 0.15)), 0 1px 2px rgba(0, 0, 0, 0.2);
    z-index: 2;
    pointer-events: auto;
    transition: opacity 0.15s ease;
  }
  /* hover 时封面要腾给悬停层（scrim + 续读按钮）：色点淡出，
     否则就是 §2.3 那类叠字事故。进度条 2026-10-13 已下线（进度只留在文字行）。 */
  .book-cover-wrap:hover .book-color-dot {
    opacity: 0;
  }
  /* 列表行色点(标题后) */
  .row-color-dot {
    display: inline-block;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--swatch-color, #888);
    box-shadow: 0 0 0 1px var(--b3-border-color, rgba(0, 0, 0, 0.12));
    flex-shrink: 0;
  }

  /* ---- 列表行组 chip ---- */
  /* 静态胶囊走中性灰底：分组/标签的语义色已经由色点承载，胶囊本身再叠主色
     会与「选中态」的主色淡底打架（见 docs/书架美化-设计方案.md §五 #1）。 */
  .row-group-chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light, #888);
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    padding: 1px 6px;
    border-radius: 3px;
    flex-shrink: 0;
  }
  .row-group-dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--swatch-color, #888);
  }

  /* ---- 侧边栏分组色点 + 编辑入口 ---- */
  .shelf-sb-item.shelf-sb-group {
    display: flex;
    align-items: center;
    gap: 0;
    width: 100%;
    cursor: pointer;
  }
  .shelf-sb-color {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--swatch-color, transparent);
    margin-left: 4px;
    margin-right: 2px;
    flex-shrink: 0;
    box-shadow: 0 0 0 1px var(--b3-border-color, rgba(0, 0, 0, 0.1));
  }
  .shelf-sb-color.has {
    box-shadow: none;
  }
  .shelf-sb-edit,
  .shelf-sb-colorbtn {
    font-size: 11px;
    line-height: 1;
    width: 18px;
    height: 18px;
    border: none;
    background: none;
    color: var(--b3-theme-on-surface-light, #888);
    cursor: pointer;
    padding: 0;
    border-radius: 3px;
    flex-shrink: 0;
    margin-left: 2px;
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .shelf-sb-item.shelf-sb-group:hover .shelf-sb-edit,
  .shelf-sb-item.shelf-sb-group:hover .shelf-sb-colorbtn {
    opacity: 1;
  }
  .shelf-sb-edit:hover,
  .shelf-sb-colorbtn:hover {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.18));
    color: var(--b3-theme-on-background, #333);
  }
  /* ---- 2026-11-19 移动端 P0：分组行「更多」按钮 + 触屏可见性 ----
     · 桌面：不显示（保持原有 hover 浮出两个小图标 + 右键的形态，一行不变）；
     · 手机/大屏手机：常显一个 ⋯（28px，与 .row-more-btn 同档），
       同时把两个 hover-only 小图标**隐藏**——它们 opacity:0 时
       pointer-events 仍是 auto，会变成看不见却能点中的暗雷（误触改名/改色）。
     · 平板（re-tablet）不在此列：宽一点，且仍可能有鼠标/触控笔，
       由 `@media (hover:none)` 那层兜底（见 .book-fav）。 */
  .shelf-sb-more {
    display: none;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    margin-left: auto;
    border: none;
    border-radius: 8px;
    background: none;
    color: var(--b3-theme-on-surface-light, #888);
    font-size: 16px;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
    padding: 0;
  }
  .shelf-sb-more:active {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.18));
  }
  .bookshelf-view.re-phone .shelf-sb-more,
  .bookshelf-view.re-large-phone .shelf-sb-more {
    display: inline-flex;
  }
  .bookshelf-view.re-phone .shelf-sb-item.shelf-sb-group .shelf-sb-edit,
  .bookshelf-view.re-phone .shelf-sb-item.shelf-sb-group .shelf-sb-colorbtn,
  .bookshelf-view.re-large-phone .shelf-sb-item.shelf-sb-group .shelf-sb-edit,
  .bookshelf-view.re-large-phone .shelf-sb-item.shelf-sb-group .shelf-sb-colorbtn {
    display: none;
  }
  .shelf-sb-item.shelf-sb-group:hover .shelf-sb-label {
    text-decoration: underline dashed;
    text-underline-offset: 2px;
    cursor: text;
  }
  .shelf-sb-item.shelf-sb-group .shelf-sb-rename {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    padding: 3px 6px;
    margin: -2px 0;
    pointer-events: auto;
  }
  .shelf-sb-item.shelf-sb-group .shelf-sb-rename + .group-op {
    margin-left: 4px;
    padding: 2px 4px;
    font-size: 11px;
    flex-shrink: 0;
  }

  /* ---- 侧边栏 swatch 区块(颜色筛选) ---- */
  .shelf-sb-swatches {
    /* 2026-11-19 动画：色板逐颗淡入（配合 --i 序号延迟） */
    animation: shelf-fade-in var(--reword-dur-base) var(--reword-ease);
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 4px 4px 0;
    flex-wrap: wrap;
  }
  .shelf-sb-swatch {
    position: relative;
    width: 22px;
    height: 22px;
    border-radius: 4px;
    border: 2px solid transparent;
    background: var(--swatch-color, #888);
    cursor: pointer;
    padding: 0;
    transition:
      transform var(--reword-dur-fast) var(--reword-ease),
      border-color var(--reword-dur-fast) var(--reword-ease),
      box-shadow var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-sb-swatch:hover {
    transform: scale(1.1);
  }
  .shelf-sb-swatch.on {
    border-color: var(--b3-theme-primary, #378add);
    box-shadow: 0 0 0 1px #fff inset;
  }
  .shelf-sb-swatch-num {
    position: absolute;
    bottom: -14px;
    left: 50%;
    transform: translateX(-50%);
    font-size: 9px;
    color: var(--b3-theme-on-surface-light, #888);
    line-height: 1;
    pointer-events: none;
  }

  /* ---- 分组管理弹窗色点 + popover ---- */
  .group-color-dot {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--swatch-color, transparent);
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.2));
    cursor: pointer;
    padding: 0;
    flex-shrink: 0;
  }
  .group-color-dot.has {
    border-color: transparent;
  }
  .group-color-pop {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 8px;
    background: var(--b3-theme-background, #fff);
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.12));
    border-radius: 6px;
    margin-top: 4px;
    width: 100%;
    flex-wrap: wrap;
  }

  /* ---- 列表行 J/K 焦点高亮 ---- */
  .shelf-row.focused {
    /* 只改颜色，宽度/偏移在基础规则里已常驻（见 .shelf-row 的说明） */
    outline-color: var(--b3-theme-primary, #378add);
  }

  /* ================================================================
   * 2026-08-29 书架 P0/P1：工具栏 / 侧栏 / 列表视图 / 批量 / 编辑扩展
   * 全部走 --b3-* 变量，自动跟随思源浅色/深色主题
   * ================================================================ */

  /* ---- 通用小按钮 ---- */
  .shelf-icon-btn {
    border: 1px solid transparent;
    background: none;
    border-radius: 6px;
    /* 2026-11-19 动画：状态过渡。
       项目里按钮的 hover / active 此前全是瞬切 —— 鼠标扫过一排图标时
       「啪、啪、啪」地闪，扫一遍像有人在你眼皮底下乱按。
       一条 transition 让扫过变成一次流动。 */
    transition:
      background var(--reword-dur-fast) var(--reword-ease),
      border-color var(--reword-dur-fast) var(--reword-ease),
      color var(--reword-dur-fast) var(--reword-ease);
    /* 26 → 28：里面那枚图标从 16px 提到 18px（--btn 档），
       26px 的盒子只剩 4px 内边距，图标会顶着边框反而显得小 */
    width: 28px;
    height: 28px;
    line-height: 1;
    font-size: 13px;
    cursor: pointer;
    /* 原来是 on-surface-light（≈#888）：1.35px 笔画的线条图标配次要文本色，
       真机上就是「若有若无」——这是那声「还是纤细」的另一半原因，
       前一半在尺寸档。图标按非文本对比度 3:1 走，on-surface 七套主题都远超。 */
    color: var(--b3-theme-on-surface, #333);
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .shelf-icon-btn:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    color: var(--b3-theme-on-background, #333);
  }
  .shelf-icon-btn.active {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.14));
    border-color: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-background, #333);
  }
  /* 2026-11-19 动画：顶栏「分组栏」开关 —— ☰ 在展开态转 90°，变成三条竖线。
     收起是「抽屉被抽走」，按钮跟着转一下，方向感就成立了。
     缓动带一点回弹（overshoot），动作有生气但不晃眼。 */
  .shelf-sb-toggle-btn .reword-shelf-ico {
    transition: transform 300ms cubic-bezier(0.34, 1.32, 0.64, 1);
  }
  .shelf-sb-toggle-btn.active .reword-shelf-ico {
    transform: rotate(90deg);
  }
  /* 按钮本体：按下时轻微内缩，给一点触感反馈 */
  .shelf-sb-toggle-btn:active .reword-shelf-ico {
    transform: scale(0.88);
  }
  .shelf-sb-toggle-btn.active:active .reword-shelf-ico {
    transform: rotate(90deg) scale(0.88);
  }

  /* ---- 顶栏「续读」：与「导入」同一套实心主色 ----
     2026-10-11 用户两连反馈定稿：先修好「顺序被简写重置」的边框 bug，真机上
     「描边 + 灰底 + 深色字」仍是三色混搭，明确要求「做成跟导入一样」。
     原方案「两块实心主色互相抵消」的顾虑在这里不成立 —— 两个 CTA 分居顶栏两端，
     中间隔着四枚图标按钮，不构成并排竞争。
     ⚠️ 这段必须排在 .shelf-icon-btn 之后：那条基础规则里的 `border` / `background`
     是简写，同权重下按文件顺序后者胜，写前面会被重置成 transparent / none
     （2026-10-11 真机：续读显示成一颗「没有边框的蓝图标文字」就是踩了这个）。
     ⚠️ height 与 line-height 必须一起覆盖：基础类是 `height:28px; line-height:1`，
     而导入没有定高，靠继承行高撑出高度（SiYuan 的 body line-height:1.5 ⇒ 13px × 1.5
     + 上下 padding = 约 29.5px）。漏掉 `line-height:inherit` 只改高度，看起来就是
     两颗按钮差半个边——`inherit` 让它们**同源同高**，主题换字号也一起变。
     ⚠️ hover 必须自己写：`.shelf-icon-btn:hover` 会把底换成 --b3-list-hover（灰），
     实心蓝 hover 变灰是明显的错帧。用 filter —— 与 .row-btn 同款，
     也避开审计 R2（--b3-theme-primary-light 不许当交互态底色）。
     ⚠️ margin-right 6px：与右侧那撮纯图标按钮多拉开一点（header 的 gap 是 10px，
     加上去 16px）。 */
  .shelf-continue {
    width: auto;
    height: auto;
    line-height: inherit;
    padding: 5px 12px;
    gap: 4px;
    margin-right: 6px;
    white-space: nowrap;
    border: none;
    background: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
  }
  .shelf-continue:hover {
    background: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
    filter: brightness(0.94);
  }

  /* ---- 工具栏 ---- */
  .shelf-toolbar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.08));
    flex-shrink: 0;
    flex-wrap: wrap;
  }
  .shelf-search {
    position: relative;
    display: flex;
    align-items: center;
    /* 原来是 flex:1 —— 在窄 dock 里搜索框会顶满整行，把排序、视图切换挤到第二行，
       工具栏就成了「一大条 + 一小撮」。给它一个有上限的弹性：够打字，不抢整行。 */
    flex: 1 1 220px;
    min-width: 140px;
    max-width: 300px;
  }
  .shelf-search-icon {
    position: absolute;
    left: 7px;
    /* 内联 SVG 不吃 font-size，绝对定位又没有行盒可对齐 —— 只能自己居中，
       否则图标会贴着搜索框上沿 */
    top: 50%;
    transform: translateY(-50%);
    opacity: 0.55;
    pointer-events: none;
  }
  .shelf-search-input {
    width: 100%;
    /* 「白底 + 边框」让搜索框看起来和它旁边的按钮同一权重，反而不像输入区；
       中性灰底无边框 = 形状自己说明自己是输入区，focus 才恢复底色和描边。
       （--b3-list-hover 是七套主题都有定义的 sanctioned 中性填充，ΔRGB 29.6） */
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 5px 24px 5px 24px;
    font-size: 12px;
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    color: var(--b3-theme-on-background, #333);
    outline: none;
    transition:
      background var(--reword-dur-fast) var(--reword-ease),
      border-color var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-search-input:focus {
    background: var(--b3-theme-background, #fff);
    border-color: var(--b3-theme-primary, #378add);
  }
  .shelf-search-clear {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    border: none;
    background: none;
    cursor: pointer;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light, #888);
    padding: 2px 4px;
    transition: color var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-search-clear:hover {
    color: var(--b3-theme-on-background, #333);
  }
  /* 2026-10-11 B1：与搜索框同一套「无边框 + 中性灰底」语言 ——
     工具栏上不该并存三种控件样式（搜索 / 排序 / 批量）。focus 恢复底色与描边。 */
  .shelf-select {
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 4px 6px;
    font-size: 12px;
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    color: var(--b3-theme-on-background, #333);
    cursor: pointer;
    max-width: 110px;
    outline: none;
    transition:
      background var(--reword-dur-fast) var(--reword-ease),
      border-color var(--reword-dur-fast) var(--reword-ease),
      opacity var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-select:focus {
    background: var(--b3-theme-background, #fff);
    border-color: var(--b3-theme-primary, #378add);
  }
  .shelf-select:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .shelf-view-toggle {
    display: flex;
    gap: 2px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.12));
    border-radius: 7px;
    padding: 1px;
    position: relative;
    /* 2026-11-19 动画：分段控件的「滑块」。
       原来选中态是直接换背景色 —— 点了哪颗，那颗就啪地变成实心主色。
       改成一块实心滑块在两格之间**滑过去**，这是 iOS 分段控件的经典做法，
       也是「值钱感」提升最明显的一处：用户能看见自己按了什么、往哪边切。
       ⚠️ --vt-cell 必须与 .shelf-icon-btn 的 width 同值（28px），
       滑块宽度和位移都按它算；改按钮尺寸时这里要跟着改。 */
    --vt-cell: 28px;
    --vt-gap: 2px;
    /* 2026-12-01：滑块与图标的层级必须在本控件内部结算。
       此前只在 `@media (pointer: coarse)` 里给 .shelf-icon-btn 加过
       position: relative —— 桌面端（指针是 fine）没有这条 ⇒ 绝对定位的
       ::before 滑块按「定位元素后绘制」盖在两颗图标之上，视觉上就是
       「实心蓝块里空空如也，看不出选了哪个视图」。 */
    isolation: isolate;
  }
  .shelf-view-toggle::before {
    content: "";
    position: absolute;
    top: 1px;
    left: 1px;
    width: var(--vt-cell);
    height: calc(100% - 2px);
    border-radius: 6px;
    background: var(--b3-theme-primary, #378add);
    transform: translateX(0);
    transition: transform var(--reword-dur-base) var(--reword-ease);
    pointer-events: none;
    /* 压到按钮下面一层：滑块只负责「底色」，图标永远在上 */
    z-index: 0;
  }
  /* 图标抬到滑块之上（否则滑块是定位元素，会盖住同为普通流内容的图标） */
  .shelf-view-toggle .shelf-icon-btn {
    position: relative;
    z-index: 1;
  }
  .shelf-view-toggle[data-view="list"]::before {
    transform: translateX(calc(var(--vt-cell) + var(--vt-gap)));
  }
  /* 2026-10-11 B1：视图切换的选中格 = 实心主色单元格。
     原来复用的 .shelf-icon-btn.active（淡主色底 + 主色描边）在 Asri/Neo 下
     和 hover 灰底区分度不够（B0 §8.4 遗留项）；这两颗是**分段的单选**，
     比「一排图标里高亮一颗」更需要一眼看出选中哪格。
     权重 (0,3,0) 高于 .shelf-icon-btn:hover (0,2,0)，hover 也要自己写。
     2026-11-19：底色改由 ::before 滑块承担，这里只留图标颜色。 */
  .shelf-view-toggle .shelf-icon-btn.active {
    background: transparent;
    border-color: transparent;
    color: var(--b3-theme-on-primary, #fff);
  }
  .shelf-view-toggle .shelf-icon-btn.active:hover {
    background: transparent;
    color: var(--b3-theme-on-primary, #fff);
  }

  /* ---- 批量操作条 ---- */
  /* 只有「选中态」这一层用主色淡底（lightest，ΔRGB 26~38），
     原来的 primary-light 在 Neo/Asri 下是实心蓝带，按钮全糊进去。 */
  .shelf-batch-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.1));
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.08));
    flex-shrink: 0;
    flex-wrap: wrap;
    /* 2026-11-19 动画：批量条从上方落下 —— 它是「挤」进工具栏和书之间的，
       落一下比啪地出现更说明「多选模式开了」。 */
    animation: shelf-batch-in var(--reword-dur-slow) var(--reword-ease);
  }
  @keyframes shelf-batch-in {
    from { opacity: 0; transform: translateY(-100%); }
    to { opacity: 1; transform: none; }
  }
  .shelf-batch-count {
    font-size: 12px;
    font-weight: 600;
    color: var(--b3-theme-on-background, #333);
  }
  .shelf-batch-btn {
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: var(--b3-theme-background, #fff);
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 12px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
    transition:
      background var(--reword-dur-fast) var(--reword-ease),
      border-color var(--reword-dur-fast) var(--reword-ease),
      opacity var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-batch-btn:hover:not(:disabled) {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }
  .shelf-batch-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .shelf-batch-btn.danger {
    color: var(--b3-theme-error, #e24b4a);
    border-color: var(--b3-theme-error, #e24b4a);
  }

  /* ---- 主体：侧栏 + 内容 ---- */
  .bookshelf-body {
    flex: 1;
    display: flex;
    min-height: 0;
    overflow: hidden;
  }

  /* ================================================================
   * 2026-10-24 移动端适配 Phase 3：书架手机端（re-phone / re-large-phone）
   * ================================================================
   * ① 分组侧栏 → overlay 左抽屉（inline 宽度需 !important 压过）+ 遮罩；
   * ② resizer / 拖拽是桌面交互，隐藏；
   * ③ header 一行 9 组控件必然溢出 → 横向滚动（隐藏滚动条，视觉仍是单行）；
   * ④ 卡片 ⋯ 菜单按钮：桌面隐藏、手机常显（触屏操作入口）。
   *
   * 2026-11-19 P1-1：**largePhone（481–600px）并入同一组**。
   * 此前这一档只有桌面内联侧栏 + 可拖 resizer ⇒ 大屏手机上侧栏吃掉
   * `max-width: calc(100% - 240px)` 的宽度，主区只剩一条缝，而且没有收起入口
   * （☰ 只在抽屉形态下才有意义）。遮罩条件同步改成 isPhoneBp，两边绑死。 */
  .bookshelf-view.re-phone .bookshelf-body,
  .bookshelf-view.re-large-phone .bookshelf-body {
    position: relative;
  }
  .bookshelf-view.re-phone .shelf-sidebar,
  .bookshelf-view.re-large-phone .shelf-sidebar {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: min(78vw, 320px) !important;
    max-width: 85%;
    z-index: 30;
    background: var(--b3-theme-background, #fff);
    box-shadow: 0 0 24px rgba(0, 0, 0, 0.2);
    /* 2026-11-19 动画：手机端是 overlay 抽屉，收起用 transform 滑出去。
       （原来是挂载时的一次性 keyframes，只能进不能出。） */
    transform: translateX(0);
    transition: transform var(--reword-dur-slow) var(--reword-ease);
  }
  .bookshelf-view.re-phone .shelf-sidebar.collapsed,
  .bookshelf-view.re-large-phone .shelf-sidebar.collapsed {
    transform: translateX(-100%);
  }
  /* 抽屉宽度是 min(78vw,320px)，不是 --side-w，内层跟着抽屉走 */
  .bookshelf-view.re-phone .shelf-sb-inner,
  .bookshelf-view.re-large-phone .shelf-sb-inner {
    width: 100%;
  }
  /* 2026-11-19 P1-7：拖拽改宽是**桌面**交互 —— 它跟屏宽无关，跟「有没有精确指针」有关。
     原来只按 re-phone（≤480）隐藏，平板 / 大屏手机上留着一根拖不动的 8px 竖条，
     而且拖了会把主区挤没。改为按设备能力隐藏（见文件末尾的 (pointer: coarse) 块）。 */
  /* 2026-11-19 动画：遮罩常驻 DOM，靠 opacity 淡入淡出。
     pointer-events 跟着切 —— opacity:0 但仍能点是最常见的「幽灵遮罩」坑。 */
  .shelf-sb-backdrop {
    position: absolute;
    inset: 0;
    z-index: 29;
    background: rgba(0, 0, 0, 0.35);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition:
      opacity var(--reword-dur-slow) var(--reword-ease),
      visibility 0s linear var(--reword-dur-slow);
  }
  .shelf-sb-backdrop.on {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transition:
      opacity var(--reword-dur-slow) var(--reword-ease),
      visibility 0s;
  }
  .bookshelf-view.re-phone .bookshelf-header,
  .bookshelf-view.re-large-phone .bookshelf-header {
    overflow-x: auto;
    scrollbar-width: none;
  }
  /* 2026-11-19 P1-8：⋯ 溢出按钮桌面不出现（`.shelf-icon-btn` 自带 inline-flex，
     这条必须写在它之后才能压住）*/
  .shelf-hdr-more {
    display: none;
  }
  /* 移动端浮层的 ✕：header 在手机上仍可横向滚动，这里钉在左侧，
     保证「退出」永远不会因为误滑顶栏而滚出屏幕（2026-11-22）。 */
  .shelf-close-btn {
    position: sticky;
    left: 0;
    z-index: 2;
    background: var(--b3-theme-background);
  }
  /* 2026-11-19 P1-8：手机上 header 从「横滑找按钮」改成「4 个入口收进 ⋯」。
     仍在横滑的只剩 续读 / 多选 / 导入 三个，360px 屏基本不用滑。
     ⋯ 本身只在手机档出现 —— 桌面上 4 个图标直接摆得下，不需要多一层。 */
  .bookshelf-view.re-phone .shelf-hdr-wide,
  .bookshelf-view.re-large-phone .shelf-hdr-wide {
    display: none;
  }
  .bookshelf-view.re-phone .shelf-hdr-more,
  .bookshelf-view.re-large-phone .shelf-hdr-more {
    display: inline-flex;
  }
  /* 2026-11-22：导入按钮 77px，390px 屏实测顶栏总宽 442px（右裁 52px）。
     只隐藏 header 里这一颗；空状态/弹窗里的同名按钮不受影响。
     入口移到 ⋯ 底部 action sheet（openHeaderOverflow）。 */
  .bookshelf-view.re-phone .bookshelf-header .bookshelf-import-btn,
  .bookshelf-view.re-large-phone .bookshelf-header .bookshelf-import-btn {
    display: none;
  }
  /* ================================================================
     2026-12-05 P3：手机档「导入」悬浮胶囊
     ----------------------------------------------------------------
     为什么是胶囊而不是回到顶栏：390px 屏顶栏实测 scrollWidth 442，导入这颗
     77px 摆进去必然被裁（2026-11-22 就是因此收进 ⋯ 的）。但「导入」是书架
     最高频动作，藏在三点菜单第 5 项等于不存在 —— 真机反馈原话：
     「导入按钮应该在外部第一个就显示，居然在三个点菜单里」。
     浮在内容右下角的常驻胶囊同时解掉这两头：不占顶栏宽度，且永远可见。
     ----------------------------------------------------------------
     · 定位挂在 .bookshelf-view（自带 position:relative），因此不随 .shelf-main 滚动；
     · bottom 让开 env(safe-area-inset-bottom)（书架跑在 #re-mobile-overlay 里，铺满物理屏）；
     · z 用 --rz-toolbar(5)：低于底部 action sheet(10000) —— 打开 ⋯/长按菜单时
       整块 sheet 从下方盖住胶囊，正是想要的层级，不需要 JS 联动隐藏；
     · 配色复用 .bookshelf-import-btn（primary + on-primary），不新造色。 */
  .bookshelf-view.re-phone .shelf-import-fab,
  .bookshelf-view.re-large-phone .shelf-import-fab {
    position: absolute;
    right: 14px;
    bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    z-index: var(--rz-toolbar, 5);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    /* 44px 是触摸下限，不再靠伪元素补 —— 胶囊本身就该是个舒服的目标 */
    height: 44px;
    padding: 0 17px 0 14px;
    border: none;
    border-radius: var(--reword-radius-pill, 999px);
    background: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
    font-size: 14px;
    font-weight: 550;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.24);
    transition:
      transform var(--reword-dur-fast) var(--reword-ease),
      filter var(--reword-dur-fast) var(--reword-ease);
  }
  .bookshelf-view.re-phone .shelf-import-fab:active,
  .bookshelf-view.re-large-phone .shelf-import-fab:active {
    transform: scale(0.96);
    filter: brightness(0.94);
  }
  .bookshelf-view.re-phone .shelf-import-fab[disabled],
  .bookshelf-view.re-large-phone .shelf-import-fab[disabled] {
    opacity: 0.6;
    cursor: default;
  }
  /* 悬浮胶囊的底部让位：挂在滚动容器上，列表/网格/引导卡三种内容都只留一次白。
     .shelf-main 是 display:block + overflow-y:auto，padding-bottom 计入可滚动溢出
     （flex 滚动容器才有不生效的老 bug，这里不是）。 */
  .bookshelf-view.re-phone .shelf-main,
  .bookshelf-view.re-large-phone .shelf-main {
    padding-bottom: 76px;
  }
  /* 2026-12-05 稀疏态引导卡（仅手机档渲染，markup 里有 isPhoneBp 判断）：
     整个书架不足 5 本时下方全是空白，这三条来路比空白有用。 */
  .shelf-guide {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 2px 8px 12px;
  }
  .shelf-guide-title {
    margin-top: 10px;
    font-size: 14px;
    font-weight: 600;
    color: var(--b3-theme-on-surface, #333);
  }
  .shelf-guide-hint {
    margin: -4px 0 2px;
    font-size: 12px;
    color: var(--b3-theme-on-surface-light, #888);
  }
  .shelf-guide-card {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 56px;
    padding: 10px 12px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.08));
    border-radius: var(--reword-radius-md, 8px);
    background: var(--b3-theme-surface, #fff);
    color: var(--b3-theme-on-surface, #333);
    text-align: left;
    cursor: pointer;
    transition:
      background var(--reword-dur-fast) var(--reword-ease),
      transform var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-guide-card:active {
    transform: scale(0.99);
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.04));
  }
  .shelf-guide-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .shelf-guide-name {
    font-size: 14px;
    font-weight: 550;
  }
  .shelf-guide-desc {
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light, #888);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .shelf-guide-arrow {
    margin-left: auto;
    flex-shrink: 0;
    opacity: 0.4;
  }
  /* 2026-12-05 顶栏玻璃化（仅手机档）：header + 搜索行融成一条通透的控制带。
     ------------------------------------------------------------
     ⚠️ 只允许这一层 backdrop-filter。2026-12-02 已经为「每张书卡一层模糊」
        掉过帧（4586 行那段回退记录），不能再往列表行里加。
     ⚠️ 诚实口径：书架的 header/工具栏不在滚动容器 .shelf-main 里，正文不会
        从它下面穿过，所以这里拿到的是「半透明质感 + 主题色发丝线」，
        不是「内容在玻璃下滚过」的真玻璃。要后者得把顶栏搬进滚动容器做
        sticky，属结构改动，另案。
     粘性 ✕ 的底色用同配方的实心近似，否则顶栏横滑时按钮会从它底下透出来。 */
  .bookshelf-view.re-phone .bookshelf-header,
  .bookshelf-view.re-large-phone .bookshelf-header,
  .bookshelf-view.re-phone .shelf-toolbar,
  .bookshelf-view.re-large-phone .shelf-toolbar {
    background: color-mix(in srgb, var(--b3-theme-surface, #fff) 72%, transparent);
    -webkit-backdrop-filter: blur(14px) saturate(1.25);
    backdrop-filter: blur(14px) saturate(1.25);
  }
  .bookshelf-view.re-phone .shelf-close-btn,
  .bookshelf-view.re-large-phone .shelf-close-btn {
    background: color-mix(in srgb, var(--b3-theme-surface, #fff) 72%, var(--b3-theme-background, #fff));
  }
  @supports not (color: color-mix(in srgb, red, blue)) {
    .bookshelf-view.re-phone .bookshelf-header,
    .bookshelf-view.re-large-phone .bookshelf-header,
    .bookshelf-view.re-phone .shelf-toolbar,
    .bookshelf-view.re-large-phone .shelf-toolbar {
      background: var(--b3-theme-surface, #fff);
    }
    .bookshelf-view.re-phone .shelf-close-btn,
    .bookshelf-view.re-large-phone .shelf-close-btn {
      background: var(--b3-theme-surface, #fff);
    }
  }
  /* 2026-11-19 P2-15：手机档把搜索下限压到 100、排序上限压到 88。
     ⚠️ 2026-11-23 更正：这条**只在 421–480 真能放下一行**（480 时合计 ≈372）。
     401–480 实测单行、搜索框撑到 228，是这一档的最佳区间。 */
  .bookshelf-view.re-phone .shelf-search {
    flex: 1 1 120px;
    min-width: 100px;
    max-width: none;
  }
  .bookshelf-view.re-phone .shelf-select {
    max-width: 88px;
    min-width: 0;
  }
  /* 2026-11-23：≤420dp（.re-narrow）工具栏改成「搜索独占一行」。
     ----------------------------------------------------------------
     触屏能力档把图标按钮从 28 放大到 40 之后，一行需要：
     搜索(100) + 排序(88) + 升降序(40) + 视图切换(86) + gap 18 + padding 20 = 372px，
     而 360dp 屏只有 360 ⇒ 必然折行。但折出来的样子很难看：
     第一行是「搜索 + 排序 + 升降序」，第二行只剩一颗视图切换孤零零贴在左边
     （实测 toolbar 高 103px，切换控件的 y 比同行其它项低 46px）。
     改法：搜索独占第一行并拉满（404/360 全宽），
     第二行 排序 + 升降序 + 切换，切换靠 margin-left:auto 贴右。
     搜索是这块界面上最高频的操作，值得一整行。
     ⚠️ 选择器必须带 `.bookshelf-view`（0,3,0）且**排在 .re-phone 那条之后**：
     两条同权重，按文件顺序后者胜 —— 写在前面会被 `.re-phone` 的 1 1 120px 盖回单行。 */
  .bookshelf-view.re-narrow .shelf-toolbar {
    padding: 6px 8px;
    /* 2026-12-02：第二行两段连体（见下方「两段而不是三块」）——
       行内不留缝，行间留 8px，否则搜索框和第二行贴在一起。 */
    row-gap: 8px;
    column-gap: 0;
  }
  .bookshelf-view.re-narrow .shelf-search {
    /* 100% 的 basis 配 `flex: 1 1` 没用 —— 收缩系数会把它拉回和排序挤一行
       （390 实测仍是单行 57px）。要「独占一行」必须连 shrink 一起归零。 */
    flex: 0 0 100%;
    max-width: none;
  }
  .bookshelf-view.re-narrow .shelf-view-toggle {
    margin-left: auto;
  }
  /* 2026-12-02 手机端工具栏：第二行三件控件统一 40px 高。
     -------------------------------------------------------------
     手机上工具栏必然折成两行（搜索独占一行，排序 / 升降序 / 画布切换占第二行），
     但三件原本的高度是 26 / 40 / 44：排序是「浅灰小方块」、升降序是裸图标、
     画布切换是「带描边的两格」。三种高度 + 三种视觉语言并排，
     390 真机截图上就是一排高低不齐、松散错位的方块 —— 界面「看着烂」主要烂在这。
     统一到 40（= 触屏档图标按钮的既有尺寸，不动任何命中区）：
     ① 排序 select 撑到 40 高，与相邻按钮同高；
     ② 画布切换外壳 44 → 40（cell 38 + 1px 描边，滑块跟着 38）；
     ③ 搜索框 26 → 32，加大点按面积。 */
  .bookshelf-view.re-phone .shelf-search-input,
  .bookshelf-view.re-large-phone .shelf-search-input {
    height: 32px;
    padding: 0 26px;
  }
  .bookshelf-view.re-phone .shelf-select,
  .bookshelf-view.re-large-phone .shelf-select {
    height: 40px;
    padding: 0 8px;
    border-radius: 8px;
  }
  .bookshelf-view.re-phone .shelf-view-toggle,
  .bookshelf-view.re-large-phone .shelf-view-toggle {
    --vt-cell: 38px;
    /* 38 + 上下 1px 描边 = 40（content-box，写 40 会变 42） */
    height: 38px;
    padding: 0;
    border-radius: 8px;
    /* 描边转透明（保留 1px 占位，滑块定位不变）：手机第二行改成
       「三块同款浅灰胶囊」—— 排序、升降序、视图切换用同一种填充，
       不再是一个灰方块 + 一个裸图标 + 一个描边框三种语言并排。
       描边框在这排里显得又细又硬，是「散」的主要来源。 */
    border-color: transparent;
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }
  /* 升降序那颗裸图标也补一块同款底色，和两侧的排序、视图切换成一组。 */
  .bookshelf-view.re-phone .shelf-toolbar .shelf-icon-btn,
  .bookshelf-view.re-large-phone .shelf-toolbar .shelf-icon-btn {
    border-radius: 8px;
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }
  /* 外壳 40 = 1px 描边 ×2 + 38px 单元格。按钮必须跟着 cell 缩到 38，
     否则它是触屏档的 40×40，会把外壳顶到 42 —— 比旁边的搜索框和排序按钮高出 2px，
     这一排又回到「高低不齐」。命中区由 .shelf-icon-btn::after 的 -2px 扩边兜住（40）。 */
  .bookshelf-view.re-phone .shelf-view-toggle .shelf-icon-btn,
  .bookshelf-view.re-large-phone .shelf-view-toggle .shelf-icon-btn {
    width: var(--vt-cell);
    height: var(--vt-cell);
  }
  /* 外壳去掉 padding 后，滑块的 calc(100% - 2px) 只按内容盒算（38 → 36），
     比格子矮 2px，蓝块上下各露一条缝。直接按 cell 取高。 */
  .bookshelf-view.re-phone .shelf-view-toggle::before,
  .bookshelf-view.re-large-phone .shelf-view-toggle::before {
    height: var(--vt-cell);
  }
  /* 2026-12-02 第二行「两段」而不是「三块」：
     排序下拉 + 升降序合成一个连体控件（左段 86 + 右段 40，共 126），
     右侧是视图切换（80）。原本三块各自带 6px 缝、散落在 390 宽的一行里，
     中间那 190px 空白把三个孤块拉得很远 —— 界面「散」的观感就出在这。
     连体后第二行只剩两个视觉对象，两端对齐、中间留白成为呼吸而不是断裂。
     ⚠️ 只对工具栏直接子元素生效：`.shelf-view-toggle` 里面的按钮不能被这条命中，
     否则两格的分段控件会被拆成两个圆角块。 */
  .bookshelf-view.re-narrow .shelf-select {
    border-radius: 8px 0 0 8px;
  }
  .bookshelf-view.re-narrow .shelf-toolbar > .shelf-icon-btn {
    border-radius: 0 8px 8px 0;
  }
  /* 手机端没有横向空间容纳八列表头：隐藏后左上角不再挂一个孤零零的「书名」，
     列表本身就只有「书名 + 操作」两列，这个标签不说明任何事，白占 26px。 */
  .bookshelf-view.re-phone .shelf-lhead,
  .bookshelf-view.re-large-phone .shelf-lhead {
    display: none;
  }
  .bookshelf-view.re-phone .bookshelf-header::-webkit-scrollbar,
  .bookshelf-view.re-large-phone .bookshelf-header::-webkit-scrollbar {
    display: none;
  }
  .bookshelf-view.re-phone .bookshelf-header > *,
  .bookshelf-view.re-large-phone .bookshelf-header > * {
    flex-shrink: 0;
  }
  .book-more-btn {
    display: none;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    min-height: 32px;
    border: none;
    border-radius: 50%;
    background: none;
    color: var(--b3-theme-on-background, #333);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
  }
  .bookshelf-view.re-phone .book-more-btn,
  .bookshelf-view.re-large-phone .book-more-btn {
    display: inline-flex;
  }
  /* 2026-10-25 移动端适配 C4：视觉降权——封面右下半透明毛玻璃小圆钮。
     旧版是封面左上 45% 黑底方块（真机截图突兀、且 32px 命中区压在滑动路径上）。 */
  .book-cover-wrap .book-more-btn {
    position: absolute;
    right: 6px;
    bottom: 6px;
    z-index: 3;
    background: color-mix(in srgb, var(--b3-theme-surface, #fff) 72%, transparent);
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.12));
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18);
    color: var(--b3-theme-on-surface, #555);
  }
  @supports not (color: color-mix(in srgb, red, blue)) {
    .book-cover-wrap .book-more-btn {
      background: var(--b3-theme-surface, #fff);
    }
  }
  /* 2026-12-02 手机端降噪：封面右下那颗 ⋯ 去掉毛玻璃 / 描边 / 阴影，降到 70% 不透明度。
     ① 观感：白圆 + 描边 + 投影在彩色封面上像一张贴纸，3 列小卡片时几乎压住封面一角；
     ② 性能：每张卡片一个 backdrop-filter: blur(8px)，29 本就是一屏 20+ 个模糊层，
        滑动时明显掉帧 —— 纯色半透明一模一样的观感，成本几乎为零。 */
  .bookshelf-view.re-phone .book-cover-wrap .book-more-btn,
  .bookshelf-view.re-large-phone .book-cover-wrap .book-more-btn {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    border-color: transparent;
    box-shadow: none;
    opacity: 0.7;
  }
  .bookshelf-view.re-phone .row-more-btn,
  .bookshelf-view.re-large-phone .row-more-btn {
    min-width: 36px;
    min-height: 36px;
    background: none;
    color: var(--b3-theme-on-surface, #555);
    font-size: 18px;
  }
  /* ============================================================
     2026-12-02 手机端列表行「放大」：封面 24×32 → 40×53，
     书名 13 → 15，行高 53 → 73，副行（分组 · 大小）重新露出来。
     ------------------------------------------------------------
     为什么是放大而不是加信息：390 宽下原来一屏塞 12 行、封面只有
     24px 宽——缩略图认不出是哪本书，书名 13px 在 2x 屏上还要眯眼，
     等于「一屏看到很多条，却一条都没看清」。列表在手机上不是密集
     数据表，是「挑下一本读什么」的决策界面：封面要能辨、书名要能读。
     放大后 9 行，仍然一屏可见，但每条都能直接认出来。
     ------------------------------------------------------------
     ⚠️ 三处连带（别只改上面那三个数）：
     ① 色点那 24px 固定列在手机上等于一条空槽（大部分书没设颜色），
        改成**贴左缘的 3px 色条**（绝对定位），把 32px 让给书名；
     ② 多选时那一格要放勾选框，靠 .shelf-list.selecting 切回三列栅格；
     ③ ⋯ 那颗从 36 收到 34，给书名再腾 2px（≤380 档还会再收封面）。 */
  /* 底部 76 = 胶囊 44 + 下边距 16 + 12 呼吸：滚到底时最后一行要从胶囊下面完整露出来
     （2026-12-05 真机：不加这条，最后一行与胶囊重叠 44px）。
     ⚠️ 留白挂在**滚动容器 .shelf-main**上，不是 .shelf-list：挂列表里的话，
        稀疏态引导卡会被这 76px 顶到屏幕中间（实测行底到卡片空出 78px）。 */
  .bookshelf-view.re-phone .shelf-list,
  .bookshelf-view.re-large-phone .shelf-list {
    padding: 6px 8px;
  }
  .bookshelf-view.re-phone .shelf-row,
  .bookshelf-view.re-large-phone .shelf-row {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 10px;
    /* 左边 10：留给那条 3px 色条，否则色条会压住封面 */
    padding: 10px 8px 10px 10px;
  }
  /* 2026-12-05 L1：手机档的进度从「整列砍掉」改成「贴着行底的一条通宽细线」。
     ------------------------------------------------------------
     旧做法（2026-12-02）是直接 display:none，理由是「3px 高、没有百分比、
     62px 列换不来信息量」—— 砍掉宽度是对的，但连带把「读到哪儿了」这个
     手机上最该回答的问题也砍了，整屏列表因此全是一个灰度，也就是用户说的「太素」。
     现在它不占任何一列：落到栅格第二行、横跨整个书名列，宽度跟着行走。
     ⚠️ 必须显式 grid-column:1 / grid-row:2 —— 两列栅格里它是第三个流内子元素，
        自动排布会挤到 (2,1) 把 ⋯ 顶到下一行（430 实测行高 120 就是这么来的）。
     ⚠️ 多选态（.selecting）是三列窄行，这里继续隐藏，保证一屏还是 9 行。 */
  .bookshelf-view.re-phone .shelf-list:not(.selecting) .row-pbar,
  .bookshelf-view.re-large-phone .shelf-list:not(.selecting) .row-pbar {
    display: block;
    grid-column: 1;
    grid-row: 2;
    height: 3px;
    border-radius: 2px;
  }
  .bookshelf-view.re-phone .shelf-list:not(.selecting) .row-pbar > i,
  .bookshelf-view.re-large-phone .shelf-list:not(.selecting) .row-pbar > i {
    border-radius: 2px;
    /* 实心进度色在手机 2x 屏上偏艳，压一点亮度，和左侧 3px 分组色条同层级 */
    background: var(--b3-theme-primary, #378add);
    opacity: 0.85;
  }
  .bookshelf-view.re-phone .shelf-row,
  .bookshelf-view.re-large-phone .shelf-row {
    /* 进度线独占一行，7px 行距 = 视觉上离元信息行 7px、离行底 1px 描边 7px */
    row-gap: 7px;
  }
  .bookshelf-view.re-phone .shelf-list.selecting .shelf-row,
  .bookshelf-view.re-large-phone .shelf-list.selecting .shelf-row {
    grid-template-columns: 22px minmax(0, 1fr) auto;
    gap: 8px;
    padding-left: 8px;
  }
  .bookshelf-view.re-phone .shelf-list.selecting .row-pbar,
  .bookshelf-view.re-large-phone .shelf-list.selecting .row-pbar {
    display: none;
  }
  .bookshelf-view.re-phone .shelf-row > .row-lead,
  .bookshelf-view.re-large-phone .shelf-row > .row-lead {
    position: absolute;
    left: 0;
    top: 8px;
    bottom: 8px;
    width: 3px;
  }
  .bookshelf-view.re-phone .shelf-row > .row-lead .row-color-dot,
  .bookshelf-view.re-large-phone .shelf-row > .row-lead .row-color-dot {
    width: 3px;
    height: auto;
    /* 父级 align-items:center，这里 stretch 才能吃掉整条 57px */
    align-self: stretch;
    border-radius: 0 2px 2px 0;
    box-shadow: none;
  }
  /* 多选态还原成一格：勾选框要能点（3px 宽的槽点不中） */
  .bookshelf-view.re-phone .shelf-list.selecting .shelf-row > .row-lead,
  .bookshelf-view.re-large-phone .shelf-list.selecting .shelf-row > .row-lead {
    position: static;
    width: auto;
  }
  .bookshelf-view.re-phone .row-lead:empty,
  .bookshelf-view.re-large-phone .row-lead:empty {
    display: none;
  }
  .bookshelf-view.re-phone .row-title-line,
  .bookshelf-view.re-large-phone .row-title-line {
    gap: 10px;
  }
  .bookshelf-view.re-phone .row-cover,
  .bookshelf-view.re-large-phone .row-cover {
    width: 40px;
    border-radius: 5px;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.16);
  }
  .bookshelf-view.re-phone .row-cover-text,
  .bookshelf-view.re-large-phone .row-cover-text {
    font-size: 16px;
  }
  .bookshelf-view.re-phone .row-titlecol,
  .bookshelf-view.re-large-phone .row-titlecol {
    gap: 3px;
  }
  .bookshelf-view.re-phone .row-title,
  .bookshelf-view.re-large-phone .row-title {
    font-size: 15px;
    line-height: 1.35;
  }
  .bookshelf-view.re-phone .row-status-chip,
  .bookshelf-view.re-large-phone .row-status-chip {
    font-size: 11px;
    padding: 2px 8px 2px 6px;
  }
  /* 状态胶囊只在副行出现（手机）；桌面仍留在书名行右侧，两种布局各自一份，互不影响。 */
  .row-status-chip.in-sub {
    display: none;
  }
  .bookshelf-view.re-phone .row-status-chip.in-sub,
  .bookshelf-view.re-large-phone .row-status-chip.in-sub {
    display: inline-flex;
  }
  .bookshelf-view.re-phone .row-title-row .row-status-chip,
  .bookshelf-view.re-large-phone .row-title-row .row-status-chip {
    display: none;
  }
  /* 副行在 ≤480 容器查询里是 display:none（桌面窄栏只保书名），
     手机上要回来 —— 新行高 73 里放得下第二行，且这一行说明「分组 · 大小」。 */
  .bookshelf-view.re-phone .row-sub,
  .bookshelf-view.re-large-phone .row-sub {
    display: flex;
    font-size: 12px;
  }
  .bookshelf-view.re-phone .row-actions,
  .bookshelf-view.re-large-phone .row-actions {
    gap: 8px;
  }
  /* 2026-12-05：手机档去掉行内「续读/开始」实心钮，整行即入口。
     ------------------------------------------------------------
     触屏 App 里一行书就是一个可点对象（微信读书、Kindle 都没有行内按钮）；
     这颗钮占 80px 还把行尾撑成「按钮 + ⋯」两坨，视觉上像表格操作列。
     配套：.shelf-row 上有 on:click={isPhoneBp && openBook}，
     封面 / 状态胶囊 / 勾选框 / ⋯ 都已 stopPropagation，不会二次触发；
     长按 550ms 弹菜单的路径由 onCardTouchEnd 的 preventDefault 吞掉合成 click。
     桌面档行为完全不变（钮仍在，行不响应点击）。 */
  .bookshelf-view.re-phone .row-btn,
  .bookshelf-view.re-large-phone .row-btn {
    display: none;
  }
  /* L1 元信息行让位：分组名靠左侧 3px 色条代表，标签在手机上没有可读宽度 */
  .bookshelf-view.re-phone .row-group-chip,
  .bookshelf-view.re-large-phone .row-group-chip {
    display: none;
  }
  .bookshelf-view.re-phone .row-group-chip + .row-dot,
  .bookshelf-view.re-large-phone .row-group-chip + .row-dot,
  .bookshelf-view.re-phone .row-tag-chips,
  .bookshelf-view.re-large-phone .row-tag-chips {
    display: none;
  }
  /* 最近阅读贴到行尾：左边是「这本书是什么」，右边是「什么时候碰它」，
     中间自然留出呼吸，整行读起来像一条状态栏而不是一串数据。 */
  .bookshelf-view.re-phone .row-m-lastread,
  .bookshelf-view.re-large-phone .row-m-lastread {
    margin-left: auto;
    padding-left: 8px;
    flex-shrink: 0;
    opacity: 0.75;
  }
  .bookshelf-view.re-phone .row-more-btn,
  .bookshelf-view.re-large-phone .row-more-btn {
    min-width: 34px;
  }
  /* ≤380 窄档：封面再收 4px，把宽度让给书名（360 屏放不下 40px 封面 + 15px 书名
     同时装下「在读」胶囊和右侧按钮）。 */
  .bookshelf-view.re-tiny .row-cover {
    width: 36px;
  }
  /* 拖动中：整块区域显示 col-resize，顺手禁掉选字 */
  .bookshelf-body.side-resizing {
    cursor: col-resize;
    user-select: none;
  }
  .bookshelf-body.side-resizing .shelf-sidebar {
    transition: none;
  }
  .shelf-sidebar {
    /* 宽度来自 inline 的 --side-w（可拖，见 sideWidth / SIDE_W_*），这里只管行为 */
    flex-shrink: 0;
    width: var(--side-w, 200px);
    /* 再宽也得给主区留位置；与脚本里的 SHELF_MAIN_MIN 同值 */
    max-width: calc(100% - 240px);
    /* 2026-11-19 动画：收起时这里负责「裁切」，不再负责滚动 ——
       滚动挪给内层 .shelf-sb-inner，宽度归零时内容被裁掉而不是被压扁换行。 */
    overflow: hidden;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.08));
    /* 收起/展开：宽度是唯一参与布局的属性，border-color 跟着淡出免得留一条竖线 */
    transition:
      width var(--reword-dur-slow) var(--reword-ease),
      border-color var(--reword-dur-base) var(--reword-ease);
  }
  /* 收起态：宽度归零（flex 里不占位），右边框透明化 */
  .shelf-sidebar.collapsed {
    width: 0;
    border-right-color: transparent;
  }
  /* 内层：固定宽度 + 自己滚动。
     固定宽度是关键 —— 收起时外层宽度从 sideWidth 动画到 0，
     内层保持原宽被 overflow:hidden 裁掉，文字不会挤成竖条。 */
  .shelf-sb-inner {
    /* 2026-11-20：显式 border-box。本项目没有全局重置，内层是「固定宽度 +
       左右 padding」，外层 .shelf-sidebar 又是 overflow:hidden 的裁切壳；
       content-box 下右 padding 会顶出壳外，计数 pill / 分组加号就贴边甚至被切。 */
    box-sizing: border-box;
    flex: 1 1 auto;
    min-height: 0;
    width: var(--side-w, 200px);
    overflow-y: auto;
    /* 右侧多留 8px：计数 pill 与「我的分组 +」原本离边界只有 16~20px，视觉局促。 */
    padding: 12px 18px 12px 10px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    transition:
      opacity var(--reword-dur-base) var(--reword-ease),
      transform var(--reword-dur-slow) var(--reword-ease);
  }
  /* 收起时内容轻微左移 + 淡出，和外层宽度收缩叠在一起 = 抽屉被抽走 */
  .shelf-sidebar.collapsed .shelf-sb-inner {
    opacity: 0;
    transform: translateX(-14px);
  }
  /* 压在 border-right 上的细长把手：默认完全透明，看起来仍只是那条线 */
  .shelf-side-resizer {
    position: relative;
    z-index: 2;
    flex: 0 0 7px;
    width: 7px;
    margin-left: -4px;
    cursor: col-resize;
    touch-action: none;
    background: none;
    border: none;
    padding: 0;
  }
  .shelf-side-resizer::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 2px;
    width: 4px;
    border-radius: 2px;
    background: transparent;
  }
  .shelf-side-resizer:hover::after,
  .shelf-side-resizer:focus-visible::after,
  .shelf-side-resizer.resizing::after {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.22));
  }
  .shelf-side-resizer:focus-visible {
    outline: none;
  }
  /* 2026-11-19 动画：把手跟着侧栏一起收走（宽度归零 + 淡出），
     否则侧栏收起后把手上那条 hover 高亮会孤零零留在屏幕最左边。 */
  .shelf-side-resizer {
    transition:
      width var(--reword-dur-slow) var(--reword-ease),
      flex-basis var(--reword-dur-slow) var(--reword-ease),
      margin-left var(--reword-dur-slow) var(--reword-ease),
      opacity var(--reword-dur-base) var(--reword-ease);
  }
  .bookshelf-body:not(.sidebar-open) .shelf-side-resizer {
    width: 0;
    flex-basis: 0;
    margin-left: 0;
    opacity: 0;
    pointer-events: none;
  }
  .shelf-main {
    flex: 1;
    min-width: 0;
    /* 2026-11-15：flex 子项默认 min-height:auto，内容比视口高时「撑开而不滚动」；
       显式归零让 overflow-y 真正接管纵向滚动（配合 .bookshelf-body 的 min-height:0）。 */
    min-height: 0;
    overflow-y: auto;
    /* 2026-10-25 移动端适配 C2/C5：滚动收敛 + 滚动声明。
       contain：滚到头/底不把滚动链传给宿主 Dialog（手机滑动"生涩/串动"体感来源之一）；
       pan-y：纵向滚动明确交给浏览器合成器（更跟手），横向手势不被卡片拦截。 */
    overscroll-behavior: contain;
    touch-action: pan-y;
    /* 老 WebView（iOS 12 / 部分鸿蒙）没有这行就没有惯性滚动，松手立即停 */
    -webkit-overflow-scrolling: touch;
    container-type: inline-size;
    container-name: shelf-main;
  }
  /* 2026-11-15 触屏：彻底断掉元素级原生拖拽。
     draggable 属性已按设备关闭（见 script 里的 touchUI），这里再用 CSS 兜一层：
     Safari 对 <img> / <a> 等默认 draggable 的元素不看属性，只认 -webkit-user-drag。 */
  .bookshelf-view.re-phone .book-card,
  .bookshelf-view.re-large-phone .book-card,
  .bookshelf-view.re-tablet .book-card,
  .bookshelf-view.re-phone .shelf-row,
  .bookshelf-view.re-large-phone .shelf-row,
  .bookshelf-view.re-tablet .shelf-row,
  .bookshelf-view.re-phone .book-cover-img,
  .bookshelf-view.re-large-phone .book-cover-img,
  .bookshelf-view.re-tablet .book-cover-img {
    -webkit-user-drag: none;
    -webkit-touch-callout: none;
  }
  .shelf-sb-block {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  /* 块与块之间补一道极淡的分隔：侧栏原来是「一串等距的行」，
     范围 / 状态 / 分组 / 标签几块之间看不出边界，gap 只给了距离没给出结构。
     线上留 14px（就是 flex gap）、线下只 2px —— 分隔线要贴着它引入的那个小标题，
     居中就把「线」变成了「另一行的开头」。 */
  .shelf-sb-block + .shelf-sb-block {
    padding-top: 2px;
    border-top: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.06));
  }
  .shelf-sb-title {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--b3-theme-on-surface-light, #999);
    padding: 7px 4px 4px;
    margin-top: 2px;
  }
  .shelf-sb-title.toggle {
    border: none;
    background: none;
    width: 100%;
    text-align: left;
    cursor: pointer;
    color: inherit;
  }
  .shelf-sb-title.toggle:hover {
    color: var(--b3-theme-on-background, #333);
  }
  .shelf-sb-toggle {
    border: none;
    background: none;
    cursor: pointer;
    padding: 0;
    width: 14px;
    height: 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--b3-theme-on-surface-light, #999);
    flex-shrink: 0;
  }
  .shelf-sb-caret {
    font-size: 9px;
    line-height: 1;
    transition: transform 0.15s ease;
    display: inline-block;
  }
  .shelf-sb-caret.closed {
    transform: rotate(-90deg);
  }
  .shelf-sb-title-text {
    cursor: pointer;
    user-select: none;
    flex: 1;
  }
  .shelf-sb-add {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    color: var(--b3-theme-primary, #378add);
    padding: 0 2px;
    /* 2026-11-20：标题行自身只有 4px 右 padding，加号比计数 pill 更贴边，单独再退一点。 */
    margin-right: 2px;
  }
  .shelf-sb-item {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    border: 1px solid transparent;
    background: none;
    border-radius: 6px;
    padding: 7px 10px;
    font-size: 12px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
    text-align: left;
    /* 2026-11-19 动画：条目 hover / 选中态过渡 */
    transition:
      background var(--reword-dur-fast) var(--reword-ease),
      border-color var(--reword-dur-fast) var(--reword-ease),
      color var(--reword-dur-fast) var(--reword-ease);
  }
  .shelf-sb-item:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }
  /* 选中态：淡底 + 字重 + 左侧主色竖条。
   * 文字**不**染主色 —— `--b3-theme-primary` 压 `primary-lightest` 实测 CR 2.97~3.65，
   * 低于正文的 AA 门槛 4.5；「选中」这件事交给 600 字重和竖条表达，
   * 竖条是图形元素，只受非文本对比度 3:1 约束，主色足够。 */
  .shelf-sb-item.active {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.14));
    color: var(--b3-theme-on-background, #333);
    font-weight: 600;
  }
  .shelf-sb-item.active::before {
    content: "";
    position: absolute;
    left: 0;
    top: 5px;
    bottom: 5px;
    width: 3px;
    border-radius: 0 2px 2px 0;
    background: var(--b3-theme-primary, #378add);
  }
  .shelf-sb-item.dropping {
    border-color: var(--b3-theme-primary, #378add);
    border-style: dashed;
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.18));
  }
  .shelf-sb-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .shelf-sb-num {
    min-width: 20px;
    padding: 1px 6px;
    border-radius: 10px;
    text-align: center;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    color: var(--b3-theme-on-surface-light, #888);
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    flex-shrink: 0;
  }
  .shelf-sb-item.active .shelf-sb-num {
    /* 原 `rgba(255,255,255,.28)` 只在实心主色底上成立；底色改成淡底后白 pill
       在浅色主题下直接消失，改回跟随行内文字色。 */
    background: transparent;
    color: inherit;
  }
  .shelf-sb-hint {
    font-size: 11px;
    color: var(--b3-theme-on-surface-light, #999);
    padding: 3px 6px;
  }
  .shelf-sb-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 2px 4px;
  }
  .shelf-tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.14));
    background: none;
    border-radius: 10px;
    padding: 2px 7px;
    font-size: 11px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
  }
  .shelf-tag-chip:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }
  .shelf-tag-chip.active {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.16));
    border-color: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-background, #333);
    font-weight: 600;
  }
  .shelf-tag-num {
    font-size: 9px;
    opacity: 0.65;
  }

  /* ---- 卡片增强 ---- */
  .book-card.selected {
    outline: 2px solid var(--b3-theme-primary, #378add);
    outline-offset: 2px;
    border-radius: 10px;
  }
  .book-cover-wrap {
    position: relative;
    display: flex;
    /* 2026-10-25 防御：封面 img 必须被裁在卡内（真机出现过封面图撑爆布局） */
    overflow: hidden;
    border-radius: 10px;
  }
  .book-cover-wrap .book-cover {
    width: 100%;
  }
  .book-sel,
  .book-fav {
    position: absolute;
    top: 4px;
    border: none;
    border-radius: 50%;
    width: 19px;
    height: 19px;
    line-height: 1;
    font-size: 11px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    /* 2026-10-11 B1：悬停时 .book-cover-overlay 铺满整张封面并指针接管
       （它排在 DOM 更后，z-index auto 下按顺序盖住这两颗按钮）——星标点不到，
       点击落到 overlay 上变成「打开书」。提到悬停层之上让按钮自己接点击。 */
    z-index: 3;
  }
  .book-sel {
    left: 4px;
    background: rgba(255, 255, 255, 0.9);
    color: var(--b3-theme-primary, #378add);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.15);
  }
  .book-sel.on {
    background: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
  }
  /* 2026-10-11 B1（对齐 demo 的 .a-fav 策略）：19px 圆 → 24px 圆角方。
     未收藏时只在封面 hover / 键盘聚焦时出现，已收藏常驻 ——
     「收藏态」本身要一眼看得见，而不是每本书都挂一颗灰星把状态淹掉。
     opacity:0 时同时断掉指针，避免隐形按钮截走封面的点击。 */
  .book-fav {
    right: 4px;
    width: 24px;
    height: 24px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.35);
    color: rgba(255, 255, 255, 0.85);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.15s ease;
  }
  .book-cover-wrap:hover .book-fav,
  .book-fav:focus-visible,
  .book-fav.on {
    opacity: 1;
    pointer-events: auto;
  }
  .book-fav.on {
    color: #ffc94d;
  }
  /* 2026-11-19 移动端 P0：收藏星「常显」。
     触屏没有 hover ⇒ 未收藏的书 `opacity:0 + pointer-events:none`，
     星标**永远不出现**、也点不到 ⇒ 手机上根本没法收藏一本书。
     （已收藏的带 .on 所以看得见，但「加收藏」这个动作不存在。）
     口径与 `.book-more-btn` 一致：宽度档（re-phone / re-large-phone）里常显，
     顺手把 24px 撑到 30px 提高命中率 —— 视觉仍是小圆角chip，不会挂一排灰星。
     ⚠️ 只改 re-phone / re-large-phone 两档：768px 平板（re-tablet）若也是触屏，
     由下面的 `@media (hover: none)` 兜底，不在这里硬写。 */
  .bookshelf-view.re-phone .book-fav,
  .bookshelf-view.re-large-phone .book-fav {
    opacity: 1;
    pointer-events: auto;
    width: 30px;
    height: 30px;
  }
  /* ================================================================
   * 2026-11-19 P1-13 / P1-7：触屏能力档（集中一处，别散着写）
   * ================================================================
   * 书架此前**完全没有** (pointer: coarse) 专项（阅读器那边至少还有三组）。
   * 后果是顶栏 28px、勾选框 17/19px —— 手指点不中，点了没反应还以为是功能坏了。
   * 口径：
   *  · 「孤立控件」直接长个儿（顶栏按钮 28→40 + 伪元素补到 44）；
   *  · 「浮在封面上的小钮」只扩命中区、视觉不变（伪元素），否则会盖住封面主体。
   * 只挂能力查询、不挂断点 —— 拖拽改宽、hover 都不是屏宽问题，是「有没有精确指针」。 */
  @media (pointer: coarse) {
    /* P1-7：拖拽改宽是桌面交互。原来只在 re-phone（≤480）隐藏，
       平板 / 大屏手机上留着一根拖不动的 8px 竖条，拖了还会把主区挤没。 */
    .shelf-side-resizer {
      display: none;
    }
    /* 顶栏 / 工具栏图标：28 → 40，再用伪元素补到 44。
       header 的 gap 是 10px，盒子长大不会互相重叠。 */
    .shelf-icon-btn {
      position: relative;
      width: 40px;
      height: 40px;
    }
    /* 2026-11-23：上面这条是给**方形图标按钮**的，可 `.shelf-continue`（续读）
       也带 `.shelf-icon-btn` 类 —— 它靠基础规则里的 `width:auto` 长成胶囊，
       而这条触屏规则写在文件更后面、同权重 ⇒ auto 被覆盖成 40px。
       实测盒子 40 / 内容 47，「续读」两个字被切掉右边一截（360dp 真机可见）。
       这里显式还原 auto，并给一个下限防止文字再被压。 */
    .shelf-continue {
      width: auto;
      /* 72 → 80：给「续读」胶囊留出稳定宽度。scrollWidth 比 clientWidth 大 2px
         是上面 ::after 的 -2px 命中区扩边造成的（不是文字溢出），可以忽略。 */
      min-width: 80px;
    }
    /* 分段控件的滑块宽度必须跟按钮同步。--vt-cell 的基础值是 28px（配 28px 按钮），
       触屏按钮长到 40 后滑块仍只盖 28、位移仍按 30 算 ⇒ 蓝块压在图标左边半个身位，
       右边那颗「列表」图标只露出一条边。 */
    .shelf-view-toggle {
      --vt-cell: 40px;
    }
    .shelf-icon-btn::after {
      content: "";
      position: absolute;
      inset: -2px;
    }
    /* 勾选框是最难点的目标（网格 19px / 列表 17px）。
       视觉不能长大（会压住封面/行首），只把命中区撑到 44。 */
    .book-sel::after,
    .row-sel::after {
      content: "";
      position: absolute;
      inset: -13px;
    }
    .row-sel {
      position: relative;
    }
    /* 封面右下 ⋯ / 列表行 ⋯ / 行内小按钮：同上，只扩命中区 */
    .book-more-btn,
    .row-more-btn,
    .row-icon-btn {
      position: relative;
    }
    .book-more-btn::after,
    .row-more-btn::after,
    .row-icon-btn::after {
      content: "";
      position: absolute;
      inset: -6px;
    }
    /* 2026-12-05 补齐审计里剩下的四类小目标，口径与上面一致：视觉尺寸不动，
       只用伪元素把热区撑到 44。纵向给足、横向克制 ——
       .row-status-chip 与元信息文字挤在同一行，横向扩边会「截走」邻格的点击，
       所以只上下各 +11（21 → 43），不横向铺。 */
    .book-fav,
    .book-icon-btn,
    .book-overlay-primary,
    .row-status-chip,
    .shelf-batch-btn,
    .shelf-chip-x {
      position: relative;
    }
    /* 30×30 / 28×28 的图标钮：四周等量扩 */
    .book-fav::after,
    .book-icon-btn::after {
      content: "";
      position: absolute;
      inset: -8px;
    }
    /* 状态胶囊 46×21：只补高度 */
    .row-status-chip::after {
      content: "";
      position: absolute;
      inset: -12px 0;
    }
    /* 网格卡片浮层主按钮 93×29：只补高度，横向留给邻居 */
    .book-overlay-primary::after {
      content: "";
      position: absolute;
      inset: -8px 0;
    }
    /* 批量条 / 筛选胶囊的 ✕：孤立控件，直接长个儿（18px 的 ✕ 手指点不中） */
    .shelf-batch-btn {
      min-height: 34px;
      padding: 0 12px;
    }
    .shelf-chip-x {
      position: relative;
    }
    .shelf-chip-x::after {
      content: "";
      position: absolute;
      inset: -12px;
    }
  }

  /* 触屏兜底（不分断点）：极少数「平板触屏 / 桌面触屏笔电跑在手机壳里」的情况
     宽度档没匹配上，靠能力查询再兜一层。桌面鼠标环境不受影响。 */
  @media (hover: none) and (pointer: coarse) {
    .book-fav {
      opacity: 1;
      pointer-events: auto;
    }
  }
  /* ================================================================
   * 2026-11-19 P2-18：分组行的编辑 / 改色小图标（18px、hover-only）
   * ----------------------------------------------------------------
   * 它们只在 `.shelf-sb-group:hover` 时才 opacity:1 ⇒ 平板触屏（601–768px，
   * 既不在 re-phone 也不在 re-large-phone 的隐藏名单里）**永远点不到**。
   * 口径与手机档一致：触屏上不给两个 18px 的小图标，改装一个 32px 的 ⋯
   * （菜单里有重命名 / 颜色 / 删除，能力完全等价）；两个小图标直接
   * `display:none`，避免 opacity:0 但 pointer-events:auto 的「看不见却能点」暗雷。
   * ⚠️ 手机档已经在上面那条按类隐藏了，这里用能力查询兜平板 —— 两者叠加无副作用。
   * 鼠标 + 触控笔笔电（pointer: fine）不受影响，仍保留 hover 浮出。 */
  @media (hover: none) and (pointer: coarse) {
    .shelf-sb-more {
      display: inline-flex;
      width: 32px;
      height: 32px;
    }
    .shelf-sb-item.shelf-sb-group .shelf-sb-edit,
    .shelf-sb-item.shelf-sb-group .shelf-sb-colorbtn {
      display: none;
    }
  }
  /* 笔记发送目标角标（2026-10-09；2026-10-13 从 .book-meta 收进 .book-sub、右对齐）
     —— 纯展示，不响应点击。只显示已绑定，未绑定不做灰色警告。 */
  .book-note-target {
    display: inline-flex;
    align-items: center;
    margin-left: auto;
    color: var(--b3-theme-on-surface-light, #888);
    pointer-events: none; /* 不可点：只作状态标识 */
  }
  /* 2026-10-13 改版：.book-status 三态胶囊随 meta 行下线（网格卡片只留「读完」绿钉
     .book-done）；状态改档走列表视图的 .row-status-chip 与编辑弹窗。 */

  /* ---- 列表视图 ---- */
  .shelf-list {
    /* 与 .bookshelf-grid 同一套入场（见那里的说明） */
    animation: shelf-view-in var(--reword-dur-slow) var(--reword-ease);
    display: flex;
    flex-direction: column;
    padding: 6px 12px;
  }
  @keyframes shelf-view-in {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: none; }
  }
  /* 2026-10-11 B3：固定列栅格（照 demo 的八列模板）。
     列＝选择/色点 · 书名（内含小封面）· 作者 · 格式 · 进度条 · 时长 · 最近阅读 · 操作。
     表头与数据行**共用同一条模板** —— 分两处写的话，改一列要记得改两遍。 */
  .shelf-lhead,
  .shelf-row {
    display: grid;
    grid-template-columns: 26px minmax(200px, 2.4fr) minmax(90px, 1.1fr) 58px 62px minmax(96px, 1fr) 92px auto;
    align-items: center;
    gap: 12px;
  }
  /* 表头自己不承担信息，只把八列讲清楚（demo .a-lhead 的 10.5px / 大字距语言） */
  .shelf-lhead {
    padding: 0 10px 8px;
    font-size: 10.5px;
    font-weight: 650;
    letter-spacing: 0.05em;
    color: var(--b3-theme-on-surface-light, #888);
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.1));
  }
  .shelf-row {
    position: relative;
    padding: 9px 10px;
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.06));
    border-radius: 8px;
    min-width: 0;
    /* 2026-11-19 动画（B-21）：焦点环常驻但透明，只过渡颜色。
       原来 .focused 直接把 outline 从 none 切成 2px 实线 —— 按住 j/k
       连续跳行时，那圈框在「出现 / 消失」之间硬切，看起来是一阵闪烁。
       outline 不占布局（不是 border），所以常驻没有副作用。 */
    outline: 2px solid transparent;
    outline-offset: -2px;
    transition:
      background 0.15s ease,
      outline-color var(--reword-dur-fast) var(--reword-ease);
    /* 2026-11-19 动画：列表视图同样级联入场（与网格同一套节奏） */
    animation: shelf-card-in var(--reword-dur-base) var(--reword-ease) backwards;
    animation-delay: calc(var(--i, 0) * 14ms);
  }
  .shelf-row:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.04));
  }
  .shelf-row.selected {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.1));
  }
  .shelf-row.selected::before {
    content: "";
    position: absolute;
    left: 0;
    top: 6px;
    bottom: 6px;
    width: 3px;
    border-radius: 0 2px 2px 0;
    background: var(--b3-theme-primary, #378add);
  }
  /* 第 1 列：勾选框 / 色点共用一格，列数不随多选模式变化 */
  .row-lead {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .row-sel {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.2));
    background: var(--b3-theme-background, #fff);
    border-radius: 4px;
    width: 17px;
    height: 17px;
    font-size: 11px;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
    color: var(--b3-theme-primary, #378add);
    padding: 0;
  }
  .row-sel.on {
    background: var(--b3-theme-primary, #378add);
    border-color: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-primary, #fff);
  }
  /* 第 2 列：小封面 + 标题行 + 副行 */
  .row-title-line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .row-cover {
    position: relative;
    width: 30px;
    aspect-ratio: 3 / 4;
    flex-shrink: 0;
    border: none;
    border-radius: 4px;
    overflow: hidden;
    cursor: pointer;
    background: var(--reword-cover-grad, linear-gradient(160deg, #185fa5, #0c447c));
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
  }
  .row-cover-text {
    font-size: 12px;
    color: rgba(255, 255, 255, 0.92);
  }
  .row-titlecol {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .row-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .row-title {
    min-width: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--b3-theme-on-background, #333);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row-status-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.14));
    background: none;
    border-radius: 10px;
    padding: 1px 7px 1px 5px;
    font-size: 10px;
    cursor: pointer;
    flex-shrink: 0;
    color: var(--b3-theme-on-surface-light, #888);
    line-height: 1.4;
  }
  .row-status-chip::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--b3-theme-primary, #378add);
    flex-shrink: 0;
  }
  .row-status-chip.reading {
    border-color: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-background, #333);
    font-weight: 500;
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
  }
  .row-status-chip.done {
    border-color: #3aa675;
    color: #3aa675;
    background: rgba(58, 166, 117, 0.1);
  }
  .row-status-chip.done::before {
    background: #3aa675;
  }
  .row-fav {
    color: #ffc94d;
    font-size: 11px;
    flex-shrink: 0;
  }
  .row-sub {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light, #888);
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
  }
  .row-sub > * {
    flex-shrink: 0;
  }
  .row-dot {
    opacity: 0.45;
  }
  /* 第 3~7 列：作者 / 格式 / 时长 / 最近阅读（进度条另有 .row-pbar） */
  .row-author,
  .row-formatcell,
  .row-time,
  .row-lastread {
    min-width: 0;
    font-size: 11.5px;
    color: var(--b3-theme-on-surface-light, #888);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row-formatcell {
    font-size: 10.5px;
    letter-spacing: 0.03em;
  }
  /* 进度列只放条：62px 里再塞百分比两边都读不清，精确值挂 title */
  .row-pbar {
    height: 3px;
    border-radius: 2px;
    background: var(--b3-border-color, rgba(0, 0, 0, 0.12));
    overflow: hidden;
  }
  .row-pbar > i {
    display: block;
    height: 100%;
    border-radius: 2px;
    background: var(--b3-theme-primary, #378add);
  }
  .row-tag-chips {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: 6px;
  }
  .row-tag {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--b3-theme-background-light, rgba(0, 0, 0, 0.06));
    color: var(--b3-theme-on-surface-light, #888);
    white-space: nowrap;
  }
  .row-tag.more {
    background: transparent;
    padding-left: 0;
  }
  .row-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    flex-shrink: 0;
  }
  .row-btn {
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: var(--b3-theme-background, #fff);
    border-radius: 6px;
    padding: 5px 12px;
    font-size: 12px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
    transition: background 0.15s;
  }
  .row-btn.primary {
    background: var(--b3-theme-primary, #378add);
    border-color: transparent;
    color: var(--b3-theme-on-primary, #fff);
  }
  .row-btn:hover {
    filter: brightness(0.94);
  }
  .row-actions-extra {
    display: flex;
    align-items: center;
    gap: 4px;
    opacity: 0;
    transform: translateX(6px);
    transition: opacity 0.2s ease, transform 0.2s ease;
    pointer-events: none;
  }
  .shelf-row:hover .row-actions-extra {
    opacity: 1;
    transform: translateX(0);
    pointer-events: auto;
  }
  .row-icon-btn {
    width: 26px;
    height: 26px;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: var(--b3-theme-background, #fff);
    border-radius: 50%;
    font-size: 12px;
    cursor: pointer;
    color: var(--b3-theme-on-surface-light, #666);
    padding: 0;
    transition: background 0.15s, color 0.15s;
  }
  .row-icon-btn:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.06));
    color: var(--b3-theme-on-background, #333);
  }
  .row-icon-btn.danger {
    color: var(--b3-theme-error, #e24b4a);
  }
  .row-icon-btn.danger:hover {
    background: rgba(226, 75, 74, 0.08);
  }
  /* 窄面板（思源 dock 侧栏）退化成「书名 + 进度条」：次要列整列下线，
     而不是让七列各自被压到读不出来。
     用容器查询而不是 @media —— dock 里视口可以很宽，窄的是 .shelf-main 自己。 */
  @container shelf-main (max-width: 620px) {
    .shelf-lhead,
    .shelf-row {
      grid-template-columns: 26px minmax(140px, 1fr) 62px auto;
    }
    .lh-author,
    .lh-format,
    .lh-time,
    .lh-lastread,
    .row-author,
    .row-formatcell,
    .row-time,
    .row-lastread,
    .row-tag-chips,
    .row-actions-extra {
      display: none;
    }
  }
  @container shelf-main (max-width: 480px) {
    .shelf-list {
      padding: 6px 8px;
    }
    .shelf-row {
      padding: 7px 8px;
    }
    .row-cover {
      width: 26px;
    }
    /* 副行（分组 / 大小 / 标签）整条下线：这一档只保「书名 + 进度条」 */
    .row-sub {
      display: none;
    }
  }
  /* 2026-10-26 路线 A · 极小屏档（对标「思阅」SiReader 的 380 断点）：
     折叠机半屏 / iPhone SE 竖屏下再收一档内边距与封面宽度。
     2026-11-19 P1-14：内边距不能再往下压 —— 6px 上下 + 22px 封面（3:4 → 29.3px）
     算出整行约 41px，**低于 44px 的触摸下限**；手指压在两行交界处上下都点不准。
     改为上 8 / 下 8 + 封面 24px（32px 高）⇒ 行高约 48px。 */
  @container shelf-main (max-width: 400px) {
    .shelf-list {
      padding: 4px 6px;
    }
    .shelf-row {
      padding: 8px 6px;
    }
    .row-cover {
      width: 24px;
    }
    /* 2026-11-23：620 档的 `26 minmax(140,1fr) 62 auto` + gap 36 + padding 20 ≈ 364px，
       而 360dp 屏可用只有 348（320 屏只有 308）⇒ 行内容溢 8 / 48px，
       右侧「续读」与 ⋯ 直接被裁到屏幕外（实测 360：行 348 / 内容 356）。
       这一档三处一起收：
        · 书名下限 140 → 0（minmax(0,1fr)：宁可出省略号，也不许撑破行）
        · 进度列整列下线 —— 只留 40px 也救不了书名：320 屏算下来书名只剩 140，
          再装下「在读」标签就只剩 60px，退化成一个字 + 省略号（实测截图）。
          3px 高的进度条在这一档表达的信息，远不如多两个字书名。
        · gap 12 → 8
       固定部分 ≈ 24+动作区80+gap16+padding12 = 132 ⇒ 320 屏书名 176、360 屏 216。 */
    .shelf-lhead,
    .shelf-row {
      grid-template-columns: 24px minmax(0, 1fr) auto;
      gap: 8px;
    }
    .lh-progress,
    .row-pbar {
      display: none;
    }
  }

  /* ---- 分组管理弹窗 ---- */
  .group-new {
    display: flex;
    gap: 6px;
  }
  .group-new input,
  .group-rename {
    flex: 1;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    border-radius: 6px;
    padding: 5px 8px;
    font-size: 12px;
    background: var(--b3-theme-background, #fff);
    color: var(--b3-theme-on-background, #333);
    outline: none;
  }
  .group-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 200px;
    overflow-y: auto;
  }
  .group-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 6px;
    border-radius: 6px;
    background: var(--b3-theme-background-light, rgba(0, 0, 0, 0.04));
  }
  .group-name {
    flex: 1;
    font-size: 12px;
    color: var(--b3-theme-on-background, #333);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .group-count {
    font-size: 10px;
    color: var(--b3-theme-on-surface-light, #999);
    flex-shrink: 0;
  }
  .group-op {
    border: none;
    background: none;
    font-size: 11px;
    cursor: pointer;
    color: var(--b3-theme-primary, #378add);
    padding: 2px 4px;
    flex-shrink: 0;
  }
  .group-op.danger {
    color: var(--b3-theme-error, #e24b4a);
  }

  /* ---- 编辑弹窗扩展 ---- */
  .edit-panel.wide {
    width: min(360px, 92%);
  }
  .edit-scroll {
    display: flex;
    flex-direction: column;
    gap: 10px;
    overflow-y: auto;
    /* 2026-11-19 P1-17：vh → dvh。移动端 `vh` 是「最大视口」，
       键盘弹起时输入区（这里是编辑书籍信息）会被压到看不见；
       先写 vh 兜老 WebView，再写 dvh 覆盖 —— 桌面上 dvh 与 vh 等价，不受影响。 */
    max-height: 62vh;
    max-height: 62dvh;
    padding-right: 2px;
  }
  .edit-cover-row {
    display: flex;
    gap: 10px;
    align-items: flex-start;
  }
  .edit-cover-preview {
    position: relative;
    width: 62px;
    aspect-ratio: 3 / 4;
    border-radius: 6px;
    overflow: hidden;
    flex-shrink: 0;
    background: var(--reword-cover-grad, linear-gradient(160deg, #185fa5, #0c447c));
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .edit-cover-ops {
    display: flex;
    flex-direction: column;
    gap: 6px;
    align-items: flex-start;
  }
  .edit-cover-ops .book-btn {
    flex: initial;
    padding: 4px 10px;
  }
  .edit-hint {
    font-size: 10.5px;
    color: var(--b3-theme-on-surface-light, #999);
  }
  .edit-inline-check {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--b3-theme-on-background, #333);
    cursor: pointer;
    user-select: none;
  }
  .edit-seg {
    display: flex;
    gap: 3px;
  }
  .edit-seg-btn {
    flex: 1;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    background: none;
    border-radius: 6px;
    padding: 4px 0;
    font-size: 12px;
    cursor: pointer;
    color: var(--b3-theme-on-background, #333);
  }
  .edit-seg-btn.on {
    background: var(--b3-theme-primary-lightest, rgba(55, 138, 221, 0.16));
    border-color: var(--b3-theme-primary, #378add);
    color: var(--b3-theme-on-background, #333);
    font-weight: 600;
  }
  .edit-stars {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .edit-star {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 17px;
    line-height: 1;
    padding: 0 1px;
    color: var(--b3-border-color, rgba(0, 0, 0, 0.2));
  }
  .edit-star.on {
    color: #f0a93a;
  }
  .edit-star-clear {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 11px;
    color: var(--b3-theme-on-surface-light, #999);
    margin-left: 4px;
  }
  .edit-tag-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    border: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.15));
    border-radius: 6px;
    padding: 4px 6px;
    background: var(--b3-theme-background, #fff);
  }
  .edit-tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 11px;
    padding: 2px 4px 2px 7px;
    border-radius: 10px;
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    color: var(--b3-theme-on-surface-light, #888);
  }
  .edit-tag-del {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 9px;
    color: inherit;
    padding: 0 2px;
    line-height: 1;
  }
  .edit-tag-input {
    flex: 1;
    min-width: 60px;
    border: none !important;
    outline: none;
    font-size: 12px;
    background: transparent;
    color: var(--b3-theme-on-background, #333);
    padding: 2px 0 !important;
  }

  /* ================================================================
   * 深色适配（2026-10-11 B0：这里原来是一个 @media (prefers-color-scheme: dark) 块）
   * ----------------------------------------------------------------
   * 删掉它有两个原因，第二个是 bug：
   *  1. 阴影/渐变/scrim 的深浅值现在成对写在 src/reader/bookshelf-tokens.less
   *     的 :root 和 :root[data-theme-mode="dark"] 里，组件只写 var()，
   *     再在组件里补一份深色分支迟早和令牌分叉（规则 3：一个元素只属于一层）。
   *  2. `prefers-color-scheme` 问的是 **macOS 外观**，不是思源主题。
   *     思源的主题深色与否挂在 <html> 的 data-theme-mode 上（由 appearance.mode 决定）。
   *     「系统浅色 + 思源深色主题」这个常见组合下，原来那一整块**一条都不生效**：
   *     深色书架拿到的是 .12 alpha 的浅主题阴影，几乎看不见。
   *  toast 的深色底 `rgba(20,20,20,.95)` 一并删掉：P0 已把它改成 --b3-theme-surface，
   *  主题自己就是深的，再压一层是重复。
   * ================================================================ */

  /* ================================================================
   * 笔记卡片新功能引导（2026-12-16）—— 首次锚定气泡 + 入口「新」角标
   * 颜色全部走宿主 --b3-theme-* 令牌，亮/暗主题自动跟随；
   * 气泡挂 .bookshelf-view 根下（absolute，不用 fixed）：手机档 header 有
   * overflow-x:auto，挂在 header 内会被裁掉。
   * ================================================================ */
  .shelf-notes-entry,
  .shelf-hdr-more {
    position: relative;
  }
  .shelf-notes-entry--hint {
    background: var(--b3-theme-primary-lightest, rgba(90, 91, 213, 0.14));
    color: var(--b3-theme-on-background, #333);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--b3-theme-primary, #5557d0) 32%, transparent);
  }
  .shelf-new-badge {
    position: absolute;
    top: -5px;
    right: -7px;
    min-width: 17px;
    height: 15px;
    padding: 0 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 8px;
    border: 1.5px solid var(--b3-theme-background, #fff);
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--b3-theme-primary, #5557d0) 78%, #fff),
      var(--b3-theme-primary, #5557d0)
    );
    color: var(--b3-theme-on-primary, #fff);
    font-size: 9px;
    font-weight: 700;
    line-height: 1;
    letter-spacing: 0.2px;
    box-shadow: 0 2px 5px -1px color-mix(in srgb, var(--b3-theme-primary, #5557d0) 45%, transparent);
    transform-origin: center;
    pointer-events: none;
    box-sizing: border-box;
    animation: shelf-new-badge-pop 0.42s cubic-bezier(0.34, 1.56, 0.64, 1) both;
    z-index: 1;
  }
  .shelf-new-badge--more {
    top: -3px;
    right: -5px;
  }
  .shelf-new-badge::after {
    content: "";
    position: absolute;
    inset: -1px;
    border-radius: inherit;
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--b3-theme-primary, #5557d0) 42%, transparent);
    animation: shelf-new-badge-pulse 2.4s ease-out 1.2s infinite;
  }
  @keyframes shelf-new-badge-pop {
    0% { opacity: 0; transform: scale(0.3); }
    60% { opacity: 1; transform: scale(1.14); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes shelf-new-badge-pulse {
    0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--b3-theme-primary, #5557d0) 42%, transparent); }
    55%, 100% { box-shadow: 0 0 0 7px transparent; }
  }

  .notes-announce {
    position: absolute;
    z-index: 20;
    width: min(352px, calc(100% - 24px));
    box-sizing: border-box;
    padding: 16px 16px 14px;
    border-radius: 15px;
    background: var(--b3-theme-background, #fff);
    border: 1px solid color-mix(in srgb, var(--b3-theme-on-background, #333) 10%, transparent);
    color: var(--b3-theme-on-background, #1d2130);
    box-shadow:
      0 0 0 0.5px rgba(0, 0, 0, 0.04),
      0 4px 14px rgba(22, 28, 52, 0.08),
      0 18px 44px -12px rgba(22, 28, 52, 0.28);
    animation: shelf-notes-announce-in 0.3s cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  .na-arrow {
    position: absolute;
    top: -6px;
    width: 12px;
    height: 12px;
    background: var(--b3-theme-background, #fff);
    border-left: 1px solid color-mix(in srgb, var(--b3-theme-on-background, #333) 10%, transparent);
    border-top: 1px solid color-mix(in srgb, var(--b3-theme-on-background, #333) 10%, transparent);
    transform: rotate(45deg);
    border-top-left-radius: 3px;
  }
  @keyframes shelf-notes-announce-in {
    from { opacity: 0; transform: translateY(-7px) scale(0.97); }
    to { opacity: 1; transform: none; }
  }
  .na-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .na-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 8px;
    border-radius: 11px;
    background: var(--b3-theme-primary-lightest, rgba(90, 91, 213, 0.14));
    color: color-mix(in srgb, var(--b3-theme-primary, #5557d0) 78%, var(--b3-theme-on-background, #1d2130));
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.2px;
  }
  .na-pill-ico,
  .na-close-ico {
    flex: none;
  }
  .na-close {
    margin-left: auto;
    width: 24px;
    height: 24px;
    display: inline-grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: color-mix(in srgb, var(--b3-theme-on-background, #333) 55%, transparent);
    cursor: pointer;
  }
  .na-close:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    color: var(--b3-theme-on-background, #333);
  }
  .notes-announce h2 {
    margin: 0 0 4px;
    font-size: 16px;
    font-weight: 650;
    letter-spacing: -0.01em;
    line-height: 1.4;
    color: var(--b3-theme-on-background, #1d2130);
  }
  .na-desc {
    margin: 0 0 11px;
    font-size: 12.5px;
    line-height: 1.65;
    color: color-mix(in srgb, var(--b3-theme-on-background, #333) 76%, transparent);
  }
  .na-visual {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    height: 62px;
    margin-bottom: 11px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--b3-theme-on-background, #333) 4%, transparent);
    border: 1px solid color-mix(in srgb, var(--b3-theme-on-background, #333) 6%, transparent);
    overflow: hidden;
  }
  .na-mini {
    width: 74px;
    height: 42px;
    box-sizing: border-box;
    padding: 6px 7px;
    border-radius: 6px;
    background: var(--b3-theme-background, #fff);
    border: 1px solid color-mix(in srgb, var(--b3-theme-on-background, #333) 10%, transparent);
    box-shadow: 0 2px 5px -3px rgba(22, 28, 52, 0.18);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .na-mini.mid {
    transform: translateY(-3px) scale(1.04);
    border-color: color-mix(in srgb, var(--b3-theme-primary, #5557d0) 38%, transparent);
    box-shadow: 0 4px 10px -4px color-mix(in srgb, var(--b3-theme-primary, #5557d0) 32%, transparent);
  }
  .na-mini-top {
    display: flex;
    align-items: center;
    gap: 3px;
  }
  .na-mini-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--b3-theme-primary, #5a5bd5);
  }
  .na-mini-dot.c2 {
    background: #8363dd;
  }
  .na-mini-dot.c3 {
    background: #d9962f;
  }
  .na-mini-tag {
    width: 17px;
    height: 6px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--b3-theme-on-background, #333) 8%, transparent);
  }
  .na-mini-line {
    height: 3px;
    border-radius: 2px;
    background: color-mix(in srgb, var(--b3-theme-on-background, #333) 12%, transparent);
  }
  .na-mini-line.w1 {
    width: 88%;
  }
  .na-mini-line.w2 {
    width: 64%;
  }
  .na-mini-foot {
    margin-top: auto;
    display: flex;
    gap: 3px;
  }
  .na-mini-foot i {
    width: 5px;
    height: 5px;
    border-radius: 1.5px;
    background: color-mix(in srgb, var(--b3-theme-on-background, #333) 12%, transparent);
  }
  .na-foot {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .na-primary {
    height: 32px;
    padding: 0 14px;
    border: 0;
    border-radius: 8px;
    background: var(--b3-theme-primary, #5557d0);
    color: var(--b3-theme-on-primary, #fff);
    font-size: 12.5px;
    font-weight: 550;
    cursor: pointer;
    white-space: nowrap;
    box-shadow: 0 2px 6px -1px color-mix(in srgb, var(--b3-theme-primary, #5557d0) 40%, transparent);
    transition: filter var(--reword-dur-fast, 150ms) var(--reword-ease, ease);
  }
  .na-primary:hover {
    filter: brightness(1.07);
  }
  .na-ghost {
    height: 32px;
    padding: 0 10px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: color-mix(in srgb, var(--b3-theme-on-background, #333) 60%, transparent);
    font-size: 12.5px;
    cursor: pointer;
    white-space: nowrap;
  }
  .na-ghost:hover {
    background: var(--b3-list-hover, rgba(0, 0, 0, 0.05));
    color: var(--b3-theme-on-background, #333);
  }
  .na-hint {
    margin-left: auto;
    font-size: 11px;
    color: color-mix(in srgb, var(--b3-theme-on-background, #333) 38%, transparent);
    white-space: nowrap;
  }
  /* 宿主的全局 `svg{fill:currentColor}` 会压过线稿图标自带的 fill="none"（同 NotesBrowserView） */
  .notes-announce :global(svg[fill="none"]) {
    fill: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .notes-announce,
    .shelf-new-badge {
      animation: none;
    }
  }
</style>
