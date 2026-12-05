<script lang="ts">
  /**
   * 书架同步中心
   * ----------------------------------------------------------------
   * 2026-12-05 收敛成单页。
   *
   * 这里原先还有两个二级页：「连接配置」（手填 WebDAV / S3 的地址、账号、密钥）
   * 和「浏览远端目录」（从网盘逐层翻目录、点下载导入书）。书文件改走
   * `books/` 前缀之后，两者都失去了存在意义：
   *
   *  · 桶、区域、密钥一律从思源自己的同步配置派生（`kernelCloud()`），
   *    用户再填一遍只会出现「填了但不生效」的鬼页；
   *  · `books/<bookId>/` 里的东西和书架一一对应，已经不需要靠翻目录找书，
   *    同步中心本身就是那份目录。
   *
   * 于是整个账号体系（CloudAccount / localStorage / 测试连接）随之删除，
   * 只留一件事：每本书「在不在云端」，以及把某一本传上去/拉下来。
   *
   * 外壳沿用 OpdsSearchPanel 的 `edit-mask` + `portal`：portal 挂到 body 是为了
   * 逃离 dock 裁剪拿到宽度。
   */
  import { t } from "../i18n/index.ts";
  import { onMount, onDestroy, createEventDispatcher } from "svelte";
  import { portal } from "../utils/portal";
  // 2026-12-05 手机档 sheet：面板虽 portal 到 body，但 $viewport 是模块级 store，在哪都能订阅
  import { viewport, isPhoneBreakpoint } from "../core/viewport-store.ts";
  import type { BookshelfStore } from "./bookshelf-store";
  import type { BookMeta } from "./library/library-types";
  import { SEL_ICONS } from "./sel-icons.generated.ts";
  import { formatBytes, type S3Account } from "./cloud/cloud-types";
  import { readSyncIndex, triggerSync, isIndexed } from "./cloud/sync-status";
  import { kernelCloud } from "./cloud/kernel-cloud";
  import { bookCloudState, listRemoteBookIds, type RemoteBookIdSet } from "./cloud/book-channel";
  import { downloadBook, extOf, migrateAll, removeFromCloud, uploadBook } from "./cloud/book-sync";

  export let store: BookshelfStore;
  const dispatch = createEventDispatcher();

  let error = "";
  let notice = "";

  /* ==================================================================
   * 同步中心（2026-12-05）
   * ------------------------------------------------------------------
   * 不做自己的上传通道：书躺在 data/public/<plugin>/books 里，思源同步本来
   * 就在传它，这里只解决两件用户真正缺的事 ——「哪本传上去了」看得见、
   * 「这本先不传」做得到（搬到 books-local/ 并由 syncignore 挡掉）。
   * ================================================================== */

  type RowState = "cloud" | "pending" | "onlyRemote" | "ref" | "unknown" | "busy" | "failed";

  interface SyncRow {
    id: string;
    title: string;
    author: string;
    format: string;
    size: number;
    cover?: string;
    fraction: number;
    state: RowState;
    label: string;
    pct: number;
    message: string;
    /** 有书库副本才能搬移；引用式书源（src）搬不了 */
    movable: boolean;
  }

  let view: "grid" | "list" = "grid";
  let filter: "all" | "cloud" | "pending" | "onlyRemote" = "all";
  let selectMode = false;
  let selectedIds: Set<string> = new Set();
  let syncing = false;
  let syncStartedAt = 0;
  let syncTick = 0;
  /** 云端书库的真实清单（失败时 failed=true，绝不退化成空集） */
  let remote: RemoteBookIdSet | null = null;
  /** 由思源同步配置派生的桶账号（前缀 books/） */
  let acct: S3Account | null = null;
  /** 本机确认没有文件的 id：区分「已上传」与「仅云端」 */
  let missingSet: Set<string> = new Set();
  /**
   * 思源同步不是 S3 时的退路（WebDAV / 未配置）。
   * 这时没有「云端书库」可用，但书仍躺在 books/ 里由思源同步，
   * 退回到读同步索引判状态，别让老用户看到一屏「不可用」。
   */
  let legacyIndex: Set<string> | null = null;
  let statusError = "";
  let busy: Record<string, { state: "busy" | "failed"; pct: number; message?: string }> = {};
  let coverUrls: Record<string, string> = {};
  const coverLoading = new Set<string>();
  let nowTimer: ReturnType<typeof setInterval> | null = null;
  let nowTick = 0;

  /* ==================================================================
   * 手机档底部 sheet（2026-12-05 M2 双档，方案见 2026-12-05/mobile-sync-ui-demo.html）
   * ------------------------------------------------------------------
   * 默认停在 62%，让上面的书架顶栏仍露一眼（用户知道自己在哪）；抓手上拖到满档看全表，
   * 拖过 45% 松手即关闭。起手势只认顶部抓手带和顶栏空白 —— 从列表起拖会和纵向滚动抢手势，
   * 真机上表现为「想翻列表结果面板被拽走」。顶栏带阈值（位移 8px 才算拖），
   * 按钮命中区不参与，点「同步进度/刷新状态/关闭」不会被误读成拖拽。
   *
   * 高度走 `height` 而不是 `transform`：sheet 底边钉在屏底，位移会把内容底部推出屏幕，
   * 而列表要看得见的是「上面露出多少」，只有改高度才对。
   * ================================================================== */
  $: isPhone = isPhoneBreakpoint($viewport.breakpoint);
  /** true=半档，false=满档 */
  let sheetHalf = true;
  /** 拖拽中的实时高度（px）；0 表示没在拖，高度交回 CSS 档位 */
  let sheetPx = 0;
  let sheetDrag: { y: number; h: number } | null = null;
  /**
   * 顶栏起手时的「待确认拖拽」。顶栏同时是标题和按钮的地盘，pointerdown 立刻接管
   * 就会「点一下标题 sheet 跟着动」⇒ 先记起点，位移过阈值（SHEET_DRAG_SLOP）才真拖。
   */
  let sheetPending: { y: number; h: number } | null = null;
  /** 顶栏起拖阈值（px）：小于这个位移当作点击，不进入拖拽 */
  const SHEET_DRAG_SLOP = 8;
  let panelEl: HTMLDivElement | null = null;
  $: sheetFull = !sheetHalf;

  function sheetFullPx(): number {
    return Math.max(280, (typeof window === "undefined" ? 640 : window.innerHeight) - 6);
  }

  /** 以当前实测高度起手，把「CSS 档位高度」变成可逐帧改的像素值 */
  function beginDrag(y: number): boolean {
    if (!panelEl) return false;
    sheetDrag = { y, h: panelEl.getBoundingClientRect().height };
    sheetPx = Math.round(sheetDrag.h);
    return true;
  }

  function gripDown(e: PointerEvent): void {
    // 抓手是专职控件：按下即拖，不需要阈值
    if (!beginDrag(e.clientY)) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }

  /** 顶栏空白/标题也能拖（手机拇指够抓手要抬手），但按钮一律让位 */
  function headDown(e: PointerEvent): void {
    if (!isPhone) return;
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    if (!panelEl) return;
    sheetPending = { y: e.clientY, h: panelEl.getBoundingClientRect().height };
  }

  function gripMove(e: PointerEvent): void {
    if (!sheetDrag) {
      if (!sheetPending) return;
      if (Math.abs(e.clientY - sheetPending.y) < SHEET_DRAG_SLOP) return;
      sheetDrag = sheetPending;
      sheetPending = null;
      sheetPx = Math.round(sheetDrag.h);
    }
    const full = sheetFullPx();
    const h = sheetDrag.h + (sheetDrag.y - e.clientY);
    sheetPx = Math.round(Math.max(full * 0.3, Math.min(full, h)));
  }

  function gripEnd(): void {
    sheetPending = null;
    if (!sheetDrag) return;
    sheetDrag = null;
    const full = sheetFullPx();
    const h = sheetPx;
    sheetPx = 0;
    if (h < full * 0.45) {
      close();
      return;
    }
    sheetHalf = h < full * 0.82;
  }

  const STATE_TEXT: Record<RowState, string> = {
    cloud: "已上传",
    pending: "待上传",
    onlyRemote: "仅云端",
    ref: "引用书源",
    unknown: "状态未知",
    busy: "传输中",
    failed: "失败",
  };

  function labelOf(state: RowState, pct: number): string {
    if (state === "busy") return pct > 0 ? `${t("传输中")} ${pct}%` : `${t("传输中")}…`;
    return t(STATE_TEXT[state]);
  }

  /** 书架 plugin 名：localBooksDir 形如 /data/public/<name>/books-local */
  function pluginName(): string {
    const m = /\/data\/public\/([^/]+)\//.exec(`${store.localBooksDir}/`);
    return m ? m[1] : "";
  }

  /**
   * 逐本判定状态。参数显式传进来（而不是闭包里读），否则 Svelte 只把 books
   * 当依赖，索引刷新后徽标不会重算 —— 这个坑在书架上踩过一次。
   */
  function buildRows(
    list: BookMeta[],
    remotes: RemoteBookIdSet | null,
    legacyIndex: Set<string> | null,
    missing: Set<string>,
    busyMap: Record<string, { state: "busy" | "failed"; pct: number; message?: string }>
  ): SyncRow[] {
    return list.map((b) => {
      const bz = busyMap[b.id];
      const movable = !b.src && !!b.path;
      const hasLocal = movable && !missing.has(b.id);
      let state: RowState;
      if (bz) state = bz.state;
      else if (!movable) state = "ref";
      else if (remotes) state = bookCloudState(remotes, b.id, hasLocal) as RowState;
      else {
        // 退路：没有云端书库时按思源同步索引判（null = 读不到，仍是「未知」）
        const hit = isIndexed(legacyIndex, b.path);
        state = hit === null ? "unknown" : hit ? "cloud" : "pending";
      }
      return {
        id: b.id,
        title: b.title,
        author: b.author || "",
        format: b.format,
        size: b.size || 0,
        cover: b.cover,
        fraction: b.progress?.fraction ?? 0,
        state,
        label: labelOf(state, bz?.pct ?? 0),
        pct: bz?.pct ?? 0,
        message: bz?.message || "",
        movable,
      };
    });
  }

  $: books = $store || [];
  $: rows = buildRows(books, remote, legacyIndex, missingSet, busy);
  $: counts = {
    all: rows.length,
    cloud: rows.filter((r) => r.state === "cloud").length,
    pending: rows.filter((r) => r.state === "pending").length,
    onlyRemote: rows.filter((r) => r.state === "onlyRemote").length,
    failed: rows.filter((r) => r.state === "failed").length,
    bytes: rows.reduce((n, r) => n + r.size, 0),
  };
  $: filteredRows = rows.filter((r) => {
    if (filter === "all") return true;
    if (filter === "cloud") return r.state === "cloud";
    if (filter === "pending") return r.state === "pending" || r.state === "failed";
    return r.state === "onlyRemote";
  });
  $: selBooks = rows.filter((r) => selectedIds.has(r.id));
  $: selSize = selBooks.reduce((n, r) => n + r.size, 0);
  /** 待上传：本机有、云端没有 */
  $: selToUpload = selBooks.filter((r) => r.movable && r.state === "pending").length;
  /** 仅云端：可以拉到本机 */
  $: selToDownload = selBooks.filter((r) => r.state === "onlyRemote").length;
  /** 可以从云端移出的 */
  $: selInCloud = selBooks.filter((r) => r.state === "cloud" || r.state === "onlyRemote").length;
  $: elapsed = syncing ? (syncTick, Math.max(0, Math.round((Date.now() - syncStartedAt) / 1000))) : 0;

  /**
   * 状态卡文案。2026-12-05 换成云端书库口径：书文件不再走思源同步，
   * 所以「已同步 · 3 分钟前」这句会误导 —— 它说的是思源的进度同步，
   * 与「书传上去了没有」不是一回事。
   */
  function buildSyncTitle(running: boolean, r: RemoteBookIdSet | null, err: string): string {
    if (running) return `${t("传输中")}…`;
    if (!r) return t("云端书库不可用");
    if (r.failed) return t("连不上云端书库");
    if (err) return t("云端书库不可用");
    return t("云端书库");
  }
  // nowTick 必须出现在语句里才算依赖，否则「3 分钟前」不会随时间推移
  $: syncTitle = buildSyncTitle(syncing, remote, statusError) + (nowTick >= 0 ? "" : "");
  $: syncTone = syncing ? "run" : remote && !remote.failed ? "ok" : "warn";
  /**
   * 汇总只报「非零」的项：0 仅本地 / 0 待上传这种数字对用户没有信息量，
   * 却会把窄屏那行挤成两行（390 宽实测：满配把「298 MB」顶到下一行）。
   */
  $: summary = [
    `${counts.all} ${t("本")}`,
    `${counts.cloud} ${t("已上传")}`,
    counts.pending ? `${counts.pending} ${t("待上传")}` : "",
    counts.onlyRemote ? `${counts.onlyRemote} ${t("仅云端")}` : "",
    counts.failed ? `${counts.failed} ${t("失败")}` : "",
    formatBytes(counts.bytes),
  ].filter(Boolean).join(" · ");

  /**
   * 刷新云端书库状态：一次 ListObjects 拿到全部 bookId，不逐本 HEAD。
   */
  async function refreshCloud(): Promise<void> {
    statusError = "";
    acct = await kernelCloud();
    if (!acct) {
      remote = null;
      legacyIndex = await readSyncIndex();
      statusError = t("思源同步不是 S3 / 对象存储，书文件通道暂不可用；书仍由思源同步负责");
      return;
    }
    legacyIndex = null;
    remote = await listRemoteBookIds(acct);
    if (remote.failed) statusError = t("连不上云端书库，逐本状态暂不可用（检查网络或密钥）");
  }

  async function doSync(): Promise<void> {
    if (syncing) return;
    syncing = true;
    syncStartedAt = Date.now();
    syncTick = 0;
    error = "";
    notice = "";
    const timer = setInterval(() => { syncTick++; }, 1000);
    try {
      const ok = await triggerSync();
      if (!ok) {
        error = t("同步没能启动：请到思源「设置 → 同步」确认已开启并填好凭据。");
        return;
      }
      await refreshCloud();
      notice = t("阅读进度已同步");
    } finally {
      clearInterval(timer);
      syncing = false;
    }
  }

  /** 单本传输的公共外壳：置忙、跑任务、清忙、刷新状态 */
  async function runTransfer(
    ids: string[],
    task: (id: string, a: S3Account) => Promise<void>,
    doneText: (n: number) => string
  ): Promise<void> {
    const a = acct;
    if (!a) {
      error = t("当前思源同步不是 S3 / 对象存储，书文件通道不可用。请到「设置 → 同步」改用 S3 并填好桶与密钥；不改配置也能照常用思源同步传书。");
      return;
    }
    if (syncing || !ids.length) return;
    error = "";
    notice = "";
    syncing = true;
    syncStartedAt = Date.now();
    const timer = setInterval(() => { syncTick++; }, 1000);
    let done = 0;
    try {
      for (const id of ids) {
        busy = { ...busy, [id]: { state: "busy", pct: 0 } };
        try {
          await task(id, a);
          const next = { ...busy };
          delete next[id];
          busy = next;
          done++;
        } catch (e: any) {
          busy = { ...busy, [id]: { state: "failed", pct: 0, message: e?.message || t("传输失败") } };
        }
      }
      await refreshCloud();
      notice = done ? doneText(done) : t("没有一本书成功，详情见书卡上的提示");
      if (done) {
        selectMode = false;
        selectedIds = new Set();
      }
    } finally {
      clearInterval(timer);
      syncing = false;
    }
  }

  /** 上传：只处理「待上传」，已在云端的不重传 */
  async function uploadSelected(ids: string[]): Promise<void> {
    const targets = ids.filter((id) => rows.find((r) => r.id === id)?.state === "pending");
    if (!targets.length) {
      notice = t("选中的书都已经在云端了");
      return;
    }
    await runTransfer(
      targets,
      (id, a) =>
        uploadBook(store, a, id, (p) => {
          busy = {
            ...busy,
            [id]: { state: "busy", pct: p.total ? Math.round((p.loaded / p.total) * 100) : 0 },
          };
        }).then((r) => {
          if (!r.ok) throw new Error(r.message || "上传失败");
        }),
      (n) => t(`已上传 ${n} 本`)
    );
  }

  /** 下载：把「仅云端」的书拉到本机（手机第一次打开某本书时也走这条） */
  async function downloadSelected(ids: string[]): Promise<void> {
    const targets = ids.filter((id) => rows.find((r) => r.id === id)?.state === "onlyRemote");
    if (!targets.length) {
      notice = t("选中的书本机都已经有了");
      return;
    }
    await runTransfer(
      targets,
      (id, a) =>
        downloadBook(store, a, id, (p) => {
          busy = {
            ...busy,
            [id]: { state: "busy", pct: p.total ? Math.round((p.loaded / p.total) * 100) : 0 },
          };
        }).then((r) => {
          if (!r.ok) throw new Error(r.message || "下载失败");
        }),
      (n) => t(`已下载 ${n} 本到本机`)
    );
  }

  /** 从云端移出：只删远端，本地文件保留 */
  async function removeSelected(ids: string[]): Promise<void> {
    const targets = ids.filter((id) => {
      const r = rows.find((x) => x.id === id);
      return !!r && (r.state === "cloud" || r.state === "onlyRemote");
    });
    if (!targets.length) {
      notice = t("选中的书都不在云端");
      return;
    }
    const go = confirm(
      t("从云端移出？\n\n这些书在云端会被删除，本机文件保留。其它设备下次刷新后不再有它们。\n阅读进度和批注不受影响。")
    );
    if (!go) return;
    await runTransfer(
      targets,
      async (id, a) => {
        const meta = store.get(id);
        const r = await removeFromCloud(a, id, extOf(meta || {}));
        if (!r.ok) throw new Error(r.message || "删除失败");
      },
      (n) => t(`已从云端移出 ${n} 本`)
    );
  }

  /** 把书架上所有「本机有、云端没有」的书一次性传上去 */
  async function migrateAllBooks(): Promise<void> {
    const a = acct;
    if (!a) {
      error = t("当前思源同步不是 S3 / 对象存储，书文件通道不可用。请到「设置 → 同步」改用 S3 并填好桶与密钥；不改配置也能照常用思源同步传书。");
      return;
    }
    if (syncing) return;
    const pending = rows.filter((r) => r.state === "pending");
    if (!pending.length) {
      notice = t("所有书都已经在云端了");
      return;
    }
    const bytes = pending.reduce((n, r) => n + r.size, 0);
    const go = confirm(
      t(`把 ${pending.length} 本（${formatBytes(bytes)}）全部传到云端书库？\n\n完成后这些书不再走思源同步，手机上打开时会按需下载。`)
    );
    if (!go) return;
    error = "";
    notice = "";
    syncing = true;
    syncStartedAt = Date.now();
    const timer = setInterval(() => { syncTick++; }, 1000);
    try {
      const r = await migrateAll(store, a, (p) => {
        busy = { ...busy, [p.id]: { state: p.state === "failed" ? "failed" : "busy", pct: p.pct, message: p.message } };
        if (p.state === "done") {
          const next = { ...busy };
          delete next[p.id];
          busy = next;
        }
      });
      await refreshCloud();
      notice = t(`已上传 ${r.uploaded} 本${r.failed ? `，失败 ${r.failed} 本` : ""}`);
    } finally {
      clearInterval(timer);
      syncing = false;
    }
  }

  function toggleSelectMode(): void {
    selectMode = !selectMode;
    if (!selectMode) selectedIds = new Set();
  }

  /** 点卡片即选中（不是「先进入某种模式再点」），与 demo 一致 */
  function toggleCard(id: string): void {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedIds = next;
    selectMode = next.size > 0;
  }

  function selectAllVisible(): void {
    const next = new Set(selectedIds);
    for (const r of filteredRows) next.add(r.id);
    selectedIds = next;
    selectMode = next.size > 0;
  }

  function clearSelection(): void {
    selectedIds = new Set();
    selectMode = false;
  }

  async function loadCovers(list: SyncRow[]): Promise<void> {
    for (const r of list) {
      if (!r.cover || coverUrls[r.id] || coverLoading.has(r.id)) continue;
      coverLoading.add(r.id);
      try {
        const blob = await store.getCoverBlob(r.id);
        if (blob) coverUrls = { ...coverUrls, [r.id]: URL.createObjectURL(blob) };
      } finally {
        coverLoading.delete(r.id);
      }
    }
  }
  // 拉封面：网格和列表都要小图，28 本封面总共几百 KB，一次性补完
  $: void loadCovers(filteredRows);

  function close(): void {
    dispatch("close");
  }

  /**
   * Esc 关窗。传输进行中不放行 —— 窗口一关进度就没了，成功与否用户无从确认。
   * 先问 defaultPrevented：书架的全局 Esc 链（右键菜单 → 各类弹窗）比本面板先注册，
   * 它消费过的事件不能再动，否则一次 Esc 关两层。
   */
  function onWindowKeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape" || e.defaultPrevented || syncing) return;
    e.preventDefault();
    close();
  }

  let unsubMissing: (() => void) | null = null;

  onMount(async () => {
    unsubMissing = store.missing.subscribe((v) => { missingSet = v; });
    await store.load();
    void refreshCloud();
    // 「已同步 · 3 分钟前」要自己走字，否则面板开着不动会一直显示「刚刚」
    nowTimer = setInterval(() => { nowTick++; }, 30000);
  });

  onDestroy(() => {
    if (nowTimer) clearInterval(nowTimer);
    if (unsubMissing) unsubMissing();
    for (const url of Object.values(coverUrls)) URL.revokeObjectURL(url);
    coverUrls = {};
  });
