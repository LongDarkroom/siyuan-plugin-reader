/**
 * 阅读设置的「设备覆盖层」
 * ================================================================
 * ## 问题
 * 全部设置存在 `hiword-reader-settings.json`（`storage/petal/` 下），**参与思源同步**，
 * 桌面与手机共用一份。但其中一整组字段是**几何量**：
 *
 *   桌面 1440px 宽：页宽 80% / 左右边距 16 / 三栏 / 左侧竖条 / 滚轮翻页
 *   手机 390px 宽：同样的数值落到 390px 上，三栏每栏约 118px，版式直接崩
 *
 * 更要紧的是**双向污染**：手机上把字号调到 20，桌面跟着变；桌面上调回来，
 * 手机又跟着变。两边互相拆台，用户无法解释。
 *
 * ## 做法
 * 与朗读那套（`reader-tts.ts` 末尾的 `TTS_DEVICE_KEY`）同构，但**独立一个键**：
 *
 *   共享基线（同步）  主题、双语、批注、模板、光标、查词源……
 *   设备覆盖（本机）  字号 / 行距 / 版式几何 / 字体名 / 翻页方式（见 DEVICE_FIELDS）
 *
 * 读写都收在 `ReaderSettingsStore` 里（唯一入口）：
 *   load  → 先读共享文件，整份克隆进 `sharedSlices`；若本机还没记录就用它**播种**
 *           （老用户升级不丢设置），再叠覆盖层当运行时值
 *   update→ patch 里的设备字段只写**本机**（cookie 持久层 + localStorage 镜像）；
 *           共享字段写进 `sharedSlices`
 *   保存  → 用 `sharedSlices` 还原设备字段，所以**本机改动永远不会顺着同步跑出去**
 *
 * ## 为什么用 localStorage 而不是「按窗口宽度判断」
 * 宽度不是设备。桌面拖窄窗口、平板横竖屏、折叠屏展开，都会让同一个浏览器跨越
 * 600px 这条线 —— 按宽度切会让整套版式在拖动窗口时突然换掉。
 * localStorage 按浏览器 profile 隔离，天然就是「这台设备」的边界。
 *
 * ## 🔴 2026-12-12 事故：桌面端 localStorage 是**一次性的**
 *
 * 用户反馈「每次退出思源重进，页面宽度又回到 80%」。查 `Local Storage/leveldb`：
 *   设备键同时散落在十几个 origin 下 —— `https://127.0.0.1:53148`、
 *   `…:53304`、`…:56927`、`…:63156` …… 全是**随机端口**。
 * 思源桌面端每次启动用一个随机本地端口伺服前端资源，而 localStorage 是
 * **按 origin（含端口）隔离**的 ⇒ 每次启动都是一个全新的空桶 ⇒
 * `isDeviceScoped()` 恒为 false ⇒ 每次都用共享文件重新**播种** ⇒
 * 共享文件里的 widthPct（永远停在设备层之外，按设计是 80）把用户刚调的 90 盖掉。
 * 表现就是「只有设备层字段会丢，共享字段（边距/字体/主题）都好好的」。
 *
 * 修法：持久层换成 **cookie**。cookie 只按 **host** 隔离、**不认端口**，
 * 所以 `127.0.0.1:53148` 与 `127.0.0.1:6806` 共用同一份；它同样按浏览器 profile
 * 隔离（天然「这台设备」），而且**不参与思源同步**（不会把桌面几何带到手机）。
 * localStorage 降级为同一进程内的**镜像/兜底**（cookie 被隐私策略挡住时仍能工作，
 * 也保住 Node 测试里的纯内存 polyfill 路径）。
 * 实测：A 端口写入 → 换 B 端口（同一 user-data-dir）→ 读得到，跨进程亦然。
 */

/** 本机覆盖层的**镜像**键（localStorage，同一次进程内有效）。
 *  形状：`{ book: {...}, pdf: {...} }` */
export const SETTINGS_DEVICE_KEY = "reader-settings-device-v1";

