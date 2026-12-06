<!--
  行控件工厂（数据驱动）
  ----------------------------------------------------------------
  按 RowDef.ctrl 分发到具体控件。schema 里加一行就多一个控件，
  不必改任何组件。新增控件类型只需在这里加一个分支。
-->
<script lang="ts">
  import { onMount, onDestroy, tick } from "svelte";
  import { get } from "svelte/store";
  import { t } from "../../i18n/index.ts";
  // 2026-12-05：设备层标记（字号/版式这类值只存本机，不随思源同步）
  import { isDeviceField } from "../device-scope.ts";
  import { getByPath, setByPath, type RowDef } from "./settings-schema.ts";
  import {
    showSettingsTip,
    hideSettingsTip,
    toggleSettingsTip,
    resetSettingsTip,
  } from "./settings-tip.ts";

  /**
   * 控件选项的统一形状（2026-10-07）。
   * 与 schema 的 `RowDef.options` / `asyncOptions` 返回值对齐 ——
   * 统一写在这里可以避免三个来源被推成联合类型后模板里访问属性报错。
   */
  interface Option {
    value: string | number;
    label: string;
    /** 预设卡副标（仅 presetCards 用） */
    meta?: string;
  }

  /** 当前设置对象（顶层 ReaderSettings） */
  export let settings: any = {};
  /** 行定义 */
  export let row: RowDef;
  /** 外部数据（TTS 配置、readerMode 等） */
  export let extra: any = {};
  /** 值变更回调（冒泡给 Tab 组件 → SettingsDialog → 宿主） */
  export let onChange: (path: string, value: any) => void;
  /** 「管理词典」等特殊动作回调 */
  export let onAction: (kind: string) => void = () => {};
  /**
   * 强制显示（2026-10-07，搜索结果视图用）。
   *
   * 搜索结果的语义是「这条参数存在，搜到了」，而不是「它此刻恰好满足 showIf」。
   * 例：搜「中文发音人」时当前引擎是 youdao —— 若按 showIf 隐藏，用户搜到了却
   * 看到一个空结果，等于搜索骗人。故结果视图强制渲染控件，让用户当场改。
   */
  export let forceVisible = false;

  /** 该行是否应显示（showIf 惰性求值） */
  // 2026-10-06 容错：showIf 是调用方写的小函数，schema 里存在
  //   `showIf: (s) => s.defaultFontFamily !== undefined` 这类**未判空**的写法。
  //   一旦 settings 为 null/undefined（宿主初始化时序、异常降级）就会抛
  //   `Cannot read properties of null`，把整棵组件树带崩。
  //   故：① 传入的对象永远兜底为 {}；② showIf 自身抛错时按「不显示」处理，不外溢。
  $: visible = (() => {
    if (forceVisible) return true;
    if (!row.showIf) return true;
    try {
      return !!row.showIf(settings ?? {}, extra ?? {});
    } catch {
      // 条件判定失败宁可先不显示这行，也不要拖垮整个面板
      return false;
    }
  })();

  /**
   * 当前值。
   *
   * ⚠️ 兜底很关键：若 schema 的 path 与真实设置结构不符（曾发生过 `fontWeight`
   * 实际在 `text.fontWeight` 而 schema 写顶层），getByPath 会返回 undefined，
   * 直接渲染进模板会抛
   *   `Uncaught TypeError: Cannot read properties of undefined (reading 'innerHTML')`
   * 导致整个阅读界面崩溃。这里统一给出 undefined 兜底值，缺字段只影响该行显示，
   * 不会拖垮全局。
   *
   * 2026-10-14：tts.* 行取值路由到 extra.tts。
   * TTS 配置不在 settings（那是 ReaderSettings 的 book/pdf 分片），而在宿主透传的
   * extra.tts（ReaderView: extra={{ tts: ttsCfg }}）。早先所有 tts 行都从 settings 取
   * → 永远 undefined：引擎下拉空白、语速/音高/音量滑块显示 0（safeValue 兜底成 0）、
   * 重新打开面板像「设置丢了」。按前缀路由到 extra 即修好（写回仍走 onChange→宿主）。
   */
  $: value = row.valueFrom
    ? row.valueFrom(settings ?? {}, extra ?? {})
    : (row.readonlyPath ?? row.path).startsWith("tts.")
      ? getByPath(extra, row.readonlyPath ?? row.path)
      : getByPath(settings, row.readonlyPath ?? row.path);

  /** 控件展示值：数字类缺值时用 0，避免 stepper 渲染出 "undefined" */
  $: safeValue = value === undefined || value === null || Number.isNaN(Number(value)) && typeof value !== "string"
    ? 0
    : value;

  /**
   * 选项归一：静态 options / 从 store 读 / 从数组生成 / 异步选项。
   * 另有「运行时异步选项」通道（`row.asyncOptions`）：系统音色这类只能在
   *   浏览器里枚举的选项（TTS 发音人），schema 阶段拿不到，须挂载后异步取。
   *
   * 分五步：① 函数式 options（按 settings / extra 现算，2026-12-01 加）
   *   → ② static options（非空即走）→ ③ Svelte store（响应式，值变化自动重算）
   *   → ④ 静态数组 optionsFrom → ⑤ asyncOpts（初始空数组，{#each} 安全）。
   *   全部用 try/catch 包裹，防止 store 读取失败带崩整棵组件树。
   *   `smoke-settings-crash.test.mjs` 有一条回归断言检查最终 fallback 到 `??` 兜底
   *   （`{#each undefined}` 会抛错，是一类真实崩溃）。
   */
  $: rawOptions = (() => {
    try {
      if (typeof row.options === "function") {
        return row.options(settings ?? {}, extra ?? {});
      }
      if ((row.options ?? []).length > 0) return row.options;
      // optionsFrom 是联合类型（readonly string[] | Writable<...>），只有 store 那一支
      // 有 subscribe ⇒ 用 in 收窄，不做 as any（2026-11-03）。
      if (row.optionsFrom && "subscribe" in row.optionsFrom && typeof row.optionsFrom.subscribe === "function") {
        // Svelte store：读 onMount 订阅维护的 storeValue，值变化时 $: 自动重算
        if (!Array.isArray(storeValue)) return [];
        return storeValue.map((v: any) => (typeof v === "string" ? { value: v, label: v } : v));
      }
      if (Array.isArray(row.optionsFrom)) {
        return row.optionsFrom.map((v: any) => (typeof v === "string" ? { value: v, label: v } : v));
      }
    } catch (__e) {
      // 任何错误都回退到空数组，防止带崩整棵组件树
      void __e;
    }
    return asyncOpts;
  })();

  /**
   * 收窄成统一类型（2026-10-07）。
   *
   * 不收窄的话 TS 会把上面三个来源推成联合类型，模板里访问 `o.meta`
   * （只有预设卡 presetCards 用得到）就报
   * 「Property 'meta' does not exist on type '{ value: string; label: string; }'」。
   * 统一成 Option[] 后模板侧不必再做类型体操。
   */
  $: options = rawOptions as Option[];

  /**
   * 当前值不在选项列表里时补一条（2026-11-13）。
   *
   * 场景：「衬线字体 / 无衬线字体」下拉不再列中文字体之后，老设置档里的
   * `serifFont: "霞鹜文楷"` 在列表里找不到对应项 → `<select>` 回显空白，
   * 用户会以为「我的设置丢了」。补一条「当前使用」保证回显，
   * 用户改选别的字体时该条自然消失（值已被替换）。
   */
  $: optionsWithCurrent = (() => {
    if (row.ctrl !== "select") return options;
    const v = String(safeValue ?? "");
    if (!v || options.some((o) => String(o.value) === v)) return options;
    return [...options, { value: v, label: `${v} · ${t("当前使用")}` }];
  })();

  /**
   * 2026-10-07：运行时异步选项。
   * 例：TTS「中文/英文发音人」—— 系统音色列表来自 speechSynthesis.getVoices()，
   *   macOS/Electron 首次为空且需等 voiceschanged，只能异步取。
   * 实现约定：schema 给 `asyncOptions: (extra) => Promise<选项[]>`，
   *   本组件在挂载时（以及 extra.tts.engine 变化时）重新拉取。
   */
  let asyncOpts: { value: string; label: string }[] = [];
  /** 拉取序号：只接受最后一次请求的结果，避免竞态覆盖 */
  let asyncSeq = 0;

  /**
   * 2026-10-14：optionsFrom store 的订阅值。
   * Svelte 的 $: 语句无法追踪 get() 调用（get 不是订阅），store 更新后 $: 不会重算。
   * 改为在 onMount 订阅 store，store 推新值时更新本变量，触发 $: 自动重算。
   */
  let storeValue: any[] = [];
  let unsubStore: (() => void) | null = null;

  async function loadAsyncOptions() {
    const fn = row.asyncOptions;
    if (typeof fn !== "function") {
      asyncOpts = [];
      return;
    }
    const seq = ++asyncSeq;
    try {
      const got = await fn(extra ?? {});
      if (seq === asyncSeq && Array.isArray(got)) {
        asyncOpts = got;
      }
    } catch {
      if (seq === asyncSeq) asyncOpts = [];
    }
  }

  onMount(() => {
    void loadAsyncOptions();
    // 2026-10-14：订阅 optionsFrom store，使 refreshFontOptions() 写入新值后下拉能自动刷新
    if (row.optionsFrom && typeof (row.optionsFrom as any).subscribe === "function") {
      unsubStore = (row.optionsFrom as any).subscribe((v: any) => { storeValue = v ?? []; });
    }
  });

  onDestroy(() => {
    unsubStore?.();
    unsubStore = null;
    // ⓘ 浮层是 body 单例，行卸载（切 Tab / 关面板）时必须收掉
    resetSettingsTip();
  });

  /** 依赖变化（如 TTS 引擎切换导致可用音色不同）时重新拉取 */
  $: if (row.asyncOptions) {
    // 读这两个值建立响应式依赖；引擎变了音色列表也要变
    void (extra?.tts?.engine ?? "");
    void loadAsyncOptions();
  }

  function emit(v: any) {
    onChange(row.path, v);
  }

  /* ================= 滑块触屏适配（2026-12-06）=================
   * 真机反馈「自定义字号的进度条，手指拖动特别不顺畅」，其余滑块（译文字号、
   * 页面上下边距、语速 / 音高 / 音量）同理。
   *
   * 两个独立成因，这里解决第二个，CSS 解决第一个（4px 命中区，见
   * settings-dialog.less 的 `body.re-w720` 段）：
   *
   * ## 为什么触屏拖动中不能每次 input 都提交
   * `input` 事件在拖动时约 60 次/秒。每次 emit → 宿主 onSettingsDialogChange
   * → `settingsStore.update()` → `applyStyles()` → 分页器 `forceRelayout()`
   * **整本书重新分页**。手机上一次重排几十到几百毫秒，事件比渲染快得多，
   * 主线程直接堵死：手指已经移开、滑块还停在旧位置，观感就是「拖不动」。
   *
   * 所以触摸手势改为**拖动期只更新本地显示、抬手才提交一次**：
   *   · 本地显示（轨道填充 + 数值）即时跟手，零重排；
   *   · 松手 commit 一次，整本书只重排一次。
   * 鼠标保持原样（每次 input 实时生效）—— 桌面重排快，而且用户要边拖边看正文
   * 预览；面板在手机上几乎盖满屏，实时预览本来也看不见。
   *
   * ⚠️ 不要用 `bind:value`：这里刻意保留单向 value，拖动期浏览器自己维护
   *    input.value，Svelte 只在 store 真变化时写回，不会打断拖动。
   * ============================================================ */
  interface RangeTouchOpts {
    /** 触屏拖动中：只更新本地显示值（更新轨道填充），不提交 */
    local?: (v: number) => void;
    /** 提交最终值（鼠标实时 / 触屏抬手 / 键盘方向键） */
    commit: (v: number) => void;
    /** 手势结束：清掉本地显示值，回到 store 真值 */
    reset?: () => void;
  }

  function rangeTouch(node: HTMLInputElement, opts: RangeTouchOpts) {
    /** 本次手势是否来自手指/笔 */
    let touching = false;
    /** 是否处于「只本地、不提交」的拖动中 */
    let dragging = false;

    const begin = (e: Event) => {
      // 老 WebView 可能只发 touch 事件（无 pointerdown）⇒ 按触摸处理
      const pt = (e as PointerEvent).pointerType;
      touching = pt === "touch" || pt === "pen" || e.type === "touchstart";
      if (!touching) return; // 鼠标：保持原有的实时提交
      dragging = true;
      opts.local?.(Number(node.value));
    };

    const onInput = () => {
      const v = Number(node.value);
      if (dragging) {
        opts.local?.(v);
        return;
      }
      opts.commit(v);
    };

    /** 手势收尾。change / pointerup / touchend 可能都到，用 dragging 保证只提交一次。 */
    const end = () => {
      if (dragging) {
        dragging = false;
        opts.commit(Number(node.value));
        opts.reset?.();
      }
      touching = false;
    };

    node.addEventListener("pointerdown", begin);
    node.addEventListener("touchstart", begin, { passive: true });
    node.addEventListener("input", onInput);
    node.addEventListener("change", end);
    node.addEventListener("pointerup", end);
    node.addEventListener("pointercancel", end);
    node.addEventListener("touchend", end);
    node.addEventListener("touchcancel", end);

    return {
      destroy() {
        node.removeEventListener("pointerdown", begin);
        node.removeEventListener("touchstart", begin);
        node.removeEventListener("input", onInput);
        node.removeEventListener("change", end);
        node.removeEventListener("pointerup", end);
        node.removeEventListener("pointercancel", end);
        node.removeEventListener("touchend", end);
        node.removeEventListener("touchcancel", end);
      },
    };
  }

  /* ================= 数值双击输入（2026-11-30）=================
   * ± 按钮仍按 row.step 粗调（如页宽 5%），但用户想精调时双击中间的数值直接输入。
   * ⚠️ 手输值**不能**走 clampNum / snapToStep：那会把输入的 87% 吸附回 85%，
   *    等于「精调入口」形同虚设。这里只做 min/max 夹紧（clampRange），
   *    step 只作为输入框的原生微调提示，不约束手输结果。
   * ================================================================= */
  let editing = false;
  let editDraft = "";
  let editInputEl: HTMLInputElement | null = null;

  /** 手输值边界：只夹紧范围，不做 step 吸附 */
  function clampRange(v: number): number {
    let n = Number(v);
    if (Number.isNaN(n)) return v;
    if (row.min != null) n = Math.max(row.min, n);
    if (row.max != null) n = Math.min(row.max, n);
    return n;
  }

  function startEdit(): void {
    if (ro) return;
    editDraft = String(Number(displaySafe) || 0);
    editing = true;
    // tick 后再 focus：编辑态的 input 是条件渲染，必须等 DOM 更新完
    void tick().then(() => {
      editInputEl?.focus();
      editInputEl?.select();
    });
  }

  function commitTyped(): void {
    if (!editing) return;
    const n = Number(editDraft);
    editing = false;
    if (editDraft === "" || Number.isNaN(n)) return;
    emit(clampRange(n));
  }

  function onEditKeydown(e: KeyboardEvent): void {
    if (e.key === "Enter") {
      e.preventDefault();
      commitTyped();
    } else if (e.key === "Escape") {
      e.preventDefault();
      editing = false;
    }
  }

  /**
   * 是否只读（2026-10-07）。
   * 只读行仍渲染、值仍可见，但所有写操作被拦下——用于「跟随态展示思源实际字号」
   * 这类「需要看见、但不允许在此改」的行。
   */
  $: ro = row.readonly === true;

  /**
   * 整行可点（2026-11-13，对标 Readest 的 SettingsRow / NavigationRow）。
   *
   * 只开放给两种行：
   *  - switch：点标签/说明也能拨开关（原先只有 42×25 的小胶囊可点，命中区过小）；
   *  - action：整行就是「进入二级页」的入口（原先是行尾一颗小按钮）。
   *
   * 其余控件（滑块/下拉/输入框）必须保持「只有控件自身可交互」——
   * 整行点击会让拖滑块时误触，反而是倒退。
   */
  $: tappable = !ro && (row.ctrl === "switch" || row.ctrl === "action");

  /**
   * 行内点击是否落在「自己就能处理点击」的元素上。
   * 命中则让原生行为接管，避免与整行 handler 叠加（开关会被拨两次、按钮会进两次二级页）。
   */
  function isOwnInteractive(t: EventTarget | null): boolean {
    const el = t as HTMLElement | null;
    if (!el || typeof el.closest !== "function") return false;
    return !!el.closest("button, a, input, select, textarea, label, .rw-info");
  }

  function onRowClick(e: MouseEvent) {
    if (!tappable || isOwnInteractive(e.target)) return;
    if (row.ctrl === "switch") {
      emit(safeValue === false);
      return;
    }
    onAction(row.action || "dictManager");
  }

  /**
   * 布尔↔可读值的双向转换（2026-10-07，当前只有 fontSizeSync 一处）。
   *
   * 为什么不让 schema 直接把 options 写成 boolean：
   * segmented 的选中判定是 `String(safeValue) === String(o.value)`，
   * 布尔 `true` 会让value="true"/"false" 的选项永远匹配不上（`"true" !== true`
   * 之外的场景也一并出错）。而设置字段存布尔才便于宿主与执行层直接消费。
   * ⇒ UI 层用 "sync"/"custom" 这种人话值，落到字段时转成布尔。
   */
  $: isFontSizeSync = row.transform === "fontSizeSync";

  /** segmented 的实际选中值：跟随态显示 "sync" */
  $: segValue = isFontSizeSync
    ? (safeValue === false ? "custom" : "sync")
    : safeValue;

  /** 点分段按钮：转换后写入 */
  function emitSegment(v: string | number) {
    if (isFontSizeSync) {
      // 手动切档 = 用户表达了意图 → 脱离跟随（方案 A：拖滑块自动转自定义，
      // 这里点分段按钮同理，因为「切到跟随」本身就是要恢复跟随）
      emit(v === "sync");
      return;
    }
    emit(v);
  }

  /**
   * 把浮点误差按 `step` 的小数位数吸附回去。
   *
   *## 为什么需要（真机报障「1.5999999999999999」）
   * IEEE754 双精度无法精确表示 0.1。`1.7 - 0.1 - 0.1` 的实际结果是
   * `1.4999999999999998`，再减就是 `1.3999999999999997`…**误差会随点击次数累积**，
   * 于是面板上显示出十几个小数的「行间距」。
   *
   * ## 为什么不能沿用「step >= 1 才取整」的原写法
   * 原来的 `if (row.step && row.step >= 1) n = Math.round(n)` 只覆盖整数步长，
   * 而本项目大量用小数步长：`lineHeight` / `paragraphSpacing` / `textIndent` = 0.1，
   * `letterSpacing` / `wordSpacing` = 0.5，`tts.volume` = 0.05。
   * 这些全部走了「不取整」分支 ⇒ 全部是浮点风险行。
   *
   *## 正确做法：按 step 的小数位数定点化
   * `1.4999999999999998` 在 step=0.1（即1 位小数）的语义下就是 **1.5**，
   * 不该去修它「真的」是1.4999999999999998 —— 用户拖滑块时心里想的粒度就是 0.1。
   * 所以：`Math.round(v * 10^d) / 10^d`，d = step 的小数位数。
   * `tts.volume` 的 step=0.05 有2 位小数也能正确处理。
   *
   * ⚠️ 不用 `toFixed` 直接转字符串：它对超出 21 位有效数字会退化成科学计数法。
   */
  function snapToStep(v: number): number {
    const step = Number(row.step);
    if (!step || step >= 1) return Math.round(v);
    const decimals = (String(step).split(".")[1] || "").length;
    if (!decimals) return Math.round(v);
    // 先放大到整数域再除回去，避开 0.1+0.2 这类表示误差
    const f = Math.pow(10, decimals);
    return Math.round(v * f) / f;
  }

  /** 数字输入的边界钳制 + 步长吸附 */
  function clampNum(v: number): number {
    let n = Number(v);
    if (Number.isNaN(n)) return v;
    if (row.min != null) n = Math.max(row.min, n);
    if (row.max != null) n = Math.min(row.max, n);
    // ⚠️ 不能只对 step>=1 取整 —— 小数步长（0.1 / 0.5 / 0.05）同样需要吸附，
    //否则「1.7 减两次 0.1」会存成 1.4999999999999998 并原样显示给用户。
    n = snapToStep(n);
    return n;
  }

  function stepBy(delta: number) {
    // 先吸附再相加：1.5 + 0.1 = 1.6 本身是精确的，但1.4+0.1 = 1.5000000000000002
    //   —— 加法之后必须再吸附一次，误差才不会留在结果里。
    const base = snapToStep(Number(value) || 0);
    emit(clampNum(base + delta * (row.step ?? 1)));
  }

  /**
   * 触屏拖动中的本地值（2026-12-06，null = 没在拖）。
   *
   * 触摸拖动期先把值放这里，只驱动「轨道填充 + 数值」这两处显示，
   * **绝不写 store** —— 写 store 就会整本书重排，手指立刻掉队。
   * 抬手时 `rangeTouch` 的 `commit` 一次性提交，`reset` 再把它清回 null。
   */
  let dragVal: number | null = null;
  /** marginPair 第二个滑块（下边距）的独立本地值，两个滑块各拖各的 */
  let dragValSub: number | null = null;

  /** 滑块百分比（用于 CSS 轨道填充）—— 拖动中跟着手指走，不等 store 回环 */
  $: sliderBase = (dragVal ?? Number(displayValue)) || 0;
  $: sliderPct =
    row.min != null && row.max != null && row.max > row.min
      ? Math.max(0, Math.min(100, ((Number(sliderBase) - row.min) / (row.max - row.min)) * 100))
      : 0;
  /** 下边距滑块的填充百分比（2026-12-06：此前它没有 --rw-pct，轨道永远全灰） */
  $: subSliderPct =
    row.min != null && row.max != null && row.max > row.min
      ? Math.max(
          0,
          Math.min(100, (((Number(dragValSub ?? marginBottom) || 0) - row.min) / (row.max - row.min)) * 100),
        )
      : 0;

  /** marginPair 变换：上下边距合一行时，label 显示当前上边距值，作用于 top */
  $: isMarginPair = row.transform === "marginPair";
  /** 预设卡：整宽三格，选中档由 valueFrom 反查（见 settings-schema 的 __preset 行） */
  $: isPresetCards = row.ctrl === "presetCards";
  $: presetCurrent = (() => {
    if (!isPresetCards) return "";
    const hit = options.find((o) => String(o.value) === String(segValue));
    return hit ? hit.label : t("自定义");
  })();
  $: marginBottom = isMarginPair ? (getByPath(settings, "layout.marginBottomPx") ?? 0) : 0;
  $: displayValue = isMarginPair
    ? (getByPath(settings, row.readonlyPath ?? row.path) ?? 0)
    : (value ?? 0);

  /**
   * marginPair 的下边距值（2026-10-08 加吸附）。
   * 边距是整数 px（step=4），这里主要是**防御性**：
   * 万一将来把 marginPair 复用到小数步长的字段上，不会又冒出长小数。
   */
  /**
   * marginPair 的下边距值（2026-10-08 加吸附）。
   * 边距是整数 px（step=4），这里主要是**防御性**：
   * 万一将来把 marginPair 复用到小数步长的字段上，不会又冒出长小数。
   * 2026-12-06：拖动中取本地值（dragValSub），数值才跟手。
   */
  $: marginBottomBase = dragValSub ?? marginBottom;
  $: marginBottomShown =
    typeof marginBottomBase === "number" && Number.isFinite(marginBottomBase) && row.step
      ? snapToStep(marginBottomBase)
      : marginBottomBase;

  /** 百分比显示（TTS 音量 0-1 → 0-100）；拖动中取本地值，数值才跟手 */
  $: shownValue =
    row.path === "tts.volume" ? Math.round((Number(sliderBase) || 0) * 100) : sliderBase;

  /**
   * 真正渲染到界面上的数值（2026-10-08）。
   *
   * ## 为什么显示层还要再吸附一次
   * `clampNum` 只管**新写入**的值，但**存量设置档里可能已经有脏数据** ——
   * 用户在修复前点过几次 ±，档里存的就是 `1.4999999999999998`。
   * 那一档要等到用户再次点 ± 才会被 `snapToStep` 纠正，在此之前界面会一直显示长小数。
   *
   * ⇒ 显示层无条件吸附一次。这是「最后一道防线」：
   * 无论数据从哪来（存储 / 迁移 / 外部写入），界面都不该出现十几个小数。
   *
   * 纯整数步长的行不受影响（`snapToStep` 对 step>=1 就是 `Math.round`）。
   * 非数字值（枚举字符串如 tts 音色）原样返回。
   */
  $: displaySafe =
    typeof shownValue === "number" && Number.isFinite(shownValue) && row.step
      ? snapToStep(shownValue)
      : shownValue;
