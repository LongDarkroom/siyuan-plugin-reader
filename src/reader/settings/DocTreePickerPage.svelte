<!--
  文档树选择器（2026-10-10 列表化收敛新建，取代 DocumentPickerPage 的平铺列表）
  ----------------------------------------------------------------
  ## 职责
  把「选一篇文档作为发送目标」做成**树形**而不是平铺列表：
  - 缩进 = 层级（每层 20px），文件夹 ▸/▾ 折叠；
  - 当前绑定显示绿「使用中」、默认目标显示蓝「默认目标」徽标；
  - 搜索按文档名过滤，命中项自动展开其祖先路径并高亮。

  ## 笔记本归属（2026-10-10 修正）
  思源 `blocks.hpath` **不含笔记本名**（笔记本在独立的 `box` 列）——
  旧版把 hpath 第一段当笔记本名导致「选了笔记本照样全量展示」。
  现在 `listDocuments` 返回 `notebookId`（= box），树按真实笔记本分组：
  - 「全部笔记本」：顶层 = 各笔记本分组节点（isNotebook，可折叠），
    其子树 hpath 以 `@<notebookId>` 作前缀键（内部键，不展示），保证跨笔记本不撞 key；
  - 选中具体笔记本：只渲染该笔记本的子树（顶层即它的第一层内容，无额外包装层）。

  ## 双上下文
  - `standalone=false`（默认）：纯内容，作为 SettingsDialog 的 `docTree` 子页渲染，
    由 SettingsDialog 提供返回条；选中经 `dispatch("pick", {...})` / `dispatch("clear")` 冒泡。
  - `standalone=true`：自带浮层壳（挂在 document.body 用），供 dock 右键「笔记发送目标」直接弹。

  ## 多选模式（`multi`，2026-12-01 资料文档批量挂载）
  - 点文档名 = 切换勾选；点**文件夹名** = 整簇勾选/取消（含所有子文档，笔记本节点=整本）；
    箭头仍负责折叠，两者不冲突。
  - 搜索态工具栏出现「全选这批结果」，按 `matchSet` 命中的文档整批切换。
  - `existingIds` 标「已添加」且不可重复勾：移除只在调用方的列表页做，一个入口一种语义。
  - `maxPick` 卡本次名额，超了整批拒绝并在底栏说明（不静默截断）。
  - 确认时回传**数组**（勾选顺序 = 挂载顺序）。单选调用方不传这些 prop，行为完全不变。

  ## 数据源
  `listDocuments(limit=5000)` 全量拉取 → 前端切段建树（零新内核 API）。
  文档数超 5000 时搜索仍可用（searchDocuments 独立接口）。