/** 持久层 cookie 名（host 级，跨端口；分段名见 chunkName） */
const DEVICE_COOKIE = "re-reader-device-v1";
/** 分段数记录在这个 cookie 里，值为数字字符串 */
const DEVICE_COOKIE_N = "re-reader-device-v1-n";
/** 单段原始字符数：编码后会膨胀 ~1.6 倍，仍远低于单 cookie 4KB 上限 */
const COOKIE_CHUNK_CHARS = 1500;
/** 两年；设备层是「这台机器的观感」，不该过期 */
const COOKIE_MAX_AGE = 60 * 60 * 24 * 730;

/**
 * 设备专有字段（点号路径，与 schema 的 `path` 同语法）。
 *
 * 判定标准只有一条：**换了设备，这个值还成立吗？**
 *   · 字号 —— 手机屏小，桌面 17px 在手机上偏小，必须各自独立
 *   · 版式几何 —— 边距/页宽/分栏是相对屏幕算的，跨设备必然错
 *   · 字体名 —— 各设备装的字体不同，桌面选的字 mobile 可能压根没有
 *   · 翻页方式 —— 桌面习惯分页 + 滚轮，手机习惯滚动；滚轮在手机上不存在
 *
 * **不要**把「偏好」加进来：主题、配色、双语引擎、批注颜色、导出模板、
 * 查词默认源这些都该跨设备一致，放进这里等于让用户每台机器重配一遍。
 *
 * 侧边竖条（rail*）放在这里而不是交给 `isCompactToolbar` 闸门：手机上它被强制
 * 关闭、拨了没反应，但桌面用户可能真心喜欢它 —— 设备层能让桌面保住这个选择。
 */
export const DEVICE_FIELDS: readonly string[] = [
  // —— 字号与行距 ——
  "fontSize",
  "fontSizeSync",
  "minFontSize",
  "lineHeight",
  // —— 翻页方式 ——
  "flow",
  "wheelPageTurn",
  // —— 字体名（各设备装的字体不同）——
  "fontMode",
  "defaultFontFamily",
  "serifFont",
  "sansSerifFont",
  "monospaceFont",
  "defaultCJKFont",
  // —— 版式几何 ——
  "layout.marginTopPx",
  "layout.marginBottomPx",
  "layout.marginLeftPx",
  "layout.marginRightPx",
  "layout.widthPct",
  "layout.widthMode",
  "layout.fixedWidthPx",
  "layout.columnGapPx",
  "layout.columnCount",
  "layout.maxColumnCount",
  "layout.followSiyuanMargin",
  // —— 桌面 chrome（手机不渲染或另有形态）——
  "layout.showHeader",
  "layout.showFooter",
  "layout.showCurrentTime",
  "layout.use24Hour",
  "layout.railEnabled",
  "layout.railCollapsed",
  "layout.railDock",
  "layout.railOffset",
  "layout.progressHairline",
  "layout.restoreTabsOnLaunch",
];

/** 设备字段集合（O(1) 查表；DEVICE_FIELDS 有 33 项，每次 update 都会查） */
const DEVICE_SET = new Set(DEVICE_FIELDS);

/**
 * 某行是否属于设备层（供设置面板打「本机」标记）。
 *
 * 这个标记不是装饰：用户调完字号发现桌面没变，若没有任何提示，第一反应是
 * 「同步坏了」。一个小标签把「有意为之」和「出故障」区分开。
 */
export function isDeviceField(path: string): boolean {
  return DEVICE_SET.has(path);
}

/** 一个 scope 的覆盖层：路径 → 值 */
export type DeviceOverride = Record<string, unknown>;

function settingsStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    // Safari 隐私模式 / 沙箱 iframe 访问 localStorage 会抛，按「无存储」处理
    return null;
  }
}

/* ============================================================
 * 路径读写（与 settings-schema.ts 的 getByPath/setByPath 同语义）
 * ------------------------------------------------------------
 * 这里**刻意不复用** schema 的那两个函数：reader-settings.ts → device-scope.ts
 * 是单向依赖，若反过来 import schema 就形成
 * reader-settings → device-scope → settings-schema → reader-settings 的环。
 * ============================================================ */

