<script lang="ts">
  /**
   * 左侧功能竖条（2026-12-02）
   * ------------------------------------------------------------------
   * 桌面档把「上下栏」合并成一条左侧常驻竖条。设计与验收标准都在
   * `docs/左侧功能竖条-实施方案-2026-12-02.md`（§0 / §0.2 / §0.3 / §0.4），
   * 可交互原型是 `docs/2026-12-02/side-rail-demo.html`。
   *
   * ## 为什么是独立组件
   * ReaderView 已经 2.1 万行，而竖条要的东西（进度 + 章节刻度 + 双语三档 +
   * 六个功能入口 + 吸附/收起几何）自成一套。组件只吃 props、不读 store，
   * 状态与持久化都留在 ReaderView（它是设置与 foliate 的唯一持有者）。
   *
   * ## 几条不能随手改的行为（每条都有前因）
   * 1. 颜色只走 `--re-rail-bg/fg/fg2`（来自 `resolvePalette()` 的书页色，
   *    不是宿主 `--b3-*`）：否则换了阅读配色，竖条还是宿主色，和书页打架。
   * 2. **深档提亮用 `--fg` 不用 #fff**：用白会把九套配色全冲成同一种灰。
   * 3. **`.re-rail` 不能写 border**：border-box 下 44 − 2×5 − 2×1 = 32，而按钮
   *    是 34 ⇒ 每侧溢出 1px，看起来「按钮贴边」。厚度由 padding + 0.5px 投影表达。
   * 4. **进度发丝线在盒子外侧**（+7px / 2px），绝对定位贴出去、不参与布局；
   *    关掉只把 opacity 归零，**不回收**那 9px 空档（否则浮层横向跳）。
   * 5. **几何过渡只在 `.animating` 时存在**：拖拽换轴时 w/h 互换，常驻
   *    `transition:width` 会让横竖切换变成一段怪异拉伸。
   * 6. **收起锚点 = 整条在被收那根轴的中心**，不是顶边（§0.4-2）；
   *    竖排 height / 横排 width 是 auto，auto→auto 不触发过渡 ⇒ 两头钉成 px。
   * 7. **书架图标必须带那本斜靠的书**（见 ICONS.shelf 注释）：去掉它，17px 下
   *    会被读成柱状图。
   * 8. 动效一律纯 CSS（项目铁律）：本文件零 Svelte transition/in/out。
   */
  import { onMount, tick } from "svelte";
  import { ICONS } from "./icons.ts";

  type RailDock = "left" | "right" | "top" | "bottom";
  type BilingualView = "source" | "both" | "target";

  /** i18n（由 ReaderView 注入，组件不自己读语言） */
  export let t: (key: string, opts?: Record<string, unknown>) => string;

  /* ---- 配色 ---- */
  export let bg = "#ffffff";
  export let fg = "#17181c";
  export let fg2 = "#555555";
  export let isDark = false;

  /* ---- 进度（四份旧数据的唯一出口） ---- */
  export let progress = 0; // 0..1
  export let progressText = "";
  export let etaText = "";
  export let remainingText = "";
  export let chapterMarks: { left: number; title: string }[] = [];
  export let hairline = true;

  /* ---- 双语 ---- */
  export let reflow = true; // caps.reflow：PDF / 漫画 = false
  export let bilingualView: BilingualView = "source";
  export let bilingualActive = false;
  export let bilingualDone = 0;
  export let bilingualTotal = 0;

  /* ---- 选中态 ---- */
  export let activeToc = false;
  export let activeMarks = false;
  export let activeSearch = false;
  export let activeSettings = false;
  export let activeAi = false;
  export let immersive = false;

  /* ---- 几何（ReaderView 持久化） ---- */
  export let dock: RailDock = "left";
  export let offset = 0.5; // 0..1，沿吸附边方向
  export let collapsed = false;

  /* ---- 回调 ---- */
  export let onShelf: () => void = () => {};
  export let onToc: () => void = () => {};
  export let onMarks: () => void = () => {};
  export let onAi: () => void = () => {};
  export let onSearch: () => void = () => {};
  export let onGoTo: () => void = () => {};
  export let onHistoryBack: () => void = () => {};
  export let onHistoryForward: () => void = () => {};
  export let canGoBack = false;
  export let canGoForward = false;
  export let onSettings: () => void = () => {};
  export let onImmersive: () => void = () => {};
  export let onSelectView: (v: BilingualView) => void = () => {};
  export let onPretranslate: () => void = () => {};
  export let onBilingualSettings: () => void = () => {};
  export let onToggleHairline: () => void = () => {};
  export let onToggleCollapsed: (v: boolean) => void = () => {};
  export let onPersistPos: (dock: RailDock, offset: number) => void = () => {};

  /** 贴边距 / 吸附触发距离（与原型一致） */
  const MARGIN = 12;
  const SNAP = 26;
  /**
   * 纵向的**可用上沿**。
   *
   * 2026-12-02 晚：竖条模式下顶栏整条不再渲染（ReaderView 里 `.reader-toolbar-info-only
   * { display:none }`），原来那条 44 高的「书名 · 章节」绝对定位浮层没了 ⇒ 上沿回到 MARGIN。
   * 于是顶档横排条落在视口 50..94，而正文首行仍在 104，两者不再打架。
   *
   * 同一个值也是左右档纵向的下界（`vTop()`）。
   */
  const TOP_INSET = 8;
  /**
   * 收起态的**长度**（不是宽度）—— 必须与 `.re-rail.collapsed` 的 CSS 逐像素一致，
   * 否则收起动画的终点和 CSS 打起来：中心钉在 24 上、盒子实高 68，收完就往下跳 22px。
   *   竖排：`padding: 4px 0` + 60 的把手 = 68（高度由内容决定，没有显式 height）
   *   横排：`.rail-h.collapsed` 显式 `width: 60px`（border-box，已含 padding）
   */
  const COL = { vert: 68, horz: 60 };

  let railEl: HTMLDivElement | null = null;
  let hostEl: HTMLElement | null = null;

  let x = MARGIN;
  let y = TOP_INSET;
  let dragging = false;
  let folding = false;
  let animating = false;
  let tracking = false;

  /**
   * 收起/展开动画期间「钉住」的长度（由内容决定的那一维：竖排 height / 横排 width）。
   * ⚠️ **必须走 Svelte 的 style 绑定，不能写 `railEl.style.height`**：
   * 根节点的 style 属性本身是绑定的（left/top 每帧都在变），Svelte 每次
   * 重写整个属性都会把 imperative 设的 height 一起抹掉 —— 于是自动高度在
   * 收起动画第 130ms 就把钉住的 433 顶成 68，中心跟着往下漂 42px。
   */
  let pinDim: "" | "width" | "height" = "";
  let pinPx = 0;

  /** 折叠条拖过之后要吞掉紧随的 click（否则拖完顺手就展开） */
  let suppressFoldClick = false;

  let menuOpen: "" | "more" | "bi" = "";
  let menuStyle = "";
  let biMenuStyle = "";

  $: horiz = dock === "top" || dock === "bottom";
  $: pct = Math.max(0, Math.min(100, (Number(progress) || 0) * 100));
  $: progTitle = [progressText, etaText, remainingText].filter(Boolean).join(" · ");
  $: viewIdx = bilingualView === "both" ? 1 : bilingualView === "target" ? 2 : 0;
  $: railStyle =
    `--re-rail-bg:${bg};--re-rail-fg:${fg};--re-rail-fg2:${fg2};` +
    (isDark ? `--re-rail-lift:${fg};--re-rail-whiten:13%;` : `--re-rail-lift:#fff;--re-rail-whiten:42%;`);
  $: railCss =
    `${railStyle}left:${Math.round(x)}px;top:${Math.round(y)}px` +
    (pinDim ? `;${pinDim}:${pinPx}px` : "");

  /* ================= 几何 ================= */
  const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), Math.max(a, b));
  const dims = () => ({ w: railEl?.offsetWidth ?? 0, h: railEl?.offsetHeight ?? 0 });
  const hostSize = () => ({
    w: hostEl?.clientWidth ?? window.innerWidth,
    h: hostEl?.clientHeight ?? window.innerHeight,
  });
  const isVertDock = (d: RailDock) => d === "left" || d === "right";
  /** 纵向可用区间：上沿让开信息条（TOP_INSET），下沿贴底 MARGIN */
  const vTop = () => TOP_INSET;
  const vBottom = (h: number) => hostSize().h - h - MARGIN;

  /** 吸附边 + 沿边自由坐标 → 最终落点 */
  function posFor(d: RailDock, free: number) {
    const { w, h } = dims();
    const host = hostSize();
    const lo = vTop();
    const hi = vBottom(h);
    const xlo = MARGIN;
    const xhi = host.w - w - MARGIN;
    if (d === "left") return { x: MARGIN, y: clamp(free, lo, hi) };
    if (d === "right") return { x: xhi, y: clamp(free, lo, hi) };
    if (d === "top") return { x: clamp(free, xlo, xhi), y: lo };
    return { x: clamp(free, xlo, xhi), y: hi };
  }

  /**
   * 按 offset 比例落位（首次挂载 / 窗口尺寸变化）
   * ⚠️ 映射口径用 `MARGIN` 而不是 `TOP_INSET`：上沿让位（60）只作为**夹取下界**。
   * 若拿 60 当起点，比例中位就落在 (60+hi)/2，比面板正中低 24px ——
   * 出厂 offset=0.5 就不再是「视觉居中」，用户第一眼看到的是偏下的一条。
   */
  function placeByOffset() {
    const { w, h } = dims();
    const host = hostSize();
    const r = clamp(Number(offset) || 0, 0, 1);
    const span = isVertDock(dock)
      ? Math.max(0, host.h - h - MARGIN * 2)
      : Math.max(0, host.w - w - MARGIN * 2);
    const p = posFor(dock, MARGIN + span * r);
    x = p.x;
    y = p.y;
  }

  /** 当前落点 → offset（拖完写回设置，下次开窗还原到同一比例） */
  function offsetOf() {
    const { w, h } = dims();
    const host = hostSize();
    if (isVertDock(dock)) {
      const span = Math.max(1, host.h - h - MARGIN * 2);
      return clamp((y - MARGIN) / span, 0, 1);
    }
    const span = Math.max(1, host.w - w - MARGIN * 2);
    return clamp((x - MARGIN) / span, 0, 1);
  }

  /** 展开后的长度由内容决定 → 每帧读一次实际尺寸，把中心钉在 center 上 */
  function trackCenter(center: number, ms: number) {
    const t0 = performance.now();
    tracking = true;
    const step = () => {
      if (dead || !railEl) {
        tracking = false;
        return;
      }
      const { w, h } = dims();
      const p = posFor(dock, isVertDock(dock) ? center - h / 2 : center - w / 2);
      x = p.x;
      y = p.y;
      if (performance.now() - t0 < ms) requestAnimationFrame(step);
      else {
        tracking = false;
        scheduleSettle();
      }
    };
    requestAnimationFrame(step);
  }

  function scheduleSettle() {
    requestAnimationFrame(() => {
      const p = posFor(dock, isVertDock(dock) ? y : x);
      x = p.x;
      y = p.y;
      placeMenu();
    });
  }

  /* ================= 拖拽（展开态 grip / 收起态整枚把手共用一个实现） ================= */
  type DragState = {
    dx: number;
    dy: number;
    x0: number;
    y0: number;
    moved: boolean;
    threshold: number;
    /** 指针相对定位父级的最后位置：吸附判定与松手归边都只认它，不认条子坐标 */
    px: number;
    py: number;
  };
  let drag: DragState | null = null;
  let moveBusy = false;
  /**
   * 「上一次看到的吸附边」。唯一的用途是识别**外部**换边（设置面板 / 卡片菜单）
   * 与**自己拖出来**的换边：前者要先让 CSS 换向再落位，后者位置已经算好了，
   * 再落一次会被旧 offset 覆盖（真机表现：松手后条子自己又挪一下）。
   * 所以内部换边处必须同步这个值。
   */
  let lastDock: RailDock = dock;

  const hostBox = () => (railEl?.offsetParent as HTMLElement | null)?.getBoundingClientRect() ?? { left: 0, top: 0 };

  function startDrag(e: PointerEvent, threshold: number) {
    if (!railEl) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    const box = hostBox();
    drag = {
      dx: e.clientX - box.left - x,
      dy: e.clientY - box.top - y,
      x0: e.clientX,
      y0: e.clientY,
      moved: false,
      threshold: threshold || 0,
      px: e.clientX - box.left,
      py: e.clientY - box.top,
    };
    dragging = true;
    closeMenus();
  }

  /**
   * 四条边的「离静止位还有多远」。
   *
   * ⚠️ 传进来的必须是**指针**的局部坐标，不能是条子左上角。
   * 用条子坐标会形成自证循环：横排条 433px 长，指针在左边时条子左缘被 clamp 到
   * MARGIN，于是「离左边 0px」立刻把它吸回 left —— 下一帧又开始吸 top，
   * 表现就是条子在两条边之间每帧来回横跳（真机逐帧实测 top/left/top/left）。
   * 用指针位置判定才符合直觉：条子贴哪条边，看的是**手在哪**。
   */
  function nearestEdge(pointerX: number, pointerY: number): [RailDock, number] {
    const host = hostSize();
    const list: [RailDock, number][] = [
      ["left", pointerX - MARGIN],
      ["right", host.w - pointerX - MARGIN],
      ["top", pointerY - vTop()],
      ["bottom", host.h - pointerY - MARGIN],
    ];
    list.sort((a, b) => a[1] - b[1]);
    return list[0];
  }

  /** 指针到某条边「静止位」的距离（负数=已经越过，仍按 0 附近算） */
  function distTo(d: RailDock, px: number, py: number): number {
    const host = hostSize();
    if (d === "left") return px - MARGIN;
    if (d === "right") return host.w - px - MARGIN;
    if (d === "top") return py - vTop();
    return host.h - py - MARGIN;
  }

  /**
   * 换边判定的**滞后带**：只比当前边近一点点不换（临界点上否则会抖）。
   * 返回要采用的边。
   */
  function pickEdge(px: number, py: number, cur: RailDock): RailDock {
    const best = nearestEdge(px, py);
    if (best[0] === cur) return cur;
    if (best[1] > SNAP) return cur;
    return best[1] + 8 < distTo(cur, px, py) ? best[0] : cur;
  }

  /**
   * 拖动：**整条先自由跟着指针走**，只有进到 SNAP（26px）吸附带才贴边钉住。
   * 这一步不能省：竖排时若把 x 一直钉在 MARGIN，用户往右拖时条子纹丝不动，
   * 既看不到「正在往右去」，也判断不出什么时候会吸附（原型就是这么处理的）。
   */
  async function moveDrag(e: PointerEvent) {
    if (!drag) return;
    /**
     * 换轴那一步要 `await tick()`，await 期间来的 pointermove 会重入，
     * 两次都进「换轴」分支的话 dock 会在两边来回跳（看起来就是「莫名跳动」）。
     * 丢掉这一帧的位移无所谓，16ms 后的下一帧就补上了。
     */
    if (moveBusy) return;
    /**
     * 左键已经松开却还在收到 pointermove ⇒ 说明 pointerup 丢了
     * （拖动时指针划进 foliate 的 iframe，那个文档会吞掉父文档的 pointerup，
     * 而 setPointerCapture 让这条 capture 一直挂着）。
     * 不在这里收尾的话，此后鼠标**不按键**随便一动，条子就跟着指针跑。
     */
    if (e.buttons === 0) {
      endDrag();
      return;
    }
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.x0) + Math.abs(e.clientY - drag.y0) < drag.threshold) return;
      drag.moved = true;
    }
    const box = hostBox();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    drag.px = px;
    drag.py = py;

    // 1) 换边：只看**手**离哪条边近（带滞后，临界点不抖）
    const edge = pickEdge(px, py, dock);
    if (edge !== dock) {
      dock = edge;
      // 这是**自己**拖出来的换边：同步 lastDock，别让下面那个
      // `$: dock !== lastDock` 当成外部设置变更、再用旧 offset 把刚落好的位置重算一遍
      //（真机表现：松手后条子还会自己挪一下）。
      lastDock = edge;
      moveBusy = true;
      try {
        await tick(); // 等 class 落地，w/h 互换后才量得到新轴的尺寸
      } finally {
        moveBusy = false;
      }
      if (!drag) return; // 这期间已经松手
      const { w, h } = dims();
      drag.dx = w / 2; // 换轴后改为居中抓取，否则指针和条子会错位
      drag.dy = h / 2;
    }

    const { w, h } = dims();
    const host = hostSize();
    let nx = px - drag.dx;
    let ny = py - drag.dy;
    // 2) 手还在吸附带里 → 把正交那条轴钉死；出带则整条自由跟随
    if (distTo(dock, px, py) <= SNAP) {
      if (dock === "left") nx = MARGIN;
      if (dock === "right") nx = host.w - w - MARGIN;
      if (dock === "top") ny = vTop();
      if (dock === "bottom") ny = host.h - h - MARGIN;
    }
    x = clamp(nx, MARGIN, host.w - w - MARGIN);
    y = clamp(ny, vTop(), host.h - h - MARGIN);
  }

  async function endDrag() {
    if (!drag) return;
    const moved = drag.moved;
    const px = drag.px;
    const py = drag.py;
    drag = null;
    dragging = false;
    if (!moved) return;
    suppressFoldClick = true;
    setTimeout(() => { suppressFoldClick = false; }, 350);
    if (!railEl) return;
    // 松手一律吸附到**最近**那条边：拖动途中没跨过吸附带，落点也不会停在半空。
    // 同样用指针坐标：条子坐标在横排贴左时会被夹到 0，判出来永远是 left。
    const [edge] = nearestEdge(px, py);
    if (edge !== dock) {
      dock = edge;
      lastDock = edge; // 同上：自己拖出来的换边，不要触发外部换边的重新落位
      await tick();
    }
    const p = posFor(dock, isVertDock(dock) ? y : x);
    x = p.x;
    y = p.y;
    scheduleSettle();
    onPersistPos(dock, offsetOf());
  }

  /* ================= 收起 / 展开 ================= */
  let collapseTimers: any[] = [];
  function clearTimers() {
    collapseTimers.forEach((t) => clearTimeout(t));
    collapseTimers = [];
  }

  /**
   * `.collapsed` 几何类要**延后 90ms** 才挂：两拍动画的第一拍是纯淡出。
   * 逻辑态 `collapsed` 立刻翻（标签 / aria / 可拖判定要马上对），
   * 几何类单独一个旗标 —— 提前挂会让 width / padding 和长度轴同一个 0ms 起步，
   * 34 的内容在 24 的盒子里挤一下再收（原型注释里专门写过这条）。
   */
  let clsCollapsed = false;
  $: if (!collapsed) clsCollapsed = false;

  async function toggleCollapsed() {
    if (!railEl) return;
    const next = !collapsed;
    const r = railEl.getBoundingClientRect();
    // 锚点 = 整条在被收那根轴的中心（竖排看竖直中心，横排看水平中心），不是顶边。
    // ⚠️ 必须减掉定位父级的偏移：`r` 是视口坐标，而 x/y 是相对 offsetParent 的
    // 坐标（阅读器面板从 y=42 起），不减就等于把父级偏移当成漂移量（实测 +42px）。
    const box = hostBox();
    const anchor = horiz ? r.left - box.left + r.width / 2 : r.top - box.top + r.height / 2;
    // 由内容决定的那一维（竖排 height / 横排 width）是 auto：auto→auto 不触发过渡，
    // 所以两头都换算成 px。收起态是常量，展开态现量（摘掉 collapsed 读 offsetWidth/Height）。
    const dim = horiz ? "width" : "height";
    const start = Math.round(horiz ? r.width : r.height);

    pinDim = dim;
    pinPx = start;
    await tick(); // 钉住的起点先落到 DOM，后面才有「起点 → 终点」可过渡
    if (!railEl) return;

    let natural = start;
    if (!next) {
      // 展开：此刻还没挂 .animating，松回 auto 量真实长度不会过渡也不会闪
      clsCollapsed = false;
      collapsed = false;
      await tick();
      pinDim = "";
      await tick();
      natural = Math.round((horiz ? railEl.offsetWidth : railEl.offsetHeight) || start);
      pinDim = dim;
      pinPx = start;
      await tick();
      void railEl.offsetHeight; // 逼一次 reflow，钉住的起点才生效
    }

    const target = next ? (horiz ? COL.horz : COL.vert) : natural;
    clearTimers();
    closeMenus(); // 菜单的锚点在竖条里，收起后按钮会 display:none ⇒ 先关掉
    animating = true;
    folding = true;
    collapsed = next;
    onToggleCollapsed(next);

    if (next) {
      collapseTimers.push(
        setTimeout(async () => {
          if (!railEl) return;
          clsCollapsed = true; // 几何类延后 90ms（第一拍只淡出）
          pinPx = target; // 过渡终点
          await tick();
          folding = false;
          trackCenter(anchor, 210);
        }, 90),
      );
      collapseTimers.push(setTimeout(finishCollapse, 350));
    } else {
      pinPx = target;
      await tick();
      trackCenter(anchor, 210);
      collapseTimers.push(setTimeout(() => { folding = false; }, 240));
      collapseTimers.push(setTimeout(finishCollapse, 370));
    }
  }

  function finishCollapse() {
    animating = false;
    if (clsCollapsed !== collapsed) clsCollapsed = collapsed;
    pinDim = "";
    scheduleSettle();
  }

  /* ================= 菜单 ================= */
  type MenuPos = { x: number; y?: number; bottom?: number };

  function menuPos(trigger: HTMLElement): MenuPos {
    const r = trigger.getBoundingClientRect();
    const MW = 196;
    const MH = 190; // 只用于「横向档」的溢出夹取；底档已改成贴边对齐，不再猜高度
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const x = Math.min(Math.max(8, r.left), vw - MW - 8);
    if (dock === "left") return { x: Math.min(r.right + 10, vw - MW - 8), y: Math.min(r.top - 6, vh - MH - 8) };
    if (dock === "right") return { x: Math.max(8, r.left - MW - 10), y: Math.min(r.top - 6, vh - MH - 8) };
    if (dock === "top") return { x, y: r.bottom + 10 };
    // 底档：菜单**底边**贴按钮顶 10px。
    // 原来按 MH=190 反推 top，但三项菜单实测只有 ~120 ⇒ 悬空 70~80px（用户 2026-12-03 截图）。
    // 用 bottom 定位就不必知道菜单高度，两项/三项菜单都一样贴。
    const gap = vh - r.top + 10;
    return { x, bottom: Math.min(Math.max(8, gap), Math.max(8, vh - MH - 8)) };
  }

  /** 坐标对象 → style 片段（底档写 bottom，其余写 top） */
  function menuCss(p: MenuPos): string {
    return p.bottom != null
      ? `left:${Math.round(p.x)}px;bottom:${Math.round(p.bottom)}px`
      : `left:${Math.round(p.x)}px;top:${Math.round(p.y ?? 0)}px`;
  }

  function openMenu(kind: "more" | "bi", e: MouseEvent) {
    e.stopPropagation();
    if (menuOpen === kind) {
      closeMenus();
      return;
    }
    const css = menuCss(menuPos(e.currentTarget as HTMLElement));
    if (kind === "more") {
      menuOpen = "more";
      menuStyle = css;
    } else {
      menuOpen = "bi";
      biMenuStyle = css;
    }
  }

  function closeMenus() {
    menuOpen = "";
  }

  function placeMenu() {
    if (!menuOpen || !railEl) return;
    const trigger = railEl.querySelector<HTMLElement>(`[data-menu-trigger="${menuOpen}"]`);
    if (!trigger) return;
    const tr = trigger.getBoundingClientRect();
    // 收起态下触发器是 display:none（rect 全 0），按 0 定位会把菜单甩到左上角
    if (!tr.width && !tr.height) return;
    const css = menuCss(menuPos(trigger));
    if (menuOpen === "more") menuStyle = css;
    else biMenuStyle = css;
  }

  function onWindowPointerDown(e: PointerEvent) {
    if (!menuOpen) return;
    const target = e.target as HTMLElement;
    if (target.closest?.(".re-rail-menu") || target.closest?.(".re-rail")) return;
    closeMenus();
  }

  function onWindowKey(e: KeyboardEvent) {
    if (e.key === "Escape" && menuOpen) {
      closeMenus();
      return;
    }
    // ⌘\ / Ctrl+\ 收起展开（与 ⋯ 菜单同一入口）
    if ((e.metaKey || e.ctrlKey) && (e.key === "\\" || e.code === "Backslash")) {
      e.preventDefault();
      closeMenus();
      void toggleCollapsed();
    }
  }

  function onResize() {
    if (!railEl) return;
    closeMenus();
    if (drag || animating) return;
    placeByOffset();
  }

  /**
   * 松手的**唯一兜底**：pointerup 绑在把手上只能在正常路径收到，
   * 一旦指针中途进了 iframe / 离开窗口，事件就断了，`drag` 会永久非空。
   * window 级 + blur（切窗口）+ buttons===0 三重守卫，任何一条都能收尾。
   */
  function onWinPointerUp() {
    if (drag) endDrag();
  }
  function onWinPointerMove(e: PointerEvent) {
    if (!drag) return;
    if (e.buttons === 0) {
      endDrag();
      return;
    }
    moveDrag(e);
  }

  /* ================= 生命周期 ================= */
  let dead = false;

  /**
   * 首次落位必须在 `onMount` 里做，**不能**用 `$: if (railEl && !mounted)`：
   * `placeByOffset()` 是在函数体里给 x/y 赋值的，编译器看不见这条赋值依赖，
   * `$: railCss` 就会被排在这个 `$:` 块之前求值 —— 首帧写下去的还是 (12,120)，
   * 之后再没有任何 flush 去纠正，竖条就一直贴在左上角，直到用户点了一下。
   * onMount 在挂载后、首帧绘制前跑，赋值会再排一次 flush，落位与首帧同时生效。
   */
  onMount(() => {
    hostEl = (railEl?.offsetParent as HTMLElement | null) ?? railEl?.parentElement ?? null;
    placeByOffset();
    return () => {
      dead = true;
      clearTimers();
    };
  });

  // 外部换边（设置 / 卡片菜单）：等 CSS 换向生效后再落位
  $: if (railEl && dock !== lastDock) {
    lastDock = dock;
    tick().then(() => {
      if (dead) return;
      placeByOffset();
      scheduleSettle();
    });
  }
