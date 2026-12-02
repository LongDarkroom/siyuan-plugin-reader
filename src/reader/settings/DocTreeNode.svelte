<!--
  文档树 · 单节点（2026-10-10）
  递归渲染：文件夹 ▸/▾ 折叠、文档名可选（高亮「使用中/默认目标」）。
  搜索态下由 matchSet 控制显隐与展开（命中项祖先路径自动展开）。
-->
<script lang="ts">
  import { t } from "../../i18n/index.ts";

  export let node: any;
  export let depth = 0;
  export let expanded: Set<string> = new Set();
  export let matchSet: Set<string> | null = null;
  export let highlightId = "";
  export let mode: "default" | "book" = "default";
  /** 本次待确认选中的文档 id（打勾态；≠ highlightId 的「已绑定」徽标） */
  export let pickedId = "";
  /** 多选模式：勾选用方框（和阅读助手「笔记」页签同一套勾选语言） */
  export let multi = false;
  /** multi：已勾选的文档 id */
  export let pickedIds: Set<string> = new Set();
  /** multi：已挂载的文档 id（标「已添加」，移除在列表页做） */
  export let existingSet: Set<string> = new Set();
  /** multi：文件夹的整簇勾选态（hpath → all/some；无键 = 一篇没勾） */
  export let folderStates: Map<string, "all" | "some"> = new Map();
  export let onPick: (n: any) => void = () => {};
  export let onToggle: (n: any) => void = () => {};
  export let onPickFolder: (n: any) => void = () => {};

  /** 文件夹方框的状态名：子树全选=on，部分=half，一篇没勾=不画方框 */
  function folderState(hpath: string): "on" | "half" | "" {
    const st = folderStates.get(hpath);
    return st === "all" ? "on" : st === "some" ? "half" : "";
  }
</script>

