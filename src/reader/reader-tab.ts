import { logSwallow } from "../core/safe.ts";
import { getLogger } from "../core/logger.ts";
// 2026-09-08 启动卡死修复：空闲等待抽到 reader-launch.ts（ReaderView 也用，避免循环依赖）
import { waitForLaunchIdle } from "./reader-launch.ts";
/**
 * 阅读器 - 独立 Tab 控制器
 * ---------------------------------------------------------------
 * 把「阅读」从 Dock 面板升级为思源原生 Tab（像打开文档一样）：
 * - onload 时注册自定义 Tab 类型（plugin.addTab），书架点书 → openTab 打开独立 Tab
 * - 多开：每本书一个 Tab，可同时开多本
 * - 去重：同一本书已开 → 聚焦已有 Tab，不重复开
 * - 生命周期：Tab 关闭 → destroy → 销毁 Svelte 组件（触发 view.close + 进度/时长落盘）
 */

// @ts-ignore - Svelte 组件
import ReaderView from "./ReaderView.svelte";
import { openTab, showMessage } from "siyuan";
import type { BookshelfStore } from "./bookshelf-store";
import { matchBookByTitle, type BookDeepLink } from "./book-deeplink.ts";
import type { ReaderSettingsStore } from "./reader-settings";
import type { FontStore } from "./reader-fonts";
import type { VocabSeed } from "./vocab-store.ts";
import { resolveReaderMode } from "./reader-mode.ts";
import { loadPdfFontBytes } from "./pdf-font.ts";
import type { PdfFontLoadOptions } from "./pdf-font.ts";
// 2026-10-24 移动端适配：思源移动端 openTab 是官方空实现（app/src/plugin/API.ts
// `/// #if MOBILE` → `openTab = () => {} // TODO: Mobile`），页签路径整条不可用。
// 2026-10-26 路线 A：移动端承载从思源 Dialog 换成**全屏浮层**（对标「思阅」SiReader
// v2.5.7 的 #sireader-mobile-container 模式）—— 不进思源 Dialog 的
// `.b3-dialog__body` 高度链（v0.2.0 曾用 core/dialog-host.ts 硬修），
// 且阅读层与书架层共用同一浮层容器：关书回书架、返回键逐层退出。
// 调研与证据：docs/手机端适配对标思阅-调研与方案-2026-10-26.md
import { isMobile } from "../core/env.ts";
import { mobileOverlay } from "../core/mobile-overlay-host.ts";

export const READER_TAB_TYPE = "reader";

/** 阅读 Tab 会话持久化键（记录关机前打开的书，重启后自动恢复） */
export const READER_SESSION_KEY = "hiword-reader-session.json";

/**
 * 启动标记（localStorage，仅 1 字节级小写入）：
 * onload 开头写入 → 初始化（含会话恢复）走完才清除。
 * 下次启动若发现标记仍在，说明**上次启动卡死在初始化中**，据此跳过会话恢复，
 * 杜绝「自动恢复 → 卡死 → 又恢复同一本 → 又卡死」的自锁死循环。
 */
const LAUNCH_MARKER_KEY = "reword:launch-pending";

/** 读取「上次启动卡死」标记（读到即消费，避免永久生效） */
export function consumeLaunchCrash(): boolean {
  try {
    return globalThis.localStorage?.getItem(LAUNCH_MARKER_KEY) === "1";
  } catch (__e) { logSwallow(__e, "reader-tab.ts · consumeLaunchCrash", "debug"); return false; }
}

/** 写入「启动中」标记（onload 开头调用） */
export function markLaunchStart(): void {
  try { globalThis.localStorage?.setItem(LAUNCH_MARKER_KEY, "1"); }
  catch (__e) { logSwallow(__e, "reader-tab.ts · markLaunchStart", "debug"); }
}

/** 清除「启动中」标记（初始化走完时调用） */
export function clearLaunchMarker(): void {
  try { globalThis.localStorage?.removeItem(LAUNCH_MARKER_KEY); }
  catch (__e) { logSwallow(__e, "reader-tab.ts · clearLaunchMarker", "debug"); }
}

/**
 * 会话恢复前等一个安全窗口（实现移至 reader-launch.ts，与 ReaderView 开书闸门共用）。
 */

interface TabRecord {
  tab: any; // Tab
  comp: any; // Svelte 组件
  title: string; // 书名（用于恢复时传 title，避免先显「阅读」再闪一下）
}

export class ReaderTabController {
  private openTabs = new Map<string, TabRecord>(); // bookId -> { tab, comp, title }
  private opening = new Set<string>(); // bookId -> 正在打开中（防重入竞态导致重复 openTab）
  private registered = false;
  private sessionTimer: ReturnType<typeof setTimeout> | null = null; // 会话持久化防抖

  constructor(
    private plugin: any,
    private stores: {
      store: BookshelfStore;
      settingsStore: ReaderSettingsStore;
      fontStore: FontStore;
    },
    private getLabel?: (id: string) => { name: string; color: string } | null
  ) {}

