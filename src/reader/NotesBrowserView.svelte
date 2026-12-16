<script lang="ts">
  /**
   * 阅读器 · 笔记卡片浏览器（2026-12-16）
   * ==================================================================
   * 跨书汇总「所有划线与笔记」：左侧分组筛选 + 右侧卡片 / 表格视图。
   * 交互口径对齐 demo `demo/笔记卡片-界面demo-2026-12-15.html`：
   *  · 侧栏可收起（按钮随侧栏边缘滑到顶栏标题左侧，标题让位）；
   *  · 卡片 / 表格切换、排序、搜索高亮、筛选 chips、空态重置；
   *  · 双击笔记就地编辑（Ctrl/⌘+Enter 保存、Esc 取消、失焦保存）；
   *  · 删除可撤销、复制原文、独立新建笔记弹窗；
   *  · 窄屏侧栏变抽屉。
   *
   * 依赖倒置：不直接读插件、不直接开阅读 Tab —— 由控制器注入
   * `store`（书架）与 `onOpenAnnotation`（跳原文）。
   */
  import { onMount, onDestroy, tick } from "svelte";
  import { t } from "../i18n/index.ts";
  import { viewport } from "../core/viewport-store.ts";
  import type { BookshelfStore, BookMeta } from "./bookshelf-store";
  import type { AnnotationItem } from "../annotation/annotation-store.ts";
  import { getAnnotationStore } from "../annotation/store-singleton.ts";
  import { renderAnnotationHTML } from "../annotation/whale-renderer.ts";
  import { patchInlineMarks } from "../annotation/note-md.ts";
  import { copyText } from "../core/clipboard.ts";
  import { SEL_ICONS } from "./sel-icons.generated.ts";
  import {
    NOTES_COLORS,
    NOTES_TIME_KEYS,
    NOTES_SOURCE_KEYS,
    NOTES_STATUS_KEYS,
    NOTES_STYLE_KEYS,
    NOTES_SORT_LABELS,
    NOTES_SORT_KEYS,
    NOTES_DIMS,
    defaultNotesFilter,
    defaultDirForSort,
    buildNoteCards,
    filterNotesCards,
    allFacets,
    activeFilterCount,
    colorHexOf,
    canOpenSource,
    type NoteCard,
    type NotesFilterState,
    type NotesDim,
    type NotesSortKey,
    type NotesColorKey,
    type NotesTimeBucket,
    type NotesTypeKey,
    type NotesView,
  } from "./notes-filter.ts";
  import {
    NOTES_SIDE_DEFAULT,
    NOTES_SIDE_MIN,
    NOTES_SIDE_MAX,
    clampSideWidth,
    readNotesPrefs,
    writeNotesPrefs,
  } from "./notes-prefs.ts";

  export let store: BookshelfStore;
  export let onOpenAnnotation: (ann: AnnotationItem) => void;
  export let onClose: (() => void) | undefined = undefined;

  const annStore = getAnnotationStore();

  /* ---------- 文案表（中文即 key，英文走 t 查表） ---------- */
  const TYPE_LABEL: Record<NotesTypeKey, string> = { highlight: t("划线"), note: t("笔记") };
  const STYLE_LABEL: Record<string, string> = {
    highlight: t("高亮"),
    solid: t("直线"),
    wavy: t("波浪"),
  };
  const TIME_LABEL: Record<NotesTimeBucket, string> = {
    today: t("今天"),
    d7: t("近 7 天"),
    d30: t("近 30 天"),
    older: t("更早"),
  };
  const SOURCE_LABEL: Record<string, string> = { manual: t("手写"), ai: t("AI") };
  const STATUS_LABEL: Record<string, string> = {
    unread: t("想读"),
    reading: t("在读"),
    finished: t("读完"),
  };

  /* 分组图标（静态可信 SVG，仅用于侧栏层级区分）：书库 = 书脊图标；标记样式 = 三种下划线形态 */
  const BOOK_GLYPH = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 2.5h7.2a2 2 0 0 1 2 2V13H5a2 2 0 0 1-2-2V2.5z"/><path d="M3 11a2 2 0 0 1 2-2h7.2"/></svg>`;
  const STYLE_GLYPH: Record<string, string> = {
    highlight: `<svg viewBox="0 0 16 10" width="14" height="9" aria-hidden="true"><rect x="1" y="1" width="14" height="8" rx="2" fill="currentColor" opacity=".34"/><rect x="1" y="6" width="14" height="3" rx="1.5" fill="currentColor"/></svg>`,
    solid: `<svg viewBox="0 0 16 10" width="14" height="9" aria-hidden="true"><path d="M2 5h12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
    wavy: `<svg viewBox="0 0 16 10" width="14" height="9" aria-hidden="true"><path d="M1.5 5.5c1.4-2.4 2.8-2.4 4.2 0s2.8 2.4 4.2 0 2.8-2.4 4.2 0" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  };

  /* 表格 6 列（对齐改版方案：原文/笔记合并、标记合并颜色+样式、操作图标化） */
  const TABLE_HEAD: { key: NotesSortKey | "act"; label: string }[] = [
    { key: "length", label: t("原文 / 笔记") },
    { key: "book", label: t("书库") },
    { key: "style", label: t("标记") },
    { key: "type", label: t("类型") },
    { key: "created", label: t("时间") },
    { key: "act", label: t("操作") },
  ];

  /* ---------- 状态 ---------- */
  const initialPrefs = readNotesPrefs();
  let state: NotesFilterState = {
    ...defaultNotesFilter(),
    sort: initialPrefs.sort,
    dir: initialPrefs.dir,
    view: initialPrefs.view,
  };
  let collapsed = initialPrefs.collapsed;
  let sideWidth = clampSideWidth(initialPrefs.sideWidth);
  let resizing = false;
  let resizeOrigin = { x: 0, w: 0 };
  let drawerOpen = false;
  let prefsReady = false;
  let queryText = state.q;
  let qTimer: ReturnType<typeof setTimeout> | null = null;
  let scrolled = false;
  let settled = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  let anns: AnnotationItem[] = annStore.getAll();
  let books: BookMeta[] = [];
  let rootEl: HTMLDivElement;

  /* ---------- 数据订阅 ---------- */
  const unsubAnn = annStore.subscribe(() => {
    anns = annStore.getAll();
  });
  const unsubBooks = store.subscribe((v) => {
    books = v || [];
  });

  $: bookMap = new Map(books.map((b) => [b.id, b]));
  $: cards = buildNoteCards(anns, (id) => bookMap.get(id));
  $: list = filterNotesCards(cards, state);
  $: facets = allFacets(cards, state);
  $: narrow = $viewport.width <= 900;
  $: isPhone = $viewport.breakpoint === "phone" || $viewport.breakpoint === "largePhone";
  $: collapsedActive = collapsed && !narrow;
  $: filterCount = activeFilterCount(state);
  $: chips = buildChips(state, bookMap);
  $: groups = buildGroups(cards, facets, bookMap);
  $: bookCount = new Set(cards.map((c) => c.bookId)).size;
  $: bookTotal = Object.values(facets.book).reduce((a, b) => a + b, 0);

  /* 保存界面偏好（cookie）；拖拽分隔条期间不落盘，松手后再写 */
  $: if (prefsReady && !resizing) {
    writeNotesPrefs({ view: state.view, collapsed, sort: state.sort, dir: state.dir, sideWidth });
  }

  function colorName(key: NotesColorKey): string {
    const c = NOTES_COLORS.find((x) => x.key === key);
    return c ? t(c.name) : "";
  }

  /* ---------- 筛选 / 排序 / 视图 ---------- */
  function pick(dim: NotesDim, key: string) {
    const next = state[dim] === key ? "all" : key;
    state = { ...state, [dim]: next } as NotesFilterState;
    if (narrow) drawerOpen = false;
  }
  function resetDim(dim: NotesDim) {
    state = { ...state, [dim]: "all" } as NotesFilterState;
  }
  function resetFilters() {
    clearQuery();
    state = { ...defaultNotesFilter(), sort: state.sort, dir: state.dir, view: state.view };
  }
  function removeChip(dim: NotesDim | "q") {
    if (dim === "q") clearQuery();
    else state = { ...state, [dim]: "all" } as NotesFilterState;
  }
  /* 搜索输入防抖 120ms：连续键入不逐键重建卡片；清空/切换筛选时立即同步 */
  function clearQuery() {
    if (qTimer) {
      clearTimeout(qTimer);
      qTimer = null;
    }
    queryText = "";
    if (state.q) state = { ...state, q: "" };
  }
  function onSearchInput(e: Event) {
    queryText = (e.currentTarget as HTMLInputElement).value;
    if (qTimer) clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      qTimer = null;
      if (state.q !== queryText) state = { ...state, q: queryText };
    }, 120);
  }
  function changeSort(key: NotesSortKey) {
    state = { ...state, sort: key, dir: defaultDirForSort(key) };
  }
  function toggleSort(key: NotesSortKey) {
    if (state.sort === key) state = { ...state, dir: state.dir === "desc" ? "asc" : "desc" };
    else state = { ...state, sort: key, dir: defaultDirForSort(key) };
  }
  function toggleDir() {
    state = { ...state, dir: state.dir === "desc" ? "asc" : "desc" };
  }
  function setView(view: NotesView) {
    state = { ...state, view };
  }
  function onSortSelect(e: Event) {
    changeSort((e.currentTarget as HTMLSelectElement).value as NotesSortKey);
  }
  function onHeadSort(key: NotesSortKey | "act") {
    if (key === "act") return;
    toggleSort(key);
  }
  function toggleSidebar() {
    collapsed = !collapsed;
  }

  /* ---------- 侧栏宽度拖拽（分隔条） ---------- */
  let resizeEl: HTMLElement | null = null;
  let resizePointerId: number | null = null;
  /* move/up/cancel 挂 window：setPointerCapture 失败或在旧 webview 不生效时仍能跟手；
   * 拖拽结束后由 stopResize 统一解绑，lostpointercapture 也收口。 */
  function hookResizeWindow(on: boolean) {
    const bind = on
      ? window.addEventListener.bind(window)
      : window.removeEventListener.bind(window);
    bind("pointermove", onResizeMove as EventListener);
    bind("pointerup", endResize as EventListener);
    bind("pointercancel", endResize as EventListener);
  }
  function startResize(e: PointerEvent) {
    if (e.button !== 0 || narrow || collapsedActive) return;
    resizing = true;
    resizeOrigin = { x: e.clientX, w: sideWidth };
    resizeEl = e.currentTarget as HTMLElement;
    resizePointerId = e.pointerId;
    hookResizeWindow(true);
    try {
      resizeEl.setPointerCapture(e.pointerId);
    } catch { /* 捕获失败无妨：window 级监听兜底 */ }
    e.preventDefault();
  }
  function onResizeMove(e: PointerEvent) {
    if (!resizing) return;
    sideWidth = clampSideWidth(resizeOrigin.w + (e.clientX - resizeOrigin.x));
  }
  function stopResize() {
    if (!resizing) return;
    resizing = false;
    hookResizeWindow(false);
    try {
      if (resizeEl && resizePointerId !== null) resizeEl.releasePointerCapture(resizePointerId);
    } catch { /* 忽略 */ }
    resizeEl = null;
    resizePointerId = null;
  }
  function endResize(_e?: PointerEvent) {
    stopResize();
  }
  function resetSideWidth() {
    sideWidth = NOTES_SIDE_DEFAULT;
  }
  function onResizeKey(e: KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    sideWidth = clampSideWidth(sideWidth + (e.key === "ArrowLeft" ? -16 : 16));
  }

  interface FilterOption {
    key: string;
    label: string;
    count: number;
    hex?: string;
  }
  interface FilterGroup {
    dim: NotesDim;
    title: string;
    options: FilterOption[];
    /** 选项少的维度用胶囊横排，与「书库 / 颜色」的列表行拉开层级 */
    inline?: boolean;
  }

  function buildGroups(
    cardList: NoteCard[],
    f: Record<NotesDim, Record<string, number>>,
    bm: Map<string, BookMeta>,
  ): FilterGroup[] {
    const bookIds = [...new Set(cardList.map((c) => c.bookId))];
    bookIds.sort(
      (a, b) =>
        (f.book[b] || 0) - (f.book[a] || 0) ||
        String(bm.get(a)?.title || a).localeCompare(String(bm.get(b)?.title || b)),
    );
    return [
      {
        dim: "book",
        title: t("书库"),
        options: bookIds.map((id) => ({
          key: id,
          label: bm.get(id)?.title || id,
          count: f.book[id] || 0,
        })),
      },
      {
        dim: "type",
        title: t("卡片类型"),
        inline: true,
        options: (["highlight", "note"] as NotesTypeKey[]).map((k) => ({
          key: k,
          label: TYPE_LABEL[k],
          count: f.type[k] || 0,
        })),
      },
      {
        dim: "style",
        title: t("标记样式"),
        inline: true,
        options: NOTES_STYLE_KEYS.map((k) => ({
          key: k,
          label: STYLE_LABEL[k],
          count: f.style[k] || 0,
        })),
      },
      {
        dim: "color",
        title: t("标记颜色"),
        options: NOTES_COLORS.map((c) => ({
          key: c.key,
          label: t(c.name),
          count: f.color[c.key] || 0,
          hex: c.hex,
        })),
      },
      {
        dim: "time",
        title: t("时间"),
        inline: true,
        options: NOTES_TIME_KEYS.map((k) => ({
          key: k,
          label: TIME_LABEL[k],
          count: f.time[k] || 0,
        })),
      },
      {
        dim: "source",
        title: t("来源"),
        inline: true,
        options: NOTES_SOURCE_KEYS.map((k) => ({
          key: k,
          label: SOURCE_LABEL[k],
          count: f.source[k] || 0,
        })),
      },
      {
        dim: "status",
        title: t("书籍状态"),
        inline: true,
        options: NOTES_STATUS_KEYS.map((k) => ({
          key: k,
          label: STATUS_LABEL[k],
          count: f.status[k] || 0,
        })),
      },
    ];
  }

  function pad2(n: number): string {
    return n < 10 ? "0" + n : "" + n;
  }
  /** 卡片/表格日期：今天 / 同一年 MM-DD / 跨年 YYYY-MM-DD */
  function fmtDate(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return String(iso || "").slice(0, 10);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return t("今天");
    const sameYear = d.getFullYear() === now.getFullYear();
    return (sameYear ? "" : d.getFullYear() + "-") + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }
  function fullDate(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return String(iso || "");
    return (
      d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
      " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes())
    );
  }

  interface Chip {
    dim: NotesDim | "q";
    text: string;
    color?: NotesColorKey;
  }
  function buildChips(st: NotesFilterState, bm: Map<string, BookMeta>): Chip[] {
    const out: Chip[] = [];
    for (const d of NOTES_DIMS) {
      const v = st[d];
      if (v === "all") continue;
      if (d === "book") {
        out.push({ dim: d, text: bm.get(v)?.title || v });
      } else if (d === "type") {
        out.push({ dim: d, text: TYPE_LABEL[v as NotesTypeKey] || v });
      } else if (d === "style") {
        out.push({ dim: d, text: STYLE_LABEL[v] || v });
      } else if (d === "color") {
        out.push({ dim: d, text: colorName(v as NotesColorKey), color: v as NotesColorKey });
      } else if (d === "time") {
        out.push({ dim: d, text: TIME_LABEL[v as NotesTimeBucket] || v });
      } else if (d === "source") {
        out.push({ dim: d, text: SOURCE_LABEL[v] || v });
      } else if (d === "status") {
        out.push({ dim: d, text: STATUS_LABEL[v] || v });
      } else {
        out.push({ dim: d, text: String(v) });
      }
    }
    const q = st.q.trim();
    if (q) out.push({ dim: "q", text: t("搜索：{q}", { q }) });
    return out;
  }

  /* ---------- 搜索高亮（纯文本） ---------- */
  function escHtml(s: string): string {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c] as string));
  }
  function markHtml(text: string, q: string): string {
    const raw = String(text == null ? "" : text);
    const query = (q || "").trim();
    if (!query) return escHtml(raw);
    const lower = raw.toLowerCase();
    const ql = query.toLowerCase();
    let out = "";
    let i = 0;
    let idx = -1;
    while ((idx = lower.indexOf(ql, i)) !== -1) {
      out += escHtml(raw.slice(i, idx)) + "<mark>" + escHtml(raw.slice(idx, idx + ql.length)) + "</mark>";
      i = idx + ql.length;
    }
    return out + escHtml(raw.slice(i));
  }

  /* 笔记 HTML 缓存：同一条笔记（id + 内容）不重复走 Lute；上限 800 防无限增长 */
  const noteHtmlCache = new Map<string, string>();
  function noteHtml(it: NoteCard): string {
    const key = it.id + "\u0000" + it.note;
    const hit = noteHtmlCache.get(key);
    if (hit !== undefined) return hit;
    const html = renderAnnotationHTML(it.note);
    if (noteHtmlCache.size >= 800) noteHtmlCache.clear();
    noteHtmlCache.set(key, html);
    return html;
  }

  /* ---------- 跳转 / 复制 / 删除 ---------- */
  let clickTimer: ReturnType<typeof setTimeout> | null = null;

  function openSource(it: NoteCard) {
    if (!canOpenSource(it)) {
      showToast(t("独立笔记没有原文位置"));
      return;
    }
    const ann = annStore.get(it.id);
    if (!ann) {
      showToast(t("这条批注已不存在"));
      return;
    }
    try {
      onOpenAnnotation(ann);
    } catch (e) {
      console.warn("[RE 阅读器] 打开批注原文失败", e);
      showToast(t("无法打开原文"));
    }
  }
  /* 单击卡片空白/引文打开原文：320ms 延迟等双击落定（系统双击阈值约 500ms，
   * 原来的 220ms 会把慢双击打断跳走）；笔记正文区（可选中复制 / 双击编辑）与
   * 拖选文本后都不触发；e.detail > 1 是双击第二击，直接放弃并撤掉定时器。 */
  function onCardClick(e: MouseEvent, it: NoteCard) {
    if (e.detail > 1) {
      if (clickTimer) {
        clearTimeout(clickTimer);
        clickTimer = null;
      }
      return;
    }
    const el = e.target as HTMLElement | null;
    if (el?.closest("[data-act], textarea, button, input, select, .note-edit, .note-wrap")) return;
    if (editingId) return;
    if ((window.getSelection()?.toString() || "").trim()) return;
    if (clickTimer) clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      clickTimer = null;
      openSource(it);
    }, 320);
  }
  /* 卡片点击用 Svelte action 挂原生监听（不走模板 on:click）：卡片根 <article> 内嵌多个
   * 操作按钮，不能再给它 role="link"（编译 a11y 告警 + 嵌套交互语义）；键盘入口由卡内按钮承担。 */
  function cardClick(node: HTMLElement, it: NoteCard) {
    const onClick = (e: MouseEvent) => onCardClick(e, it);
    node.addEventListener("click", onClick);
    return {
      update(next: NoteCard) {
        it = next;
      },
      destroy() {
        node.removeEventListener("click", onClick);
      },
    };
  }
  function onCardNoteDblClick(e: MouseEvent, it: NoteCard) {
    e.stopPropagation();
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = null;
    }
    void startEdit(it);
  }
  async function copyCard(it: NoteCard) {
    const text = it.selected || it.notePlain || "";
    if (!text) return;
    try {
      const ok = await copyText(text);
      showToast(ok ? (it.selected ? t("已复制原文") : t("已复制笔记")) : t("复制失败"));
    } catch (e) {
      console.warn(e);
      showToast(t("复制失败"));
    }
  }
  async function removeCard(it: NoteCard) {
    try {
      const ok = await annStore.remove(it.id);
      if (!ok) {
        showToast(t("删除失败"));
        return;
      }
      if (editingId === it.id) editingId = null;
      showToast(t("已删除这条笔记卡片"), t("撤销"), () => {
        void annStore.restore(it.id).then((r) => showToast(r ? t("已恢复") : t("恢复失败")));
      });
    } catch (e) {
      console.warn(e);
      showToast(t("删除失败"));
    }
  }

  /* ---------- 就地编辑 ---------- */
  let editingId: string | null = null;
  let editText = "";

  async function startEdit(it: NoteCard) {
    const ann = annStore.get(it.id);
    if (!ann) {
      showToast(t("这条批注已不存在"));
      return;
    }
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = null;
    }
    // 正在编辑另一条：先落盘再切换
    if (editingId && editingId !== it.id) await commitEdit();
    editingId = it.id;
    editText = it.note;
    await tick();
    const ta = rootEl?.querySelector("textarea.inline-note") as HTMLTextAreaElement | null;
    if (ta) {
      try {
        ta.focus();
        const n = ta.value.length;
        ta.setSelectionRange(n, n);
      } catch { /* 忽略 */ }
    }
  }
  function cancelEdit() {
    editingId = null;
  }
  async function commitEdit() {
    const id = editingId;
    if (!id) return;
    editingId = null;
    const next = editText.trim();
    const prev = annStore.get(id);
    if (!prev) return;
    const prevNorm = String(prev.note || "").trim();
    if (next === prevNorm) return;
    try {
      await annStore.upsert({ id, note: next });
      showToast(next ? t("笔记已保存") : t("笔记已清空"));
    } catch (e) {
      console.warn("[RE 阅读器] 保存笔记失败", e);
      showToast(t("保存失败"));
    }
  }
  function onEditKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      void commitEdit();
    }
  }

  /* ---------- 新建独立笔记 ---------- */
  let newOpen = false;
  let newBookId = "";
  let newText = "";

  function openNewNote() {
    const first = cards[0]?.bookId || "";
    const initial = bookMap.has(first) ? first : books[0]?.id || "";
    // 没有任何可选书籍（空书架）：弹窗里下拉为空、保存恒禁用，直接提示
    if (!initial) {
      showToast(t("请先在书架添加书籍"));
      return;
    }
    newBookId = initial;
    newText = "";
    newOpen = true;
    void tick().then(() => {
      const ta = rootEl?.querySelector("#notesNewText") as HTMLTextAreaElement | null;
      ta?.focus();
    });
  }
  function closeNew() {
    newOpen = false;
  }
  async function saveNewNote() {
    const text = newText.trim();
    if (!text || !newBookId) return;
    try {
      const b = bookMap.get(newBookId);
      await annStore.upsert({
        blockId: `book:${newBookId}`,
        docId: `book:${newBookId}`,
        bookId: newBookId,
        sentence: "",
        selectedText: "",
        note: text,
        origin: "manual",
        type: "annotate",
        bookType: (b?.format as any) || undefined,
      });
      newOpen = false;
      newText = "";
      showToast(t("已创建独立笔记"));
    } catch (e) {
      console.warn("[RE 阅读器] 创建独立笔记失败", e);
      showToast(t("创建失败"));
    }
  }

  /* ---------- Toast ---------- */
  let toast: { msg: string; actionLabel: string; action: (() => void) | null } = {
    msg: "",
    actionLabel: "",
    action: null,
  };
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  function showToast(msg: string, actionLabel = "", action: (() => void) | null = null, ms = 4500) {
    if (toastTimer) clearTimeout(toastTimer);
    toast = { msg, actionLabel, action };
    toastTimer = setTimeout(() => {
      toast = { msg: "", actionLabel: "", action: null };
      toastTimer = null;
    }, ms);
  }
  function runToastAction() {
    const fn = toast.action;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    toast = { msg: "", actionLabel: "", action: null };
    try {
      fn?.();
    } catch (e) {
      console.warn(e);
    }
  }

  /* ---------- 行内修补（Lute 对弯引号旁的 ** 会吐字面星号） ---------- */
  $: if (list.length || editingId || newOpen) {
    void tick().then(() => {
      if (!rootEl) return;
      rootEl.querySelectorAll(".notes-note-html").forEach((el) => patchInlineMarks(el as HTMLElement));
    });
  }

  /* ---------- 全局键盘 ---------- */
  function onWindowKeydown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (newOpen) {
        newOpen = false;
        return;
      }
      if (narrow && drawerOpen) {
        drawerOpen = false;
        return;
      }
      if (editingId) return; // textarea 自己处理
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ae.classList.contains("notes-search") && (state.q || queryText)) {
        clearQuery();
        return;
      }
    } else if (e.key === "/") {
      if (narrow && drawerOpen) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      if (newOpen) return;
      e.preventDefault();
      const inp = rootEl?.querySelector("input.notes-search") as HTMLInputElement | null;
      inp?.focus();
    }
  }

  function onContentScroll(e: Event) {
    scrolled = (e.currentTarget as HTMLElement).scrollTop > 6;
  }

  onMount(() => {
    prefsReady = true;
    window.addEventListener("keydown", onWindowKeydown);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      settled = true;
    }, 520);
  });

  onDestroy(() => {
    try { unsubAnn?.(); } catch { /* 忽略 */ }
    try { unsubBooks?.(); } catch { /* 忽略 */ }
    window.removeEventListener("keydown", onWindowKeydown);
    if (clickTimer) clearTimeout(clickTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (qTimer) clearTimeout(qTimer);
    if (settleTimer) clearTimeout(settleTimer);
    stopResize();
  });
</script>

<div
  class="notes-app"
  class:sidebar-collapsed={collapsedActive}
  class:narrow
  class:is-phone={isPhone}
  class:resizing
  style="--side-full:{sideWidth}px"
  bind:this={rootEl}
>
  <div class="notes-mask" class:show={narrow && drawerOpen} on:click={() => (drawerOpen = false)}></div>

  <aside class="notes-sidebar" class:open={narrow && drawerOpen} aria-label={t("筛选")}>
    <div class="notes-sidebar-inner">
      <div class="brand-row">
        <div class="brand-mark" aria-hidden="true">{@html BOOK_GLYPH}</div>
        <div class="brand-text">
          <strong>{t("笔记卡片")}</strong>
          <span>{t("{n} 条批注 / {b} 本书", { n: cards.length, b: bookCount })}</span>
        </div>
        <div class="brand-actions">
          {#if onClose}
            <button
              class="icon-btn sidebar-close"
              type="button"
              aria-label={t("退出笔记卡片")}
              title={t("退出笔记卡片")}
              on:click={() => onClose?.()}
            >{@html SEL_ICONS.cancel}</button>
          {/if}
        </div>
      </div>

      <div class="side-scroll">
        {#each groups as g (g.dim)}
          <section class="notes-group" data-dim={g.dim}>
            <div class="sec-head">
              <h3>{g.title}</h3>
              {#if state[g.dim] !== "all"}
                <button class="sec-clear" type="button" on:click={() => resetDim(g.dim)}>{t("清除")}</button>
              {/if}
            </div>
            <div
              class="group-items"
              class:inline={g.inline}
              class:grid={g.dim === "color" || g.dim === "time"}
            >
              {#if g.dim === "book"}
                <button
                  type="button"
                  class="notes-filter book-row"
                  class:active={state.book === "all"}
                  title={t("全部书库")}
                  on:click={() => resetDim("book")}
                >
                  <span class="book-ico book-glyph" aria-hidden="true">{@html BOOK_GLYPH}</span>
                  <span class="filter-label">{t("全部书库")}</span>
                  <span class="filter-num">{bookTotal}</span>
                </button>
              {/if}
              {#each g.options as o (o.key)}
                <button
                  type="button"
                  class="notes-filter"
                  class:book-row={g.dim === "book"}
                  class:active={state[g.dim] === o.key}
                  data-dim={g.dim}
                  data-key={o.key}
                  title={o.label}
                  disabled={o.count === 0 && state[g.dim] !== o.key}
                  on:click={() => pick(g.dim, o.key)}
                >
                  {#if g.dim === "book"}<span class="book-ico book-glyph" aria-hidden="true">{@html BOOK_GLYPH}</span>{/if}
                  {#if g.dim === "color"}<i class="dot" data-c={o.key}></i>{/if}
                  {#if g.dim === "type" && o.key === "note"}<span class="chip-ico" aria-hidden="true">{@html SEL_ICONS.edit}</span>{/if}
                  {#if g.dim === "style"}<span class="style-glyph" aria-hidden="true">{@html STYLE_GLYPH[o.key] || ""}</span>{/if}
                  <span class="filter-label">{o.label}</span>
                  <span class="filter-num">{o.count}</span>
                </button>
              {/each}
            </div>
          </section>
        {/each}
      </div>
    </div>
  </aside>

  <!-- 筛选栏 / 卡片区之间的拖拽分隔条（悬停/拖拽时亮出中线） -->
  {#if !narrow && !collapsedActive}
    <div
      class="notes-resizer"
      class:dragging={resizing}
      role="slider"
      aria-orientation="vertical"
      aria-label={t("拖动调整筛选栏宽度")}
      aria-valuenow={sideWidth}
      aria-valuemin={NOTES_SIDE_MIN}
      aria-valuemax={NOTES_SIDE_MAX}
      tabindex="0"
      title={t("拖动调整宽度，双击恢复默认")}
      on:pointerdown={startResize}
      on:lostpointercapture={stopResize}
      on:dblclick={resetSideWidth}
      on:keydown={onResizeKey}
    ><span class="resizer-bar" aria-hidden="true"></span></div>
  {/if}

  <!-- 侧栏收起 / 展开把手：展开时在侧栏右上，收起后浮到主区左上 -->
  <button
    class="notes-sidebar-toggle"
    type="button"
    title={collapsedActive ? t("展开筛选栏") : t("收起筛选栏")}
    aria-label={collapsedActive ? t("展开筛选栏") : t("收起筛选栏")}
    aria-expanded={String(!collapsedActive)}
    on:click={toggleSidebar}
  ><span class="chev" aria-hidden="true">{@html SEL_ICONS.chevronRight}</span></button>

  <main class="notes-main">
    <header class="notes-topbar" class:scrolled>
      <div class="topbar-inner">
        <div class="title-wrap">
          <h1>{t("笔记卡片")}</h1>
          <span class="count-pill" class:filtering={filterCount > 0}>
            {#if filterCount > 0}
              {t("筛选后 {m} / 共 {n} 条", { m: list.length, n: cards.length })}
            {:else}
              {t("共 {n} 条", { n: cards.length })}
            {/if}
          </span>
        </div>
        <div class="notes-toolbar">
          {#if narrow}
            <button class="btn ghost notes-filter-toggle" type="button" on:click={() => (drawerOpen = true)}>
              <span>{t("筛选")}</span>
              {#if filterCount > 0}<span class="filter-badge">{filterCount}</span>{/if}
            </button>
          {/if}
          <div class="search">
            <span class="search-ico" aria-hidden="true">{@html SEL_ICONS.search}</span>
            <input
              class="notes-search"
              placeholder={t("搜索原文、笔记、书名…")}
              aria-label={t("搜索")}
              value={queryText}
              on:input={onSearchInput}
            />
            {#if queryText}
              <button class="search-clear" type="button" aria-label={t("清空搜索")} title={t("清空搜索")} on:click={clearQuery}>{@html SEL_ICONS.cancel}</button>
            {/if}
          </div>
          <button class="btn primary new-btn" type="button" on:click={openNewNote}>
            <span class="btn-ico" aria-hidden="true">{@html SEL_ICONS.add}</span>
            {t("新建笔记")}
          </button>
          <div class="sel-wrap">
            <select class="notes-select" aria-label={t("排序字段")} value={state.sort} on:change={onSortSelect}>
              {#each NOTES_SORT_KEYS as k (k)}
                <option value={k}>{t("按{what}", { what: t(NOTES_SORT_LABELS[k]) })}</option>
              {/each}
            </select>
            <span class="sel-arrow" aria-hidden="true">{@html SEL_ICONS.chevronDown}</span>
          </div>
          <button
            class="icon-btn dir-btn"
            type="button"
            title={state.dir === "desc" ? t("当前降序，点击切换升序") : t("当前升序，点击切换降序")}
            aria-label={state.dir === "desc" ? t("当前降序，点击切换升序") : t("当前升序，点击切换降序")}
            on:click={toggleDir}
          >{@html state.dir === "desc" ? SEL_ICONS.sortDesc : SEL_ICONS.sortAsc}</button>
          <div class="seg view-toggle" role="group">
            <button type="button" class:active={state.view === "card"} aria-pressed={String(state.view === "card")} on:click={() => setView("card")}>
              <span class="btn-ico" aria-hidden="true">{@html SEL_ICONS.gridView}</span>{t("卡片")}
            </button>
            <button type="button" class:active={state.view === "table"} aria-pressed={String(state.view === "table")} on:click={() => setView("table")}>
              <span class="btn-ico" aria-hidden="true">{@html SEL_ICONS.listView}</span>{t("表格")}
            </button>
          </div>
        </div>
      </div>
      {#if chips.length}
        <div class="filter-bar show">
          <span class="bar-label">{t("当前筛选")}</span>
          {#each chips as c (c.dim)}
            <span class="fchip">
              {#if c.color}<i class="dot" data-c={c.color}></i>{/if}
              <span>{c.text}</span>
              <button
                type="button"
                class="fchip-x"
                aria-label={t("移除筛选")}
                title={t("移除筛选")}
                on:click={() => removeChip(c.dim)}
              >{@html SEL_ICONS.cancel}</button>
            </span>
          {/each}
          <button class="clear-all" type="button" on:click={resetFilters}>{t("清除全部")}</button>
        </div>
      {/if}
    </header>

    <div class="notes-content" on:scroll={onContentScroll}>
      {#if !list.length}
        <div class="empty">
          <div class="empty-art" aria-hidden="true">{@html SEL_ICONS.search}</div>
          <h3>{t("没有找到匹配的笔记")}</h3>
          <p>{t("换一个关键词，或者清掉部分筛选条件再试试。")}</p>
          <button class="btn ghost" type="button" disabled={filterCount === 0} on:click={resetFilters}>{t("清除全部筛选")}</button>
        </div>
      {:else if state.view === "card"}
        <div class="cards" class:settled>
          {#each list as it (it.id)}
            <article
              class="note-card"
              class:note-only={it.noteOnly}
              class:has-note={it.hasNote}
              use:cardClick={it}
            >
              <div class="card-top">
                <span class="tag tag-color" data-color={it.color}>
                  <i class="dot" data-c={it.color}></i>{colorName(it.color)}
                </span>
                <span class="tag tag-style">{STYLE_LABEL[it.style] || t("高亮")}</span>
                {#if it.noteOnly}
                  <span class="tag tag-note">{t("独立笔记")}</span>
                {:else if it.hasNote}
                  <span class="tag tag-note">{TYPE_LABEL.note}</span>
                {/if}
                <time class="card-date" title={fullDate(it.createdAt)}>{fmtDate(it.createdAt)}</time>
              </div>

              {#if !it.noteOnly}
                <p class="card-excerpt">{@html markHtml(it.selected || t("（无文本）"), state.q)}</p>
              {/if}

              {#if editingId === it.id}
                <div class="note-edit" on:click|stopPropagation on:dblclick|stopPropagation>
                  <textarea
                    class="inline-note"
                    bind:value={editText}
                    aria-label={t("笔记内容")}
                    on:keydown={onEditKeydown}
                    on:blur={() => void commitEdit()}
                    on:mousedown|stopPropagation
                    on:click|stopPropagation
                  ></textarea>
                  <div class="inline-hint">{t("Ctrl/⌘ + Enter 保存 · Esc 取消")}</div>
                </div>
              {:else if it.hasNote}
                <div class="note-wrap" title={t("双击编辑笔记")} on:dblclick={(e) => onCardNoteDblClick(e, it)}>
                  <div class="notes-note-html">{@html noteHtml(it)}</div>
                </div>
              {/if}

              <div class="card-foot">
                <span class="book-ref" title={it.bookTitle}>
                  <span class="book-ico" aria-hidden="true">{@html BOOK_GLYPH}</span>
                  <span class="book-name-text">{@html markHtml(it.bookShort, state.q)}</span>
                </span>
                <div class="card-actions">
                  <button
                    type="button"
                    class="act"
                    data-act="note"
                    title={it.hasNote ? t("编辑笔记") : t("添加笔记")}
                    aria-label={it.hasNote ? t("编辑笔记") : t("添加笔记")}
                    on:click|stopPropagation={() => void startEdit(it)}
                  >{@html SEL_ICONS.edit}</button>
                  {#if !it.noteOnly}
                    <button
                      type="button"
                      class="act"
                      data-act="open"
                      title={t("打开原文")}
                      aria-label={t("打开原文")}
                      on:click|stopPropagation={() => openSource(it)}
                    >{@html SEL_ICONS.bookFallback}</button>
                  {/if}
                  <button
                    type="button"
                    class="act"
                    data-act="copy"
                    title={t("复制")}
                    aria-label={t("复制")}
                    on:click|stopPropagation={() => void copyCard(it)}
                  >{@html SEL_ICONS.copy}</button>
                  <button
                    type="button"
                    class="act danger"
                    data-act="del"
                    title={t("删除")}
                    aria-label={t("删除")}
                    on:click|stopPropagation={() => void removeCard(it)}
                  >{@html SEL_ICONS.trash}</button>
                </div>
              </div>
            </article>
          {/each}
        </div>
      {:else}
        <div class="notes-table-wrap">
          <table class="notes-table">
            <colgroup>
              <col class="col-text" /><col class="col-book" /><col class="col-mark" />
              <col class="col-type" /><col class="col-time" /><col class="col-act" />
            </colgroup>
            <thead>
              <tr>
                {#each TABLE_HEAD as h (h.key)}
                  {#if h.key === "act"}
                    <th class="no-sort">{h.label}</th>
                  {:else}
                    <th
                      class:sorted={state.sort === h.key}
                      aria-sort={state.sort === h.key ? (state.dir === "asc" ? "ascending" : "descending") : undefined}
                    >
                      <button type="button" class="th-sort" title={t("点击排序")} on:click={() => onHeadSort(h.key)}>
                        {h.label}{#if state.sort === h.key}<span class="sort-arrow">{state.dir === "desc" ? " ↓" : " ↑"}</span>{/if}
                      </button>
                    </th>
                  {/if}
                {/each}
              </tr>
            </thead>
            <tbody>
              {#each list as it (it.id)}
                <tr>
                  <td
                    class="cell note-cell"
                    class:inline-editing={editingId === it.id}
                    title={editingId === it.id ? "" : it.hasNote ? t("双击编辑笔记") : t("双击添加笔记")}
                    on:dblclick|stopPropagation={() => void startEdit(it)}
                  >
                    {#if editingId === it.id}
                      <div class="note-edit" on:click|stopPropagation on:dblclick|stopPropagation>
                        <textarea
                          class="inline-note"
                          bind:value={editText}
                          aria-label={t("笔记内容")}
                          on:keydown={onEditKeydown}
                          on:blur={() => void commitEdit()}
                          on:mousedown|stopPropagation
                          on:click|stopPropagation
                        ></textarea>
                        <div class="inline-hint">{t("Ctrl/⌘ + Enter 保存 · Esc 取消")}</div>
                      </div>
                    {:else}
                      <div class="cell-text">{@html markHtml(it.hasNote ? it.notePlain : (it.selected || t("（无文本）")), state.q)}</div>
                      {#if it.hasNote && it.selected}
                        <div class="cell-sub">{@html markHtml(it.selected, state.q)}</div>
                      {/if}
                    {/if}
                  </td>
                  <td class="cell"><span class="cell-book" title={it.bookTitle}>{@html markHtml(it.bookShort, state.q)}</span></td>
                  <td>
                    <div class="cell-tags">
                      <span class="tag tag-color" data-color={it.color}>
                        <i class="dot" data-c={it.color}></i>{colorName(it.color)}
                      </span>
                      <span class="tag tag-style">{STYLE_LABEL[it.style] || t("高亮")}</span>
                    </div>
                  </td>
                  <td>
                    {#if it.hasNote}
                      <span class="tag tag-note">{TYPE_LABEL.note}</span>
                    {:else}
                      <span class="cell-type">{TYPE_LABEL.highlight}</span>
                    {/if}
                  </td>
                  <td><time class="cell-date" title={fullDate(it.createdAt)}>{fmtDate(it.createdAt)}</time></td>
                  <td class="act-cell">
                    <div class="row-actions">
                      <button
                        type="button"
                        class="act"
                        data-act="note"
                        title={it.hasNote ? t("编辑笔记") : t("添加笔记")}
                        aria-label={it.hasNote ? t("编辑笔记") : t("添加笔记")}
                        on:click|stopPropagation={() => void startEdit(it)}
                      >{@html SEL_ICONS.edit}</button>
                      {#if !it.noteOnly}
                        <button
                          type="button"
                          class="act"
                          data-act="open"
                          title={t("打开原文")}
                          aria-label={t("打开原文")}
                          on:click|stopPropagation={() => openSource(it)}
                        >{@html SEL_ICONS.bookFallback}</button>
                      {/if}
                      <button
                        type="button"
                        class="act"
                        data-act="copy"
                        title={t("复制")}
                        aria-label={t("复制")}
                        on:click|stopPropagation={() => void copyCard(it)}
                      >{@html SEL_ICONS.copy}</button>
                      <button
                        type="button"
                        class="act danger"
                        data-act="del"
                        title={t("删除")}
                        aria-label={t("删除")}
                        on:click|stopPropagation={() => void removeCard(it)}
                      >{@html SEL_ICONS.trash}</button>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  </main>

  {#if newOpen}
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("新建笔记")}
      on:click={(e) => { if (e.target === e.currentTarget) closeNew(); }}
    >
      <div class="modal">
        <div class="modal-head">
          <h2>{t("新建笔记")}</h2>
          <button class="icon-btn" type="button" aria-label={t("关闭")} title={t("关闭")} on:click={closeNew}>{@html SEL_ICONS.cancel}</button>
        </div>
        <div class="modal-meta">
          <label for="notesNewBook">{t("所属书籍")}</label>
          <div class="sel-wrap">
            <select id="notesNewBook" bind:value={newBookId}>
              {#each books as b (b.id)}
                <option value={b.id}>{b.title || b.id}</option>
              {/each}
            </select>
            <span class="sel-arrow" aria-hidden="true">{@html SEL_ICONS.chevronDown}</span>
          </div>
        </div>
        <div class="modal-body">
          <label class="modal-label" for="notesNewText">{t("笔记内容（支持 Markdown）")}</label>
          <textarea id="notesNewText" class="modal-text" bind:value={newText} placeholder={t("写点笔记…")}></textarea>
        </div>
        <div class="modal-foot">
          <button class="btn ghost" type="button" on:click={closeNew}>{t("取消")}</button>
          <button class="btn primary" type="button" disabled={!newText.trim() || !newBookId} on:click={() => void saveNewNote()}>{t("保存")}</button>
        </div>
      </div>
    </div>
  {/if}

  <div class="notes-toast" class:show={!!toast.msg}>
    <span>{toast.msg}</span>
    {#if toast.actionLabel}
      <button type="button" on:click={runToastAction}>{toast.actionLabel}</button>
    {/if}
  </div>
</div>

<style>
  /* 根内全局 border-box：侧栏宽度(--side-full)、搜索框、就地编辑、弹窗等全是「含 padding 的定宽盒子」，
   * 缺它会使内层被侧栏宽度裁掉右缘（筛选数字被切，2026-12-16 回归）。
   * 限定在本视图根节点内，不污染宿主/其它页签。 */
  .notes-app,
  .notes-app *,
  .notes-app *::before,
  .notes-app *::after {
    box-sizing: border-box;
  }

  /* ============================================================
   * 令牌：改版「纸页与墨」配色（亮/暗两套）。
   * 字体走宿主 --b3-font-family（思源笔记字体），不锁死衬线/西文字体。
   * ============================================================ */
  .notes-app {
    color-scheme: light;
    --np-bg: #f2f3f8;
    --np-panel: #fbfbfe;
    --np-panel-2: #f5f6fb;
    --np-card: #ffffff;
    --np-ink: #1d2130;
    --np-ink-2: #4c5367;
    --np-muted: #868ca0;
    --np-faint: #b2b7c7;
    --np-line: #e5e7f0;
    --np-line-soft: #eef0f6;
    --np-line-strong: #d3d6e4;
    --np-chip: #f2f3f9;
    --np-hover: #eff0f7;
    --np-excerpt: #272c3b;
    --np-accent: #5a5bd5;
    --np-accent-btn: #5557d0;
    --np-accent-ink: #4a4bc2;
    --np-accent-soft: #eef0ff;
    --np-accent-ring: rgba(90, 91, 213, 0.16);
    --np-danger: #d25362;
    --np-danger-soft: #fdeef0;
    --np-scroll-thumb: #cfd3e0;
    --np-glow: rgba(104, 106, 232, 0.075);
    --np-shadow-card: 0 1px 2px rgba(22, 28, 52, 0.04), 0 6px 16px -10px rgba(22, 28, 52, 0.1);
    --np-shadow-card-hover: 0 2px 6px rgba(22, 28, 52, 0.05), 0 18px 38px -18px rgba(22, 28, 52, 0.22);
    --np-shadow-panel: 0 28px 68px -22px rgba(0, 0, 0, 0.85);
    --col-orange: #d9962f;
    --col-orange-soft: #fbf1de;
    --col-orange-ink: #805a15;
    --col-green: #2fa574;
    --col-green-soft: #e7f5ef;
    --col-green-ink: #1c6e4d;
    --col-blue: #3f82e0;
    --col-blue-soft: #eaf2fe;
    --col-blue-ink: #2a5fa9;
    --col-pink: #dc5f82;
    --col-pink-soft: #fcecf1;
    --col-pink-ink: #a53a59;
    --col-purple: #8363dd;
    --col-purple-soft: #f1ecfd;
    --col-purple-ink: #5b3fb3;
    /* 搜索命中 <mark>：亮色用 accent 混黑作深色字 + accent 透明底；深色在下方覆写 */
    --np-mark: color-mix(in srgb, var(--np-accent) 24%, transparent);
    --np-mark-text: color-mix(in srgb, var(--np-accent) 68%, #000000);
    --side-full: 264px;
    --side-w: var(--side-full);

    position: relative;
    /* 自建层叠上下文：内部 z-index（顶栏 30 / 分隔条 38 / 折叠把手 40 / 弹窗 100+）只在本视图内比较，
     * 否则会压过思源动态递增的 #commonMenu（window.siyuan.zIndex 可能只有十几），顶栏菜单被盖住。 */
    isolation: isolate;
    display: flex;
    height: 100%;
    min-height: 0;
    background: var(--np-bg);
    color: var(--np-ink);
    font-family: var(--b3-font-family, inherit);
    font-size: 13px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  /* 深色：思源把模式挂在 html[data-theme-mode="dark"]（部分主题同时在 body 挂 .b3-theme-dark） */
  :global(html[data-theme-mode="dark"]) .notes-app,
  :global(body.b3-theme-dark) .notes-app {
    color-scheme: dark;
    --np-bg: #121318;
    --np-panel: #181a21;
    --np-panel-2: #1f222b;
    --np-card: #1c1e26;
    --np-ink: #eceef5;
    --np-ink-2: #bcc2d1;
    --np-muted: #858c9f;
    --np-faint: #5f6679;
    --np-line: #2b2e3a;
    --np-line-soft: #242733;
    --np-line-strong: #3a3e4d;
    --np-chip: #242733;
    --np-hover: #21242e;
    --np-excerpt: #dfe3ee;
    --np-accent: #8d8ef7;
    --np-accent-btn: #6668e6;
    --np-accent-ink: #b6b7ff;
    --np-accent-soft: #252745;
    --np-accent-ring: rgba(141, 142, 247, 0.22);
    --np-danger: #ef7a86;
    --np-danger-soft: #3a2026;
    --np-scroll-thumb: #363a48;
    --np-glow: rgba(120, 122, 255, 0.075);
    --np-shadow-card: 0 1px 2px rgba(0, 0, 0, 0.28), 0 8px 18px -12px rgba(0, 0, 0, 0.55);
    --np-shadow-card-hover: 0 2px 6px rgba(0, 0, 0, 0.35), 0 22px 42px -18px rgba(0, 0, 0, 0.7);
    --np-shadow-panel: 0 28px 68px -22px rgba(0, 0, 0, 0.85);
    --col-orange: #f0b45a;
    --col-orange-soft: #322a1c;
    --col-orange-ink: #f2c37c;
    --col-green: #4fc794;
    --col-green-soft: #1a2d25;
    --col-green-ink: #8fe0bd;
    --col-blue: #6aa6f5;
    --col-blue-soft: #1b2738;
    --col-blue-ink: #a3c8fa;
    --col-pink: #f086a4;
    --col-pink-soft: #33202a;
    --col-pink-ink: #f7aec2;
    --col-purple: #a58bf5;
    --col-purple-soft: #272240;
    --col-purple-ink: #c8b5ff;
    --np-mark: color-mix(in srgb, var(--np-accent) 40%, var(--np-card));
    --np-mark-text: color-mix(in srgb, var(--np-accent) 22%, #ffffff);
  }
  .notes-app.sidebar-collapsed {
    --side-w: 0px;
  }
  .notes-app ::selection {
    background: color-mix(in srgb, var(--np-accent) 22%, transparent);
  }
  .notes-app button,
  .notes-app input,
  .notes-app select,
  .notes-app textarea {
    font: inherit;
    color: inherit;
  }
  .notes-app button {
    cursor: pointer;
  }
  .notes-app button:disabled {
    cursor: default;
  }
  .notes-app :global(svg) {
    display: block;
    flex: none;
  }
  /* 思源 base.css 有全局 `svg{fill:currentColor}`，会压过 svg 自身的 fill="none" 属性，
   * 导致 lucide 线性图标被整块填实（深色实心方块）。这里按属性把线稿图标的填充还回去；
   * 实心图标（fill="currentColor" / 无属性）不受影响。 */
  .notes-app :global(svg[fill="none"]) {
    fill: none;
  }
  .notes-app button:focus-visible,
  .notes-app input:focus-visible,
  .notes-app select:focus-visible,
  .notes-app textarea:focus-visible,
  .notes-app [tabindex]:focus-visible {
    outline: 2px solid var(--np-accent);
    outline-offset: 2px;
  }
  .notes-app :global(mark) {
    background: var(--np-mark);
    color: var(--np-mark-text);
    border-radius: 2px;
    padding: 0 1px;
  }

  /* ---------- 侧栏 ---------- */
  .notes-sidebar {
    width: var(--side-w);
    flex: 0 0 var(--side-w);
    background: var(--np-panel);
    border-right: 1px solid var(--np-line);
    overflow: hidden;
    transition: width 0.26s cubic-bezier(0.4, 0, 0.2, 1), flex-basis 0.26s cubic-bezier(0.4, 0, 0.2, 1),
      border-color 0.26s ease, box-shadow 0.26s ease;
  }
  .notes-app.sidebar-collapsed .notes-sidebar {
    border-right-color: transparent;
    box-shadow: none;
    pointer-events: none;
  }
  .notes-sidebar-inner {
    width: var(--side-full, 264px);
    height: 100%;
    display: flex;
    flex-direction: column;
    padding: 14px 14px 8px;
    transition: opacity 0.2s ease;
  }
  .notes-app.sidebar-collapsed .notes-sidebar-inner {
    opacity: 0;
  }
  .notes-mask {
    display: none;
  }
  .side-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    margin: 0 -4px;
    padding: 2px 4px 18px;
    scrollbar-width: none;
  }
  .side-scroll::-webkit-scrollbar {
    display: none;
  }

  .brand-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 2px 4px 12px;
    flex: none;
  }
  .brand-mark {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    flex: none;
    color: #fff;
    background: linear-gradient(145deg, #7375ef, #4a4cc4);
    box-shadow: 0 6px 14px -6px rgba(74, 76, 196, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.28);
  }
  .brand-mark :global(svg) {
    width: 19px;
    height: 19px;
  }
  .brand-text {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    flex: 1;
  }
  .brand-text strong {
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.01em;
    line-height: 1.35;
  }
  .brand-text span {
    font-size: 11px;
    color: var(--np-muted);
    font-variant-numeric: tabular-nums;
    line-height: 1.35;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .brand-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: none;
  }
  .icon-btn {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    border: 0;
    background: transparent;
    color: var(--np-muted);
    display: inline-grid;
    place-items: center;
    flex: none;
    padding: 0;
    transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
  }
  .icon-btn:hover {
    background: var(--np-chip);
    color: var(--np-ink);
  }
  .icon-btn :global(svg) {
    width: 16px;
    height: 16px;
  }
  .sidebar-close {
    display: none;
  }

  .notes-group {
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--np-line-soft);
  }
  .notes-group:first-child {
    margin-top: 0;
    padding-top: 2px;
    border-top: 0;
  }
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 20px;
    margin-bottom: 7px;
    padding: 0 3px;
  }
  .sec-head h3 {
    margin: 0;
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.085em;
    color: var(--np-muted);
  }
  .sec-clear {
    border: 0;
    background: transparent;
    color: var(--np-accent-ink);
    font-size: 11px;
    font-weight: 550;
    padding: 2px 5px;
    border-radius: 6px;
    transition: background 0.14s ease;
  }
  .sec-clear:hover {
    background: var(--np-accent-soft);
  }

  /* 书库列表：7 行整行截断（32px 行高），隐藏滚动条但保留滚轮/触控滚动 */
  .notes-group[data-dim="book"] .group-items {
    display: flex;
    flex-direction: column;
    gap: 1px;
    max-height: 230px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
  }
  .notes-group[data-dim="book"] .group-items::-webkit-scrollbar {
    display: none;
  }
  .group-items.inline {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 0 1px;
  }
  .group-items.grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    padding: 0 1px;
  }
  .notes-filter {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 0 7px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--np-ink-2);
    text-align: left;
    font-size: 12px;
    line-height: 1;
    white-space: nowrap;
    min-width: 0;
    transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
  }
  .notes-filter.book-row {
    flex: 0 0 32px;
    height: 32px;
    gap: 8px;
  }
  .notes-filter:hover {
    background: var(--np-hover);
  }
  .notes-filter.active {
    background: var(--np-accent-soft);
    color: var(--np-accent-ink);
  }
  .notes-filter:disabled {
    opacity: 0.36;
  }
  .notes-filter:disabled:hover {
    background: transparent;
  }
  .group-items.inline .notes-filter,
  .group-items.grid .notes-filter {
    display: inline-flex;
    width: auto;
    height: 28px;
    padding: 0 9px;
    border-radius: 8px;
    background: var(--np-chip);
    color: var(--np-ink-2);
    font-size: 12px;
    gap: 6px;
  }
  .group-items.grid .notes-filter {
    justify-content: flex-start;
    padding: 0 8px;
    gap: 5px;
  }
  .group-items.inline .notes-filter:hover,
  .group-items.grid .notes-filter:hover {
    background: var(--np-hover);
  }
  .group-items.inline .notes-filter.active,
  .group-items.grid .notes-filter.active {
    background: var(--np-accent-soft);
    color: var(--np-accent-ink);
    font-weight: 600;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--np-accent) 26%, transparent);
  }
  .group-items.inline .notes-filter:disabled,
  .group-items.grid .notes-filter:disabled {
    opacity: 0.36;
  }
  .group-items.inline .notes-filter:disabled:hover,
  .group-items.grid .notes-filter:disabled:hover {
    background: var(--np-chip);
  }
  .filter-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    line-height: 1.4;
  }
  .group-items.inline .filter-label,
  .group-items.grid .filter-label {
    flex: 0 1 auto;
    font-size: 12px;
    line-height: 1;
  }
  .filter-num {
    flex: none;
    margin-left: auto;
    padding-left: 2px;
    font-size: 11px;
    color: var(--np-faint);
    font-variant-numeric: tabular-nums;
    font-weight: 500;
  }
  .notes-filter.active .filter-num {
    color: var(--np-accent-ink);
  }
  .group-items.inline .filter-num,
  .group-items.grid .filter-num {
    margin-left: auto;
    padding: 0 0 0 2px;
    font-size: 10.5px;
    font-weight: 500;
  }
  .book-ico {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    flex: none;
    display: grid;
    place-items: center;
    background: var(--np-chip);
    color: var(--np-muted);
    transition: background 0.14s ease, color 0.14s ease;
  }
  .book-ico :global(svg) {
    width: 12px;
    height: 12px;
  }
  .notes-filter:hover .book-ico {
    color: var(--np-ink-2);
  }
  .notes-filter.active .book-ico {
    background: var(--np-card);
    color: var(--np-accent-ink);
    box-shadow: 0 1px 2px rgba(30, 30, 90, 0.1);
  }
  .chip-ico {
    display: inline-flex;
    align-items: center;
    flex: none;
    color: currentColor;
    opacity: 0.85;
  }
  .chip-ico :global(svg) {
    width: 12px;
    height: 12px;
  }
  .style-glyph {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: currentColor;
    opacity: 0.85;
  }
  .style-glyph :global(svg) {
    display: block;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: none;
    display: inline-block;
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.07);
  }
  .dot[data-c="orange"] {
    background: var(--col-orange);
  }
  .dot[data-c="green"] {
    background: var(--col-green);
  }
  .dot[data-c="blue"] {
    background: var(--col-blue);
  }
  .dot[data-c="pink"] {
    background: var(--col-pink);
  }
  .dot[data-c="purple"] {
    background: var(--col-purple);
  }

  /* ---------- 侧栏 / 主区之间的拖拽分隔条 ---------- */
  .notes-resizer {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(var(--side-w) - 4px);
    width: 8px;
    z-index: 38;
    display: flex;
    align-items: stretch;
    justify-content: center;
    cursor: col-resize;
    touch-action: none;
    outline: none;
  }
  .notes-resizer .resizer-bar {
    width: 2px;
    height: 100%;
    border-radius: 1px;
    background: transparent;
    transition: background 0.15s ease, width 0.15s ease;
  }
  .notes-resizer:hover .resizer-bar,
  .notes-resizer:focus-visible .resizer-bar {
    background: color-mix(in srgb, var(--np-accent) 55%, transparent);
  }
  .notes-resizer.dragging .resizer-bar {
    width: 3px;
    background: var(--np-accent);
  }
  .notes-app.resizing {
    cursor: col-resize;
    user-select: none;
  }
  .notes-app.resizing .notes-sidebar,
  .notes-app.resizing .notes-sidebar-toggle,
  .notes-app.resizing .topbar-inner {
    transition: none;
  }

  /* 折叠把手：展开时在侧栏右上，收起后浮到主区左上 */
  .notes-sidebar-toggle {
    position: absolute;
    top: 17px;
    left: calc(var(--side-w) - 42px);
    z-index: 40;
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--np-muted);
    transition: left 0.26s cubic-bezier(0.4, 0, 0.2, 1), top 0.26s cubic-bezier(0.4, 0, 0.2, 1),
      width 0.26s ease, height 0.26s ease, color 0.14s ease, border-color 0.14s ease, background 0.14s ease;
  }
  .notes-sidebar-toggle:hover {
    background: var(--np-chip);
    color: var(--np-ink);
  }
  .notes-sidebar-toggle .chev {
    display: inline-flex;
    transform: rotate(180deg);
    transition: transform 0.26s cubic-bezier(0.4, 0, 0.2, 1);
  }
  .notes-sidebar-toggle .chev :global(svg) {
    width: 16px;
    height: 16px;
  }
  .notes-app.sidebar-collapsed .notes-sidebar-toggle {
    left: 14px;
    top: 16px;
    width: 32px;
    height: 32px;
    border-color: var(--np-line);
    background: var(--np-card);
    color: var(--np-ink-2);
    box-shadow: var(--np-shadow-card);
  }
  .notes-app.sidebar-collapsed .notes-sidebar-toggle:hover {
    color: var(--np-ink);
    border-color: var(--np-line-strong);
  }
  .notes-app.sidebar-collapsed .notes-sidebar-toggle .chev {
    transform: none;
  }
  .notes-app.sidebar-collapsed .topbar-inner,
  .notes-app.sidebar-collapsed .filter-bar {
    padding-left: 60px;
  }

  /* ---------- 主区 ---------- */
  .notes-main {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: radial-gradient(920px 430px at 86% -12%, var(--np-glow), transparent 62%), var(--np-bg);
    overflow: hidden;
  }
  .notes-topbar {
    flex: none;
    position: relative;
    z-index: 30;
    background: color-mix(in srgb, var(--np-bg) 82%, transparent);
    backdrop-filter: blur(16px) saturate(1.3);
    -webkit-backdrop-filter: blur(16px) saturate(1.3);
    border-bottom: 1px solid transparent;
    transition: border-color 0.2s ease, box-shadow 0.2s ease;
  }
  .notes-topbar.scrolled {
    border-bottom-color: var(--np-line);
    box-shadow: 0 10px 24px -22px rgba(20, 24, 48, 0.35);
  }
  .topbar-inner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding: 16px 28px 12px;
    transition: padding-left 0.26s cubic-bezier(0.4, 0, 0.2, 1);
  }
  .title-wrap {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .title-wrap h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 660;
    letter-spacing: -0.01em;
    line-height: 1.3;
    white-space: nowrap;
  }
  .count-pill {
    display: inline-flex;
    align-items: center;
    height: 24px;
    padding: 0 9px;
    border-radius: 99px;
    background: var(--np-chip);
    color: var(--np-muted);
    font-size: 11.5px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    transition: background 0.15s ease, color 0.15s ease;
  }
  .count-pill.filtering {
    background: var(--np-accent-soft);
    color: var(--np-accent-ink);
  }
  .notes-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .notes-filter-toggle {
    gap: 6px;
  }
  .filter-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--np-accent);
    color: #fff;
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
  }

  .search {
    position: relative;
    display: flex;
    align-items: center;
    gap: 7px;
    width: 226px;
    height: 36px;
    padding: 0 9px 0 10px;
    border: 1px solid var(--np-line);
    border-radius: 10px;
    background: var(--np-card);
    color: var(--np-muted);
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .search:focus-within {
    border-color: var(--np-accent);
    box-shadow: 0 0 0 3px var(--np-accent-ring);
  }
  .search-ico {
    display: inline-flex;
    flex: none;
    color: var(--np-muted);
  }
  .search-ico :global(svg) {
    width: 15px;
    height: 15px;
  }
  .notes-search {
    flex: 1;
    min-width: 0;
    width: 100%;
    border: 0;
    outline: 0;
    background: transparent;
    font-size: 12.5px;
    padding: 0;
    color: var(--np-ink);
  }
  .notes-search::placeholder {
    color: var(--np-faint);
  }
  .search-clear {
    width: 18px;
    height: 18px;
    flex: none;
    border: 0;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: var(--np-chip);
    color: var(--np-muted);
    padding: 0;
  }
  .search-clear :global(svg) {
    width: 10px;
    height: 10px;
  }
  .search-clear:hover {
    color: var(--np-ink);
    background: var(--np-hover);
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 36px;
    padding: 0 13px;
    border: 1px solid transparent;
    border-radius: 10px;
    font-size: 12.5px;
    font-weight: 600;
    white-space: nowrap;
    transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease, color 0.15s ease,
      box-shadow 0.15s ease;
  }
  .btn:active {
    transform: translateY(1px);
  }
  .btn.primary {
    background: var(--np-accent-btn);
    color: #fff;
    box-shadow: 0 1px 2px rgba(32, 32, 90, 0.22), 0 8px 18px -10px rgba(80, 80, 210, 0.55);
  }
  .btn.primary:hover {
    background: color-mix(in srgb, var(--np-accent-btn) 86%, #000);
  }
  .btn.primary:disabled {
    opacity: 0.45;
    box-shadow: none;
  }
  .btn.ghost {
    background: var(--np-card);
    border-color: var(--np-line);
    color: var(--np-ink-2);
    font-weight: 550;
  }
  .btn.ghost:hover {
    border-color: var(--np-line-strong);
    color: var(--np-ink);
  }
  .btn.ghost:disabled {
    opacity: 0.45;
  }
  .btn-ico {
    display: inline-flex;
    align-items: center;
    flex: none;
  }
  .btn-ico :global(svg) {
    width: 15px;
    height: 15px;
  }

  .sel-wrap {
    position: relative;
    display: inline-flex;
  }
  .sel-wrap select {
    appearance: none;
    -webkit-appearance: none;
    height: 36px;
    padding: 0 28px 0 12px;
    border: 1px solid var(--np-line);
    border-radius: 10px;
    background: var(--np-card);
    font-size: 12.5px;
    font-weight: 500;
    color: var(--np-ink-2);
    cursor: pointer;
    outline: 0;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .sel-wrap select:hover {
    border-color: var(--np-line-strong);
  }
  .sel-wrap select:focus-visible {
    border-color: var(--np-accent);
    box-shadow: 0 0 0 3px var(--np-accent-ring);
    outline: none;
  }
  .sel-wrap .sel-arrow {
    position: absolute;
    right: 9px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--np-muted);
    pointer-events: none;
    display: inline-flex;
  }
  .sel-wrap .sel-arrow :global(svg) {
    width: 14px;
    height: 14px;
  }
  .dir-btn {
    width: 36px;
    height: 36px;
    border: 1px solid var(--np-line);
    border-radius: 10px;
    background: var(--np-card);
    color: var(--np-muted);
  }
  .dir-btn:hover {
    background: var(--np-card);
    border-color: var(--np-line-strong);
    color: var(--np-ink);
  }
  .dir-btn :global(svg) {
    width: 16px;
    height: 16px;
  }
  .seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 36px;
    padding: 3px;
    border-radius: 10px;
    background: var(--np-chip);
    border: 1px solid var(--np-line-soft);
  }
  .seg button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 10px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--np-muted);
    font-size: 12px;
    font-weight: 550;
    transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
  }
  .seg button:hover {
    color: var(--np-ink);
  }
  .seg button.active {
    background: var(--np-card);
    color: var(--np-ink);
    font-weight: 600;
    box-shadow: 0 1px 2px rgba(24, 30, 56, 0.09);
  }
  .seg button :global(svg) {
    width: 14px;
    height: 14px;
  }

  .filter-bar {
    display: none;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 0 28px 12px;
    transition: padding-left 0.26s cubic-bezier(0.4, 0, 0.2, 1);
  }
  .filter-bar.show {
    display: flex;
  }
  .bar-label {
    font-size: 11.5px;
    color: var(--np-muted);
    margin-right: 2px;
  }
  .fchip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 5px 0 9px;
    border: 1px solid var(--np-line);
    border-radius: 99px;
    background: var(--np-card);
    color: var(--np-ink-2);
    font-size: 11.5px;
    font-weight: 500;
    box-shadow: 0 1px 2px rgba(20, 24, 48, 0.03);
    animation: np-chip-in 0.16s ease;
  }
  .fchip-x {
    width: 17px;
    height: 17px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: transparent;
    color: var(--np-muted);
  }
  .fchip-x :global(svg) {
    width: 9px;
    height: 9px;
  }
  .fchip-x:hover {
    background: var(--np-chip);
    color: var(--np-ink);
  }
  .clear-all {
    border: 0;
    background: transparent;
    color: var(--np-accent-ink);
    font-size: 11.5px;
    font-weight: 600;
    padding: 4px 7px;
    border-radius: 6px;
    margin-left: 2px;
  }
  .clear-all:hover {
    background: var(--np-accent-soft);
  }

  /* ---------- 内容区 ---------- */
  .notes-content {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 16px 28px 72px;
  }
  .notes-content::-webkit-scrollbar {
    width: 12px;
    height: 12px;
  }
  .notes-content::-webkit-scrollbar-thumb {
    background: var(--np-scroll-thumb);
    border: 3.5px solid var(--np-bg);
    border-radius: 99px;
  }
  .notes-content::-webkit-scrollbar-track {
    background: transparent;
  }

  /* ---------- 卡片 ---------- */
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 16px;
  }
  @keyframes np-card-in {
    from {
      opacity: 0;
      transform: translateY(7px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  .cards:not(.settled) .note-card {
    animation: np-card-in 0.32s cubic-bezier(0.2, 0.7, 0.3, 1) both;
  }
  .note-card {
    display: flex;
    flex-direction: column;
    min-height: 216px;
    padding: 15px 16px 10px;
    border: 1px solid var(--np-line-soft);
    border-radius: 15px;
    background: var(--np-card);
    box-shadow: var(--np-shadow-card);
    cursor: pointer;
    transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
  }
  .note-card:hover {
    transform: translateY(-2px);
    border-color: var(--np-line);
    box-shadow: var(--np-shadow-card-hover);
  }
  .note-card.note-only {
    background: linear-gradient(
      180deg,
      color-mix(in srgb, var(--np-accent) 5%, var(--np-card)),
      var(--np-card) 55%
    );
  }
  .card-top {
    display: flex;
    align-items: center;
    gap: 5px;
    min-height: 22px;
  }
  .card-date {
    margin-left: auto;
    padding-left: 4px;
    font-size: 11px;
    color: var(--np-muted);
    opacity: 0.82;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    flex: none;
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 22px;
    padding: 0 7px;
    border-radius: 99px;
    font-size: 11px;
    font-weight: 550;
    line-height: 1;
    white-space: nowrap;
    letter-spacing: 0.005em;
    flex: none;
  }
  .tag-color[data-color="orange"] {
    background: var(--col-orange-soft);
    color: var(--col-orange-ink);
  }
  .tag-color[data-color="green"] {
    background: var(--col-green-soft);
    color: var(--col-green-ink);
  }
  .tag-color[data-color="blue"] {
    background: var(--col-blue-soft);
    color: var(--col-blue-ink);
  }
  .tag-color[data-color="pink"] {
    background: var(--col-pink-soft);
    color: var(--col-pink-ink);
  }
  .tag-color[data-color="purple"] {
    background: var(--col-purple-soft);
    color: var(--col-purple-ink);
  }
  .tag-color .dot {
    box-shadow: none;
  }
  .tag-style {
    padding: 0 6px;
    background: var(--np-chip);
    color: var(--np-ink-2);
    font-weight: 500;
  }
  .tag-note {
    padding: 0 6px;
    background: var(--np-accent-soft);
    color: var(--np-accent-ink);
  }
  .card-excerpt {
    margin: 11px 0 0;
    font-family: inherit;
    font-size: 14.5px;
    line-height: 1.78;
    letter-spacing: 0.005em;
    color: var(--np-excerpt);
    height: calc(4 * 1.78em);
    display: -webkit-box;
    -webkit-line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .note-card.has-note .card-excerpt {
    height: calc(3 * 1.78em);
    -webkit-line-clamp: 3;
  }
  .note-wrap {
    min-width: 0;
    margin-top: 10px;
    padding-left: 9px;
    border-left: 2px solid var(--np-accent);
    max-height: calc(4 * 1.55em);
    overflow: hidden;
  }
  .note-wrap:hover .notes-note-html {
    color: var(--np-ink);
  }
  .notes-note-html {
    font-family: inherit;
    font-size: 12.5px;
    line-height: 1.55;
    color: var(--np-ink-2);
  }
  .card-foot {
    display: flex;
    align-items: center;
    gap: 4px;
    min-height: 38px;
    margin-top: auto;
    padding-top: 9px;
    border-top: 1px solid var(--np-line-soft);
  }
  .book-ref {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 1;
    min-width: 0;
    color: var(--np-muted);
    font-size: 11.5px;
    line-height: 1.4;
  }
  .book-ref .book-ico {
    width: auto;
    height: auto;
    background: transparent;
    border-radius: 0;
    box-shadow: none;
    color: inherit;
  }
  .book-ref .book-ico :global(svg) {
    width: 13px;
    height: 13px;
    opacity: 0.75;
  }
  .book-name-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card-actions {
    display: flex;
    align-items: center;
    gap: 0;
    flex: none;
  }
  .act {
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--np-muted);
    opacity: 0.68;
    display: inline-grid;
    place-items: center;
    transition: background 0.14s ease, color 0.14s ease, opacity 0.14s ease;
  }
  .note-card:hover .act,
  .notes-table tbody tr:hover .act {
    opacity: 1;
  }
  .act :global(svg) {
    width: 14px;
    height: 14px;
  }
  .act:hover {
    background: var(--np-chip);
    color: var(--np-ink);
    opacity: 1;
  }
  .act.danger:hover {
    background: var(--np-danger-soft);
    color: var(--np-danger);
  }

  /* ---------- 就地编辑 ---------- */
  .note-edit {
    min-width: 0;
    margin-top: 10px;
  }
  .inline-note {
    display: block;
    width: 100%;
    min-height: 76px;
    margin: 0;
    resize: vertical;
    padding: 8px 10px;
    border: 1px solid var(--np-accent);
    border-radius: 10px;
    background: var(--np-panel);
    color: var(--np-ink);
    font-family: inherit;
    font-size: 13px;
    line-height: 1.65;
    outline: none;
    box-shadow: 0 0 0 3px var(--np-accent-ring);
  }
  .inline-hint {
    margin-top: 4px;
    font-size: 10.5px;
    color: var(--np-muted);
  }

  /* ---------- 表格 ---------- */
  /* 注意：wrap 不能设 overflow-x:auto —— 它一旦成为滚动容器，
   * 表头 th{position:sticky} 就相对它定位而失效（表高=wrap 高，纵向不滚）。
   * 横向滚动交给外层 .notes-content（本身 overflow:auto）。 */
  .notes-table-wrap {
    max-width: 100%;
    min-width: 760px;
    border: 1px solid var(--np-line-soft);
    border-radius: 16px;
    background: var(--np-card);
    box-shadow: var(--np-shadow-card);
    overflow: visible;
  }
  .notes-table {
    width: 100%;
    min-width: 760px;
    border-collapse: separate;
    border-spacing: 0;
    table-layout: fixed;
  }
  .col-text {
    width: auto;
  }
  .col-book {
    width: 15%;
  }
  .col-mark {
    width: 17%;
  }
  .col-type {
    width: 8%;
  }
  .col-time {
    width: 9%;
  }
  .col-act {
    width: 130px;
  }
  .notes-table th {
    position: sticky;
    top: 0;
    z-index: 8;
    padding: 11px 12px;
    text-align: left;
    font-size: 11px;
    font-weight: 650;
    letter-spacing: 0.06em;
    color: var(--np-muted);
    background: var(--np-panel-2);
    border-bottom: 1px solid var(--np-line-soft);
    white-space: nowrap;
  }
  .notes-table th:first-child {
    padding-left: 18px;
    border-top-left-radius: 16px;
  }
  .notes-table th:last-child {
    padding-right: 12px;
    border-top-right-radius: 16px;
    text-align: right;
  }
  .notes-table td {
    padding: 12px;
    border-bottom: 1px solid var(--np-line-soft);
    vertical-align: middle;
    font-size: 12.5px;
    transition: background 0.14s ease;
  }
  .notes-table td:first-child {
    padding-left: 18px;
  }
  .notes-table td:last-child {
    padding-right: 12px;
  }
  .notes-table tbody tr:last-child td {
    border-bottom: 0;
  }
  .notes-table tbody tr:hover td {
    background: color-mix(in srgb, var(--np-panel-2) 55%, transparent);
  }
  .th-sort {
    display: inline-flex;
    align-items: center;
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .th-sort:focus-visible {
    outline: 2px solid var(--np-accent);
    outline-offset: 2px;
    border-radius: 4px;
  }
  .notes-table th.no-sort {
    cursor: default;
  }
  .notes-table th:hover {
    color: var(--np-ink-2);
  }
  .notes-table th.sorted {
    color: var(--np-ink);
  }
  .sort-arrow {
    color: var(--np-accent);
  }
  .cell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note-cell {
    position: relative;
    cursor: text;
  }
  .note-cell.inline-editing {
    overflow: visible;
    white-space: normal;
  }
  .cell-text {
    font-family: inherit;
    font-size: 13.5px;
    line-height: 1.62;
    color: var(--np-excerpt);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .cell-sub {
    margin-top: 3px;
    font-size: 11px;
    line-height: 1.5;
    color: var(--np-faint);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cell-book {
    display: block;
    color: var(--np-ink-2);
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cell-tags {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
  }
  .cell-type {
    font-size: 12px;
    color: var(--np-muted);
  }
  .cell-date {
    font-size: 11.5px;
    color: var(--np-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .act-cell {
    padding-left: 6px !important;
    padding-right: 12px !important;
    white-space: nowrap;
  }
  .row-actions {
    display: flex;
    justify-content: flex-end;
    gap: 1px;
  }
  .notes-table td:last-child .row-actions {
    padding-right: 0;
  }

  /* ---------- 空态 ---------- */
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 110px 20px 90px;
    text-align: center;
  }
  .empty-art {
    width: 72px;
    height: 72px;
    border-radius: 22px;
    display: grid;
    place-items: center;
    color: var(--np-accent);
    background: var(--np-accent-soft);
    margin-bottom: 18px;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--np-accent) 12%, transparent);
  }
  .empty-art :global(svg) {
    width: 30px;
    height: 30px;
  }
  .empty h3 {
    margin: 0 0 6px;
    font-size: 15px;
    font-weight: 650;
    color: var(--np-ink);
  }
  .empty p {
    margin: 0 0 18px;
    font-size: 12.5px;
    color: var(--np-muted);
    max-width: 300px;
    line-height: 1.65;
  }

  /* ---------- 弹窗 ---------- */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: grid;
    place-items: center;
    padding: 24px;
    background: rgba(16, 19, 32, 0.4);
    backdrop-filter: blur(5px);
    -webkit-backdrop-filter: blur(5px);
    animation: np-fade-in 0.16s ease;
  }
  :global(html[data-theme-mode="dark"]) .modal-backdrop,
  :global(body.b3-theme-dark) .modal-backdrop {
    background: rgba(5, 6, 10, 0.62);
  }
  @keyframes np-fade-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @keyframes np-pop-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  .modal {
    width: min(560px, 100%);
    background: var(--np-card);
    border: 1px solid var(--np-line-soft);
    border-radius: 18px;
    box-shadow: 0 24px 60px -20px rgba(22, 26, 48, 0.35), 0 2px 8px rgba(22, 26, 48, 0.06);
    overflow: hidden;
    animation: np-pop-in 0.2s cubic-bezier(0.2, 0.8, 0.3, 1) both;
  }
  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 18px 20px 10px;
  }
  .modal-head h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    letter-spacing: 0.01em;
  }
  .modal-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 0 20px 13px;
    font-size: 12px;
    color: var(--np-muted);
  }
  .modal-meta .sel-wrap select {
    height: 32px;
    font-size: 12px;
    border-radius: 8px;
    padding: 0 28px 0 10px;
  }
  .modal-body {
    padding: 0 20px;
  }
  .modal-label {
    display: block;
    margin-bottom: 7px;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--np-muted);
  }
  .modal-text {
    width: 100%;
    min-height: 160px;
    resize: vertical;
    padding: 12px 14px;
    border: 1px solid var(--np-line);
    border-radius: 12px;
    background: var(--np-panel);
    color: var(--np-ink);
    font-family: inherit;
    font-size: 14px;
    line-height: 1.75;
    outline: 0;
    transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
  }
  .modal-text:focus {
    border-color: var(--np-accent);
    box-shadow: 0 0 0 3px var(--np-accent-ring);
    background: var(--np-card);
  }
  .modal-text::placeholder {
    color: var(--np-faint);
  }
  .modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 16px 20px 18px;
  }

  /* ---------- 轻提示 ---------- */
  .notes-toast {
    position: fixed;
    left: 50%;
    bottom: 26px;
    transform: translateX(-50%) translateY(8px);
    z-index: 120;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px 10px 16px;
    border-radius: 12px;
    background: #20242f;
    color: #f2f3f8;
    font-size: 12.5px;
    font-weight: 500;
    box-shadow: 0 14px 34px -12px rgba(0, 0, 0, 0.5);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.22s ease, transform 0.22s ease;
  }
  .notes-toast.show {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
    pointer-events: auto;
  }
  .notes-toast button {
    border: 0;
    background: transparent;
    color: #b9bbff;
    font-size: 12.5px;
    font-weight: 650;
    padding: 2px 4px;
  }
  :global(html[data-theme-mode="dark"]) .notes-toast,
  :global(body.b3-theme-dark) .notes-toast {
    background: #eceef5;
    color: #1d2130;
  }
  :global(html[data-theme-mode="dark"]) .notes-toast button,
  :global(body.b3-theme-dark) .notes-toast button {
    color: #4d4fd6;
  }

  /* ---------- 窄屏（抽屉） ---------- */
  .notes-app.narrow .notes-sidebar {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    z-index: 45;
    width: 264px;
    flex-basis: 264px;
    transform: translateX(-102%);
    transition: transform 0.22s ease;
    border-right: 1px solid var(--np-line);
    box-shadow: 12px 0 36px rgba(0, 0, 0, 0.35);
  }
  .notes-app.narrow .notes-sidebar.open {
    transform: none;
  }
  .notes-app.narrow .notes-sidebar-inner {
    width: 264px;
    opacity: 1;
  }
  .notes-app.narrow .notes-sidebar-toggle {
    display: none;
  }
  .notes-app.narrow .sidebar-close {
    display: inline-flex;
  }
  .notes-app.narrow .notes-mask {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 44;
    background: rgba(0, 0, 0, 0.52);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s ease;
  }
  .notes-app.narrow .notes-mask.show {
    opacity: 1;
    pointer-events: auto;
  }
  .notes-app.narrow .topbar-inner {
    padding: 12px 14px 10px;
    gap: 10px;
  }
  .notes-app.narrow .notes-toolbar {
    width: 100%;
    gap: 6px;
  }
  .notes-app.narrow .search {
    flex: 1 1 100%;
    order: -1;
    width: 100%;
  }
  .notes-app.narrow .filter-bar {
    padding: 0 14px 12px;
  }
  .notes-app.narrow .notes-content {
    padding: 14px 18px 64px;
  }
  .notes-app.narrow .cards {
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 12px;
  }
  .notes-app.is-phone .cards {
    grid-template-columns: 1fr;
  }
  .notes-app.is-phone .title-wrap h1 {
    font-size: 18px;
  }
  .notes-app.is-phone .note-card {
    min-height: 0;
  }

  /* ---------- 动效 / 降级 ---------- */
  @keyframes np-chip-in {
    from {
      opacity: 0;
      transform: scale(0.94);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .notes-app *,
    .notes-app *::before,
    .notes-app *::after {
      transition: none !important;
      animation: none !important;
    }
  }

  /* ============================================================
   * 笔记正文排版（Lute 输出的 HTML）
   * 必须裹在 .protyle-wysiwyg 祖先里；且思源 base.css 会按
   * var(--b3-font-size-editor) 给 .protyle-wysiwyg 设字号，
   * 继承打不过元素自身命中 ⇒ font-size/line-height 用 !important 钉死。
   * ============================================================ */
  .notes-note-html :global(.protyle-wysiwyg) {
    padding: 0 !important;
    margin: 0 !important;
    gap: 0 !important;
    min-height: 0;
    font-size: inherit !important;
    line-height: inherit !important;
    font-family: inherit;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-node-id]) {
    padding: 0 !important;
    margin: 0 !important;
    line-height: 1.55;
  }
  .notes-note-html :global(.protyle-wysiwyg > .p + .p) {
    margin-top: 4px !important;
  }
  .notes-note-html :global(.protyle-wysiwyg .li + .li) {
    margin-top: 2px !important;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-node-id].li > .protyle-action) {
    width: 1.74em;
    display: flex;
    align-items: center;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-node-id].li > [data-node-id]) {
    margin-left: 1.9em !important;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-node-id].li::before) {
    left: 0.62em;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeHeading"]) {
    font-weight: 600;
    margin: 6px 0 2px !important;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeHeading"]:first-child) {
    margin-top: 0 !important;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeHeading"][data-subtype="h1"]) {
    font-size: 1.3em;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeHeading"][data-subtype="h2"]) {
    font-size: 1.18em;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeHeading"][data-subtype="h3"]) {
    font-size: 1.08em;
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeBlockquote"]) {
    margin: 4px 0 !important;
    padding: 1px 0 1px 8px !important;
    border-left: 2px solid var(--np-accent);
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeCodeBlock"]) {
    font-size: 0.92em;
    padding: 6px 8px !important;
    margin: 4px 0 !important;
    border-radius: 6px;
    background: var(--np-hover);
  }
  .notes-note-html :global(.protyle-wysiwyg [data-type="NodeTable"]) {
    font-size: 0.95em;
  }
</style>
