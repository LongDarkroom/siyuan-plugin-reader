<script lang="ts">
  /**
   * 选段「即时解释」小窗（2026-12-12）
   * ------------------------------------------------------------------
   * 2026-12-12 用户定稿的形态（视觉稿 demo/问AI-精简版小窗-2026-12-12.html）：
   *  - 头部只有「✦ 选中的词」+ 图钉 + 关闭；
   *  - 正文是思源排版（Lute 出的真块），不是自绘 Markdown；
   *  - 底部两个动作：在右栏继续（弱）、存为批注（主）；
   *  - 每段左侧一个「＋」，勾上就是「只存这一段」，底栏出现「已选 N 段」。
   *
   * 这里只负责「显示 + 挑段 + 发出意图」，取词、提问、落库都在 ReaderView：
   *  小窗不该知道 cfi / 批注存储 / 猜想 API 长什么样。
   */
  import { createEventDispatcher, onDestroy, tick } from "svelte";
  import { t } from "../i18n/index.ts";
  import { renderAnswer, answerBlocks, blockToMarkdown } from "../ai/quick-render.ts";

  const dispatch = createEventDispatcher<{
    close: void;
    pin: void;
    toDock: void;
    retry: void;
    saveNote: { blocks: string[] };
  }>();

  /** 是否显示（父级控制） */
  export let visible = false;
  /** 选中的文字（头部标题） */
  export let word = "";
  /** 答案 Markdown（流式累加；父级每个 token 更新一次） */
  export let md = "";
  /** 首字还没到 */
  export let loading = false;
  /** 失败文案（空 = 无错） */
  export let error = "";
  /** 图钉：固定后不随点外部收起，且可拖头部 */
  export let pinned = false;
  /** 手机形态：贴底抽屉 */
  export let sheet = false;
  /** 锚点（positionPopupNear 给的容器坐标）+ 展开朝向 */
  export let anchorX = 0;
  export let anchorY = 0;
  export let place: "above" | "below" | "left" | "right" = "below";
  /** 视口尺寸（由父级给 readerView 的实测值，避免容器有偏移时夹错边） */
  export let viewW = 1024;
  export let viewH = 800;

  let cardEl: HTMLElement | null = null;
  let mdEl: HTMLElement | null = null;
  let bodyEl: HTMLElement | null = null;

  /** 已勾选的块序列（渲染会重建 DOM，所以按「第几个块」记，不按元素引用） */
  let picked = new Set<number>();
  $: pickedCount = picked.size;

  /** 记住上一次渲染过的源码，避免同一帧重复渲染 */
  let renderedMd = "";
  let renderTimer: any = null;
  /** 卡片左上角（按实测尺寸算，答案变长时重算） */
  let posLeft = 0;
  let posTop = 0;

  const PICK_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
  const CHECK_SVG =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.6l3.4 3.4L13 5.2"/></svg>';

  /** 流式期间节流渲染：每个 token 都跑一遍 Lute 会把主线程打满 */
  function scheduleRender(): void {
    if (!visible) return;
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      doRender();
    }, 70);
  }

  function doRender(): void {
    if (!mdEl) return;
    if (renderedMd === md) return;
    renderedMd = md;
    renderAnswer(mdEl, md);
    const blocks = answerBlocks(mdEl);
    blocks.forEach((blk, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "aiq-pick";
      btn.setAttribute("data-aiq-handle", "");
      btn.setAttribute("title", t("只把这一段存为批注"));
      btn.innerHTML = PICK_SVG;
      blk.insertBefore(btn, blk.firstChild);
      if (picked.has(i)) {
        blk.setAttribute("data-picked", "1");
        btn.innerHTML = CHECK_SVG;
        btn.setAttribute("title", t("取消这一段"));
      }
    });
    void clampIntoView();
  }

  /**
   * 按「实测尺寸」把卡片摆到锚点旁边并夹进视口。
   * 为什么不交给 positionPopupNear 一次算死：它拿的是**估高**（320），
   * 答案一长实测就到 520 ⇒ 顶部开窗、长答案会掉到屏幕外。这里每次内容变化都重算。
   */
  async function clampIntoView(): Promise<void> {
    await tick();
    const el = cardEl;
    if (!el) return;
    const w = el.offsetWidth || 384;
    const h = el.offsetHeight || 320;
    const vw = viewW || window.innerWidth;
    const vh = viewH || window.innerHeight;
    let x = anchorX;
    let y = anchorY;
    if (place === "above") { x = anchorX - w / 2; y = anchorY - h; }
    else if (place === "below") { x = anchorX - w / 2; y = anchorY; }
    else if (place === "left") { x = anchorX - w; y = anchorY - h / 2; }
    else { x = anchorX; y = anchorY - h / 2; }
    posLeft = Math.max(8, Math.min(x, vw - w - 8));
    posTop = Math.max(8, Math.min(y, vh - h - 8));
  }

  $: if (visible) {
    if (md && md !== renderedMd) scheduleRender();
    void clampIntoView();
  }
  $: if (!visible) {
    picked = new Set();
    renderedMd = "";
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
  }
  $: if (md && !loading) scheduleRender();

  /** 点击段左侧 ＋：切换这一段是否带进批注 */
  function onBodyClick(e: MouseEvent): void {
    const btn = (e.target as HTMLElement)?.closest?.(".aiq-pick") as HTMLElement | null;
    if (!btn || !mdEl) return;
    e.stopPropagation();
    e.preventDefault();
    const blk = btn.parentElement as HTMLElement | null;
    if (!blk) return;
    const idx = answerBlocks(mdEl).indexOf(blk);
    if (idx < 0) return;
    if (picked.has(idx)) picked.delete(idx);
    else picked.add(idx);
    picked = new Set(picked); // 触发响应式：底栏计数/主按钮文案跟着变
    const on = picked.has(idx);
    blk.toggleAttribute("data-picked", on);
    btn.innerHTML = on ? CHECK_SVG : PICK_SVG;
    btn.setAttribute("title", on ? t("取消这一段") : t("只把这一段存为批注"));
  }

  function onSave(): void {
    if (!mdEl || loading || error) return;
    const blocks = answerBlocks(mdEl);
    const list = picked.size > 0
      ? blocks.filter((_, i) => picked.has(i))
      : blocks;
    const mdBlocks = list.map((b) => blockToMarkdown(b)).filter(Boolean);
    if (!mdBlocks.length) return;
    dispatch("saveNote", { blocks: mdBlocks });
  }

  function onClearPicks(e: MouseEvent): void {
    e.stopPropagation();
    picked = new Set();
    if (!mdEl) return;
    answerBlocks(mdEl).forEach((blk) => {
      blk.removeAttribute("data-picked");
      const btn = blk.querySelector(".aiq-pick") as HTMLElement | null;
      if (btn) {
        btn.innerHTML = PICK_SVG;
        btn.setAttribute("title", t("只把这一段存为批注"));
      }
    });
  }

  /* ---- 固定后可拖头部（和视觉稿同一手感） ---- */
  let drag: { dx: number; dy: number } | null = null;
  function onHeadDown(e: PointerEvent): void {
    if (!pinned) return;
    if ((e.target as HTMLElement)?.closest("button")) return;
    const r = cardEl?.getBoundingClientRect();
    if (!r) return;
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }
  function onHeadMove(e: PointerEvent): void {
    if (!drag || !cardEl) return;
    const w = cardEl.offsetWidth || 384;
    const h = cardEl.offsetHeight || 320;
    posLeft = Math.max(8, Math.min(e.clientX - drag.dx, (viewW || window.innerWidth) - w - 8));
    posTop = Math.max(8, Math.min(e.clientY - drag.dy, (viewH || window.innerHeight) - h - 8));
  }
  function onHeadUp(): void {
    drag = null;
  }

  onDestroy(() => {
    if (renderTimer) clearTimeout(renderTimer);
  });