  /**
   * ReaderView props 工厂（2026-10-24 移动端适配抽取）。
   * 桌面 Tab init 与移动端浮层共用同一份 props；差异只在几个回调：
   *  - onCloseTab：桌面 = 关 Tab；移动端 = 不传（‹ 按钮走 onBack = 返回书架）
   *  - onTitleChange：桌面 = 更新 Tab 标题；移动端 = no-op（浮层无标题栏）
   *  - opts.mobileOverlay：移动端浮层模式（ReaderView 据此把 ‹ 的文案改成「返回书架」）
   *  - opts.onBack：移动端 ‹ 的落点（关掉阅读层，露出下层书架）
   */
  private buildReaderProps(
    bookId: string,
    onCloseTab: (() => void) | undefined,
    onTitleChange: (t: string) => void,
    opts?: { mobileOverlay?: boolean; onBack?: () => void }
  ) {
    const self = this;
    return {
      bookId,
      store: self.stores.store,
      settingsStore: self.stores.settingsStore.scopeView(
        resolveReaderMode(self.stores.store.get(bookId)?.format)
      ),
      fontStore: self.stores.fontStore,
      // 2026-09-08 启动卡死修复：上次启动未完成初始化 → 组件内禁止自动开书（断自锁）
      launchCrashed: !!self.plugin?.lastLaunchCrashed,
      onCloseTab,
      // 2026-10-26 路线 A：移动端浮层的 ‹ = 返回书架（书架层在下方，关阅读层即露出）
      onBack: opts?.onBack,
      mobileOverlay: !!opts?.mobileOverlay,
      onTitleChange,
      // 2026-11-13：双语引擎选择（auto / qwen-mt / tencent）跟随「双语翻译」设置，
      // 不再在阅读器里硬编码腾讯。
      getTranslateEngine: () => (self.plugin as any)?.getTranslateSettings?.()?.engine || "auto",
      // 2026-08-28：连续朗读控制器设置透传（get 读 / save 写，结构 = reader-tts 的 RewordTtsSettings）
      getTtsSettings: () => (self.plugin as any)?.getTtsSettings?.() ?? null,
      saveTtsSettings: (s: any) => (self.plugin as any)?.saveTtsSettings?.(s) ?? Promise.resolve(),
      // 2026-08-27：双语段落批量翻译（按书缓存，引擎链兜底）
      // 2026-08-30：透传 extra（model/overwrite/signal）以支持整书预翻译细化选项
      // 2026-08-30 修复：ctxBefore（前文参考）+ meta（书籍元数据）必须透传，
      //   否则 AI 翻译拿不到前文语境，专有名词一致性（v1.3.0）失效
      //   meta 兜底用 plugin.getBookMeta(bookId) 现场取；ctxBefore 由调用方（bilingual.ts）传入
      onTranslateBatch: (
        texts: string[],
        from: string,
        to: string,
        ctxBefore?: (string | null)[],
        meta?: { title?: string; author?: string; language?: string; toc?: string } | null,
        extra?: any
      ) => {
        const finalMeta = meta ?? (self.plugin as any)?.getBookMeta?.(bookId) ?? null;
        return (
          self.plugin?.translateBatch?.(texts, from, to, bookId, ctxBefore, finalMeta, extra) ??
          Promise.resolve([])
        );
      },
      // 2026-08-30 详细翻译（回传 provider / fromCache）供成本与引擎统计
      // 2026-08-30 修复：同 onTranslateBatch，ctxBefore/meta 透传
      onTranslateBatchDetailed: (
        texts: string[],
        from: string,
        to: string,
        ctxBefore?: (string | null)[],
        meta?: { title?: string; author?: string; language?: string; toc?: string } | null,
        extra?: any
      ) => {
        const finalMeta = meta ?? (self.plugin as any)?.getBookMeta?.(bookId) ?? null;
        return (
          self.plugin?.translateBatchDetailed?.(texts, from, to, bookId, ctxBefore, finalMeta, extra) ??
          Promise.resolve({ texts: [], providers: [], fromCache: [] })
        );
      },
      // 2026-08-30：整书预翻译弹窗「已缓存统计」——按书查询每段缓存命中，返回同序 boolean[]
      // 2026-11-19：透传目标语言 —— 缓存按 to 隔离，统计必须查同一条命名空间
      onCheckCache: (texts: string[], to?: string) =>
        self.plugin?.checkTranslationCacheHits?.(bookId, texts, to) ??
        Promise.resolve(new Array(texts.length).fill(false)),
      // 2026-11-17：读缓存里的译文（PDF 整本翻译用）——命中段的译文必须取出来填进结果
      onGetCachedTranslations: (texts: string[]) =>
        self.plugin?.getTranslationCache?.(bookId, texts) ?? Promise.resolve(new Map<string, string>()),
      // 2026-11-17：PDF 用中文字体（TrueType/glyf，pdf-lib 硬要求）
      onGetPdfFont: (opts?: PdfFontLoadOptions) =>
        loadPdfFontBytes(self.plugin?.name ?? "", opts),
      isTranslationConfigured: () => !!self.plugin?.isTranslationConfigured?.(),
      getAiSettings: () => (self.plugin as any)?.getAiSettings?.() ?? null,
      // 2026-11-08 P0：手机端全屏 AI 面板同样接 petal 真源，避免换端口丢历史
      sessionIO: (self.plugin as any)?.getAiSessionIO?.() ?? undefined,
      // 2026-11-06：桌面 AI 入口 → 思源右侧停靠栏（手机端 ReaderView 走全屏浮层）
      onOpenAiDock: (bid: string) => (self.plugin as any)?.openAiDock?.(bid),
      // 2026-12-16：保存笔记 Toast「查看全部笔记 →」→ 打开笔记卡片（桌面页签 / 手机浮层）
      onOpenNotes: () => (self.plugin as any)?.openNotesTab?.(),
      // 2026-11-06：划词「问 AI」优先投到已打开的 AI 页签，否则打开右栏并带入选段
      onAskAiInDock: (bid: string, quote: any) => (self.plugin as any)?.askAiInDock?.(bid, quote) ?? false,
      onSaveTencentLock: (chars: number) => (self.plugin as any)?.saveTencentCharsLock?.(chars) ?? Promise.resolve(),
      onSaveAiSettings: (partial: any) => (self.plugin as any)?.updateAiSettings?.(partial) ?? Promise.resolve(),
      // 2026-11-20：词典卡 ★ / 生词本全部走本插件自己的 ReaderVocabStore（不再跨插件调 REword）
      vocabStore: self.plugin?.getVocabStore?.() ?? null,
      onAddToVocab: (w: string | VocabSeed) => self.plugin?.getVocabStore?.()?.addWord?.(w),
      onRemoveFromVocab: (w: string) => self.plugin?.getVocabStore?.()?.removeWord?.(w),
      isInVocab: (w: string) => !!self.plugin?.getVocabStore?.()?.hasWord?.(w),
      getLabel: self.getLabel,
      // v1.3.0：本书前提上下文（用户手写背景/人物/译法，注入 AI 翻译 prompt）
      primerStore: (self.plugin as any)?.bookPrimer,
      // v1.3.0：本书累计 Token 统计（读/重置）
      getTokenUsage: (bid: string) =>
        (self.plugin as any)?.getBookTokenUsage?.(bid) ?? { total: 0, prompt: 0, completion: 0 },
      resetTokenUsage: (bid: string) => (self.plugin as any)?.resetBookTokenUsage?.(bid),
      // v1.3.0：最近一次翻译 token 用量（修复原裸 plugin 引用未定义）
      getLastUsage: () => (self.plugin as any)?.lastTranslationUsage ?? null,
      // 2026-08-28：翻译缓存统计 / 清空（按书；UI 展示已缓存条数 + 清空按钮）
      getTranslationCacheStats: (bid: string) =>
        (self.plugin as any)?.getTranslationCacheStats?.(bid) ?? Promise.resolve({ count: 0 }),
      clearTranslationCache: (bid: string) =>
        (self.plugin as any)?.clearTranslationCache?.(bid),
      // 2026-08-28：列出所有有翻译缓存的书籍（bookId + 书名），供「选择书籍」下拉
      listCachedBooks: () =>
        (self.plugin as any)?.listCachedBooks?.() ?? Promise.resolve([]),
      // 2026-08-30：清理「孤儿」翻译缓存（书架已删除书籍对应的缓存文件）
      cleanOrphanCaches: () =>
        (self.plugin as any)?.cleanOrphanTranslationCaches?.() ?? Promise.resolve(0),
      // 2026-08-28：翻译成功入缓存后回传「节」序号（1-based），供 UI「第 X-Y 页缓存成功」
      recordCachedSections: (bid: string, sections: number[]) =>
        (self.plugin as any)?.recordCachedSections?.(bid, sections),
      // 钉住阅读 Tab：官方 tab.pin() 防数量超限回收顶掉。
      // 2026-10-08 起已无调用方（prop 保留未用），说明见原 init 注释 / git 历史。
      onProtectTab: () => {
        try {
          const t = self.openTabs.get(bookId)?.tab;
          t?.pin?.();
        } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · onProtectTab", "debug"); }
      },
    };
  }

