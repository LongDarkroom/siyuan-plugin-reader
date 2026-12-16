<script context="module" lang="ts">
  /**
   * 书架右键菜单项。
   *
   * 2026-11-03：从实例 script 移到 module script —— Svelte 4 不允许在实例 script 里
   * `export type`（报 "Modifiers cannot appear here"）。这一处塌陷会让 MenuItem 类型
   * 整体失效，连带把子菜单项全推成 unknown（连锁 9 处错误）。
   * 移到 module script 后，BookshelfView 的 `import { type MenuItem }` 照常可用。
   */
  export type MenuItem = {
    /** 按钮文字 */
    label?: string;
    /**
     * 图标：生成表 sel-icons 里的内联 SVG 字符串（取 SEL_ICONS 的某个 value），
     * 不是 emoji，也不要自己手写 svg 标签。
     * 渲染走 {@html ...}，尺寸/描边/主题色全部由全局 .reword-shelf-ico 负责 ——
     * 组件自己的 scoped 样式命不中注入进来的 svg 节点（它们拿不到 scope hash），
     * 这正是那份样式放在全局 less 里的原因。
     */
    icon?: string;
    /** 点击回调 */
    onClick?: () => void;
    /** 嵌套子菜单(hover 展开) */
    children?: MenuItem[];
    /** 分隔线 */
    divider?: boolean;
    /** 危险操作(红色) */
    danger?: boolean;
    /** 禁用 */
    disabled?: boolean;
    /** 当前选中标记(右侧打勾) */
    active?: boolean;
    /** 右侧轻量角标（如新功能「新」；2026-12-16 笔记卡片引导） */
    badge?: string;
  };
</script>