-->
<script lang="ts">
  import { createEventDispatcher, onMount } from "svelte";
  import { t } from "../../i18n/index.ts";
  import { loadDocPickerApi, getDocPickerFailReason } from "./doc-picker-api.ts";
  import type { DocPickerApi, DocPickerDoc } from "./doc-picker-api.ts";
  import { logSwallow } from "../../core/safe.ts";
  import DocTreeBody from "./DocTreeBody.svelte";

  /**
   * 事件派发器（2026-10-10 修复：此前本行被误删，导致页内 5 处 `dispatch(...)`
   * 全部抛 ReferenceError —— 表现为「点文档/文件夹完全没反应」）。
   * ⚠️ 改动本文件时注意：任何 `dispatch(...)` 调用都依赖它，删掉即整页交互失效。
   */
  const dispatch = createEventDispatcher();

  /** 思源 API（可缺省；缺省时降级为粘贴 ID） */
  export let api: DocPickerApi | null = null;
  /** 选择模式：default=设全局默认目标；book=绑定某本书 */
  export let mode: "default" | "book" = "default";
  /** book 模式下当前书的 id（清除用） */
  export let bookId = "";
  /** 当前已选文档 id（高亮「使用中 / 默认目标」） */
  export let activeId = "";
  /**
   * 是否自带浮层壳（dock 用）
   */
  export let standalone = false;
  /** standalone 时浮层标题 */
  export let title = "";
  /**
   * 多选模式（2026-12-01 资料文档批量挂载）。
   * 开：点文档名 = 切换勾选，点文件夹名 = 整簇勾选/取消（含所有子文档），箭头仍负责折叠；
   *   确定时 `onPick` / `dispatch("pick")` 回传**数组**，顺序就是用户勾选的顺序（= 挂载优先级）。
   * ⚠️ 默认 false：设置页的笔记目标、侧栏右键都还是单选，别把它们的交互一起改掉。
   */
  export let multi = false;
  /** multi 模式：已经挂上的文档 id —— 树上标「已添加」，不参与重复勾选 */
  export let existingIds: string[] = [];
  /** multi 模式：本次最多能勾几篇（0 = 不限）。超限时整批拒绝并在底栏说明，不静默截断 */
  export let maxPick = 0;
  /** multi 模式浮层主按钮文案（单选叫「确定选择」） */
  export let confirmLabel = "";

  // ---- standalone 回调 ----
  export let onPick:
    | ((p: { docId: string; docTitle?: string; notebookName?: string } | Array<{ docId: string; docTitle?: string; notebookName?: string }> | null) => void)
    | null = null;
  export let onClose: (() => void) | null = null;

  /**
   * 供宿主（SettingsDialog「确定选择」按钮 / 外部）调用的确认与取消（2026-10-10）。
   *
   * 交互改为「点文档打勾 → 点确定选择才写回」：点文档只改内部勾选态，
   * 不立刻写回/跳页，让用户看得见选了哪些、且能反悔。
   * multi 模式回传数组（勾选顺序 = 挂载顺序），单选仍回传单个对象。
   */
  export function confirmPick(): void {
    const payload = multi ? [...pickedMap.values()] : picked;
    if (!payload || (Array.isArray(payload) && !payload.length)) return;
    if (standalone && onPick) onPick(payload as any);
    else dispatch("pick", payload as any);
  }

  /** 取消：放弃本次勾选并返回（不写回）。清除绑定走独立的 clearBinding，不经这里。 */
  export function cancelPick(): void {
    if (standalone && onClose) onClose();
    else dispatch("close");
  }

  interface TreeNode {
    id: string;
    name: string;
    hpath: string;
    notebookName: string;
    isFolder: boolean;
    /** 顶层笔记本分组节点（仅「全部笔记本」视图出现） */
    isNotebook?: boolean;
    docId?: string;
    children: TreeNode[];
  }

  let docs: DocPickerDoc[] = [];
  let notebooks: { id: string; name: string }[] = [];
  /** 当前选中的笔记本（存 **id**，name 仅展示用——重名笔记本也能区分） */
  let selectedNotebook = "";
  let loading = true;
  let loadError = "";
  let keyword = "";
  let expanded: Set<string> = new Set();
  let manualId = "";
  let showManual = false;
  /**
   * 待确认选中的文档（打勾态，2026-10-10）。
   * 点文档只写这里，底部「确定选择」才 dispatch pick 真正写回。
   * 初始 = activeId 对应的那篇（重开时能看出当前绑定），但用户一旦重新点就以点选的为准。
   */
  let picked: { docId: string; docTitle?: string; notebookName?: string } | null = null;

  /**
   * multi 模式的勾选集。用 Map 而不是 Set：
   * ① 保序 —— 插入顺序就是用户勾选顺序，也就是挂载优先级（和资料列表同一条规则）；
   * ② 直接带上标题/笔记本名，确认时不用再回查树。
   * ⚠️ 每次改动都要整体换引用（`pickedMap = new Map(...)`），Svelte 4 追踪不了 Map 的原地 mutate。
   */
  let pickedMap = new Map<string, { docId: string; docTitle?: string; notebookName?: string }>();
  /** 勾选被上限挡下时的说明（显示在底栏，不弹提示） */
  let limitNote = "";

  // ---- 折叠状态记忆（2026-10-10 用户要求：收起后重新打开要恢复，不能全展开） ----
  // 存「当前展开的全集」（绝对状态）而非「折叠增量」：
  // 新增文档/文件夹出现在记忆里没有的键上时默认收起，与首次行为一致。
  const FOLD_KEY = "hiword-reader-doctree-expanded";
  let storedExpanded: Set<string> = loadFolded();

  function loadFolded(): Set<string> {
    try {
      const arr = JSON.parse(localStorage.getItem(FOLD_KEY) || "null");
      return Array.isArray(arr) ? new Set(arr as string[]) : new Set();
    } catch {
      return new Set();
    }
  }

  function persistFolded() {
    try {
      localStorage.setItem(FOLD_KEY, JSON.stringify([...expanded]));
    } catch {
      /* 隐私模式等写不进就降级为不记忆，不影响交互 */
    }
  }

  $: headerTitle = title || (mode === "book" ? t("选择本书的发送目标") : t("选择默认目标"));
  $: highlightId = activeId;
  /** 打勾态：本次待确认选中的文档 id（null = 尚未点选/已点「清除绑定」） */
  $: pickedId = picked?.docId ?? "";
  /** multi 模式：勾选 id 集合 + 篇数（派生值，别直接读 pickedMap.keys()，Svelte 看不见迭代） */
  $: pickedIdSet = new Set(pickedMap.keys());
  $: pickedCount = pickedMap.size;
  $: existingSet = new Set(existingIds || []);
  /**
   * 勾选变化 → 通知宿主（2026-10-10）。
   * 宿主的「确定选择」按钮要按此禁用/启用（没勾选时不该能提交）。
   * 用 dispatch 而非 bind prop，因为父→子才是主流数据流，反向只需一个布尔信号。
   *
   * ⚠️ 用 `pickedId`（上面的派生）而不是直接读 `picked`：Svelte 4 的 reactive
   *   按拓扑序调度，写给pickedId 的块在本块之前跑，读它能保证值已是最新；
   *   若直接读 `picked` 则两条 reactive 都依赖 picked，顺序不保证。
   */
  $: if (multi ? pickedCount : pickedId) dispatch("selchange", multi ? pickedCount : pickedId);
  /** 展示树：随文档/笔记本/选中项自动重算 */
  $: roots = computeRoots(docs, notebooks, selectedNotebook);
  /** multi 模式：文件夹行的整簇勾选态（all = 子树全选，some = 部分选中），换勾选才重算 */
  $: folderStates = multi ? computeFolderStates(roots, pickedIdSet) : EMPTY_STATES;
  /**
   * 展开状态（2026-10-10 改为带记忆）。
   *
   * 🔴 这里曾写成 `$: expanded = computeExpanded(roots)` —— **reactive 无条件覆盖
   *   用户交互**，实测点文件夹「我的职业是小说家」后 `expanded` 被立刻重算回旧值，
   *   表现为「点不动」（已用最小复现验证：toggle 后集合回到原样）。
   *
   * 正解：**只在树本身换了引用时**（load 完/ 换笔记本 / 换搜索视图）才重算折叠态，
   * 用户的每次 toggle 都不该被派生逻辑覆盖。用 `lastRootsRef` 记住上一次处理的树。
   */
  $: syncExpandedWithRoots(roots);

  let lastRootsRef: TreeNode[] | null = null;

  function syncExpandedWithRoots(rs: TreeNode[]): void {
    if (rs === lastRootsRef) return; // 同一棵树：不动用户的折叠态
    lastRootsRef = rs;
    // 内部直接读模块级 storedExpanded（此刻不在 reactive 依赖链上，
    // 用闭包读取是安全的 —— 它只在本函数被调用时求值）。
    expanded = computeExpanded(rs, storedExpanded);
  }

  /**
   * 展开态计算：
   * - 有记忆且与当前树有交集 → 按记忆展开/收起（跨开合保持用户的折叠）；
   * - 无记忆，或键全失配（视图切换后另一套键空间）→ 回退默认（顶层 + 第二层）。
   *
   * 参数显式传入 `stored`，而不是闭包读模块级 `storedExpanded`：
   * reactive 的依赖分析只能看见函数**实参**，闭包捕获的变量它看不见。
   */
  function computeExpanded(rs: TreeNode[], stored: Set<string>): Set<string> {
    if (!stored.size) return defaultExpanded(rs);
    const keys = collectFolderKeys(rs);
    const kept = [...stored].filter((k) => keys.has(k));
    if (!kept.length) return defaultExpanded(rs);
    return new Set(kept);
  }

  function collectFolderKeys(rs: TreeNode[]): Set<string> {
    const keys = new Set<string>();
    const walk = (ns: TreeNode[]) => {
      for (const n of ns) {
        if (n.isFolder) keys.add(n.hpath);
        if (n.children.length) walk(n.children);
      }
    };
    walk(rs);
    return keys;
  }

  /** 单选模式不计算勾选态：给同一个空 Map，避免每次派生都新建对象 */
  const EMPTY_STATES = new Map<string, "all" | "some">();

  /**
   * 自底向上数每棵子树的文档数与已勾数，得出文件夹的三态勾。
   * 一次 O(节点数)，只在勾选变化或换树时重算 —— 全库几千篇也不逐行递归。
   */
  function computeFolderStates(rs: TreeNode[], on: Set<string>): Map<string, "all" | "some"> {
    const out = new Map<string, "all" | "some">();
    const walk = (n: TreeNode): { total: number; hit: number } => {
      if (!n.isFolder) return { total: 1, hit: on.has(n.docId || "") ? 1 : 0 };
      let total = 0;
      let hit = 0;
      for (const c of n.children) {
        const r = walk(c);
        total += r.total;
        hit += r.hit;
      }
      if (total > 0 && hit === total) out.set(n.hpath, "all");
      else if (hit > 0) out.set(n.hpath, "some");
      return { total, hit };
    };
    for (const r of rs) walk(r);
    return out;
  }

  onMount(load);

  async function load() {
    loading = true;
    loadError = "";
    try {
      const a = api || (await loadDocPickerApi());
      if (!a) {
        const why = getDocPickerFailReason();
        loadError = why
          ? t("思源接口加载失败（{why}），可改用下方「粘贴文档 ID」", { why })
          : t("思源接口未就绪，可改用下方「粘贴文档 ID」");
        docs = [];
        loading = false;
        return;
      }
      const [dl, nbs] = await Promise.all([
        a.listDocuments ? a.listDocuments(5000) : Promise.resolve([] as DocPickerDoc[]),
        a.listNotebooks ? a.listNotebooks() : Promise.resolve([] as { id: string; name: string }[]),
      ]);
      docs = (dl || []).filter((d) => (d.hpath || "").trim());
      notebooks = (nbs || []).filter((n) => n && n.id && n.name);
    } catch (__e) {
      logSwallow(__e, "DocTreePickerPage · load", "warn");
      loadError = __e instanceof Error ? __e.message : t("读取文档列表失败");
    } finally {
      loading = false;
    }
  }

  /**
   * 按 hpath 切段建一棵子树。
   * @param prefix hpath 内部键前缀（分组视图用 `@<notebookId>` 保证跨笔记本唯一；单笔记本视图为空串）
   * @param nbName 该子树归属的笔记本名（写进 pick payload）
   */
  function buildTree(list: DocPickerDoc[], prefix: string, nbName: string): TreeNode[] {
    const root: TreeNode[] = [];
    const map = new Map<string, TreeNode>();
    for (const d of list) {
      const segs = (d.hpath || "").split("/").filter(Boolean);
      if (!segs.length) continue;
      let parentChildren = root;
      let acc = prefix;
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        acc = acc ? acc + "/" + seg : seg;
        const isLast = i === segs.length - 1;
        let node = map.get(acc);
        if (!node) {
          node = {
            id: isLast ? d.id : "__f__" + acc,
            name: seg,
            hpath: "/" + acc,
            notebookName: nbName,
            isFolder: !isLast,
            docId: isLast ? d.id : undefined,
            children: [],
          };
          map.set(acc, node);
          parentChildren.push(node);
        }
        parentChildren = node.children;
      }
    }
    return root;
  }

  /**
   * 计算展示树。
   * - 选中具体笔记本：只渲染该笔记本的子树（顶层 = 它的第一层内容）；
   * - 「全部笔记本」：顶层 = 笔记本分组节点（保持 listNotebooks 的顺序），
   *   box 缺失/笔记本已不在列表的散文档兜底平铺在根部。
   */
  function computeRoots(allDocs: DocPickerDoc[], nbs: { id: string; name: string }[], selId: string): TreeNode[] {
    if (selId) {
      const list = allDocs.filter((d) => (d.notebookId || "") === selId);
      const nbName = nbs.find((n) => n.id === selId)?.name || selId;
      return buildTree(list, "", nbName);
    }
    const byNb = new Map<string, DocPickerDoc[]>();
    for (const d of allDocs) {
      const k = d.notebookId || "";
      const arr = byNb.get(k);
      if (arr) arr.push(d);
      else byNb.set(k, [d]);
    }
    const roots: TreeNode[] = [];
    for (const n of nbs) {
      const list = byNb.get(n.id);
      if (!list || !list.length) continue;
      byNb.delete(n.id);
      roots.push({
        id: "__nb__" + n.id,
        name: n.name,
        hpath: "/@" + n.id,
        notebookName: n.name,
        isFolder: true,
        isNotebook: true,
        children: buildTree(list, "@" + n.id, n.name),
      });
    }
    const rest: DocPickerDoc[] = [];
    for (const list of byNb.values()) rest.push(...list);
    if (rest.length) roots.push(...buildTree(rest, "", ""));
    return roots;
  }

  /** 默认展开：顶层 + 第二层文件夹（与旧版行为一致，视图切换时重置） */
  function defaultExpanded(rs: TreeNode[]): Set<string> {
    const e = new Set<string>();
    for (const n of rs) {
      e.add(n.hpath);
      for (const c of n.children) if (c.isFolder) e.add(c.hpath);
    }
    return e;
  }

  function matchSet(): Set<string> | null {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return null;
    const hit = new Set<string>();
    const collect = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.name.toLowerCase().includes(kw)) hit.add(n.hpath);
        if (n.children.length) collect(n.children);
      }
    };
    collect(roots);
    for (const h of Array.from(hit)) {
      const parts = h.split("/").filter(Boolean);
      let acc = "";
      for (const p of parts) {
        acc = acc ? acc + "/" + p : p;
        hit.add(acc);
      }
    }
    return hit;
  }

  /**
   * 点文档名：单选只切「待确认选中」（打勾），由宿主底部「确定选择」写回；
   * 多选切换这一篇的勾选。都不写回、不跳页。
   */
  function pick(node: TreeNode) {
    if (node.isFolder) return;
    if (multi) {
      toggleDocs([node]);
      return;
    }
    picked = { docId: node.docId as string, docTitle: node.name, notebookName: node.notebookName };
  }

  /** 收集节点下的全部文档（文件夹 = 整簇，含所有层级子文档；笔记本分组节点 = 整本） */
  function leafDocs(n: TreeNode): TreeNode[] {
    if (!n.isFolder) return [n];
    const out: TreeNode[] = [];
    const walk = (x: TreeNode) => {
      for (const c of x.children) {
        if (c.isFolder) walk(c);
        else if (c.docId) out.push(c);
      }
    };
    walk(n);
    return out;
  }

  /** 勾选数还能不能再加 n 篇；不行就把原因写进底栏（点树的整簇与粘贴 ID 共用这一条判断） */
  function roomFor(n: number): boolean {
    if (maxPick > 0 && pickedMap.size + n > maxPick) {
      limitNote = t("本次最多还能挂 {n} 篇，请先减少勾选", { n: Math.max(0, maxPick - pickedMap.size) });
      return false;
    }
    return true;
  }

  /**
   * 批量切换勾选（点文档=1 篇，点文件夹=整簇，「全选这批结果」=命中集）。
   *
   * 三条规则：
   * ① 已挂载的（existingSet）不参与 —— 挂载与移除只在「笔记」页签做，避免两处语义打架；
   * ② 目标集**全都已勾**则整批取消，否则整批勾上（和文件夹三态一致，点一下看得见结果）；
   * ③ 超出 maxPick 时整批拒绝并说明还能挂几篇 —— 静默截断会让人以为已经加进去了。
   */
  function toggleDocs(targets: TreeNode[]): void {
    const leaves: TreeNode[] = [];
    const seen = new Set<string>();
    for (const node of targets) {
      for (const d of leafDocs(node)) {
        const id = d.docId || "";
        if (!id || seen.has(id) || existingSet.has(id)) continue;
        seen.add(id);
        leaves.push(d);
      }
    }
    if (!leaves.length) {
      // 点到的全是「已添加」的：列表毫无变化，不说明一句像按钮坏了
      limitNote = t("这些文档已经挂载了");
      return;
    }
    const next = new Map(pickedMap);
    const allOn = leaves.every((d) => next.has(d.docId!));
    if (allOn) {
      for (const d of leaves) next.delete(d.docId!);
    } else {
      const add = leaves.filter((d) => !next.has(d.docId!));
      if (!roomFor(add.length)) return;
      for (const d of add) next.set(d.docId!, { docId: d.docId!, docTitle: d.name, notebookName: d.notebookName });
    }
    limitNote = "";
    pickedMap = next;
  }

  /** 搜索态「全选这批结果」：命中集里的文档整批切换（含子树命中，matchSet 已带祖先路径） */
  function pickMatches(): void {
    const ms = matchSet();
    if (!ms) return;
    const hits: TreeNode[] = [];
    const collect = (ns: TreeNode[]) => {
      for (const n of ns) {
        if (!ms.has(n.hpath)) continue;
        if (n.isFolder) collect(n.children);
        else hits.push(n);
      }
    };
    collect(roots);
    toggleDocs(hits);
  }

  /**
   * 「清除绑定」：带明确标签的独立按钮，点了立即解绑（不需要二次确认）。
   * 不走 confirmPick —— 否则「待清除」与「没选中」在 picked=null 上无法区分。
   */
  function clearBinding() {
    if (standalone && onPick) onPick(null);
    else dispatch("clear");
  }

  function toggle(node: TreeNode) {
    if (!node.isFolder) return;
    const s = new Set(expanded);
    if (s.has(node.hpath)) s.delete(node.hpath);
    else s.add(node.hpath);
    expanded = s;
    // 记忆：同步到持久层，下次打开原样恢复
    storedExpanded = s;
    persistFolded();
  }

  /**
   * 粘贴 ID：与点文档名一致 —— 单选填入待确认选中，多选切换这一篇的勾选。
   * 保持两条选择路径行为一致。
   */
  function useManual() {
    const id = manualId.trim();
    if (!id) return;
    if (multi) {
      if (existingSet.has(id)) {
        limitNote = t("这篇已经挂载");
        return;
      }
      const next = new Map(pickedMap);
      if (next.has(id)) next.delete(id);
      else {
        if (!roomFor(1)) return;
        next.set(id, { docId: id });
      }
      limitNote = "";
      pickedMap = next;
      manualId = "";
      return;
    }
    picked = { docId: id, docTitle: "", notebookName: "" };
  }

  function close() {
    if (standalone && onClose) onClose();
    else dispatch("close");
  }