  /** 注册自定义 Tab 类型（必须在 onload 同步阶段调用） */
  register(): void {
    if (this.registered) return;
    this.registered = true;
    const self = this;
    this.plugin.addTab({
      type: READER_TAB_TYPE,
      init: function (this: any) {
        const custom = this;
        // 2026-08-29：思源自定义协议（siyuan://plugins/…?data=…）开页签时，
        // data 可能是已解析的对象，也可能是原始 JSON 字符串（内核版本差异）。
        // 统一兜底解析一次，保证深链场景下 bookId 一定能取到，不会开出空白页签。
        let rawData: any = custom.data;
        if (typeof rawData === "string") {
          try {
            rawData = JSON.parse(rawData);
          } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · parse custom.data", "debug"); }
        }
        const bookId = rawData?.bookId;
        if (!bookId) return;
        // 2026-08-24 修复（方案 B）：custom.element 用 flex 撑满，
        // holder 改为相对 flex 子项，不再使用 absolute inset:0。
        // 避免 holder 成为覆盖整个 Tab 的命中层，从而拦截思源顶栏"管理"菜单。
        custom.element.style.display = "flex";
        custom.element.style.flexDirection = "column";
        custom.element.style.minHeight = "0";
        custom.element.style.position = "relative";
        custom.element.style.overflow = "hidden";
        const holder = document.createElement("div");
        holder.style.cssText =
          "position:relative;flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;";
        custom.element.append(holder);
        let comp: any = null;
        try {
          // 2026-09-09 P0 设置双分家：按书类型路由设置分片（book/pdf），
          // ReaderView 及其子组件零改动（scopeView 与 store 同签名）。
          // 此处 store 已在 dock init 时加载完毕（onload 先于任何 Tab 打开）。
          // 2026-10-24 移动端适配：props 收敛到 buildReaderProps（桌面 Tab / 移动端 Dialog 共用）。
          comp = new ReaderView({
            target: holder,
            props: self.buildReaderProps(
              bookId,
              () => {
                try {
                  custom.tab?.close?.();
                } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · onCloseTab", "debug"); }
              },
              (t: string) => {
                try {
                  custom.tab?.updateTitle?.(t);
                } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · onTitleChange", "debug"); }
              },
            ),
          });
        } catch (e) {
          console.warn("[REword] 阅读 Tab 挂载失败:", e);
          return;
        }
        self.openTabs.set(bookId, { tab: custom.tab, comp, title: (rawData?.title as string) || "阅读" });
        // 思源自定义 Tab 不随布局自动恢复，需在插件侧记录会话，重启后由 restoreSession 重开
        self.persistSession();
        // 2026-08-24 修复（问题3）：立即给阅读 Tab 一个稳定标题，避免被思源当成
        // "无名空白 Tab" 参与「在当前页签中打开 → 替换未修改页签」的回收逻辑。
        // 书名异步加载完成后 ReaderView 会经 onTitleChange 再次更新为 "书名 · 章节"。
        // 自定义 Tab 本身不参与文档页签的替换判定，但明确命名可彻底排除误判。
        try {
          custom.tab?.updateTitle?.(custom.data?.title || "阅读");
        } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · onProtectTab", "debug"); }
      },
      destroy: function (this: any) {
        const custom = this;
        const bookId = custom.data?.bookId;
        if (!bookId) return;
        const rec = self.openTabs.get(bookId);
        if (rec) {
          try {
            rec.comp?.$destroy?.();
          } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · onProtectTab", "debug"); }
          self.openTabs.delete(bookId);
          // Tab 关闭即从会话移除（用户主动关 → 重启不再恢复）
          self.persistSession();
        }
      },
    });
  }