function getPath(obj: any, path: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const parts = path.split(".");
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

function setPath(obj: any, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: any = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== "object") cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

/* ============================================================
 * 覆盖层读写
 * ------------------------------------------------------------
 * 双份：cookie 是**持久层**（跨端口/跨进程都读得到，见文件头的 2026-12-12 事故），
 * localStorage 是**镜像**（cookie 被挡时兜底；Node 测试里只有它）。
 * 写：镜像立即写（同进程可读）+ cookie 防抖 250ms（滑块连拖不刷爆磁盘）；
 * 读：pending → cookie → 镜像（镜像有而 cookie 没有时顺手补写，完成老数据迁移）。
 * ============================================================ */

function cookieGet(name: string): string | null {
  try {
    if (typeof document === "undefined" || !document.cookie) return null;
    for (const part of document.cookie.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1));
    }
  } catch {
    /* 隐私模式 / 跨域限制：当作没有 */
  }
  return null;
}

function cookieSet(name: string, val: string): void {
  try {
    if (typeof document === "undefined") return;
    document.cookie = `${name}=${encodeURIComponent(val)}; Max-Age=${COOKIE_MAX_AGE}; Path=/; SameSite=Lax`;
  } catch {
    /* 忽略：落到 localStorage 镜像 */
  }
}

function cookieDel(name: string): void {
  try {
    if (typeof document === "undefined") return;
    document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
  } catch {
    /* 忽略 */
  }
}

/** 分段名：单个 cookie 只有 4KB，覆盖层随字段增长要有余量 */
function cookieChunkName(i: number): string {
  return `${DEVICE_COOKIE}-${i}`;
}

/** 从 cookie 读整份覆盖层；没有记录返回 null */
function readCookieAll(): Record<string, DeviceOverride> | null {
  const nRaw = cookieGet(DEVICE_COOKIE_N);
  const n = Number(nRaw);
  if (!nRaw || !Number.isFinite(n) || n <= 0) return null;
  let s = "";
  for (let i = 0; i < n; i++) {
    const part = cookieGet(cookieChunkName(i));
    if (part == null) return null; // 残缺 ⇒ 当作没有，别用半份去播种
    s += part;
  }
  try {
    const obj = JSON.parse(s);
    return obj && typeof obj === "object" ? (obj as Record<string, DeviceOverride>) : null;
  } catch {
    return null;
  }
}

/** 把整份覆盖层写进 cookie（按 1500 字符分段） */
function writeCookieBody(raw: string): void {
  const chunks: string[] = [];
  for (let i = 0; i < raw.length; i += COOKIE_CHUNK_CHARS) {
    chunks.push(raw.slice(i, i + COOKIE_CHUNK_CHARS));
  }
  const prevN = Number(cookieGet(DEVICE_COOKIE_N)) || 0;
  chunks.forEach((c, i) => cookieSet(cookieChunkName(i), c));
  // 段数变少时清掉尾巴，否则旧片段会被拼进来
  for (let i = chunks.length; i < prevN; i++) cookieDel(cookieChunkName(i));
  cookieSet(DEVICE_COOKIE_N, String(chunks.length));
}

