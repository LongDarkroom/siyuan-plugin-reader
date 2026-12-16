/**
 * 笔记卡片页签控制器（2026-12-16）
 * ==================================================================
 * 与 AI 页签（ai-tab-controller.ts）同构，职责三件：
 *  1. 在 onload 同步阶段注册自定义页签（type = "reader-notes"）；
 *  2. `open()` 打开 / 聚焦唯一一个笔记卡片页签（桌面）；
 *     `open()` 在移动端改走全屏浮层（openTab 在移动端是空实现）；
 *  3. 把「跳原文」注入视图：视图只回传批注记录，由这里调
 *     ReaderTabController.focusAnnotationRecord（覆盖 EPUB CFI / PDF 页码 / 矩形）。
 */
import { openTab } from "siyuan";
import { t } from "../i18n/index.ts";
import { getLogger } from "../core/logger.ts";
import { logSwallow } from "../core/safe.ts";
import { isMobile } from "../core/env.ts";
import { mobileOverlay } from "../core/mobile-overlay-host.ts";
// @ts-ignore - Svelte 组件
import NotesBrowserView from "./NotesBrowserView.svelte";

export const NOTES_TAB_TYPE = "reader-notes";
/** 移动端浮层角色（mobile-overlay-host 里的 "notes"） */
export const NOTES_OVERLAY_ROLE = "notes";

interface NotesTabRec {
  tab: any;
  view: any;
}

export class NotesTabController {
  private rec: NotesTabRec | null = null;

  /**
   * @param plugin 插件实例（addTab / openShelfTab / readerDock）
   * @param getShelfStore 懒取 BookshelfStore（构造期可能尚未就绪）
   */
  constructor(
    private plugin: any,
    private getShelfStore: () => any,
  ) {}

  /** 必须在 onload 同步阶段调用（addTab 的硬性要求） */
  register(): void {
    const self = this;
    try {
      this.plugin.addTab({
        type: NOTES_TAB_TYPE,
        init(this: any) {
          self.mount(this);
        },
        destroy(this: any) {
          self.unmount(this);
        },
      });
    } catch (e) {
      getLogger().warn("[RE 阅读器] 笔记卡片页签注册失败", { error: e });
    }
  }

  /** 打开或聚焦笔记卡片页签（桌面）/ 全屏浮层（移动端） */
  open(): void {
    if (isMobile()) {
      this.openOverlay();
      return;
    }
    if (this.rec?.tab) {
      try {
        this.rec.tab.parent?.switchTab?.(this.rec.tab.headElement);
        return;
      } catch (__swallowErr) {
        logSwallow(__swallowErr, "notes-tab-controller.ts · focus existing", "debug");
      }
    }
    try {
      void openTab({
        app: this.plugin.app,
        custom: {
          id: `${this.plugin.name}${NOTES_TAB_TYPE}`,
          // 由 index.ts 的 addIcons 注册
          icon: "iconRENotes",
          title: t("笔记卡片"),
          data: {},
        },
        afterOpen: () => {
          try {
            const tab = this.rec?.tab;
            if (tab) tab.parent?.switchTab?.(tab.headElement);
          } catch (__swallowErr) {
            logSwallow(__swallowErr, "notes-tab-controller.ts · afterOpen", "debug");
          }
        },
      });
    } catch (e) {
      getLogger().warn("[RE 阅读器] 打开笔记卡片页签失败", { error: e });
    }
  }

  /**
   * 移动端全屏浮层承载。
   * 角色用 "notes"（叠在书架之上、阅读层之下）：从笔记卡片点原文 → 阅读层盖上来；
   * 从阅读返回 → 回到笔记卡片；关掉笔记卡片 → 回到下层书架 / 思源。
   */
  private openOverlay(): void {
    const plugin = this;
    try {
      mobileOverlay.open(NOTES_OVERLAY_ROLE as any, {
        key: NOTES_OVERLAY_ROLE,
        mount: (el) => {
          el.style.height = "100%";
          el.style.display = "flex";
          el.style.flexDirection = "column";
          el.style.minHeight = "0";
          const comp: any = new NotesBrowserView({
            target: el,
            props: this.viewProps(() => mobileOverlay.close(NOTES_OVERLAY_ROLE as any)),
          });
          return {
            destroy: () => {
              try {
                comp?.$destroy?.();
              } catch (__swallowErr) {
                logSwallow(__swallowErr, "notes-tab-controller.ts · overlay destroy", "debug");
              }
            },
          };
        },
      });
    } catch (e) {
      getLogger().warn("[RE 阅读器] 打开笔记卡片浮层失败", { error: e });
    }
  }

  /** 视图 props（桌面页签与移动浮层同源） */
  private viewProps(onClose?: () => void): any {
    const plugin = this.plugin;
    return {
      store: this.getShelfStore(),
      onClose,
      onOpenAnnotation: (ann: any) => {
        try {
          const bookId = ann?.bookId;
          if (!bookId) return false;
          // 从笔记卡片跳到原文：桌面端默认在右侧分屏开阅读页（左栏保留卡片），
          // 由 openBookTab 按窗口宽度 / 思源「打开页签不分屏」设置自行收敛。
          return plugin.readerDock?.tabController?.focusAnnotationRecord(bookId, ann, { split: true });
        } catch (__swallowErr) {
          logSwallow(__swallowErr, "notes-tab-controller.ts · onOpenAnnotation", "debug");
          return false;
        }
      },
    };
  }

  private mount(custom: any): void {
    if (this.rec) return;
    try {
      custom.element.style.display = "flex";
      custom.element.style.flexDirection = "column";
      custom.element.style.height = "100%";
      custom.element.style.minHeight = "0";
      custom.element.style.position = "relative";
      custom.element.style.overflow = "hidden";
      const holder = document.createElement("div");
      holder.style.cssText =
        "position:relative;flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;";
      custom.element.append(holder);
      if (!this.getShelfStore()) {
        holder.textContent = t("书架尚未就绪，请稍后重试");
        this.rec = { tab: custom.tab, view: null };
        return;
      }
      const view: any = new NotesBrowserView({
        target: holder,
        props: this.viewProps(),
      });
      this.rec = { tab: custom.tab, view };
    } catch (e) {
      getLogger().warn("[RE 阅读器] 笔记卡片页签挂载失败", { error: e });
    }
  }

  private unmount(custom: any): void {
    const rec = this.rec;
    if (!rec) return;
    if (custom?.tab && rec.tab !== custom.tab) return;
    try {
      rec.view?.$destroy?.();
    } catch (__swallowErr) {
      logSwallow(__swallowErr, "notes-tab-controller.ts · destroy view", "debug");
    }
    this.rec = null;
  }

  /** 插件卸载：关掉页签，避免残留指向已销毁实例的组件 */
  dispose(): void {
    try {
      this.rec?.tab?.close?.();
    } catch (__swallowErr) {
      logSwallow(__swallowErr, "notes-tab-controller.ts · dispose", "debug");
    }
    if (this.rec) this.unmount(this.rec.tab);
  }
}