  /**
   * AI 桥（2026-11-04）：返回当前应响应的阅读器实例。
   *
   * 判定顺序：
   *  1) 位于「激活布局窗口」且可见的页签（多窗口并排时用户正在看的那本）；
   *  2) 任意可见页签（同窗口多开，退化为第一本）；
   *  3) 移动端浮层（tab=null，同样镜像在 openTabs 里）/ 最后打开的一本。
   * 桥只读当前书，避免 AI 操作到后台页签里的另一本书。
   */
  getActiveReader(): { bookId: string; comp: any; tab: any } | null {
    const records = Array.from(this.openTabs.entries());
    if (!records.length) return null;
    const visible = (rec: TabRecord) => {
      const el = rec.tab?.element as HTMLElement | undefined;
      return !!(el && el.isConnected && el.offsetParent !== null);
    };
    for (const [bookId, rec] of records) {
      const el = rec.tab?.element as HTMLElement | undefined;
      if (el && el.isConnected && el.offsetParent !== null && el.closest(".layout__wnd--active")) {
        return { bookId, comp: rec.comp, tab: rec.tab };
      }
    }
    for (const [bookId, rec] of records) {
      if (visible(rec)) return { bookId, comp: rec.comp, tab: rec.tab };
    }
    const last = records[records.length - 1];
    return { bookId: last[0], comp: last[1].comp, tab: last[1].tab };
  }

  /** 按书取已挂载的 ReaderView（AI 页签锁定某本时用；未开返回 null） */
  getReaderComp(bookId: string): any {
    return bookId ? this.openTabs.get(bookId)?.comp ?? null : null;
  }

  /** 已打开的阅读器列表（含移动端浮层镜像），供 AI 页签判断「锁定书是否还开着」 */
  listOpenBooks(): { bookId: string; title: string }[] {
    return Array.from(this.openTabs.entries()).map(([bookId, rec]) => ({
      bookId,
      title: rec.title || "",
    }));
  }

  /**
   * 取一本书的书架元数据（2026-11-08 · AI 右栏「最近聊过的书」）。
   *
   * 会话索引只存 bookId，而空态列表需要可读的书名；已关闭的书不在
   * openTabs 里，只能查书架。书架未加载完时返回 null，调用方退回 bookId。
   */
  getBookMeta(bookId: string): { title: string; author: string; format: string } | null {
    const id = String(bookId || "").trim();
    if (!id) return null;
    try {
      const meta = this.stores.store.get(id);
      if (!meta) return null;
      return {
        title: String(meta.title || ""),
        author: String(meta.author || ""),
        format: String(meta.format || ""),
      };
    } catch (__swallowErr) {
      logSwallow(__swallowErr, "reader-tab.ts · getBookMeta", "debug");
      return null;
    }
  }