</script>

<svelte:window
  on:pointerdown={onWindowPointerDown}
  on:pointermove={onWinPointerMove}
  on:pointerup={onWinPointerUp}
  on:pointercancel={onWinPointerUp}
  on:blur={onWinPointerUp}
  on:keydown={onWindowKey}
  on:resize={onResize}
/>

<div
  class="re-rail"
  class:rail-h={horiz}
  class:collapsed={clsCollapsed}
  class:folding
  class:animating
  class:tracking
  class:dragging
  class:dark={isDark}
  data-dock={dock}
  role="toolbar"
  aria-orientation={horiz ? "horizontal" : "vertical"}
  aria-label={t("阅读工具栏")}
  style={railCss}
  bind:this={railEl}
>
  <!-- 进度发丝线：竖条外侧 +7px。四向吸附只换 data-dock，坐标全在 CSS 里 -->
  <div class="rail-prog" class:off={!hairline}>
    <i style="--pg:{pct}%"></i>
    <b
      style="--pg:{pct}%"
      title={progTitle || t("阅读进度 {p}%", { p: Math.round(pct) })}
    ></b>
    {#each chapterMarks as m, i (i)}
      <u style="--t:{m.left}%" title={m.title}></u>
    {/each}
  </div>

  <button
    class="rail-grip"
    aria-label={t("拖动移动竖条")}
    title={t("拖动移动竖条 · 双击回到中间")}
    on:pointerdown={(e) => startDrag(e, 0)}
    on:dblclick={() => { offset = 0.5; placeByOffset(); onPersistPos(dock, 0.5); }}
  ><i></i></button>

  <!-- 首枚：书架（回书架）。斜靠那本是辨识特征，见 ICONS.shelf 注释 -->
  <button class="rail-btn" data-rail-key="shelf" title={t("书架（回到书架）")} aria-label={t("回到书架")} on:click={onShelf}>
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.shelf}</svg>
  </button>

  <button
    class="rail-btn"
    data-drawer-anchor="toc"
    data-rail-key="toc"
    class:on={activeToc}
    title={t("目录（点空白收起，再点收起）")}
    aria-label={t("目录")}
    on:click={() => { closeMenus(); onToc(); }}
  >
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.toc}</svg>
  </button>

  <button
    class="rail-btn"
    data-drawer-anchor="marks"
    data-rail-key="marks"
    class:on={activeMarks}
    title={t("我的标记（书签 + 摘录 + 生词）")}
    aria-label={t("我的标记")}
    on:click={() => { closeMenus(); onMarks(); }}
  >
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.marks}</svg>
  </button>

  <div class="rail-sep"></div>

  <!-- 双语三档：一个控件（3 格 + 自带页脚），不是「一个控件 + 一枚漂在外面的箭头」 -->
  {#if reflow}
    <div class="rail-seg" role="group" aria-label={t("正文显示")}>
      <span class="rail-seg-pill" style="--idx:{viewIdx}"></span>
      <button class="rail-seg-btn" class:on={viewIdx === 0} title={t("只看原文，不注入译文")} on:click={() => onSelectView("source")}>原</button>
      <button class="rail-seg-btn" class:on={viewIdx === 1} title={t("原文下注入译文，逐段对照")} on:click={() => onSelectView("both")}>双</button>
      <button class="rail-seg-btn" class:on={viewIdx === 2} title={t("隐藏原文，只读译文")} on:click={() => onSelectView("target")}>译</button>
      <button
        class="rail-seg-more"
        data-menu-trigger="bi"
        class:on={menuOpen === "bi"}
        title={bilingualActive ? t("双语翻译中 {d}/{n}", { d: bilingualDone, n: bilingualTotal }) : t("更多双语操作")}
        aria-haspopup="menu"
        aria-expanded={menuOpen === "bi"}
        on:click={(e) => openMenu("bi", e)}
      >
        <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.chevronDown}</svg>
      </button>
    </div>
  {/if}

  <button class="rail-btn" data-rail-key="ai" class:on={activeAi} title={t("阅读助手（AI，读当前章节）")} aria-label={t("阅读助手")} on:click={() => { closeMenus(); onAi(); }}>
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.sparkles}</svg>
  </button>

  <button class="rail-btn" data-rail-key="search" class:on={activeSearch} title={t("搜索全书（F3 / ⌘F）")} aria-label={t("搜索")} on:click={() => { closeMenus(); onSearch(); }}>
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.search}</svg>
  </button>

  <button class="rail-btn" data-rail-key="settings" class:on={activeSettings} title={t("设置")} aria-label={t("设置")} on:click={() => { closeMenus(); onSettings(); }}>
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.settings}</svg>
  </button>

  <div class="rail-sep"></div>

  <button
    class="rail-btn"
    data-menu-trigger="more"
    data-rail-key="more"
    class:on={menuOpen === "more"}
    title={t("更多")}
    aria-label={t("更多")}
    aria-haspopup="menu"
    aria-expanded={menuOpen === "more"}
    on:click={(e) => openMenu("more", e)}
  >
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.more}</svg>
  </button>

  <!-- 底部折叠条：收起后它自己就是把手（可拖 / 点一下展开） -->
  <button
    class="rail-fold"
    title={collapsed ? t("拖动移动 · 点击展开（⌘\\）") : t("收起工具栏（⌘\\）")}
    aria-label={collapsed ? t("展开工具栏") : t("收起工具栏")}
    aria-expanded={!collapsed}
    on:pointerdown={(e) => { if (collapsed) startDrag(e, 5); }}
    on:click={() => {
      // 拖过 5px 就不再当点击（否则拖完顺手把面板展开）
      if (suppressFoldClick) return;
      void toggleCollapsed();
    }}
  >
    <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.chevronLeft}</svg>
  </button>