function readLocalAll(): Record<string, DeviceOverride> | null {
  const st = settingsStorage();
  if (!st) return null;
  try {
    const raw = st.getItem(SETTINGS_DEVICE_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" ? (obj as Record<string, DeviceOverride>) : null;
  } catch {
    return null;
  }
}

function writeLocalAll(all: Record<string, DeviceOverride>): void {
  const st = settingsStorage();
  if (!st) return;
  try {
    st.setItem(SETTINGS_DEVICE_KEY, JSON.stringify(all));
  } catch {
    /* 配额满 / 隐私模式：不影响 cookie 那条主路 */
  }
}

/* 一次性进程状态：待落盘的 cookie 正文 + 防抖句柄。
 * 为什么要防抖：设置面板的滑块每拖一格就 update 一次，每次都整份写 cookie
 * 等于每帧一次 leveldb 提交。250ms 合并，配合 pagehide 的同步兜底，
 * 用户感知不到差别，磁盘写入量降一个数量级。
 * 读的时候必须认 pending：否则「刚写完、还没落盘」的那一小段会读到旧值。 */
let pendingCookieBody: string | null = null;
let cookieFlushTimer: any = null;

function cookieEnabled(): boolean {
  return typeof document !== "undefined";
}

/**
 * 立即把待落盘的覆盖层写进 cookie。
 * 正常路径由 250ms 防抖 + pagehide 触发；导出是为了测试能确定性地落盘。
 */
export function flushDeviceLayer(): void {
  if (cookieFlushTimer) {
    clearTimeout(cookieFlushTimer);
    cookieFlushTimer = null;
  }
  if (pendingCookieBody == null) return;
  const body = pendingCookieBody;
  pendingCookieBody = null;
  writeCookieBody(body);
}

/** 关闭/隐藏页面时的同步兜底（cookie 写入是同步的，来得及） */
function armFlushHooks(): void {
  if (typeof window === "undefined" || (window as any).__reDeviceFlushArmed) return;
  (window as any).__reDeviceFlushArmed = true;
  try {
    window.addEventListener("pagehide", flushDeviceLayer);
    window.addEventListener("beforeunload", flushDeviceLayer);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushDeviceLayer();
    });
  } catch {
    /* 忽略 */
  }
}

function readAll(): Record<string, DeviceOverride> {
  // pending 优先：writeAll 之后立刻读的路径（saveDeviceOverride 里就有）必须看到新值
  if (pendingCookieBody != null) {
    try {
      const obj = JSON.parse(pendingCookieBody);
      if (obj && typeof obj === "object") return obj as Record<string, DeviceOverride>;
    } catch {
      /* 落到下面走真存储 */
    }
  }
  if (cookieEnabled()) {
    const fromCookie = readCookieAll();
    if (fromCookie) return fromCookie;
  }
  const local = readLocalAll();
  if (local) {
    // 老数据迁移：localStorage 里有、cookie 里没有 ⇒ 立刻补写持久层。
    // （2026-12-12 之前的版本只写 localStorage；稳定 origin 的环境里这份是真数据，
    //   不能因为换了存储介质就把用户设置重新播种成共享基线。）
    if (cookieEnabled()) writeCookieBody(JSON.stringify(local));
    return local;
  }
  return {};
}

function writeAll(all: Record<string, DeviceOverride>): void {
  const raw = JSON.stringify(all);
  // 镜像先写：同一次进程内立刻可读，且 cookie 被挡时仍有兜底
  writeLocalAll(all);
  if (!cookieEnabled()) return; // Node 测试环境：没有 cookie 可言
  pendingCookieBody = raw;
  if (cookieFlushTimer) return;
  cookieFlushTimer = setTimeout(() => {
    cookieFlushTimer = null;
    flushDeviceLayer();
  }, 250);
  armFlushHooks();
}

/** 读某分片的覆盖层；没有记录返回 null（= 尚未播种） */
export function loadDeviceOverride(scope: string): DeviceOverride | null {
  const v = readAll()[scope];
  return v && typeof v === "object" ? v : null;
}

/** 该分片是否已经有本机记录（用于「只播种一次」） */
export function isDeviceScoped(scope: string): boolean {
  return loadDeviceOverride(scope) !== null;
}

/** 把 patch 里的设备字段合并进本机覆盖层（只写 patch 里出现的键） */
export function saveDeviceOverride(scope: string, patch: Record<string, unknown>): void {
  const picked = pickDeviceFields(patch);
  const keys = Object.keys(picked);
  if (!keys.length) return;
  const all = readAll();
  all[scope] = { ...(all[scope] || {}), ...picked };
  writeAll(all);
}