</script>

{#if visible}
  <div
    class="rw-row"
    class:rw-row-pair={isMarginPair}
    class:rw-row-wide={isPresetCards}
    class:rw-row-readonly={ro}
    class:rw-row-tappable={tappable}
    on:click={onRowClick}
  >
    <div class="rw-label">
      <span class="rw-label-text">{row.label}{#if isDeviceField(row.path)}<span
          class="rw-device-chip"
          data-txt={t("本机")}
          title={t("只保存在这台设备，不参与同步")}
          aria-label={t("本机")}></span>{/if}{#if row.info}<button
          type="button"
          class="rw-info"
          aria-label={t("说明")}
          aria-expanded="false"
          on:mouseenter={(e) => showSettingsTip(e.currentTarget, row.info ?? "")}
          on:mouseleave={(e) => hideSettingsTip(e.currentTarget)}
          on:focus={(e) => showSettingsTip(e.currentTarget, row.info ?? "")}
          on:blur={(e) => hideSettingsTip(e.currentTarget)}
          on:click|stopPropagation={(e) => toggleSettingsTip(e.currentTarget, row.info ?? "")}
        ><svg viewBox="0 0 24 24" aria-hidden="true"
            ><path d="M9.6 9.4a2.5 2.5 0 014.2 2c0 1.1-.9 1.5-1.6 2.1-.3.3-.5.6-.5 1.1" /><circle
              cx="12"
              cy="17"
              r="0.95"
              fill="currentColor"
              stroke="none"
            /></svg></button>{/if}</span>
      {#if row.hint}
        <span class="rw-hint">{row.hint}</span>
      {/if}
    </div>

    <div class="rw-control">
      {#if row.ctrl === "switch"}
        <label class="rw-switch">
          <input
            type="checkbox"
            checked={safeValue !== false}
            disabled={ro}
            on:change={(e) => emit(e.currentTarget.checked)}
          />
          <span class="rw-switch-track"><span class="rw-switch-thumb"></span></span>
        </label>

      {:else if row.ctrl === "slider"}
        <!-- 2026-10-08：marginPair 模式下给两个滑块各加「上 / 下」小标签。
             此前一行塞两个滑块却只有「上下边距」一个 label，
             用户分不清哪个管上、哪个管下（marginPair 的第一个滑块作用于 top）。 -->
        <div class="rw-slider-wrap" class:rw-slider-paired={isMarginPair}>
          {#if isMarginPair}<span class="rw-slider-tag">上</span>{/if}
          <!-- ⚠️ 2026-12-06：这里的 value 必须是 displayValue，**不能**写 `dragVal ?? displayValue`。
               Svelte 4 的 set_input_value 是无条件赋值，拖动中每次 input 都会把同一个值
               再写回 input.value —— Chromium 会因此判定「外部改了值」并**中断正在进行的原生拖动**
               （实测：从最左拖到最右，值反而停在 min）。
               拖动中 displayValue 没变 ⇒ Svelte 不会碰 value，浏览器自己维护；
               轨道填充与数值另走 --rw-pct / displaySafe，照样跟手。 -->
          <input
            type="range"
            min={row.min}
            max={row.max}
            step={row.step ?? 1}
            value={displayValue}
            disabled={ro}
            style={`--rw-pct:${sliderPct}%`}
            use:rangeTouch={{
              local: (v) => {
                dragVal = v;
              },
              commit: (v) => emit(clampNum(v)),
              reset: () => {
                dragVal = null;
              },
            }}
          />
          <!-- ⚠️ 2026-10-08：显示走 displaySafe（已按 step 吸附）。
               行间距/段间距这些 step<1 的行，存量脏数据会在这里暴露出长小数。 -->
          <span class="rw-value">{displaySafe}{row.unit ?? ""}</span>
        </div>

      {:else if row.ctrl === "stepper"}
        <div class="rw-stepper">
          <button type="button" aria-label="−" disabled={ro} on:click={() => stepBy(-1)}>−</button>
          {#if editing}
            <input
              class="rw-stepper-input"
              type="number"
              min={row.min}
              max={row.max}
              step={row.step ?? 1}
              bind:value={editDraft}
              bind:this={editInputEl}
              aria-label={row.label}
              on:blur={commitTyped}
              on:keydown={onEditKeydown}
            />
          {:else}
            <span
              class="rw-stepper-value"
              class:rw-editable={!ro}
              role="button"
              tabindex={ro ? -1 : 0}
              title={ro ? undefined : t("双击输入数值")}
              on:dblclick={startEdit}
              on:keydown={(e) => { if (!ro && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); startEdit(); } }}
            >{displaySafe}{row.unit ?? ""}</span>
          {/if}
          <button type="button" aria-label="＋" disabled={ro} on:click={() => stepBy(1)}>＋</button>
        </div>
        {#if isMarginPair}
          <!-- 上下边距合一行：第二个滑块紧跟其后，共用同一控制区 -->
          <div class="rw-slider-wrap rw-slider-sub">
            <span class="rw-slider-tag">下</span>
            <!-- 同理：value 只用 store 值。拖动中回写 value 会中断 Chromium 原生拖动。 -->
            <input
              type="range"
              min={row.min}
              max={row.max}
              step={row.step ?? 1}
              value={marginBottom}
              disabled={ro}
              style={`--rw-pct:${subSliderPct}%`}
              use:rangeTouch={{
                local: (v) => {
                  dragValSub = v;
                },
                commit: (v) => onChange("layout.marginBottomPx", clampNum(v)),
                reset: () => {
                  dragValSub = null;
                },
              }}
            />
            <span class="rw-value">{marginBottomShown}{row.unit ?? ""}</span>
          </div>
        {/if}

      {:else if row.ctrl === "select"}
        <select
          class="rw-select"
          value={String(safeValue ?? "")}
          on:change={(e) => emit(e.currentTarget.value)}
        >
          {#each optionsWithCurrent as o}
            <option value={String(o.value)}>{o.label}</option>
          {/each}
        </select>

      {:else if row.ctrl === "segmented"}
        <div class="rw-segmented">
          {#each options as o}
            <button
              type="button"
              class:on={String(segValue) === String(o.value)}
              disabled={ro}
              on:click={() => emitSegment(o.value)}
            >{o.label}</button>
          {/each}
        </div>

      {:else if row.ctrl === "presetCards"}
        <!-- 整宽三格预设卡。与 segmented 的区别：
             · 选项少但每个都要带「指标副标」，塞进 176px 控件列必截断；
             · 选中态来自 valueFrom 反查（settings 里没有这个字段），
               所以点击后高亮会立刻跟随真实排版变化，而不是只在本地闪一下。 -->
        <div class="rw-preset-cards" role="group" aria-label={row.label}>
          {#each options as o}
            {@const on = String(segValue) === String(o.value)}
            <button
              type="button"
              class="rw-preset-card"
              class:on
              disabled={ro}
              aria-pressed={on}
              on:click={() => emit(o.value)}
            >
              <span class="rw-preset-name">{o.label}</span>
              {#if o.meta}<span class="rw-preset-meta">{o.meta}</span>{/if}
            </button>
          {/each}
        </div>
        <div class="rw-preset-current" aria-live="polite">
          {t("当前：{name}", { name: presetCurrent })}
        </div>

      {:else if row.ctrl === "chips"}
        <!-- 胶囊标签：与 segmented 同为单选，但容器可换行、按钮按内容宽度，
             适合「睡眠定时 关/15/30/45/60」这类值多、文字短的档位。 -->
        <div class="rw-chips">
          {#each options as o}
            <button
              type="button"
              class:on={String(safeValue) === String(o.value)}
              disabled={ro}
              on:click={() => emit(o.value)}
            >{o.label}</button>
          {/each}
        </div>

      {:else if row.ctrl === "color"}
        <div class="rw-color">
          <input
            type="color"
            value={safeValue || "#ffffff"}
            on:input={(e) => emit(e.currentTarget.value)}
          />
          <span class="rw-color-hex">{safeValue || ""}</span>
        </div>

      {:else if row.ctrl === "colorRow"}
        <!-- 取色器 + 快速色块（对齐 Readest 的 TTS 高亮颜色） -->
        <div class="rw-color-row">
          <div class="rw-color">
            <input
              type="color"
              value={safeValue || "#ffe082"}
              on:input={(e) => emit(e.currentTarget.value)}
            />
          </div>
          <div class="rw-quick-colors">
            {#each ["#ffe082", "#facc15", "#22c55e", "#06b6d4", "#ec4899", "#8b5cf6"] as c}
              <button
                type="button"
                class:on={safeValue === c}
                style={`background:${c}`}
                aria-label={c}
                on:click={() => emit(c)}
              ></button>
            {/each}
          </div>
        </div>

      {:else if row.ctrl === "entry"}
        <div class="rw-entry">
          <input
            type="text"
            value={safeValue ?? ""}
            placeholder={row.label}
            on:change={(e) => emit(e.currentTarget.value)}
          />
        </div>

      {:else if row.ctrl === "action"}
        <!--
          入口按钮（2026-10-07）：不落值，只派发动作。
          词典管理用它替代了原先的 entry —— 词典的「值」由 DictManager 持有，
          给个文本框既无处可写、又让人误以为要填什么。

          2026-10-09：新增 `row.displayValue` ——
          只在按钮左侧显示一段**只读**文字（当前绑的是哪篇文档/ 字体 / 词典）。
          改造前按钮只有「打开」两个字，用户点进去之前无从判断"是不是这里"；
          尤其 per-book 发送目标这种"每本书不同"的东西，不显示就完全不可见。
          ⚠️ 刻意不给文本框：值由各自的二级页持有，这里是**镜像**不是编辑器。
        -->
        <!--
          2026-11-13 改为「整行导航」形态（对齐 Readest NavigationRow）：
          行尾不再是一颗实心小按钮，而是「当前值/状态 + ›」。
          整行的点击由根节点的 onRowClick 接管，按钮只保留键盘可达性
          （aria-label 用 actionLabel，视觉上不再重复写「打开」）。
        -->
        <div class="rw-action-wrap">
          {#if row.displayValue}
            <span class="rw-action-current" class:empty={!row.displayValueSet}>
              {row.displayValue}
            </span>
          {/if}
          <button
            type="button"
            class="rw-entry-go rw-action"
            aria-label={row.actionLabel || row.label || t("打开")}
            on:click|stopPropagation={() => onAction(row.action || "dictManager")}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
                 stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 5l7 7-7 7" />
            </svg>
          </button>
        </div>
      {/if}
    </div>
  </div>
{/if}