{#if !matchSet || matchSet.has(node.hpath)}
  <div
    class="rwt-node"
    class:rowsel={!node.isFolder && (multi ? pickedIds.has(node.docId) : pickedId === node.docId)}
    style="padding-left: {8 + depth * 20}px"
  >
    <span
      class="rwt-arrow"
      class:leaf={!node.isFolder}
      class:open={node.isFolder && expanded.has(node.hpath)}
      on:click|stopPropagation={() => onToggle(node)}
    ></span>
    {#if node.isFolder}
      <!-- 多选：点文件夹名整簇勾选/取消，折叠交给箭头（单选仍是点名字折叠） -->
      <span
        class="rwt-name rwt-folder"
        class:nbnode={node.isNotebook}
        class:picked={multi && folderStates.get(node.hpath) === "all"}
        title={multi ? t("点一下整簇勾选/取消（含所有子文档）") : ""}
        on:click={() => (multi ? onPickFolder(node) : onToggle(node))}
      >{node.name}
        {#if multi && folderState(node.hpath)}
          <span class="rwt-box st-{folderState(node.hpath)}" aria-hidden="true"></span>
        {/if}
      </span>
    {:else}
      <span
        class="rwt-name"
        class:sel={multi ? pickedIds.has(node.docId) : highlightId === node.docId}
        on:click={() => onPick(node)}
      >{node.name}
        {#if multi}
          {#if existingSet.has(node.docId)}
            <span class="rwt-badge info">{t("已添加")}</span>
          {:else if pickedIds.has(node.docId)}
            <span class="rwt-box st-on" aria-hidden="true"></span>
          {:else}
            <span class="rwt-box" aria-hidden="true"></span>
          {/if}
        {:else}
          {#if pickedId === node.docId}
            <span class="rwt-check" aria-label={t("已选中")}>✓</span>
          {/if}
          {#if highlightId === node.docId}
            <span class="rwt-badge" class:info={mode === "default"} class:ok={mode === "book"}>
              {mode === "default" ? t("默认目标") : t("使用中")}
            </span>
          {/if}
        {/if}
      </span>
    {/if}
  </div>

  {#if node.children.length && (matchSet ? matchSet.has(node.hpath) : expanded.has(node.hpath))}
    {#each node.children as c (c.hpath)}
      <svelte:self
        node={c} depth={depth + 1} {expanded} matchSet={matchSet} {highlightId} {mode} {pickedId}
        {multi} {pickedIds} {existingSet} {folderStates}
        {onPick} {onToggle} {onPickFolder}
      />
    {/each}
  {/if}
{/if}

<style>
  .rwt-node {
    display: flex; align-items: center; gap: 4px; padding: 6px 12px;
    cursor: pointer; font-size: 13px; color: var(--b3-theme-on-background, #222);
  }
  .rwt-node:hover { background: var(--b3-list-hover, rgba(127, 127, 127, 0.08)); }
  /* 待确认选中行：整行浅主色底 + 左侧主色条（区别于 hover，静态可见） */
  .rwt-node.rowsel {
    background: color-mix(in srgb, var(--b3-theme-primary, #3370ff) 12%, transparent);
    box-shadow: inset 2px 0 0 var(--b3-theme-primary, #3370ff);
  }
  /* 折叠箭头：CSS 三角替代字形字符（旧版 10px 浅灰 ▸ 几乎看不清），16px 热区 + hover 反馈 */
  .rwt-arrow {
    width: 16px; height: 16px; flex: none; border-radius: 4px;
    display: inline-flex; align-items: center; justify-content: center;
    color: color-mix(in srgb, var(--b3-theme-on-background, #222) 62%, transparent);
  }
  .rwt-arrow.leaf { pointer-events: none; }
  .rwt-arrow:not(.leaf)::before {
    content: "";
    display: block;
    width: 0; height: 0;
    border-left: 5px solid currentColor;
    border-top: 4px solid transparent;
    border-bottom: 4px solid transparent;
    transform: rotate(90deg); /* 展开 = 尖朝下 */
    transition: transform 0.12s ease;
  }
  .rwt-arrow:not(.leaf):not(.open)::before { transform: rotate(0deg); /* 折叠 = 尖朝右 */ }
  .rwt-arrow:not(.leaf):hover {
    background: var(--b3-list-hover, rgba(127, 127, 127, 0.18));
    color: var(--b3-theme-primary, #3370ff);
  }
  .rwt-name {
    flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .rwt-name.sel { color: var(--b3-theme-primary, #3370ff); font-weight: 500; }
  .rwt-folder { font-weight: 500; color: var(--b3-theme-on-surface-light, #888); }
  /* 顶层笔记本分组节点：主色加粗，与普通文件夹一眼区分 */
  .rwt-folder.nbnode { color: var(--b3-theme-primary, #3370ff); font-weight: 600; }
  .rwt-badge {
    display: inline-block; margin-left: 6px; border-radius: 6px;
    padding: 0 7px; font-size: 11px; font-weight: 400; vertical-align: middle;
  }
  .rwt-badge.info { background: color-mix(in srgb, var(--b3-theme-primary, #3370ff) 16%, transparent); color: var(--b3-theme-primary, #3370ff); }
  .rwt-badge.ok { background: color-mix(in srgb, var(--b3-theme-success, #2ea121) 16%, transparent); color: var(--b3-theme-success, #2ea121); }
  /* 选中勾：主色实心圆 + 白勾 */
  .rwt-check {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; margin-left: 6px; border-radius: 50%;
    background: var(--b3-theme-primary, #3370ff); color: #fff;
    font-size: 10px; line-height: 1; vertical-align: middle;
  }
  /* 多选方框（与阅读助手「笔记」页签同一套勾选语言：空心=未勾、实心勾=已勾、横杠=部分勾选） */
  .rwt-box {
    position: relative; display: inline-block; flex: none;
    width: 13px; height: 13px; margin-left: 6px; vertical-align: -2px;
    border: 1.5px solid var(--b3-theme-on-surface-light, #9aa3ae); border-radius: 4px;
  }
  .rwt-box.st-on {
    border-color: var(--b3-theme-primary, #3370ff);
    background: var(--b3-theme-primary, #3370ff);
  }
  .rwt-box.st-on::after {
    content: ""; position: absolute; left: 3.5px; top: 0.5px;
    width: 3px; height: 6px; border: solid #fff; border-width: 0 1.6px 1.6px 0;
    transform: rotate(40deg);
  }
  .rwt-box.st-half { border-color: var(--b3-theme-primary, #3370ff); }
  .rwt-box.st-half::after {
    content: ""; position: absolute; left: 2px; top: 4px;
    width: 7px; height: 2px; border-radius: 1px;
    background: var(--b3-theme-primary, #3370ff);
  }
  /* 整簇已全选的文件夹名：主色，和「部分勾选」区分开 */
  .rwt-name.picked { color: var(--b3-theme-primary, #3370ff); }
</style>