/**
 * 播种：本机还没有记录时，用当前共享值整份克隆一份。
 *
 * 为什么整份克隆而不是只存改过的键：只存差异会让「部分覆盖」变成常态 ——
 * 用户改过字号、没改过栏数，读到的是「字号本机 + 栏数共享」，而共享那半边
 * 又会在别的设备改动时变。整份克隆之后，这台设备就是**自洽的一整套**。
 *
 * 老用户升级到这里不丢任何设置：屏幕上的观感与升级前完全一致。
 */
export function seedDeviceOverride(scope: string, shared: any): void {
  if (isDeviceScoped(scope)) return;
  const all = readAll();
  all[scope] = pickDeviceFields(shared);
  writeAll(all);
}

/** 清除某分片（或全部）的本机记录 */
export function clearDeviceOverride(scope?: string): void {
  if (!scope) {
    const st = settingsStorage();
    try {
      st?.removeItem(SETTINGS_DEVICE_KEY);
    } catch {
      /* 忽略 */
    }
    // 持久层一并清掉（否则「恢复出厂」会被 cookie 里的旧覆盖层再盖回去）
    pendingCookieBody = null;
    if (cookieFlushTimer) {
      clearTimeout(cookieFlushTimer);
      cookieFlushTimer = null;
    }
    const n = Number(cookieGet(DEVICE_COOKIE_N)) || 0;
    for (let i = 0; i < n; i++) cookieDel(cookieChunkName(i));
    cookieDel(DEVICE_COOKIE_N);
    return;
  }
  const all = readAll();
  if (!(scope in all)) return;
  delete all[scope];
  writeAll(all);
}

/* ============================================================
 * 纯函数：抽取 / 叠加 / 还原
 * ============================================================ */

/**
 * 从一份设置（或 patch）里抽出设备字段，返回扁平路径表。
 *
 * ⚠️ 用 `hasOwnProperty` 而不是 `!== undefined`：`preferVoiceURI` 那类字段有
 * 「空串是有效值」的语义；设置里 `defaultCJKFont: ""` 表示「不指定中文字体」，
 * 若被当成缺失而丢弃，覆盖层就会退回共享值（用户在手机上选了「不指定」，
 * 一切换又变回桌面那个中文字体）。
 */
export function pickDeviceFields(src: any): DeviceOverride {
  const out: DeviceOverride = {};
  if (!src || typeof src !== "object") return out;
  for (const path of DEVICE_FIELDS) {
    const v = getPath(src, path);
    if (v !== undefined) out[path] = v;
  }
  return out;
}

/** 把覆盖层叠到共享基线之上，返回新对象（不改入参） */
export function applyDeviceFields<T>(base: T, override: DeviceOverride | null): T {
  if (!override) return base;
  const out: any = JSON.parse(JSON.stringify(base ?? {}));
  for (const path of Object.keys(override)) {
    // 只认 DEVICE_FIELDS 里的路径 —— localStorage 是用户可改的（devtools /
    // 旧版本残留），不能让一个陌生路径写进设置对象。
    if (!DEVICE_SET.has(path)) continue;
    setPath(out, path, override[path]);
  }
  return out as T;
}

/**
 * 写盘前的最后一道闸：把运行时值里的设备字段换回**共享原值**。
 *
 * 没有这一步，`saveData` 会把手机上刚调的字号写进共享文件 → 同步 → 桌面被改。
 * 这是整个方案的关键一行：设备字段在共享文件里**永远不前进**，它对后端来说
 * 只是历史残留，读的时候会被覆盖层盖住。
 */
export function restoreSharedFields<T>(runtime: T, shared: T): T {
  const out: any = JSON.parse(JSON.stringify(runtime ?? {}));
  const base: any = shared ?? {};
  for (const path of DEVICE_FIELDS) {
    const sharedVal = getPath(base, path);
    // 共享里没有这个键（极老的档 / 新增字段）就跳过：保持 runtime 值，
    // 让下一次写盘把它带进共享文件当基线，总比写成 undefined 好。
    if (sharedVal === undefined) continue;
    setPath(out, path, sharedVal);
  }
  return out as T;
}