  /**
   * 打开阅读 Tab 时是否默认分屏（右侧）。
   * 对齐思源自身「搜索结果打开」的口径：用户关了「打开页签时不分屏」才分屏；
   * 窗口够宽（>1024）或已经处于分屏布局时才新开右栏，窄窗口保持单栏。
   */
  private shouldSplitOnOpen(): boolean {
    try {
      const cfg = (window as any).siyuan?.config?.fileTree;
      if (cfg?.noSplitScreenWhenOpenTab) return false;
      const center = (window as any).siyuan?.layout?.centerLayout;
      const wnds = Array.isArray(center?.children) ? center.children.length : 0;
      return wnds > 1 || window.innerWidth > 1024;
    } catch (__swallowErr) {
      logSwallow(__swallowErr, "reader-tab.ts · shouldSplitOnOpen", "debug");
      return false;
    }
  }

  /**
   * 打开一本书的阅读 Tab；已打开则聚焦（不重复开），未打开则新建并激活。
   * opts.split=true（笔记卡片「回原文」）：桌面端默认在右侧分屏打开，
   * 左栏保留笔记卡片，形成「左卡片 / 右正文」对照（用户 2026-12-16 需求）。
   */
  async openBookTab(bookId: string, title?: string, opts?: { split?: boolean }): Promise<void> {
    // 2026-10-26 路线 A：思源移动端 openTab 无实现 → ReaderView 改由**全屏浮层**承载
    // （对标「思阅」SiReader：同一浮层容器内换层，一次一本，关书回书架）。
    if (isMobile()) {
      this.openBookOverlay(bookId, title);
      return;
    }
    const split = !!opts?.split && this.shouldSplitOnOpen();
    const existing = this.openTabs.get(bookId);
    if (existing?.tab) {
      try {
        existing.tab.parent?.switchTab?.(existing.tab.headElement);
      } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · openBookTab", "debug"); }
      return;
    }
    // 2026-08-24 修复（问题3）：防重入。书架连点/并发调用时，init 尚未把 tab 写回
    // openTabs，第二次调用会再 openTab 一次，造成重复 custom Tab，思源可能把先开的
    // 无名 Tab 当作「未修改」回收。用 opening 锁挡住并发的重复打开。
    if (this.opening.has(bookId)) return;
    this.opening.add(bookId);
    // 2026-09-05 打点：开书是启动阶段最重的一步，记录耗时便于下次定位卡死
    const t0 = Date.now();
    getLogger().info(`[REword] 打开阅读 Tab：开始 bookId=${bookId}`);
    console.log("[REword] openBookTab 调 openTab", { bookId });
    try {
      // 思源 openTab 路由：custom.id 必须精确等于 addTab 注册的工厂 key
      // 实测 = plugin.name + tab.type 直接拼接（无分隔符）：
      // "siyuan-plugin-reword" + "reader" = "siyuan-plugin-rewordreader"
      // 思源 openTab 的 custom 只有 id/icon/title/data 四个字段（见 siyuan.d.ts），
      // `type` 不在其中 —— 由 `id`（plugin.name + tab.type）路由，故去掉多余字段。
      const tab = await openTab({
        app: (window as any).siyuan?.ws?.app,
        custom: {
          id: `${this.plugin.name}${READER_TAB_TYPE}`,
          // 2026-08-27 修复（pin 后空白胶囊）：原用 "iconBook"，但该图标 ID 在当前版本
          // 思源桌面端不存在（grep 全量 JS 为 0 引用）→ <use href="#iconBook"> 空引用。
          // 平时 tab 有 title 文本看不出问题；一旦批注保存触发 pin()，思源会隐藏文本只显
          // 图标 → 34px 空白胶囊且被移到标签栏最前（用户看到的"左上角没信息的小页签"）。
          // 改用插件自身已注入 DOM 的 SVG symbol（onload addIcons 注册），保证 pin 态可见。
          // 切分为独立插件后图标 id 同步改为本插件注册的 iconREReader（原 iconREwordReader
          // 是主插件的 symbol，在本插件不存在 → 同样会空白胶囊）。
          icon: "iconREReader",
          title: title || "阅读",
          data: { bookId, title },
        },
        keepCursor: false,
        openNewTab: true,
        // position: "right" → 思源 openFile 在当前 Wnd 右侧新开一栏（已分屏且同方向则复用右栏）
        ...(split ? { position: "right" as const } : {}),
        afterOpen: () => {
          // 打开后显式切换到新书页签，确保界面自动跳转定位到阅读窗口
          // addTab 的 init 已把 tab 记录到 openTabs，因此从 map 中取最可靠
          try {
            const opened = this.openTabs.get(bookId)?.tab;
            if (opened) {
              opened.parent?.switchTab?.(opened.headElement);
            }
          } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · afterOpen", "debug"); }
        },
      });
      console.log("[REword] openBookTab openTab 返回", { tabExists: !!tab, tabType: (tab as any)?.type });
      if (tab) {
        this.openTabs.set(bookId, { tab, comp: this.openTabs.get(bookId)?.comp ?? null, title: title || "阅读" });
        // 记录会话：重启思源后自动恢复该阅读 Tab
        this.persistSession();
        // 兜底：若 afterOpen 因时序未触发，立即再切一次
        try {
          tab.parent?.switchTab?.(tab.headElement);
        } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · afterOpen", "debug"); }
      }
    } catch (e) {
      console.warn("[REword] 打开阅读 Tab 失败:", e);
    } finally {
      // 无论成功失败都释放锁，避免异常时永久卡住该书无法再开
      this.opening.delete(bookId);
      getLogger().info(`[REword] 打开阅读 Tab：结束 bookId=${bookId}，耗时 ${Date.now() - t0}ms`);
    }
  }