<script lang="ts">
  /**
   * 书架右键菜单 - 通用轻量组件
   * ----------------------------------------------------------------
   * - 单例:全文档只一个 menu 元素(切换数据时只更新内容)
   * - 子菜单:hover 展开,不需点击
   * - 自动关闭:点击外部 / Esc / 滚轮 / 窗口 resize
   * - 视口边缘 flip:避免超出右/下边界
   *
   * [2026-08-29] P2 书架 I1 改造
   */
  import { onMount, onDestroy, tick } from "svelte";
  // 2026-10-11 美化 P1：菜单项图标换成与工具栏同一张生成表里的 Tabler 线性 SVG。
  // 此前 icon 字段是 emoji —— 菜单和刚换完的顶栏/工具栏并排看会「一半线性、一半彩色」，
  // 而彩色 emoji 在深色模式下还自带背景，是这次统一要消灭的那一类。
  import { SEL_ICONS } from "./sel-icons.generated.ts";


  export let items: MenuItem[] = [];
  export let x: number;
  export let y: number;
  /** 用于暴露给父组件的 close 事件 */
  import { createEventDispatcher } from "svelte";
  const dispatch = createEventDispatcher<{ close: void }>();

  let menuEl: HTMLDivElement;
  let openSubmenuIdx = -1;
  /** 当前展开的子菜单项（派生：{#if} 里的 ?. 收窄不会传递到 {#each}，
   *  直接写 items[openSubmenuIdx].children 会是 MenuItem[] | undefined）。 */
  let openSubmenuItems: MenuItem[] = [];
  $: openSubmenuItems = openSubmenuIdx >= 0 ? (items[openSubmenuIdx]?.children ?? []) : [];
  let submenuPos = { x: 0, y: 0 };
  let adjusted = { x: 0, y: 0 };

  /** 视口边缘 flip:菜单放不下就反向 */
  async function adjustPosition() {
    await tick();
    if (!menuEl) return;
    const rect = menuEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let nx = x;
    let ny = y;
    if (rect.right > vw - 8) nx = Math.max(8, vw - rect.width - 8);
    if (rect.bottom > vh - 8) ny = Math.max(8, vh - rect.height - 8);
    adjusted = { x: nx, y: ny };
  }

  onMount(() => {
    adjustPosition();
    // 自动关闭
    setTimeout(() => {
      window.addEventListener("mousedown", onDocClick, true);
      window.addEventListener("keydown", onKey);
      window.addEventListener("scroll", close, true);
      window.addEventListener("resize", close);
    }, 0);
  });

  onDestroy(() => {
    window.removeEventListener("mousedown", onDocClick, true);
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("scroll", close, true);
    window.removeEventListener("resize", close);
  });

  function onDocClick(e: MouseEvent) {
    if (!menuEl) return;
    if (e.target instanceof Node && menuEl.contains(e.target)) return;
    close();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  }

  export function close() {
    openSubmenuIdx = -1;
    dispatch("close");
  }

  function onItemClick(item: MenuItem, idx?: number) {
    if (item.disabled) return;
    if (item.children?.length) {
      // 2026-10-24 移动端适配：触屏没有 hover，点按父项 = 展开/收起子菜单
      // （桌面行为不变：hover 展开仍由 onItemEnter 处理，两者共存）。
      if (idx != null) {
        if (openSubmenuIdx === idx) {
          openSubmenuIdx = -1;
          return;
        }
        const btn = menuEl?.querySelectorAll(".shelf-menu-item")[idx] as HTMLElement | undefined;
        if (btn) {
          openSubmenuIdx = idx;
          void positionSubmenu(btn.getBoundingClientRect());
        }
      }
      return;
    }
    item.onClick?.();
    close();
  }

  /** 子菜单 x 定位：窄屏钳到视口内（右侧放不下就贴右缘，2026-10-24 移动端适配） */
  function clampSubmenuX(x: number): number {
    return Math.max(4, Math.min(x, window.innerWidth - 186));
  }

  /**
   * 子菜单定位（2026-11-19 P2-12）。
   *
   * 桌面：父项右侧、同 top（原行为）。
   * 底部 action sheet（body.re-w600）：父菜单已经是贴底全宽的 sheet，
   * 「向右飞出」会跑出屏幕右侧、并且盖住父菜单的文字 ⇒ 改成**叠加在父菜单之上**
   * （左对齐父菜单 + 12px 内缩），量一次实际高度后整体夹进视口。
   * 之前的实现只把 `min-width` 改小、位置仍按桌面算，于是子菜单贴在父菜单右上角
   * 并压住父菜单内容 —— 能用但视觉粗糙。
   */
  async function positionSubmenu(anchor: DOMRect) {
    const sheet = document.body.classList.contains("re-w600");
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (!sheet) {
      submenuPos = { x: clampSubmenuX(anchor.right + 2), y: anchor.top };
      return;
    }
    const mr = menuEl?.getBoundingClientRect();
    submenuPos = {
      x: Math.max(8, Math.min((mr?.left ?? 8) + 12, vw - 8 - 186)),
      y: anchor.top,
    };
    // 子菜单高度取决于条目数（颜色子菜单有 10+ 行），只能渲染后量一次再夹
    await tick();
    const sub = menuEl?.querySelector(".shelf-menu-submenu") as HTMLElement | null;
    if (!sub) return;
    const sr = sub.getBoundingClientRect();
    const y = Math.min(Math.max(8, anchor.top), Math.max(8, vh - 8 - sr.height));
    const x = Math.min(Math.max(8, submenuPos.x), Math.max(8, vw - 8 - sr.width));
    submenuPos = { x, y };
  }

  function onItemEnter(idx: number, item: MenuItem, e: MouseEvent) {
    if (!item.children?.length) {
      openSubmenuIdx = -1;
      return;
    }
    openSubmenuIdx = idx;
    // 子菜单位置:菜单项右侧,垂直对齐（sheet 形态见 positionSubmenu）
    const t = e.currentTarget as HTMLElement;
    void positionSubmenu(t.getBoundingClientRect());
  }

  function onItemLeave(e: MouseEvent) {
    const next = e.relatedTarget as Node | null;
    // 如果移到了子菜单内,不关闭
    if (next && menuEl?.contains(next)) return;
    // 200ms 延迟,让用户移到子菜单
    setTimeout(() => {
      if (openSubmenuIdx >= 0) {
        const sub = menuEl?.querySelector(".shelf-menu-submenu:hover");
        if (sub) return;
        openSubmenuIdx = -1;
      }
    }, 150);
  }
</script>

<div
  bind:this={menuEl}
  class="shelf-context-menu"
  style="left:{adjusted.x}px; top:{adjusted.y}px"
  role="menu"
  on:mouseleave={() => (openSubmenuIdx = -1)}