</div>

{#if menuOpen === "more"}
  <div class="re-rail-menu" class:dark={isDark} style="{railStyle}{menuStyle}" role="menu" aria-label={t("更多")}>
    <button class="menu-item" role="menuitem" on:click={() => { closeMenus(); onGoTo(); }}>
      <span>{t("去往位置")}</span>
    </button>
    <button class="menu-item" role="menuitem" disabled={!canGoBack} on:click={() => { closeMenus(); onHistoryBack(); }}>
      <span>{t("返回上一位置")}</span>
    </button>
    <button class="menu-item" role="menuitem" disabled={!canGoForward} on:click={() => { closeMenus(); onHistoryForward(); }}>
      <span>{t("前进到下一位置")}</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item" role="menuitem" on:click={() => { onToggleHairline(); closeMenus(); }}>
      <span>{t("进度发丝线")}</span>
      <span class="menu-state">{hairline ? "✓" : ""}</span>
    </button>
    <button class="menu-item" role="menuitem" on:click={() => { closeMenus(); onImmersive(); }}>
      <span>{immersive ? t("退出沉浸阅读") : t("沉浸阅读")}</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item" role="menuitem" on:click={() => { closeMenus(); void toggleCollapsed(); }}>
      <span>{t("收起工具栏")}</span>
      <span class="menu-kbd">⌘\</span>
    </button>
  </div>
{/if}

{#if menuOpen === "bi"}
  <div class="re-rail-menu" class:dark={isDark} style="{railStyle}{biMenuStyle}" role="menu" aria-label={t("双语")}>
    <button class="menu-item" role="menuitem" on:click={() => { closeMenus(); onPretranslate(); }}>
      <span>{t("整本预翻译…")}</span>
    </button>
    <button class="menu-item" role="menuitem" on:click={() => { closeMenus(); onBilingualSettings(); }}>
      <span>{t("双语翻译设置")}</span>
    </button>
  </div>
{/if}

<style>
  /* ============================================================
   * 令牌：只声明 4 个原色（bg/fg/fg2 + accent 走宿主），其余全部 color-mix 派生
   * ------------------------------------------------------------
   * 竖条与两个菜单共用同一段（菜单是兄弟节点，不继承 .re-rail 的变量）。
   * ============================================================ */
  /* 阅读器没有全局 `*{box-sizing:border-box}`（那是原型的 reset）。
     不写这条：44 宽 + 左右各 5 padding = 54，按钮 34 会「贴不住边」。 */
  .re-rail,
  .re-rail *,
  .re-rail-menu,
  .re-rail-menu * {
    box-sizing: border-box;
  }

  .re-rail,
  .re-rail-menu {
    --bg: var(--re-rail-bg, #ffffff);
    --fg: var(--re-rail-fg, #17181c);
    --fg2: var(--re-rail-fg2, #555555);
    --accent: var(--b3-theme-primary, #3575d3);

    --text: var(--fg);
    --text-3: color-mix(in srgb, var(--fg2) 74%, var(--bg));
    --hover: color-mix(in srgb, var(--fg) 7%, transparent);
    --border: color-mix(in srgb, var(--fg) 12%, transparent);

    /* 玻璃底色：往亮里提一点再降透明度。
       ⚠️ 深档提亮必须用 --fg（保留色相）；两档都用 #fff 会让九套配色同灰。 */
    --glass-base: color-mix(in srgb, var(--bg) calc(100% - var(--re-rail-whiten, 42%)), var(--re-rail-lift, #fff));
    --glass: color-mix(in srgb, var(--glass-base) 62%, transparent);
    --glass-border: color-mix(in srgb, var(--fg) 10%, transparent);

    /* 浅档 */
    --plate-b: 1;
    --rim-b: 1.35;
    --gloss: rgba(255, 255, 255, 0.38);
    --spec: rgba(255, 255, 255, 0.46);
    --rim-grad: linear-gradient(
      150deg,
      rgba(255, 255, 255, 0.98) 0%,
      rgba(255, 255, 255, 0.34) 22%,
      rgba(255, 255, 255, 0) 46%,
      rgba(255, 255, 255, 0.1) 64%,
      rgba(255, 255, 255, 0.58) 100%
    );
    --inset-hi: rgba(255, 255, 255, 0.78);
    --pool-top: rgba(255, 255, 255, 0.72);
    --pool-bottom: rgba(40, 28, 12, 0.06);
    --glass-shadow: 0 0 0 0.5px color-mix(in srgb, var(--fg) 9%, transparent),
      0 1px 1.5px color-mix(in srgb, var(--fg) 8%, transparent),
      0 12px 24px -8px color-mix(in srgb, var(--fg) 24%, transparent),
      0 38px 68px -28px color-mix(in srgb, var(--fg) 34%, transparent);

    /* 双语胶囊：凹槽 / 滑块 / 未选中文字，明暗各一套 */
    --seg-track: color-mix(in srgb, var(--fg) 6%, transparent);
    --seg-track-in: inset 0 1.5px 3px color-mix(in srgb, var(--fg) 14%, transparent);
    --seg-thumb: rgba(255, 255, 255, 0.96);
    --seg-thumb-shadow: 0 0.5px 1px rgba(0, 0, 0, 0.1), 0 2px 7px -2px rgba(0, 0, 0, 0.2);
    --seg-thumb-ring: rgba(255, 255, 255, 0.85);
    --seg-dim: color-mix(in srgb, var(--fg2) 80%, var(--bg));

    --rail-w: 44px;
    --rail-pad: 5px;
    --rail-hit: 34px;
    --rail-gap: 6px;
    --rail-radius: 22px;
    --ease: var(--reword-ease, cubic-bezier(0.22, 1, 0.36, 1));
    --ease-seg: cubic-bezier(0.32, 0.72, 0, 1);
    --dur: var(--reword-dur-base, 200ms);
    --dur-fast: var(--reword-dur-fast, 150ms);
  }

  .re-rail.dark,
  .re-rail-menu.dark {
    --plate-b: 1.1;
    --rim-b: 1.7;
    --gloss: rgba(255, 255, 255, 0.11);
    --spec: rgba(255, 255, 255, 0.12);
    --rim-grad: linear-gradient(
      150deg,
      rgba(255, 255, 255, 0.4) 0%,
      rgba(255, 255, 255, 0.1) 24%,
      rgba(255, 255, 255, 0.02) 48%,
      rgba(255, 255, 255, 0.06) 66%,
      rgba(255, 255, 255, 0.22) 100%
    );
    --inset-hi: rgba(255, 255, 255, 0.18);
    --pool-top: rgba(255, 255, 255, 0.2);
    --pool-bottom: rgba(0, 0, 0, 0.55);
    --glass-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.09), 0 1px 2px rgba(0, 0, 0, 0.42),
      0 12px 26px -8px rgba(0, 0, 0, 0.5), 0 34px 64px -24px rgba(0, 0, 0, 0.55);
    /* 深档滑块用「前景色混一点」而不是纯白 —— 纯白在深色玻璃上是块塑料 */
    --seg-track: rgba(255, 255, 255, 0.065);
    --seg-track-in: inset 0 1.5px 3px rgba(0, 0, 0, 0.4);
    --seg-thumb: color-mix(in srgb, var(--fg) 30%, transparent);
    --seg-thumb-shadow: 0 1px 2px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.14);
    --seg-thumb-ring: rgba(255, 255, 255, 0.13);
    --seg-dim: color-mix(in srgb, var(--fg2) 84%, var(--bg));
  }

  /* ============================================================
   * 竖条本体 —— 液态玻璃四层：磨砂底 / 顶部走光 / 1px 镜边 / 厚度投影
   * ⚠️ 这里**不能**写 border（见文件头第 3 条）
   * ============================================================ */
  .re-rail {
    position: absolute;
    z-index: var(--rz-toolbar, 5);
    width: var(--rail-w);
    padding: var(--rail-pad);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--rail-gap);
    border-radius: var(--rail-radius);
    corner-shape: superellipse(3.4);
    background:
      radial-gradient(96px 132px at var(--mx, 50%) var(--my, -10%), var(--spec), transparent 74%),
      linear-gradient(168deg, var(--gloss) 0%, transparent 22%),
      var(--glass);
    -webkit-backdrop-filter: blur(20px) saturate(1.85) brightness(var(--plate-b));
    backdrop-filter: blur(20px) saturate(1.85) brightness(var(--plate-b));
    box-shadow: var(--glass-shadow), inset 0 1px 0 var(--inset-hi),
      inset 0 14px 20px -18px var(--pool-top), inset 0 -16px 24px -20px var(--pool-bottom),
      inset 0 -1px 0 color-mix(in srgb, var(--fg) 7%, transparent);
    transition: box-shadow var(--dur) var(--ease);
    touch-action: none;
    user-select: none;
  }

  /* 镜边：1px 环形渐变 + 自身 backdrop 提亮 = 边缘折射。
     mask 把填充裁成一圈，背景只出现在描边位置。
     ⚠️ **`corner-shape` 必须一起 inherit**（2026-12-02 深色翻车点）：
     本体是超级椭圆（superellipse 3.4），而 `::before` 只继承 border-radius
     的话它的角还是**正圆**。深色下镜边是唯一的亮线，于是能看到一条明显
     缩在内部的圆角亮弧（顶部尤其像「双下巴」），底部还会露出一块比本体
     更亮的假盒子。浅色档镜边是白描白，看不出来，所以一直没被发现。
     原型里本来就有这一行，移植时漏了。 */
  .re-rail::before,
  .re-rail-menu::before {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    /* 不支持 corner-shape 的引擎会忽略这行 → 退回正圆，也是本体当时的形状 */
    corner-shape: inherit;
    padding: 1px;
    pointer-events: none;
    background: var(--rim-grad);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask-composite: exclude;
  }
  @supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    .re-rail::before,
    .re-rail-menu::before {
      -webkit-backdrop-filter: blur(0.6px) brightness(var(--rim-b)) saturate(1.4);
      backdrop-filter: blur(0.6px) brightness(var(--rim-b)) saturate(1.4);
    }
  }
  /* 不支持 backdrop-filter 的引擎：落实心，别留半透明窟窿 */
  @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
    .re-rail,
    .re-rail-menu {
      background: var(--glass-base);
    }
  }

  .re-rail.dragging {
    box-shadow: var(--glass-shadow), 0 2px 6px color-mix(in srgb, var(--fg) 14%, transparent),
      0 26px 56px -18px color-mix(in srgb, var(--fg) 34%, transparent), inset 0 1px 0 var(--inset-hi);
  }

  /* 几何过渡只在 .animating（第 5 条）；left/top 不挂过渡，改由 trackCenter 每帧写 */
  .re-rail.animating {
    transition: width var(--dur) var(--ease), height var(--dur) var(--ease),
      padding var(--dur) var(--ease), gap var(--dur) var(--ease),
      border-radius var(--dur) var(--ease), box-shadow var(--dur) var(--ease);
  }
  .re-rail.tracking {
    transition-property: width, height, padding, gap, border-radius, box-shadow;
  }

  .rail-grip {
    width: 100%;
    height: 13px;
    display: grid;
    place-items: center;
    cursor: grab;
    color: var(--text-3);
    opacity: 0.42;
    border-radius: 6px;
    background: none;
    border: none;
    padding: 0;
    transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .rail-grip:hover {
    opacity: 0.9;
    background: var(--hover);
  }
  .re-rail.dragging .rail-grip {
    cursor: grabbing;
  }
  .rail-grip i {
    width: 15px;
    height: 7px;
    display: block;
    background-image: radial-gradient(currentColor 1px, transparent 1.1px);
    background-size: 5px 3.5px;
    background-position: 0 0;
  }

  .rail-btn {
    width: var(--rail-hit);
    height: var(--rail-hit);
    flex: none;
    border-radius: 11px;
    border: none;
    padding: 0;
    background: none;
    display: grid;
    place-items: center;
    color: var(--text);
    opacity: 0.78;
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease),
      opacity var(--dur-fast) var(--ease), transform 260ms var(--ease-seg),
      box-shadow var(--dur-fast) var(--ease);
  }
  .rail-btn .ic {
    width: 17px;
    height: 17px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.7;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .rail-btn:hover {
    background: var(--hover);
    opacity: 1;
  }
  .rail-btn:active {
    transform: scale(0.9);
  }
  /* 选中 = 墨色实心（不加描边、不加阴影光晕） */
  .rail-btn.on {
    opacity: 1;
    background: var(--fg);
    color: var(--bg);
    box-shadow: 0 1px 2px color-mix(in srgb, var(--fg) 30%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.2);
  }
  .rail-btn.on:hover {
    background: color-mix(in srgb, var(--fg) 92%, var(--bg));
  }
  /* ⚠️ 焦点环别用系统高亮色（macOS 是橙色，贴在实心按钮上像贴纸） */
  .re-rail :focus-visible,
  .re-rail-menu :focus-visible {
    outline: 2px solid color-mix(in srgb, var(--fg) 32%, transparent);
    outline-offset: 2px;
  }

  .rail-sep {
    width: 20px;
    height: 1px;
    flex: none;
    margin: 1px 0;
    background: color-mix(in srgb, var(--fg) 12%, transparent);
  }

  /* ============================================================
   * 双语胶囊：34 宽与按钮同宽（32 会让整条看起来对不齐）
   * 竖排 34×84 = 3 格 26×20 + 16 页脚；横排 84×34
   * ============================================================ */
  .rail-seg {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    width: var(--rail-hit);
    height: 84px;
    padding: 4px;
    flex: none;
    border-radius: 999px;
    background: var(--seg-track);
    box-shadow: var(--seg-track-in), inset 0 0 0 0.5px color-mix(in srgb, var(--fg) 6%, transparent);
  }
  .rail-seg .rail-seg-pill {
    position: absolute;
    left: 4px;
    top: 4px;
    width: 26px;
    height: 20px;
    border-radius: 999px;
    background: var(--seg-thumb);
    box-shadow: var(--seg-thumb-shadow), inset 0 0 0 0.5px var(--seg-thumb-ring);
    transform: translateY(calc(var(--idx, 0) * 20px));
    transition: transform var(--dur) var(--ease-seg), background var(--dur) var(--ease);
  }
  .rail-seg-btn,
  .rail-seg-more {
    position: relative;
    z-index: 1;
    width: 26px;
    height: 20px;
    flex: none;
    border: none;
    border-radius: 999px;
    background: none;
    padding: 0;
    display: grid;
    place-items: center;
    font-size: 11px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: 0.04em;
    color: var(--seg-dim);
    cursor: pointer;
    transition: color var(--dur) var(--ease);
  }
  .rail-seg-btn.on {
    color: var(--fg);
    font-weight: 600;
  }
  /* 页脚：收进胶囊内、与三格之间一条 1px 发丝线（左右各缩 7px，不碰圆角） */
  .rail-seg-more {
    width: 26px;
    height: 16px;
    margin-top: 1px;
    color: var(--text-3);
    opacity: 0.6;
    transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  }
  .rail-seg-more::before {
    content: "";
    position: absolute;
    left: -7px;
    right: -7px;
    top: -1px;
    height: 1px;
    background: color-mix(in srgb, var(--fg) 10%, transparent);
  }
  .rail-seg-more:hover,
  .rail-seg-more.on {
    opacity: 1;
    background: var(--hover);
  }
  .rail-seg-more .ic {
    width: 11px;
    height: 11px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.2;
    stroke-linecap: round;
    stroke-linejoin: round;
    transform: rotate(0deg);
  }

  /* ============================================================
   * 进度发丝线：竖条外侧 +7px 的 2px 细线（绝对定位贴出盒子，不参与布局）
   * 四份旧数据（progressText / etaText / remainingText / chapterMarks）的唯一出口
   * ============================================================ */
  .rail-prog {
    position: absolute;
    border-radius: 2px;
    background: color-mix(in srgb, var(--fg) 10%, transparent);
    pointer-events: none;
    transition: opacity var(--dur) var(--ease);
  }
  .rail-prog.off {
    opacity: 0;
  }
  .rail-prog.off b {
    pointer-events: none;
  }
  .rail-prog i {
    position: absolute;
    display: block;
    border-radius: 2px;
    background: color-mix(in srgb, var(--accent) 58%, var(--bg));
    transition: height 240ms linear, width 240ms linear;
  }
  .rail-prog b {
    position: absolute;
    display: block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--accent) 80%, var(--fg));
    box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--glass-base) 86%, transparent),
      0 1px 2px color-mix(in srgb, var(--fg) 26%, transparent);
    pointer-events: auto;
    cursor: default;
    transition: top 240ms linear, left 240ms linear;
  }
  .rail-prog u {
    position: absolute;
    display: block;
    border-radius: 1px;
    background: color-mix(in srgb, var(--fg) 24%, transparent);
  }

  .re-rail[data-dock="left"] .rail-prog {
    right: -9px;
    top: 9px;
    bottom: 9px;
    width: 2px;
  }
  .re-rail[data-dock="right"] .rail-prog {
    left: -9px;
    top: 9px;
    bottom: 9px;
    width: 2px;
  }
  /* 贴上边时「外侧」是上方：夹在信息条（底沿 52）与竖条（顶 60）之间，
     读起来就是一条顶栏下沿的进度条；放下方会正好压到正文首行（104）。 */
  /* 2026-12-02 晚：顶栏信息条去掉后，顶档条子直接顶到面板上沿（视口 50..94），
     发丝线必须改到**下方**（101..103，正好落在正文首行 104 之前）——
     继续放上方 -7 会跑出 .reader-view 被裁掉。 */
  .re-rail[data-dock="top"] .rail-prog {
    left: 9px;
    right: 9px;
    top: auto;
    bottom: -7px;
    height: 2px;
  }
  .re-rail[data-dock="bottom"] .rail-prog {
    left: 9px;
    right: 9px;
    top: -9px;
    height: 2px;
  }
  .re-rail[data-dock="left"] .rail-prog i,
  .re-rail[data-dock="right"] .rail-prog i {
    left: 0;
    right: 0;
    top: 0;
    height: var(--pg, 0%);
  }
  .re-rail[data-dock="top"] .rail-prog i,
  .re-rail[data-dock="bottom"] .rail-prog i {
    top: 0;
    bottom: 0;
    left: 0;
    width: var(--pg, 0%);
  }
  .re-rail[data-dock="left"] .rail-prog b,
  .re-rail[data-dock="right"] .rail-prog b {
    left: -2px;
    top: calc(var(--pg, 0%) - 3px);
  }
  .re-rail[data-dock="top"] .rail-prog b,
  .re-rail[data-dock="bottom"] .rail-prog b {
    top: -2px;
    left: calc(var(--pg, 0%) - 3px);
  }
  /* 章节刻度：1×4 的短划，朝远离竖条一侧伸 */
  .re-rail[data-dock="left"] .rail-prog u {
    top: var(--t);
    left: 0;
    width: 4px;
    height: 1px;
  }
  .re-rail[data-dock="right"] .rail-prog u {
    top: var(--t);
    right: 0;
    width: 4px;
    height: 1px;
  }
  .re-rail[data-dock="top"] .rail-prog u {
    left: var(--t);
    /* 线挪到条子下方后，刻度只能往上探（下面 1px 就是正文首行 104） */
    top: -3px;
    width: 1px;
    height: 4px;
  }
  .re-rail[data-dock="bottom"] .rail-prog u {
    left: var(--t);
    bottom: 0;
    width: 1px;
    height: 4px;
  }

  /* ============================================================
   * 折叠条 / 收起态把手
   * ============================================================ */
  .rail-fold {
    width: var(--rail-hit);
    height: 16px;
    flex: none;
    border: none;
    border-radius: 8px;
    padding: 0;
    background: none;
    display: grid;
    place-items: center;
    color: var(--text-3);
    opacity: 0.5;
    cursor: pointer;
    transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease),
      color var(--dur-fast) var(--ease);
  }
  .rail-fold:hover {
    opacity: 1;
    background: var(--hover);
    color: var(--text);
  }
  .rail-fold .ic {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.1;
    stroke-linecap: round;
    stroke-linejoin: round;
    transform: rotate(var(--fold-rot, 0deg));
    transition: transform 300ms var(--ease-seg);
  }
  /* 箭头路径固定为「‹」（指向左），旋转后必须指向「要退到的那条边」：
     左 0° / 右 180° / 上 90° / 下 -90°（顺时针为正，按数学坐标写会上下颠倒）。
     收起后再 +180° = 指向「点它会往哪边展开」。 */
  .re-rail[data-dock="left"] {
    --fold-rot: 0deg;
  }
  .re-rail[data-dock="right"] {
    --fold-rot: 180deg;
  }
  .re-rail[data-dock="top"] {
    --fold-rot: 90deg;
  }
  .re-rail[data-dock="bottom"] {
    --fold-rot: -90deg;
  }

  .re-rail.folding > :not(.rail-fold) {
    opacity: 0 !important;
    pointer-events: none;
  }
  .re-rail.collapsed {
    width: 24px;
    padding: 4px 0;
    gap: 0;
    border-radius: 12px;
    cursor: grab;
  }
  .re-rail.collapsed > :not(.rail-fold):not(.rail-prog) {
    display: none;
  }
  .re-rail.collapsed .rail-prog {
    opacity: 0;
  }
  .re-rail.collapsed .rail-fold {
    width: 100%;
    height: 60px;
    border-radius: 10px;
    opacity: 0.62;
    color: var(--fg);
    cursor: inherit;
  }
  .re-rail.rail-h.collapsed {
    width: 60px;
    height: 24px;
    padding: 0 4px;
    flex-direction: row;
  }
  .re-rail.rail-h.collapsed .rail-fold {
    width: 100%;
    height: 100%;
  }
  /* 收起后悬停：整枚提亮，而不是在里面再画一个 24×60 的圆角块
     （那样会读成「把手套把手」—— 截图里就是两层圆角边） */
  .re-rail.collapsed::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: var(--hover);
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--dur-fast) var(--ease);
  }
  .re-rail.collapsed:hover::after {
    opacity: 1;
  }
  .re-rail.collapsed:hover .rail-fold {
    opacity: 1;
    background: none;
  }
  .re-rail.collapsed.dragging {
    cursor: grabbing;
  }
  .re-rail.collapsed .rail-fold .ic {
    transform: rotate(calc(var(--fold-rot, 0deg) + 180deg));
  }

  /* ============================================================
   * 横排（贴上/下边）：竖条转成一行，长度由内容决定
   * ⚠️ .rail-seg 必须显式改 flex-direction，否则 3 个 button 会竖着堆
   * ============================================================ */
  .re-rail.rail-h {
    flex-direction: row;
    /* 竖排时宽固定 44、长由内容决定；横排反过来：宽由内容决定、高固定 44 */
    width: auto;
    height: var(--rail-w);
  }
  .re-rail.rail-h .rail-grip {
    width: 13px;
    height: 34px;
  }
  .re-rail.rail-h .rail-grip i {
    width: 7px;
    height: 15px;
    background-size: 3.5px 5px;
  }
  .re-rail.rail-h .rail-sep {
    width: 1px;
    height: 20px;
    margin: 0 1px;
  }
  .re-rail.rail-h .rail-seg {
    flex-direction: row;
    width: 84px;
    height: var(--rail-hit);
    align-items: center;
  }
  .re-rail.rail-h .rail-seg .rail-seg-pill {
    width: 20px;
    height: 26px;
    transform: translateX(calc(var(--idx, 0) * 20px));
  }
  .re-rail.rail-h .rail-seg-btn {
    width: 20px;
    height: 26px;
  }
  .re-rail.rail-h .rail-seg-more {
    width: 16px;
    height: 26px;
    margin-top: 0;
    margin-left: 1px;
  }
  .re-rail.rail-h .rail-seg-more::before {
    left: -1px;
    right: auto;
    top: -7px;
    bottom: -7px;
    width: 1px;
    height: auto;
  }
  .re-rail.rail-h .rail-seg-more .ic {
    transform: rotate(-90deg);
  }
  .re-rail.rail-h .rail-fold {
    width: 16px;
    height: 34px;
  }

  /* ============================================================
   * 菜单（⋯ / 双语页脚）：与竖条同一套玻璃，fixed 定位避开 .reader-view 裁切
   * ============================================================ */
  .re-rail-menu {
    position: fixed;
    z-index: calc(var(--rz-toolbar, 5) + 2);
    width: 196px;
    padding: 5px;
    border-radius: 14px;
    background:
      linear-gradient(168deg, var(--gloss) 0%, transparent 22%),
      color-mix(in srgb, var(--glass-base) 92%, transparent);
    -webkit-backdrop-filter: blur(20px) saturate(1.7) brightness(var(--plate-b));
    backdrop-filter: blur(20px) saturate(1.7) brightness(var(--plate-b));
    box-shadow: var(--glass-shadow), inset 0 1px 0 var(--inset-hi);
    color: var(--fg);
    font-size: 13px;
  }
  .menu-item {
    width: 100%;
    height: 32px;
    padding: 0 9px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    border: none;
    border-radius: 9px;
    background: none;
    color: var(--fg);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }
  .menu-item:hover {
    background: var(--hover);
  }
  .menu-item:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .menu-item:disabled:hover {
    background: none;
  }
  .menu-state {
    color: var(--accent);
    font-size: 12px;
  }
  .menu-kbd {
    color: var(--text-3);
    font-size: 11px;
  }
  .menu-sep {
    height: 1px;
    margin: 5px 8px;
    background: var(--border);
  }
</style>