  /**
   * 移动端阅读浮层（2026-10-26 路线 A）。
   * 与桌面 Tab 完全同源：同一 buildReaderProps、同一 store、同一生命周期语义
   * （关层 = $destroy，进度/时长照常落盘）。comp 同步镜像进 openTabs
   * （tab 为 null），让 focusAnnotation / focusAnnotationRecord 的轮询照常命中。
   *
   * 层级：浮层宿主里最多两层 —— 底层书架 + 顶层阅读。
   *  · ‹ 按钮（ReaderView 的 onBack）→ 关掉阅读层，露出下层书架；
   *  · 返回键 → 同样逐层退出（宿主统一处理 popstate）；
   *  · 换书 → 同 role 不同 key，宿主替换旧层（思阅同款：移动端一次一本）。
   */
  private openBookOverlay(bookId: string, title?: string): void {
    if (this.opening.has(bookId)) return;
    this.opening.add(bookId);
    try {
      const self = this;
      const meta = this.stores.store.get?.(bookId);
      const displayTitle = title || meta?.title || "阅读";
      mobileOverlay.open("reader", {
        key: bookId,
        mount: (el) => {
          const comp = new ReaderView({
            target: el,
            props: self.buildReaderProps(
              bookId,
              undefined,
              () => {
                /* 浮层无标题栏：标题变更无需回传 */
              },
              {
                mobileOverlay: true,
                onBack: () => mobileOverlay.close("reader"),
              },
            ),
          });
          // 镜像进 openTabs（tab=null）：focusAnnotation 等轮询路径照常工作
          self.openTabs.set(bookId, { tab: null, comp, title: displayTitle });
          return {
            destroy: () => {
              try {
                comp?.$destroy?.();
              } catch (__swallowErr) {
                logSwallow(__swallowErr, "reader-tab.ts · openBookOverlay destroy", "debug");
              }
              self.openTabs.delete(bookId);
            },
          };
        },
      });
    } catch (e) {
      console.warn("[REword] 移动端打开阅读浮层失败:", e);
    } finally {
      this.opening.delete(bookId);
    }
  }

  /**
   * 持久化当前打开的阅读 Tab 列表（bookId + 书名）。
   * 思源不会自动恢复自定义插件 Tab，关机/重启后这些 Tab 会丢失；
   * 这里把「关机前还开着的书」记到插件数据，等 restart 后由 restoreSession 重开。
   * 防抖写入，避免开/关连续触发时频繁 IO。
   */
  private persistSession(): void {
    if (!this.plugin?.saveData) return;
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    this.sessionTimer = setTimeout(() => {
      this.sessionTimer = null;
      try {
        const open = Array.from(this.openTabs.entries())
          // 2026-10-26 路线 A：移动端浮层会话的镜像记录（tab=null）不参与会话持久化，
          // 避免桌面端 restoreSession 把它们当页签恢复
          .filter(([, rec]) => !!rec.tab)
          .map(([bookId, rec]) => ({
            bookId,
            title: rec.title || "",
          }));
        this.plugin.saveData(READER_SESSION_KEY, { openTabs: open }).catch(() => {});
      } catch (__e) { logSwallow(__e, "reader-tab.ts · persistSession", "debug"); }
    }, 200);
  }