</script>

<svelte:window on:keydown={onWindowKeydown} on:pointermove={gripMove} on:pointerup={gripEnd} on:pointercancel={gripEnd} />

<div class="edit-mask" use:portal on:click|self={close}>
  <div
    class="edit-panel cloud-panel"
    class:re-sheet={isPhone}
    class:re-sheet-half={isPhone && !sheetFull}
    class:re-sheet-drag={sheetPx > 0}
    bind:this={panelEl}
    style={sheetPx ? `height:${sheetPx}px` : undefined}
    role="dialog"
    aria-modal="true"
    aria-label={t("同步")}
  >
    {#if isPhone}
      <!-- M2 抓手：整条带都是命中区（药丸只是视觉），30px 高才够拇指按 ——
           早先按 36×5 的药丸本体命中，真机表现为「有时能拖有时不能」。 -->
      <div class="sheet-grip" on:pointerdown={gripDown} aria-hidden="true">
        <span class="sheet-grip-pill"></span>
      </div>
    {/if}
    <header class="panel-header" on:pointerdown={headDown}>
      <div class="panel-head-main">
        <h2 class="panel-title">{t("同步")}</h2>
      </div>
      {#if isPhone}
        <!-- T2：主动作上移到顶栏，右端即是手机右手拇指热区；状态卡随之压成一行（见 .sync-strip） -->
        <div class="sheet-acts">
          <button
            class="cloud-btn mini"
            disabled={syncing}
            on:click={doSync}
            title={t("只同步阅读进度与批注（书文件走云端书库，不在这里）")}
          >{t("同步进度")}</button>
          <button class="cloud-btn primary mini" disabled={syncing} on:click={() => void refreshCloud()}>
            {syncing ? `${t("传输中")} ${elapsed}s` : t("刷新状态")}
          </button>
        </div>
      {/if}
      <button class="panel-close" on:click={close} aria-label={t("关闭")}>×</button>
    </header>

      <!-- ============ 同步中心（默认页） ============ -->
      <div class="sync-body" class:re-hasbar={isPhone && selectMode}>
        <!-- 状态区：桌面是「一句话 + 右侧动作」的卡；手机压成一行条，动作已上移到顶栏（T2） -->
        {#if isPhone}
          <section class="sync-strip" aria-live="polite">
            <span class="sync-dot {syncTone}" aria-hidden="true"></span>
            <strong class="sync-strip-title">{syncTitle}</strong>
            <span class="sync-strip-sp"></span>
            <span class="sync-strip-num">{counts.all} {t("本")} · {formatBytes(counts.bytes)}</span>
          </section>
        {:else}
          <section class="sync-card" aria-live="polite">
            <div class="sync-card-main">
              <span class="sync-dot {syncTone}" aria-hidden="true"></span>
              <div class="sync-card-text">
                <strong class="sync-card-title">{syncTitle}</strong>
                <span class="sync-card-sub">{summary}</span>
              </div>
            </div>
            <div class="sync-card-acts">
              <button
                class="cloud-btn mini"
                disabled={syncing}
                on:click={doSync}
                title={t("只同步阅读进度与批注（书文件走云端书库，不在这里）")}
              >{t("同步进度")}</button>
              <button class="cloud-btn primary mini sync-go" disabled={syncing} on:click={() => void refreshCloud()}>
                {syncing ? `${t("传输中")} ${elapsed}s` : t("刷新状态")}
              </button>
            </div>
          </section>
        {/if}

        {#if statusError}
          <p class="cloud-msg bad" role="alert">{statusError}</p>
        {/if}
        {#if error}
          <p class="cloud-msg bad" role="alert">{error}</p>
        {/if}
        {#if notice}
          <p class="cloud-msg">{notice}</p>
        {/if}

        <div class="sync-tools">
          {#if !isPhone}
            <div class="cloud-kind sync-viewseg" role="radiogroup" aria-label={t("展示方式")}>
              <button
                class="cloud-kind-btn"
                class:on={view === "grid"}
                role="radio"
                aria-checked={view === "grid"}
                on:click={() => (view = "grid")}
              >{t("网格")}</button>
              <button
                class="cloud-kind-btn"
                class:on={view === "list"}
                role="radio"
                aria-checked={view === "list"}
                on:click={() => (view = "list")}
              >{t("列表")}</button>
            </div>
          {/if}
          <div class="sync-chips">
            <button class="sync-chip" class:on={filter === "all"} on:click={() => (filter = "all")}>{t("全部")} {counts.all}</button>
            <button class="sync-chip" class:on={filter === "cloud"} on:click={() => (filter = "cloud")}>{t("已上传")} {counts.cloud}</button>
            {#if counts.pending + counts.failed > 0}
              <button class="sync-chip" class:on={filter === "pending"} on:click={() => (filter = "pending")}>
                {t("待上传")} {counts.pending + counts.failed}
              </button>
            {/if}
            {#if counts.onlyRemote > 0}
              <button class="sync-chip" class:on={filter === "onlyRemote"} on:click={() => (filter = "onlyRemote")}>
                {t("仅云端")} {counts.onlyRemote}
              </button>
            {/if}
          </div>
          <div class="sync-tools-end">
            {#if isPhone}
              <!-- F2：视图切换退成一颗图标钮，给 chip 让出整行宽度 -->
              <button
                class="cloud-btn mini re-viewbtn"
                title={view === "grid" ? t("切换为列表") : t("切换为网格")}
                aria-label={t("展示方式")}
                on:click={() => (view = view === "grid" ? "list" : "grid")}
              >{@html view === "grid" ? SEL_ICONS.listView : SEL_ICONS.gridView}</button>
              <button class="cloud-btn mini" class:on={selectMode} on:click={toggleSelectMode}>
                {selectMode ? t("取消") : t("选择")}
              </button>
            {:else}
              <button class="cloud-btn mini" class:on={selectMode} on:click={toggleSelectMode}>
                {selectMode ? t("取消") : t("选择")}
              </button>
              {#if counts.pending > 0}
                <button class="cloud-btn mini" disabled={syncing} on:click={migrateAllBooks}>{t("全部上传")}</button>
              {/if}
            {/if}
          </div>
        </div>

        {#if isPhone && view === "grid"}
          <!-- G2 角点只有颜色，必须给一行图例，否则「绿点」无人能解 -->
          <div class="sync-legend">
            <span><i class="dot-lg cloud"></i>{t("已上传")}</span>
            <span><i class="dot-lg pending"></i>{t("待上传")}</span>
            <span><i class="dot-lg onlyRemote"></i>{t("仅云端")}</span>
            <span><i class="dot-lg failed"></i>{t("失败")}</span>
            <span><i class="dot-lg ref"></i>{t("引用书源")}</span>
          </div>
        {/if}

        {#if !filteredRows.length}
          <p class="cloud-empty">
            {filter === "all" ? t("书架还是空的，先导入几本书吧。") : t("这一类里没有书。")}
          </p>
        {:else if view === "grid"}
          <div class="sync-grid">
            {#each filteredRows as r (r.id)}
              <button
                type="button"
                class="sync-tile"
                class:sel={selectedIds.has(r.id)}
                title={r.message || r.title}
                aria-label={isPhone ? `${r.title} · ${r.label}` : undefined}
                on:click={() => toggleCard(r.id)}
              >
                <span class="sync-tile-cover">
                  {#if coverUrls[r.id]}
                    <img src={coverUrls[r.id]} alt={r.title} draggable="false" loading="lazy" decoding="async" />
                  {:else}
                    <span class="sync-tile-ph">{(r.format || "?").toUpperCase()}</span>
                  {/if}
                  {#if selectMode}
                    <span class="sync-tick" class:on={selectedIds.has(r.id)} aria-hidden="true"></span>
                  {/if}
                  {#if !isPhone || r.state === "busy"}
                    <span class="sync-band {r.state}">{r.label}</span>
                  {:else}
                    <span class="sync-pip {r.state}" aria-hidden="true"></span>
                  {/if}
                </span>
                <span class="sync-tile-title">{r.title}</span>
                <span class="sync-tile-sub">{r.author || "—"}</span>
              </button>
            {/each}
          </div>
        {:else}
          <div class="sync-rows">
            {#each filteredRows as r (r.id)}
              <button
                type="button"
                class="sync-row"
                class:sel={selectedIds.has(r.id)}
                title={r.message || r.title}
                on:click={() => toggleCard(r.id)}
              >
                <span class="sync-row-cover">
                  {#if coverUrls[r.id]}
                    <img src={coverUrls[r.id]} alt="" draggable="false" loading="lazy" />
                  {:else}
                    <span class="sync-row-ph">{(r.format || "?").toUpperCase()}</span>
                  {/if}
                </span>
                <span class="sync-row-main">
                  <span class="sync-row-title">{r.title}</span>
                  <span class="sync-row-sub">{r.author || "—"}</span>
                </span>
                <span class="sync-row-prog">{r.fraction > 0 ? `${Math.round(r.fraction * 100)}%` : "—"}</span>
                <span class="sync-row-size">{formatBytes(r.size)}</span>
                <span class="sync-tag {r.state}">{r.label}</span>
              </button>
            {/each}
          </div>
        {/if}

        {#if selectMode}
          <div class="sync-selbar">
            <div class="sync-selinfo">
              <span>{t("已选")} {selBooks.length} {t("本")} · {formatBytes(selSize)}</span>
              {#if !isPhone}<span class="sync-selnote">{t("只有勾中的会变动，其余不动")}</span>{/if}
            </div>
            <div class="sync-selacts">
              <button class="cloud-btn mini" on:click={selectAllVisible}>{t("全选")}</button>
              <button
                class="cloud-btn mini"
                disabled={syncing || !selInCloud}
                on:click={() => removeSelected(selBooks.map((r) => r.id))}
              >{t("移出云端")}</button>
              {#if selToDownload > 0}
                <button
                  class="cloud-btn mini"
                  disabled={syncing}
                  on:click={() => downloadSelected(selBooks.map((r) => r.id))}
                >{`${t("下载")} ${selToDownload} ${t("本")}`}</button>
              {/if}
              <button
                class="cloud-btn primary mini"
                disabled={syncing || !selToUpload}
                on:click={() => uploadSelected(selBooks.map((r) => r.id))}
              >{selToUpload ? `${t("上传")} ${selToUpload} ${t("本")}` : t("都已上传")}</button>
            </div>
          </div>
        {/if}
      </div>
  </div>
</div>

<style>
  /*
   * ===================== 面板观感（2026-11-15 重做） =====================
   *
   * 上一版「像线框稿」的根因：markup 用了 `panel-header / panel-title / panel-close`
   * 三个类名，但本组件的 `<style>` 里**一条规则都没写** —— 于是标题走浏览器默认 h2
   * （又大又粗、还带默认 margin），关闭按钮走默认描边方块。现在按 OpdsSearchPanel
   * 的同名规则补齐（那一套是本插件弹层的既有语法，不是新发明的）。
   *
   * 字号一律引用 `--rwd-fs-*` 令牌（定义在 settings-dialog.less 的共享选择器里，
   * 和阅读设置面板同一档），不再各处写 11/12/13 字面量：
   * 11px 的灰字既过不了可读性检查，也撑不起「精致」——说明文字统一走 hint 档 12px
   * 配 `--rwd-hint`（浅色 6:1、深色 8:1）。
   *
   * 圆角只有两档：控件 9px、方式卡片 10px；面板外壳的 12px 由 `.edit-panel` 给。
   */

  .cloud-panel {
    box-sizing: border-box;
    /* 680：字段收成「标签左栏 + 控件右栏」后不需要 720 那么宽，窄一点整屏更聚气 */
    width: min(680px, 92vw);
    max-height: 88vh;
    /* 面板自身不滚：头部固定，滚动交给 .cloud-form / .cloud-body */
    overflow: hidden;
    /*
     * 危险色不直接用 `--b3-theme-error`：思源浅色主题里它是 #e1717c，
     * 压在 12% 同色底上只有 2.7:1（harness 的对比度体检实测）。
     * 往正文色混 40% 后到 ~5:1，深色主题同理往浅色文字方向偏，两个主题都不糊。
     */
    --cloud-danger: color-mix(in srgb, var(--b3-theme-error, #e24b4a) 60%, var(--rwd-ink, #333));
  }

  /* ---- 头部（与 OpdsSearchPanel / StatsPanel 同一条语法） ---- */
  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--b3-border-color, rgba(0, 0, 0, 0.1));
  }
  .panel-title {
    font-size: 16px;
    font-weight: 600;
    color: var(--b3-theme-on-background, #333);
    margin: 0;
  }
  .panel-close {
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border: none;
    background: var(--rwd-hover, rgba(0, 0, 0, 0.04));
    border-radius: 50%;
    font-size: 18px;
    line-height: 1;
    color: var(--b3-theme-on-surface-light, #666);
    cursor: pointer;
    transition: background 0.14s ease, color 0.14s ease;
  }
  .panel-close:hover {
    background: var(--rwd-hover2, rgba(0, 0, 0, 0.08));
    color: var(--rwd-ink, #333);
  }

  /* ---- 配置：组内紧（8px）、组间松（20px） ---- */
  .cloud-kind {
    display: flex;
    gap: 3px;
    padding: 3px;
    border-radius: 10px;
    /* 底槽用凹槽色，选中块用面板底色浮起来 —— 不再靠边框区分选中 */
    background: var(--rwd-field, rgba(0, 0, 0, 0.05));
  }
  .cloud-kind-btn {
    flex: 1;
    min-width: 0;
    height: 32px;
    border: none;
    border-radius: 8px;
    background: none;
    cursor: pointer;
    font-family: inherit;
    font-size: var(--rwd-fs-ctrl, 13.5px);
    color: var(--rwd-ink2, #5f646d);
    transition: background 0.14s ease, color 0.14s ease;
  }
  .cloud-kind-btn:hover {
    color: var(--rwd-ink, #333);
  }
  .cloud-kind-btn.on {
    background: var(--b3-theme-background, #fff);
    color: var(--rwd-ink, #333);
    font-weight: 550;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  }
  .cloud-kind-btn:focus-visible {
    outline: 2px solid var(--b3-theme-primary, #534ab7);
    outline-offset: 1px;
  }
  .cloud-msg {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 10px;
    border-radius: 9px;
    font-size: var(--rwd-fs-value, 13px);
    line-height: 1.5;
    background: var(--rwd-field, rgba(0, 0, 0, 0.05));
    color: var(--rwd-ink, #333);
    word-break: break-word;
  }
  .cloud-msg.bad {
    background: color-mix(in srgb, var(--b3-theme-error, #e24b4a) 12%, transparent);
    color: var(--cloud-danger);
  }

  /* ---- 底部操作条：一条发丝线，主动作靠右，危险操作靠最左 ---- */
  .cloud-btn {
    height: 32px;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 0 14px;
    border: none;
    border-radius: 9px;
    background: none;
    color: var(--rwd-ink2, #5f646d);
    font-size: var(--rwd-fs-ctrl, 13.5px);
    font-family: inherit;
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.14s ease, color 0.14s ease;
  }
  .cloud-btn:hover {
    background: var(--rwd-hover, rgba(0, 0, 0, 0.04));
    color: var(--rwd-ink, #333);
  }
  .cloud-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .cloud-btn:disabled:hover {
    background: none;
    color: var(--rwd-ink2, #5f646d);
  }
  .cloud-btn.primary {
    background: var(--b3-theme-primary, #534ab7);
    color: var(--b3-theme-on-primary, #fff);
    font-weight: 550;
  }
  .cloud-btn.primary:hover {
    background: var(--b3-theme-primary-dark, #4a43a5);
    color: var(--b3-theme-on-primary, #fff);
  }
  .cloud-btn.mini {
    height: 26px;
    padding: 0 10px;
    font-size: var(--rwd-fs-seg, 12.5px);
  }
  /* 空态：整个面板唯一还可能空的地方就是书架本身 */
  .cloud-empty {
    margin: 0;
    padding: 28px 8px;
    text-align: center;
    font-size: var(--rwd-fs-value, 13px);
    line-height: 1.7;
    color: var(--rwd-hint, #5f6368);
  }

  /* ---- 下载进度 ---- */
  .panel-head-main {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  /* ===================== 同步中心（2026-12-05） ===================== */
  .cloud-panel {
    --sync-ok: color-mix(in srgb, var(--b3-theme-success, #4caf7d) 70%, var(--rwd-ink, #333));
    --sync-warn: color-mix(in srgb, #d79a2b 74%, var(--rwd-ink, #333));
    --sync-bad: var(--cloud-danger);
    --sync-run: var(--b3-theme-primary, #534ab7);
  }
  .sync-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    overflow-y: auto;
    min-height: 0;
    overscroll-behavior: contain;
  }

  /* 状态卡：左边一句话 + 右边一个动作，不摆一排设置项 */
  .sync-card {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--rwd-field, rgba(0, 0, 0, 0.05));
  }
  .sync-card-main {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
  }
  .sync-card-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .sync-card-title {
    font-size: var(--rwd-fs-ctrl, 13.5px);
    font-weight: 600;
    color: var(--rwd-ink, #333);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sync-card-sub {
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
    word-break: break-word;
  }
  /**
   * 状态点。呼吸动画是纯 CSS（项目铁律：不写 transition/in/out 关键字，
   * 动效只走 keyframes），且 `prefers-reduced-motion` 直接静止 —— 这个点会
   * 一直亮在面板里，不该让敏感用户难受。
   */
  .sync-dot {
    width: 9px;
    height: 9px;
    flex-shrink: 0;
    border-radius: 50%;
    background: var(--rwd-field2, rgba(0, 0, 0, 0.2));
  }
  .sync-dot.ok {
    background: var(--sync-ok);
  }
  .sync-dot.warn {
    background: var(--sync-warn);
  }
  .sync-dot.run {
    background: var(--sync-run);
    animation: sync-dot-pulse 1.1s ease-in-out infinite;
  }
  @keyframes sync-dot-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  @media (prefers-reduced-motion: reduce) {
    .sync-dot.run { animation: none; }
  }
  .sync-go {
    flex-shrink: 0;
    min-width: 96px;
  }

  /* 工具条：视图切换 + 筛选 + 右侧动作 */
  .sync-tools {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .sync-viewseg {
    flex: 0 0 auto;
  }
  .sync-viewseg .cloud-kind-btn {
    flex: 0 0 auto;
    min-width: 56px;
    height: 28px;
    padding: 0 12px;
    font-size: var(--rwd-fs-seg, 12.5px);
  }
  .sync-chips {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .sync-chip {
    height: 28px;
    padding: 0 10px;
    border: none;
    border-radius: 999px;
    background: none;
    color: var(--rwd-ink2, #5f646d);
    font-family: inherit;
    font-size: var(--rwd-fs-seg, 12.5px);
    cursor: pointer;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .sync-chip:hover {
    background: var(--rwd-hover, rgba(0, 0, 0, 0.05));
    color: var(--rwd-ink, #333);
  }
  .sync-chip.on {
    background: var(--b3-theme-primary, #534ab7);
    color: var(--b3-theme-on-primary, #fff);
    font-weight: 550;
  }
  .sync-tools-end {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
  }
  .cloud-btn.on {
    background: var(--rwd-hover2, rgba(0, 0, 0, 0.1));
    color: var(--rwd-ink, #333);
    font-weight: 550;
  }

  /* 网格：封面 + 底部色带 */
  .sync-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(108px, 1fr));
    gap: 14px 12px;
    padding: 2px 0 4px;
  }
  .sync-tile {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    padding: 0;
    border: none;
    background: none;
    font-family: inherit;
    text-align: left;
    cursor: pointer;
  }
  .sync-tile-cover {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    aspect-ratio: 3 / 4;
    width: 100%;
    overflow: hidden;
    border-radius: 8px;
    background: var(--rwd-field, rgba(0, 0, 0, 0.06));
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
  }
  .sync-tile-cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .sync-tile-ph {
    font-size: var(--rwd-fs-hint, 12px);
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--rwd-hint, #5f6368);
  }
  /* 选中：只加一圈描边，不缩放（缩放会波及其它卡片位置） */
  .sync-tile.sel .sync-tile-cover {
    outline: 2px solid var(--b3-theme-primary, #534ab7);
    outline-offset: 1px;
  }
  .sync-band {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 3px 4px;
    text-align: center;
    font-size: var(--rwd-fs-seg, 12.5px);
    font-weight: 600;
    line-height: 1.5;
    color: var(--sync-ok);
    background: color-mix(in srgb, var(--b3-theme-background, #fff) 88%, transparent);
  }
  /* ⚠️ 状态键是 onlyRemote（RowState 里没有 "local"，早前的 .local 是条永不命中的死规则，
     表现为「仅云端」跟着默认色一起显绿）。 */
  .sync-band.onlyRemote { color: var(--sync-warn); }
  .sync-band.pending { color: var(--sync-run); }
  .sync-band.busy { color: var(--sync-run); }
  .sync-band.failed { color: var(--sync-bad); }
  .sync-band.ref,
  .sync-band.unknown { color: var(--rwd-hint, #5f6368); }
  /* G2 角点：手机网格用它替掉通栏色带，封面不再被压掉一条（同色同源，只是换了形状） */
  .sync-pip {
    position: absolute;
    top: 6px;
    right: 6px;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: var(--sync-ok);
    box-shadow: 0 0 0 2px color-mix(in srgb, #000 40%, transparent);
  }
  .sync-pip.pending,
  .sync-pip.busy { background: var(--sync-run); }
  .sync-pip.onlyRemote { background: var(--sync-warn); }
  .sync-pip.failed { background: var(--sync-bad); }
  .sync-pip.ref,
  .sync-pip.unknown { background: var(--rwd-hint, #5f6368); }
  /* 传输中的角点要“活着”，否则手机上没有任何东西表示正在传 */
  .sync-pip.busy { animation: sync-dot-pulse 1.1s ease-in-out infinite; }
  @media (prefers-reduced-motion: reduce) {
    .sync-pip.busy { animation: none; }
  }
  .sync-tick {
    position: absolute;
    top: 5px;
    left: 5px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: color-mix(in srgb, #000 32%, transparent);
    box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.9);
  }
  .sync-tick.on {
    background: var(--b3-theme-primary, #534ab7);
  }
  .sync-tick.on::after {
    content: "";
    position: absolute;
    left: 4.5px;
    top: 2.5px;
    width: 5px;
    height: 8px;
    border: solid #fff;
    border-width: 0 2px 2px 0;
    transform: rotate(45deg);
  }
  .sync-tile-title {
    font-size: var(--rwd-fs-hint, 12px);
    font-weight: 500;
    color: var(--rwd-ink, #333);
    line-height: 1.4;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .sync-tile-sub {
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* 列表：一行一本，最左能扫「书名—多大—传没传」 */
  .sync-rows {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .sync-row {
    display: grid;
    grid-template-columns: 26px minmax(0, 1fr) 40px 62px auto;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border: none;
    border-radius: 9px;
    background: none;
    font-family: inherit;
    text-align: left;
    cursor: pointer;
    min-height: 44px;
  }
  .sync-row:hover {
    background: var(--rwd-hover, rgba(0, 0, 0, 0.05));
  }
  .sync-row.sel {
    background: color-mix(in srgb, var(--b3-theme-primary, #534ab7) 12%, transparent);
  }
  .sync-row-cover {
    width: 26px;
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: 4px;
    background: var(--rwd-field2, rgba(0, 0, 0, 0.1));
  }
  .sync-row-cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .sync-row-ph {
    /* 9.5px：和 .cloud-note 那颗「i」同档，画在 26px 缩略图里当角标，不参与正文可读性口径 */
    font-size: 9.5px;
    font-weight: 700;
    color: var(--rwd-hint, #5f6368);
  }
  .sync-row-main {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .sync-row-title {
    font-size: var(--rwd-fs-value, 13px);
    color: var(--rwd-ink, #333);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sync-row-sub {
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sync-row-prog {
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .sync-row-size {
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .sync-tag {
    font-size: var(--rwd-fs-hint, 12px);
    font-weight: 600;
    white-space: nowrap;
    color: var(--sync-ok);
  }
  .sync-tag.onlyRemote { color: var(--sync-warn); }
  .sync-tag.pending { color: var(--sync-run); }
  .sync-tag.busy { color: var(--sync-run); }
  .sync-tag.failed { color: var(--sync-bad); }
  .sync-tag.ref,
  .sync-tag.unknown { color: var(--rwd-hint, #5f6368); }

  /* 「浏览远端目录」入口：低频动作，做成一行灰字，不占按钮位 */

  /* 选择条：吸底。用 sticky 而不是 fixed —— 面板自身滚动，fixed 会跑到遮罩上 */
  .sync-selbar {
    position: sticky;
    bottom: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border-radius: 11px;
    background: var(--b3-theme-background, #fff);
    box-shadow: 0 -1px 0 var(--rwd-line, rgba(0, 0, 0, 0.08)), 0 -8px 20px rgba(0, 0, 0, 0.06);
  }
  .sync-selinfo {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    flex: 1;
    font-size: var(--rwd-fs-value, 13px);
    color: var(--rwd-ink, #333);
    font-variant-numeric: tabular-nums;
  }
  .sync-selnote {
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
  }
  .sync-selacts {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  /* ================================================================
     手机档（≤600px）：M2 双档 sheet + T2 状态条 + F2 chip 行 + G2 角点 + S1 悬浮条
     ----------------------------------------------------------------
     2026-11-19 P2-3：原 `@media (max-width:600px)`。
     本面板 use:portal 挂到 document.body，**不在** .reader-view/.bookshelf-view 子树里，
     拿不到 .re-phone，所以用 responsive.ts 投射到 body 的档位类 re-w600
     （语义等价 max-width:600px，唯一真源是 BREAKPOINTS.largePhone）。
     ----------------------------------------------------------------
     两套写法，别混：
     · `.sheet-grip / .sync-strip / .sync-legend / .sync-pip / .re-viewbtn`
       这些类**只在手机档被渲染**（markup 里 isPhone 分支），规则直接写，不再叠 body 前缀；
     · 覆盖桌面同名类（.cloud-panel / .sync-tools / .sync-body / .sync-selbar …）必须带
       `:global(body.re-w600)`，否则桌面/平板跟着变。
     方案与逐项取舍的实测记录见 2026-12-05/mobile-sync-ui-demo.html。
     ================================================================ */

  /* ---- M2：抓手 + 两档高度 ---- */
  /* 窄屏一律贴底（OpdsSearchPanel 同一档）。这条是地基，与下面 re-sheet 的
     双档高度分开写：万一 isPhone 与 body 档位类短暂不同步，面板也不会退回居中小窗。 */
  :global(body.re-w600) .cloud-panel {
    align-self: flex-end;
    width: 100vw;
    border-radius: 16px 16px 0 0;
  }
  /* 高度走 `height` 不走 `transform`：sheet 底边钉在屏底，位移会把内容底部推出屏幕，
     而这里要控制的是「上面露出多少」。先 vh 兜住没有 dvh 的老 WebView，再用 dvh 覆盖。
     clamp 下限 340px 是给横屏留的：375 高的横屏里 62% 只剩 232px，chip 行加一行封面都放不下。 */
  :global(body.re-w600) .cloud-panel.re-sheet {
    position: relative;
    gap: 10px;
    max-height: none;
    height: 100vh;
    height: calc(100dvh - 6px);
    /* .edit-panel 四周 16px 在这里拆掉：左右由面板自己给，上下交给抓手和滚动条让位 */
    padding: 0 12px env(safe-area-inset-bottom, 0px);
    transition: height 240ms var(--reword-ease, cubic-bezier(0.22, 1, 0.36, 1));
  }
  :global(body.re-w600) .cloud-panel.re-sheet-half {
    height: 62vh;
    height: clamp(340px, 62dvh, calc(100dvh - 6px));
  }
  /* 拖拽中关掉补间：否则高度要等 240ms 才跟上手指，表现为「面板黏在原地」 */
  :global(body.re-w600) .cloud-panel.re-sheet-drag {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    :global(body.re-w600) .cloud-panel.re-sheet {
      transition: none;
    }
  }
  .sheet-grip {
    align-self: stretch;
    flex: none;
    box-sizing: border-box; /* 不写这行 padding 会加在 height 外面，顶栏被多顶 8px */
    /* 命中带 26px（拇指能稳按），药丸仍画在原来的 8px 处 ⇒ 顶栏只往下挪 5px */
    height: 26px;
    margin-bottom: -8px; /* 抵掉面板 gap(10px)，别把这条带算成两块空间 */
    padding-top: 8px;
    display: flex;
    justify-content: center;
    /* 不写这行，起拖会被浏览器判成纵向滚动，等于抓手没绑上 */
    touch-action: none;
    cursor: grab;
  }
  .sheet-grip-pill {
    width: 36px;
    height: 5px;
    border-radius: 3px;
    background: var(--rwd-line, rgba(0, 0, 0, 0.16));
  }

  /* ---- T2：主动作上移到顶栏，状态压成一行 ---- */
  :global(body.re-w600) .panel-header {
    gap: 8px;
    /* 顶栏是第二拖拽区：不关掉滚动/选区，手指从标题起拖会被判成「划选文字」，
       拖拽永远接不上（headDown 里已排除按钮，点按钮不受影响） */
    touch-action: none;
    user-select: none;
  }
  :global(body.re-w600) .panel-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sheet-acts {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 0 1 auto;
    min-width: 0;
  }
  .sheet-acts .cloud-btn {
    height: 34px;
    padding: 0 11px;
    border-radius: var(--reword-radius-pill, 999px);
    font-size: var(--rwd-fs-seg, 12.5px);
  }
  /* × 和 ‹ 是这屏点得最多的两个，26/28px 在真机上按不准 —— 只放大盒子，字形仍走既有 18px 档 */
  :global(body.re-w600) .panel-close {
    width: 40px;
    height: 40px;
    flex-shrink: 0;
  }
  .sync-strip {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 38px;
    padding: 8px 11px;
    border-radius: 10px;
    background: var(--rwd-field, rgba(0, 0, 0, 0.05));
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
  }
  .sync-strip-title {
    font-size: var(--rwd-fs-ctrl, 13.5px);
    font-weight: 600;
    color: var(--rwd-ink, #333);
    white-space: nowrap;
  }
  .sync-strip-sp {
    flex: 1;
    min-width: 6px;
  }
  .sync-strip-num {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  /* ---- F2：chip 独占一行，视图切换退成图标 ---- */
  :global(body.re-w600) .sync-tools {
    gap: 6px;
    flex-wrap: nowrap;
  }
  /* 桌面那三件（视图/全部上传/设置）在 390 宽实测要 505px，容器只有 366px ⇒ 被裁 139px。
     与其缩字号，不如让 chip 横向滑：数量再多也不会把动作钮顶出屏。 */
  :global(body.re-w600) .sync-chips {
    flex: 1 1 auto;
    flex-wrap: nowrap;
    overflow-x: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
    padding-bottom: 2px;
    margin-bottom: -2px;
  }
  :global(body.re-w600) .sync-chips::-webkit-scrollbar {
    display: none;
  }
  :global(body.re-w600) .sync-chip {
    height: 34px;
    flex: none;
  }
  /* flex:none：390 宽实测这里被挤掉 5px（选择钮文字裁头），chip 那边本来就能滑，让它承担收缩 */
  :global(body.re-w600) .sync-tools-end {
    flex: none;
    gap: 6px;
  }
  .re-viewbtn {
    width: 34px;
    height: 34px;
    padding: 0;
  }

  /* ---- G2 图例：角点只剩颜色，没这行就是猜谜 ---- */
  .sync-legend {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 12px;
    padding: 0 2px;
    font-size: var(--rwd-fs-hint, 12px);
    color: var(--rwd-hint, #5f6368);
  }
  .sync-legend span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .dot-lg {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--sync-ok);
  }
  .dot-lg.pending { background: var(--sync-run); }
  .dot-lg.onlyRemote { background: var(--sync-warn); }
  .dot-lg.failed { background: var(--sync-bad); }
  .dot-lg.ref { background: var(--rwd-hint, #5f6368); }


  /* ---- S1：多选操作条悬浮到屏底 ---- */
  /* 用 fixed 而不是把节点挪出 .sync-body：挪出去桌面端的 sticky 表现会一起变，
     这里桌面一行不动。sheet 底边钉在屏底 ⇒ 「相对视口」就是「相对 sheet」。 */
  :global(body.re-w600) .sync-selbar {
    position: fixed;
    left: 10px;
    right: 10px;
    bottom: calc(10px + env(safe-area-inset-bottom, 0px));
    z-index: 3;
    flex-direction: column;
    align-items: stretch;
    gap: 9px;
    padding: 11px;
    border: 1px solid var(--rwd-line, rgba(0, 0, 0, 0.08));
    border-radius: 14px;
    box-shadow: 0 10px 26px -8px rgba(0, 0, 0, 0.4);
  }
  :global(body.re-w600) .sync-selacts {
    width: 100%;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 6px;
  }
  :global(body.re-w600) .sync-selacts .cloud-btn {
    height: 40px;
  }
  /* 让位：条子实高 ~89 + 下沿 10 + 5 呼吸 ≈ 104。与书架那颗导入胶囊同一口径
     （宁可多留一行白，也不能让最后一本被压在条子底下）。 */
  :global(body.re-w600) .sync-body {
    padding-bottom: 14px;
  }
  :global(body.re-w600) .sync-body.re-hasbar {
    padding-bottom: 104px;
  }

  /* ---- 其余窄屏收口（原有规则） ---- */
  /* 标签左栏在 390 宽里会挤掉控件宽度，折成上下排 */
  /* 操作栏在窄屏会挤成两行，危险操作换行后仍留在最左 */
  /* 二级页的输入框与动作钮：32/34px 在真机上按不稳 */
  :global(body.re-w600) .cloud-kind-btn {
    height: 38px;
  }
  /* 同步页窄屏：卡片少两列，行式省掉进度/体积两栏（副标题里已有） */
  :global(body.re-w600) .sync-grid {
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
    gap: 12px 10px;
  }
  :global(body.re-w600) .sync-row {
    grid-template-columns: 26px minmax(0, 1fr) auto;
    gap: 8px;
    min-height: 52px;
  }
  :global(body.re-w600) .sync-row-prog,
  :global(body.re-w600) .sync-row-size {
    display: none;
  }
</style>