>
  {#each items as item, i (i)}
    {#if item.divider}
      <div class="shelf-menu-divider"></div>
    {:else}
      <button
        type="button"
        class="shelf-menu-item"
        class:danger={item.danger}
        class:disabled={item.disabled}
        class:has-submenu={!!item.children?.length}
        class:active={item.active}
        role="menuitem"
        on:click={() => onItemClick(item, i)}
        on:mouseenter={(e) => onItemEnter(i, item, e)}
        on:mouseleave={onItemLeave}
      >
        <span class="shelf-menu-icon reword-shelf-ico">{@html item.icon || ""}</span>
        <span class="shelf-menu-label">{item.label || ""}</span>
        {#if item.badge}
          <span class="shelf-menu-badge">{item.badge}</span>
        {/if}
        {#if item.active}
          <span class="shelf-menu-check reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.confirm}</span>
        {/if}
        {#if item.children?.length}
          <span class="shelf-menu-arrow reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.chevronRight}</span>
        {/if}
      </button>
    {/if}
  {/each}
  {#if openSubmenuIdx >= 0 && items[openSubmenuIdx]?.children}
    <div
      class="shelf-menu-submenu"
      style="left:{submenuPos.x}px; top:{submenuPos.y}px"
      role="menu"
    >
      {#each openSubmenuItems as sub, j (j)}
        {#if sub.divider}
          <div class="shelf-menu-divider"></div>
        {:else}
          <button
            type="button"
            class="shelf-menu-item"
            class:danger={sub.danger}
            class:disabled={sub.disabled}
            class:active={sub.active}
            role="menuitem"
            on:click={() => onItemClick(sub)}
          >
            <span class="shelf-menu-icon reword-shelf-ico">{@html sub.icon || ""}</span>
            <span class="shelf-menu-label">{sub.label || ""}</span>
            {#if sub.active}
              <span class="shelf-menu-check reword-shelf-ico reword-shelf-ico--xs">{@html SEL_ICONS.confirm}</span>
            {/if}
          </button>
        {/if}
      {/each}
    </div>
  {/if}
</div>

<style>
  /*
   * ===================== 观感（2026-12-05 重做） =====================
   *
   * 上一版是「系统默认右键菜单」的形态：6px 圆角、4px 上下留白、hover 底色
   * 直接铺满整行到描边（直角切边）、分隔线密到和文字撞在一起、图标与文字
   * 只隔 8px。十项排下来像一张表格，读不出分组。
   *
   * 这一版按现代浮层的语法重排（与书架 12px 圆角、L3 阴影同一档）：
   *  · 容器 12px 圆角 + 6px 内边距，item 用 7px 圆角自己浮起来 —— hover
   *    是「一块圆角高亮」而不是「一条横贯的灰带」；
   *  · item 定高 32px（不用 padding 撑），十个项的基线完全对齐；
   *  · 图标固定 16px 槽、走次级文字色，hover 时和文字一起提到正文色；
   *  · 分隔线左右各缩进 10px，不碰到描边，视觉上是「分组」不是「表格线」；
   *  · 危险项文字往正文色混 30% —— 思源浅色主题的 error 是 #e1717c，
   *    压在同色 12% 底上只有 2.7:1，纯色字根本读不清。
   *
   * ⚠️ 动效只走 CSS transition（项目铁律：零 Svelte transition 指令），
   * 时长/曲线取 --reword-dur-* / --reword-ease，令牌拿不到时用兜底值。
   */

  .shelf-context-menu,
  .shelf-menu-submenu {
    box-sizing: border-box;
    background: var(--b3-theme-background, #fff);
    border: 1px solid color-mix(in srgb, var(--b3-theme-on-background, #333) 9%, transparent);
    border-radius: 12px;
    padding: 6px;
    color: var(--b3-theme-on-background, #333);
    font-size: 13px;
    user-select: none;
    /* 三层叠出来的「浮起来」：贴边的一层负责描出轮廓（深色主题下也成立），
       中间一层是近距投影，最外一层是大半径的软阴影。单层阴影要么糊、要么假。 */
    box-shadow:
      0 0 0 0.5px rgba(0, 0, 0, 0.04),
      0 3px 8px rgba(0, 0, 0, 0.07),
      0 14px 34px -10px rgba(0, 0, 0, 0.26);
    /* 出现时淡入：右键菜单是「凭空冒出来」的，硬切会让人先找一下再确认。
       ⚠️ 只做 opacity —— 菜单是 position:fixed，加 transform 会让它的
       fixed 子元素（子菜单）改吃父级做包含块，定位整体偏掉。 */
    animation: shelf-menu-in var(--reword-dur-fast, 150ms) var(--reword-ease, ease);
  }
  @keyframes shelf-menu-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .shelf-context-menu,
    .shelf-menu-submenu {
      animation: none;
    }
  }
  .shelf-context-menu {
    position: fixed;
    z-index: 10000;
    min-width: 208px;
    max-width: 288px;
    /* 菜单项多时（分组菜单有十几项）不许溢出视口：滚动自己也比截断好 */
    max-height: calc(100vh - 24px);
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .shelf-menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    box-sizing: border-box;
    width: 100%;
    /* 定高：不用 padding 撑行高，图标 16px 与文字 13px 混排时行高才一致 */
    height: 32px;
    padding: 0 10px;
    border: none;
    border-radius: 7px;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color var(--reword-dur-fast, 150ms) var(--reword-ease, ease);
  }
  .shelf-menu-item:hover:not(.disabled) {
    /* R1：交互态底色必须用 --b3-list-hover（七套主题全有定义），
       --b3-theme-background-light 在 Neo/Asri 下与底色 ΔRGB = 0，等于没反馈。 */
    background: var(--b3-list-hover, rgba(55, 138, 221, 0.14));
    color: var(--b3-theme-on-background, #333);
  }
  .shelf-menu-item.active {
    font-weight: 500;
  }
  .shelf-menu-item.danger {
    /* 76%：浅色主题往深里压（#e1717c 压在白底上只有 2.7:1），
       深色主题往亮里抬（往 on-background 混 = 往白里混）——同一行代码两边都对。 */
    color: color-mix(in srgb, var(--b3-theme-error, #e24b4a) 76%, var(--b3-theme-on-background, #333));
  }
  .shelf-menu-item.danger:hover:not(.disabled) {
    background: color-mix(in srgb, var(--b3-theme-error, #e24b4a) 12%, transparent);
    color: color-mix(in srgb, var(--b3-theme-error, #e24b4a) 88%, var(--b3-theme-on-background, #333));
  }
  .shelf-menu-item.disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }
  .shelf-menu-item.has-submenu {
    position: relative;
  }
  /* 图标槽固定 16px：注入的 svg 由全局 .reword-shelf-ico 定尺寸，
     这里只负责「居中 + 层次」。
     层次用「正文色 55% 透明度」而不是固定灰：思源的 on-surface-light 在
     深色主题里几乎是白的，图标和文字会糊成一片；按文字色稀释则两套主题都
     自然低一档。hover 时补满，图标和文字一起「亮起来」。 */
  .shelf-menu-icon {
    flex: 0 0 16px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: color-mix(in srgb, var(--b3-theme-on-background, #333) 55%, transparent);
    transition: color var(--reword-dur-fast, 150ms) var(--reword-ease, ease);
  }
  .shelf-menu-item:hover:not(.disabled) .shelf-menu-icon {
    color: var(--b3-theme-on-background, #333);
  }
  /* 危险项：图标跟着文字走，不稀释（红本身已经是弱色，再淡就看不见了） */
  .shelf-menu-item.danger .shelf-menu-icon,
  .shelf-menu-item.danger:hover:not(.disabled) .shelf-menu-icon {
    color: currentColor;
  }
  .shelf-menu-label {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* 2026-12-16：新功能角标（手机 ⋯ 菜单里的「笔记卡片」提醒用） */
  .shelf-menu-badge {
    flex: none;
    margin-left: auto;
    height: 16px;
    padding: 0 5px;
    display: inline-flex;
    align-items: center;
    border-radius: 8px;
    background: var(--b3-theme-primary, #5557d0);
    color: var(--b3-theme-on-primary, #fff);
    font-size: 9px;
    font-weight: 700;
    line-height: 1;
    letter-spacing: 0.2px;
  }
  /* 箭头与勾统一贴右缘：margin-left:auto 比定宽 margin 稳，
     label 长短变化时右侧指示块的位置不会跟着漂。 */
  .shelf-menu-arrow {
    flex-shrink: 0;
    margin-left: auto;
    color: var(--b3-theme-on-surface-light, #888);
  }
  .shelf-menu-check {
    flex-shrink: 0;
    margin-left: auto;
    color: var(--b3-theme-primary, #378add);
  }
  /* 分隔线两侧缩进 10px：贴着卡片内边距，看起来是「分组」而不是「表格框线」 */
  .shelf-menu-divider {
    height: 1px;
    /* 上下 6px：太贴会让相邻两项看起来还是一组，太松又像两条断开的菜单 */
    margin: 6px 10px;
    background: color-mix(in srgb, var(--b3-theme-on-background, #333) 9%, transparent);
  }
  .shelf-menu-submenu {
    position: fixed;
    z-index: 10001;
    min-width: 176px;
    max-height: calc(100vh - 24px);
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  /* 2026-10-24 移动端适配 Phase 4：手机上右键菜单（长按/⋯ 唤起）转为底部 action sheet。
     !important 压过 inline left/top（组件按点击点定位，手机上贴边易溢出）。 */
  /* 2026-11-19 P2-3：原 `@media (max-width:600px)`。本菜单 use:portal 挂 body，
     不在书架子树里 ⇒ 用 body 上的档位类 re-w600（唯一真源 BREAKPOINTS.largePhone）。 */
  :global(body.re-w600) .shelf-context-menu {
    left: 8px !important;
    right: 8px !important;
    top: auto !important;
    bottom: calc(12px + env(safe-area-inset-bottom, 0px)) !important;
    max-width: none;
    /* sheet 形态：圆角收到 14px，底部贴屏更稳（手机上 12px 会显得方） */
    border-radius: 14px;
  }
  /* 触屏没有 hover，行高按 44px 的点击目标给 */
  :global(body.re-w600) .shelf-menu-item {
    height: auto;
    min-height: 44px;
    border-radius: 10px;
  }
  /* 底部 sheet 下子菜单改为叠加在父菜单上方，不再向右飞出屏幕 */
  :global(body.re-w600) .shelf-menu-submenu {
    min-width: 180px;
    border-radius: 14px;
  }
</style>