  /**
   * 重启思源后恢复上次打开的阅读 Tab（由插件 onLayoutReady 调用）。
   * - 仅当设置「重启后恢复阅读 Tab」开启；关闭时清理会话，下次不恢复。
   * - 跳过书架已删除的书（避免开出空白页签）。
   * - 与思源自带布局恢复幂等：若思源已重建该 Tab（init 已写入 openTabs），
   *   openBookTab 会直接聚焦、不重复开。
   * - 启动保护（2026-09-05）：先等空闲窗口再恢复，后台窗口不恢复；
   *   若检测到上次启动卡死（启动标记未清除），本次直接跳过并清空会话，
   *   避免「恢复 → 卡死 → 再恢复同一本」的自锁死循环。
   */
  async restoreSession(opts?: { crashed?: boolean }): Promise<void> {
    const t0 = Date.now();
    const finish = (reason: string) => {
      getLogger().info(`[REword] 阅读会话恢复：结束（${reason}），耗时 ${Date.now() - t0}ms`);
      clearLaunchMarker();
    };
    if (!this.plugin?.loadData) return finish("无 loadData");
    let saved: any = null;
    try {
      saved = await this.plugin.loadData(READER_SESSION_KEY);
    } catch (__e) { logSwallow(__e, "reader-tab.ts · loadSession", "debug"); }
    const open = Array.isArray(saved?.openTabs) ? saved.openTabs : [];

    // 读开关：默认开（字段缺失视为开，兼容旧配置）
    let enabled = true;
    try {
      enabled = (this.stores.settingsStore.get() as any)?.layout?.restoreTabsOnLaunch ?? true;
    } catch (__e) { logSwallow(__e, "reader-tab.ts · readRestoreFlag", "debug"); }

    if (!enabled) {
      // 用户关掉了恢复：清掉会话，下次启动不再重开
      try { await this.plugin.saveData(READER_SESSION_KEY, { openTabs: [] }); } catch (__e) {}
      return finish("开关关闭");
    }

    if (open.length === 0) return finish("无待恢复 Tab");

    // 崩溃自愈：上次启动没走完初始化（大概率卡在恢复大书上），本次不再冒险
    if (opts?.crashed) {
      getLogger().warn("[REword] 检测到上次启动未完成初始化（疑似卡死），本次跳过阅读 Tab 自动恢复");
      try { await this.plugin.saveData(READER_SESSION_KEY, { openTabs: [] }); } catch (__e) {}
      try { showMessage("上次启动未能完成，已跳过自动恢复阅读 Tab，请从书架手动打开", 6000); } catch (__e) {}
      return finish("上次启动卡死，已自愈");
    }

    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      getLogger().info("[REword] 阅读会话恢复：窗口后台，本次不恢复");
      return finish("窗口后台");
    }

    // 2026-10-24 移动端适配：移动端启动不自动弹阅读 Dialog（桌面的 Tab 恢复语义
    // 在手机上是"一启动就糊脸一本书"，改为用户点图标 → 书架 → 自己选书）。
    if (isMobile()) {
      return finish("移动端不自动恢复");
    }

    // 让出主线程：等思源启动的密集布局期过去再恢复
    getLogger().info(`[REword] 阅读会话恢复：等待空闲窗口（待恢复 ${open.length} 本）`);
    await waitForLaunchIdle();