</script>

{#if visible}
  <!-- 外层不吃事件：只有卡片本体可点，避免挡住正文的选取/滚动 -->
  <div class="aiq-layer" class:sheet>
    <div
      class="aiq-card"
      class:sheet
      class:pinned
      class:placing={!md && loading}
      bind:this={cardEl}
      style={sheet ? "" : `left:${posLeft}px; top:${posTop}px;`}
      role="dialog"
      aria-label={t("解释选中的文字")}>
      <div
        class="aiq-head"
        on:pointerdown={onHeadDown}
        on:pointermove={onHeadMove}
        on:pointerup={onHeadUp}
        on:pointercancel={onHeadUp}>
        <span class="aiq-kicker">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 3l1.7 4.4 4.4 1.7-4.4 1.7L12 16.2l-1.7-4.4L5.9 9.1l4.4-1.7L12 3z" />
            <path d="M18.3 15.2l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8z" opacity=".7" />
          </svg>
          <b>{word}</b>
        </span>
        <span class="aiq-spacer"></span>
        {#if !sheet}
          <button class="aiq-icon" class:on={pinned} title={t("固定窗口：点外部、翻页都不收起")} on:click={() => dispatch("pin")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
              <path d="M9 4h6l-1 5 3 3v1H7v-1l3-3-1-5z" /><path d="M12 13v7" />
            </svg>
          </button>
        {/if}
        <button class="aiq-icon" title={t("关闭（Esc）")} on:click={() => dispatch("close")}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
      <div class="aiq-body" bind:this={bodyEl} on:click={onBodyClick} role="presentation">
        {#if error}
          <p class="aiq-err">{error}</p>
          <button class="aiq-retry" on:click={() => dispatch("retry")}>{t("重试")}</button>
        {:else if loading && !md}
          <div class="aiq-skel" aria-label={t("正在生成")}><i></i><i></i><i></i></div>
        {/if}
        <div class="aiq-md reader-note-protyle" class:streaming={loading} bind:this={mdEl}></div>
        {#if loading && md}
          <span class="aiq-caret" aria-hidden="true"></span>
        {/if}
      </div>

      <div class="aiq-foot">
        <button class="aiq-ghost" on:click={() => dispatch("toDock")}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 5H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3" /><path d="M13 4h7v7" /><path d="M20 4l-8.5 8.5" />
          </svg>
          {t("在右栏继续")}
        </button>
        {#if pickedCount > 0}
          <button class="aiq-scope" title={t("清空已选段落")} on:click={onClearPicks}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M3 8.6l3.4 3.4L13 5.2" />
            </svg>
            {t("已选")} {pickedCount} {t("段")}
          </button>
        {/if}
        <span class="aiq-spacer"></span>
        <button class="aiq-primary" disabled={loading || !!error || !md} on:click={onSave}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          {pickedCount > 0 ? `${t("存为批注")} · ${pickedCount} ${t("段")}` : t("存为批注")}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  /* 层级：必须高于顶栏（.reader-toolbar z-index:5）与划词工具栏，低于思源原生菜单 */
  .aiq-layer {
    position: absolute;
    inset: 0;
    z-index: 9;
    pointer-events: none;
  }

  .aiq-card {
    position: absolute;
    display: flex;
    flex-direction: column;
    width: min(384px, calc(100% - 16px));
    max-height: min(70vh, 560px);
    border-radius: 14px;
    background: var(--an-sheet-bg, var(--b3-theme-surface, #fff));
    border: 1px solid var(--an-hair, var(--rwd-pop-border, rgba(0, 0, 0, 0.1)));
    box-shadow: var(--rwd-pop-shadow, 0 8px 26px rgba(0, 0, 0, 0.18));
    pointer-events: auto;
    overflow: hidden;
  }

  /* 入场：只淡入上移，不做 scale（缩放会让 Lute 排版在动画中重排，看着抖） */
  .aiq-card.placing {
    animation: aiqIn 0.16s ease-out;
  }
  @keyframes aiqIn {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .aiq-card.pinned .aiq-head { cursor: grab; }
  .aiq-card.pinned .aiq-head:active { cursor: grabbing; }

  .aiq-head {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    height: 36px;
    padding: 0 6px 0 12px;
    border-bottom: 1px solid var(--an-hair, rgba(0, 0, 0, 0.07));
  }
  .aiq-kicker {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 12.5px;
    color: var(--rwd-pop-fg, inherit);
  }
  .aiq-kicker svg { flex: none; width: 13px; height: 13px; color: var(--an-accent, #378add); }
  .aiq-kicker b {
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .aiq-spacer { flex: 1 1 auto; }

  .aiq-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    box-sizing: border-box;
    border: none;
    border-radius: 8px;
    background: none;
    color: var(--rwd-pop-dim, rgba(0, 0, 0, 0.5));
    cursor: pointer;
  }
  .aiq-icon:hover { background: var(--rwd-pop-hover, rgba(0, 0, 0, 0.06)); color: var(--rwd-pop-fg, inherit); }
  .aiq-icon.on { color: var(--an-accent, #378add); background: var(--an-accent-weak, rgba(55, 138, 221, 0.14)); }
  .aiq-icon svg { width: 15px; height: 15px; }

  .aiq-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 10px 16px 10px 30px;
    scrollbar-width: thin;
  }
  .aiq-body::-webkit-scrollbar { width: 8px; }
  .aiq-body::-webkit-scrollbar-thumb { background: transparent; border-radius: 4px; }
  .aiq-body:hover::-webkit-scrollbar-thumb { background: rgba(0, 0, 0, 0.16); }

  .aiq-md { font-size: 13.5px; line-height: 1.7; color: var(--rwd-pop-fg, inherit); }

  /* 答案排版：结构与列表标记交给思源 base.css（`.protyle-wysiwyg` 祖先即可命中，
     已在 base.css 里核对：块规则 `padding:4px;margin:2px 0;line-height:1.625`、
     列表 `[data-node-id].li{display:flex;flex-direction:column}` +
     `.li>.protyle-action{position:absolute;left:0}` + `.li>[data-node-id]{margin-left:34px}`）。
     这里只做两件事：把间距改成卡片口径，把 34px 的标记列收到 1.74em。 */
  .aiq-md :global(.protyle-wysiwyg) {
    padding: 0 !important;
    margin: 0 !important;
    gap: 0 !important;
    min-height: 0;
  }
  /* 块自带 4px padding + 2px margin：每段白拿 12px，段距会接近一行 */
  .aiq-md :global(.protyle-wysiwyg [data-node-id]) {
    padding: 0 !important;
    margin: 0 !important;
    line-height: 1.7;
  }
  .aiq-md :global(.protyle-wysiwyg > .p + .p) { margin-top: 6px !important; }
  .aiq-md :global(.protyle-wysiwyg .li + .li) { margin-top: 3px !important; }

  /* 列表：标记列 1.74em、内容让位 1.9em（与批注卡同一组数） */
  .aiq-md :global(.protyle-wysiwyg [data-node-id].li > .protyle-action) {
    width: 1.74em;
    display: flex;
    align-items: center;
  }
  .aiq-md :global(.protyle-wysiwyg [data-node-id].li > [data-node-id]) {
    margin-left: 1.9em !important;
  }
  .aiq-md :global(.protyle-wysiwyg [data-node-id].li::before) { left: 0.62em; }

  /* 标题：卡片基准 13.5px，比例比全 em（h1 1.5 / h2 1.28 / h3 1.14） */
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeHeading"]) {
    font-weight: 600;
    margin: 10px 0 3px !important;
  }
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeHeading"]:first-child) { margin-top: 0 !important; }
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeHeading"][data-subtype="h1"]) { font-size: 1.5em; }
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeHeading"][data-subtype="h2"]) { font-size: 1.28em; }
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeHeading"][data-subtype="h3"]) { font-size: 1.14em; }

  .aiq-md :global(.protyle-wysiwyg [data-type="NodeBlockquote"]) {
    margin: 6px 0 !important;
    padding: 1px 0 1px 10px !important;
    border-left: 2px solid var(--an-accent, #378add);
    color: var(--rwd-pop-dim, inherit);
  }
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeCodeBlock"]) {
    font-size: 0.92em;
    padding: 8px 10px !important;
    margin: 6px 0 !important;
    border-radius: 8px;
    background: var(--rwd-pop-hover, rgba(0, 0, 0, 0.05));
  }
  .aiq-md :global(.protyle-wysiwyg [data-type="NodeTable"]) { font-size: 0.95em; }

  /* 挑段手柄：outdent 到正文左侧，只在悬停/已选时显形 */
  .aiq-md :global([data-aiq-block]) {
    position: relative;
    border-radius: 8px;
  }
  .aiq-md :global([data-aiq-block] + [data-aiq-block]) { margin-top: 4px; }
  .aiq-md :global([data-picked]) {
    background: var(--an-accent-weak, rgba(55, 138, 221, 0.12));
    box-shadow: 0 0 0 5px var(--an-accent-weak, rgba(55, 138, 221, 0.12));
  }
  .aiq-md :global(.aiq-pick) {
    position: absolute;
    left: -24px;
    top: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    padding: 0;
    box-sizing: border-box;
    border: none;
    border-radius: 4px;
    background: none;
    color: var(--rwd-pop-dim, rgba(0, 0, 0, 0.45));
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.14s, background 0.14s, color 0.14s;
  }
  .aiq-md :global(.aiq-pick svg) { width: 13px; height: 13px; }
  .aiq-md :global([data-aiq-block]:hover .aiq-pick) { opacity: 1; }
  .aiq-md :global([data-aiq-block] .aiq-pick:hover) {
    background: var(--rwd-pop-hover, rgba(0, 0, 0, 0.07));
    color: var(--rwd-pop-fg, inherit);
  }
  .aiq-md :global([data-picked] .aiq-pick) {
    opacity: 1;
    color: #fff;
    background: var(--an-accent, #378add);
  }
  .aiq-md :global([data-picked] .aiq-pick svg) { width: 15px; height: 15px; }
  /* 流式期间不提供挑段（内容还在长，勾了也会被下一次渲染冲掉） */
  .aiq-md.streaming :global(.aiq-pick) { display: none; }

  .aiq-skel { padding: 4px 0 2px; }
  .aiq-skel i {
    display: block;
    height: 11px;
    margin-bottom: 9px;
    border-radius: 5px;
    background: linear-gradient(
      90deg,
      var(--rwd-pop-hover, rgba(0, 0, 0, 0.06)) 25%,
      var(--rwd-pop-active, rgba(0, 0, 0, 0.12)) 37%,
      var(--rwd-pop-hover, rgba(0, 0, 0, 0.06)) 63%
    );
    background-size: 400% 100%;
    animation: aiqShimmer 1.2s ease-in-out infinite;
  }
  .aiq-skel i:nth-child(1) { width: 74%; }
  .aiq-skel i:nth-child(2) { width: 92%; }
  .aiq-skel i:nth-child(3) { width: 58%; }
  @keyframes aiqShimmer {
    0% { background-position: 100% 0; }
    100% { background-position: 0 0; }
  }

  .aiq-caret {
    display: inline-block;
    width: 2px;
    height: 13px;
    margin-left: 2px;
    background: var(--an-accent, #378add);
    animation: aiqBlink 1s steps(2, start) infinite;
    vertical-align: -2px;
  }
  @keyframes aiqBlink { 50% { opacity: 0; } }

  .aiq-err {
    margin: 2px 0 8px;
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--rwd-pop-danger, #c0353f);
  }
  .aiq-retry {
    height: 26px;
    padding: 0 10px;
    margin-bottom: 6px;
    border: 1px solid var(--an-hair, rgba(0, 0, 0, 0.12));
    border-radius: 8px;
    background: none;
    color: var(--rwd-pop-fg, inherit);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .aiq-foot {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px 9px 12px;
    border-top: 1px solid var(--an-hair, rgba(0, 0, 0, 0.07));
  }
  .aiq-ghost, .aiq-scope, .aiq-primary {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 10px;
    box-sizing: border-box;
    border: none;
    border-radius: 999px;
    font: inherit;
    font-size: 11.5px;
    cursor: pointer;
  }
  .aiq-ghost {
    padding: 0 8px;
    background: none;
    color: var(--rwd-pop-dim, rgba(0, 0, 0, 0.5));
  }
  .aiq-ghost:hover { background: var(--rwd-pop-hover, rgba(0, 0, 0, 0.06)); color: var(--rwd-pop-fg, inherit); }
  .aiq-ghost svg { width: 13px; height: 13px; }

  .aiq-scope {
    background: var(--an-accent-weak, rgba(55, 138, 221, 0.14));
    color: var(--an-accent, #378add);
  }
  .aiq-scope svg { width: 11px; height: 11px; }

  .aiq-primary {
    background: var(--an-accent, #378add);
    color: #fff;
    font-weight: 500;
  }
  .aiq-primary:hover:not(:disabled) { filter: brightness(1.06); }
  .aiq-primary:disabled { opacity: 0.55; cursor: default; }
  .aiq-primary svg { width: 13px; height: 13px; }

  /* ---- 手机：贴底抽屉（图钉隐藏，靠关闭/遮罩退出） ---- */
  .aiq-layer.sheet { pointer-events: auto; }
  .aiq-card.sheet {
    left: 12px;
    right: 12px;
    bottom: 12px;
    top: auto;
    width: auto;
    max-height: min(62vh, 520px);
    border-radius: 16px;
  }
  .aiq-card.sheet .aiq-body { padding: 10px 14px 8px 28px; }
  .aiq-card.sheet .aiq-foot { padding-bottom: max(9px, env(safe-area-inset-bottom)); }

  :global(.b3-theme-dark) .aiq-card {
    background: #1c1d1f;
    border-color: rgba(255, 255, 255, 0.1);
  }
  :global(.b3-theme-dark) .aiq-md :global([data-picked]) {
    background: rgba(120, 160, 255, 0.16);
    box-shadow: 0 0 0 5px rgba(120, 160, 255, 0.16);
  }
  :global(.b3-theme-dark) .aiq-primary { color: #101114; }
</style>