</script>

{#if standalone}
  <div class="rwt-picker-mask" on:click={close}>
    <div class="rwt-picker-card" on:click|stopPropagation role="dialog" aria-label={headerTitle}>
      <header class="rwt-picker-head">
        <span>{headerTitle}</span>
        <button type="button" class="rwt-picker-x" aria-label={t("关闭")} on:click={close}>×</button>
      </header>
      <DocTreeBody
        tree={roots} {loading} {loadError} {keyword} {expanded} {highlightId} {pickedId}
        {mode} {selectedNotebook} {notebooks} {manualId} {showManual}
        {multi} pickedIds={pickedIdSet} {existingSet} {folderStates} {pickedCount} {limitNote}
        onReload={load} onPick={pick} onToggle={toggle}
        onPickFolder={(n) => toggleDocs([n])} onPickMatches={pickMatches}
        onClear={clearBinding} onUseManual={useManual}
        onKeyword={(v) => (keyword = v)} onNotebook={(v) => (selectedNotebook = v)}
        onManual={(v) => (manualId = v)} onToggleManual={(v) => (showManual = v)}
        {matchSet} filteredRoots={() => roots}
      />
      <footer class="rwt-picker-foot">
        <button type="button" class="rwt-picker-btn" on:click={cancelPick}>{t("取消")}</button>
        <button
          type="button"
          class="rwt-picker-btn rwt-picker-btn-primary"
          disabled={multi ? !pickedCount : !picked}
          on:click={confirmPick}
        >{multi ? confirmLabel || t("确定添加") : t("确定选择")}</button>
      </footer>
    </div>
  </div>
{:else}
  <DocTreeBody
    tree={roots} {loading} {loadError} {keyword} {expanded} {highlightId} {pickedId}
    {mode} {selectedNotebook} {notebooks} {manualId} {showManual}
    {multi} pickedIds={pickedIdSet} {existingSet} {folderStates} {pickedCount} {limitNote}
    onReload={load} onPick={pick} onToggle={toggle}
    onPickFolder={(n) => toggleDocs([n])} onPickMatches={pickMatches}
    onClear={clearBinding} onUseManual={useManual}
    onKeyword={(v) => (keyword = v)} onNotebook={(v) => (selectedNotebook = v)}
    onManual={(v) => (manualId = v)} onToggleManual={(v) => (showManual = v)}
    {matchSet} filteredRoots={() => roots}
  />
{/if}

<style>
  .rwt-picker-mask {
    position: fixed; inset: 0; z-index: 9999;
    background: rgba(0, 0, 0, 0.36);
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  .rwt-picker-card {
    width: 420px; max-width: 92vw; max-height: 78vh;
    background: var(--b3-theme-background, #fff); border-radius: 12px; overflow: hidden;
    display: flex; flex-direction: column;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.28);
    border: 0.5px solid var(--b3-border-color, rgba(127, 127, 127, 0.18));
  }
  .rwt-picker-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 14px; border-bottom: 0.5px solid var(--b3-border-color, rgba(127, 127, 127, 0.18));
    font-size: 14px; font-weight: 500;
  }
  .rwt-picker-x {
    border: none; background: transparent; cursor: pointer; font-size: 20px; line-height: 1;
    color: var(--b3-theme-on-surface-light, #888); padding: 0 4px;
  }
  .rwt-picker-x:hover { color: var(--b3-theme-on-background, #222); }
  /* standalone 浮层底部：取消 / 确定选择（与设置页同语义，点文档只打勾、此处才写回） */
  .rwt-picker-foot {
    display: flex; justify-content: flex-end; gap: 8px;
    padding: 10px 14px; border-top: 0.5px solid var(--b3-border-color, rgba(127, 127, 127, 0.18));
    flex: none;
  }
  .rwt-picker-btn {
    height: 30px; padding: 0 14px; border-radius: 7px; font-size: 13px; cursor: pointer;
    border: 0.5px solid var(--b3-border-color, rgba(127, 127, 127, 0.25));
    background: transparent; color: var(--b3-theme-on-background, #222); font-family: inherit;
  }
  .rwt-picker-btn-primary {
    background: var(--b3-theme-primary, #3370ff); color: #fff; border-color: transparent;
  }
  .rwt-picker-btn:disabled { opacity: 0.45; cursor: not-allowed; }
</style>