    try {
      // 顺序重开（Map 插入序 = 当初打开序，最后一本是最后聚焦的）
      for (const item of open) {
        if (!item?.bookId) continue;
        // 书已被删除则跳过
        let meta: any = null;
        try {
          meta = this.stores.store.get?.(item.bookId);
          if (!meta) continue;
        } catch (__e) { logSwallow(__e, "reader-tab.ts · checkBook", "debug"); }
        // 2026-09-08 启动冻结隔离：冻结 100% 复现于「启动自动恢复 PDF」，
        // 同书手动打开（思源完全启动后）曾正常。先禁 PDF 自动恢复解锁用户，
        // 待渲染侧根因（打点定位中）修复后再放开。
        if (meta?.format === "pdf") {
          getLogger().info(`[REword] 启动冻结隔离：跳过 PDF 自动恢复（${item.bookId}），请从书架手动打开`);
          continue;
        }
        try {
          await this.openBookTab(item.bookId, item.title || undefined);
        } catch (e) {
          console.warn("[REword] 恢复阅读 Tab 失败:", e);
        }
      }
    } finally {
      finish("恢复完成");
    }
  }

  /** 插件卸载：关闭所有阅读 Tab */
  dispose(): void {
    for (const rec of this.openTabs.values()) {
      try {
        rec.tab?.close?.();
      } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · dispose", "debug"); }
    }
    this.openTabs.clear();
    // 2026-10-26 路线 A：移动端浮层会话一并销毁（$destroy 触发 ReaderView 的落盘收尾）
    try {
      mobileOverlay.close("reader");
    } catch (__swallowErr) { logSwallow(__swallowErr, "reader-tab.ts · dispose overlay", "debug"); }
  }

  /**
   * C 跳转定位：打开（或聚焦）书的阅读 Tab，并让 ReaderView 跳转到指定 cfi 弹查看气泡。
   * 由 index.ts 侧边栏阅读批注「原文」点击触发。
   */
  async focusAnnotation(bookId: string, cfi: string): Promise<void> {
    if (!bookId || !cfi) return;
    try {
      await this.openBookTab(bookId);
    } catch (e) {
      console.warn("[REword] focusAnnotation 打开阅读 Tab 失败:", e);
    }
    // openBookTab 后 comp（ReaderView 实例）同步写入 openTabs（init 内 new ReaderView 后立即 set）。
    // 对未开过的书，openTab 异步挂载可能略有延迟，这里短暂轮询等待 comp.focusAnnotation 可用。
    let comp: any = null;
    for (let i = 0; i < 12; i++) {
      comp = this.openTabs.get(bookId)?.comp;
      if (comp?.focusAnnotation) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    if (comp?.focusAnnotation) {
      try {
        await comp.focusAnnotation(cfi);
      } catch (e) {
        console.warn("[REword] focusAnnotation 调用 ReaderView 失败:", e);
      }
    } else {
      console.warn("[REword] focusAnnotation 未找到 ReaderView 实例，无法跳转", { bookId });
    }
  }

  /**
   * 深链（「回原文」）统一入口（2026-12-12）。
   *
   * 与 `focusAnnotation(bookId, cfi)` 的差别只有两点，但都很关键：
   *  ① **先查书在不在**：书 id 是内容指纹，换版本 / 改书名就变 ⇒ 旧链接必然失配。
   *     失配时按书名在书架里找**唯一**同名书兜底（`matchBookByTitle`，有歧义就放弃）；
   *  ② 找不到就**如实返回失败**，由调用方提示用户。旧实现直接开 Tab →
   *     ReaderView 里 `store.get()` 为空 → 报「书籍不存在」，用户只看到一片死寂。
   *
   * 另外把 `anchorText` 透给 ReaderView：cfi 只到元素级，元素跨页时靠它补页内偏移。
   */
  async openDeepLink(
    link: BookDeepLink | null,
  ): Promise<{ ok: boolean; reason?: "missing" | "empty" | "not-ready"; bookId?: string; byTitle?: boolean }> {
    if (!link?.bookId) return { ok: false, reason: "empty" };
    const store = this.stores.store;
    let id = link.bookId;
    let byTitle = false;
    if (!store.get(id)) {
      const hit = matchBookByTitle(store.list, link.title || "");
      if (!hit) {
        getLogger().warn("[REword] 回原文链接失效：bookId 不在书架，书名也找不到唯一同名书", {
          data: { bookId: link.bookId, title: link.title },
        });
        return { ok: false, reason: "missing" };
      }
      byTitle = true;
      getLogger().info("[REword] 回原文链接按书名兜底命中", {
        data: { oldId: link.bookId, newId: hit, title: link.title },
      });
      id = hit;
    }
    try {
      await this.openBookTab(id, store.get(id)?.title);
    } catch (e) {
      console.warn("[REword] openDeepLink 打开阅读 Tab 失败:", e);
    }
    // 同 focusAnnotation：comp 可能还没挂载完，短暂轮询
    let comp: any = null;
    for (let i = 0; i < 12; i++) {
      comp = this.openTabs.get(id)?.comp;
      if (comp?.focusAnnotation) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    if (!comp?.focusAnnotation) {
      // 与「书不存在」区分：Tab / 移动端浮层挂载慢一点而已，书是打开了，只是没法跳
      console.warn("[REword] openDeepLink 未找到 ReaderView 实例", { bookId: id });
      return { ok: false, reason: "not-ready", bookId: id, byTitle };
    }
    // cfi 缺失（只有书名 + 文字锚的极端情况）→ 书打开就算完成，不乱跳
    if (!link.cfi) return { ok: true, bookId: id, byTitle };
    try {
      await comp.focusAnnotation(link.cfi, link.anchorText);
    } catch (e) {
      console.warn("[REword] openDeepLink 调用 ReaderView.focusAnnotation 失败:", e);
    }
    return { ok: true, bookId: id, byTitle };
  }

  /**
   * C 跳转定位（**统一入口**）：打开（或聚焦）书的阅读 Tab，把整条标注记录交给 ReaderView，
   * 由它按 cfi / page / rect 自行分支定位（含 flashRect 闪烁强调）。
   * 与 focusAnnotation 的区别：后者只接受 cfi，而 PDF 文本标注只有 page —— 传进来会撞上
   * 上面的 `if (!bookId || !cfi) return` 静默失败。统一入口覆盖四类标注。
   */
  async focusAnnotationRecord(bookId: string, ann: any, opts?: { split?: boolean }): Promise<void> {
    if (!bookId || !ann) return;
    try {
      await this.openBookTab(bookId, undefined, { split: !!opts?.split });
    } catch (e) {
      console.warn("[REword] focusAnnotationRecord 打开阅读 Tab 失败:", e);
    }
    // 同 focusAnnotation：openBookTab 后 comp 可能尚未挂载，短暂轮询等待
    let comp: any = null;
    for (let i = 0; i < 12; i++) {
      comp = this.openTabs.get(bookId)?.comp;
      if (comp?.focusAnnotationRecord) break;
      await new Promise((r) => setTimeout(r, 120));
    }
    if (comp?.focusAnnotationRecord) {
      try {
        await comp.focusAnnotationRecord(ann);
      } catch (e) {
        console.warn("[REword] focusAnnotationRecord 调用 ReaderView 失败:", e);
      }
    } else if (comp?.focusAnnotation && ann?.cfi) {
      // 降级：旧实例只导出 focusAnnotation → 退回 cfi 链（PDF 无 cfi 时仍跳不动，但不会崩）
      try {
        await comp.focusAnnotation(ann.cfi);
      } catch (e) {
        console.warn("[REword] focusAnnotation 降级调用失败:", e);
      }
    } else {
      console.warn("[REword] focusAnnotationRecord 未找到 ReaderView 实例，无法跳转", { bookId });
    }
  }
}
