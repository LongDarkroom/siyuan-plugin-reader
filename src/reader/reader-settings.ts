import { logSwallow } from "../core/safe.ts";
import { t } from "../i18n/index.ts";
// 2026-11-13 内置中文字体：中文字体槽 / 下拉候选都要引用它们的 CSS 族名
import { BUILTIN_SANS, BUILTIN_SERIF, CJK_AUTO } from "./builtin-fonts.ts";
// 2026-12-01 配色扩到 9 套：键名真源在 neo-palette（与 Neo 的 neo-palette-* 逐字一致）
import { NEO_PALETTE_KEYS, getLiveNeoPalette, type NeoPaletteKey } from "./neo-palette.ts";

/** 阅读设置全局单例（供非 Svelte 模块如 graph.ts / index.ts 读取绑定文档 ID） */
let _globalSettingsStore: any = null;
export function getGlobalSettingsStore(): ReaderSettingsStore | null {
  return _globalSettingsStore as ReaderSettingsStore | null;
}
/**
 * 阅读器 - 文本样式与阅读设置（持久化）
 * ---------------------------------------------------------------
 * 字号 / 行距 / 主题（8 预设 + 自定义色）/ 行宽 / 阅读模式 / 翻页动画，
 * 文本设置（字重/字距）/ 段落设置（段距/首行缩进）/ 页面布局（4 边距/页眉/页脚/进度等）/
 * 笔记插入（发送模板/插入位置/同步开关），存 hiword-reader-settings.json，变更防抖保存。
 *
 * 2026-08-24 扩展：4 大分类（文本/段落/页面布局/笔记插入）—— 适配自思阅 SiReader。
 * 向后兼容：旧版本 settings（无 text/paragraph/layout/note 字段）加载时用 DEFAULTS 合并。
 * 2026-09-09 P0 设置双分家：book / pdf 两个独立分片（{version:2, book, pdf}），
 * ReaderTab 按书类型取 scopeView 路由读写；未指定 scope 的全局调用默认 book。
 */

import { writable, type Writable } from "svelte/store";
import {
  applyDeviceFields,
  restoreSharedFields,
  seedDeviceOverride,
  loadDeviceOverride,
  clearDeviceOverride,
  saveDeviceOverride,
} from "./device-scope.ts";

/**
 * 主题**配色**（2026-10-07 从 ReaderTheme 拆出）。
 *
 * 只管颜色，**不管明暗**。明暗由 `ReaderThemeMode` 独立控制。
 *
 * 拆分的理由（用户 2026-10-07 反馈：「点击跟随按钮，下面配色也随着改变」）：
 * 此前 `theme` 一个字段同时表达两件事 ——
 *   · 明暗模式：`auto` / `light`
 *   · 配色：almond / autumn / green / blue / night / dark / gold / custom
 * 于是「主题模式」只能靠改写 `theme` 来表达（选暗 → theme 改成 "dark"），
 * **配色被连带改掉**。这不是逻辑写错，是字段设计不足以承载两个维度。
 *
 * ## 2026-12-01 配色固定为「跟随思源」
 * 用户要求「主题颜色固定跟随思源笔记主题，把这个设置项去掉」。所以：
 *   · 生效值恒为 `follow` —— 实时取宿主 `--b3-theme-*`，任何主题（含 Neo）通用；
 *     `_mergeDefaults()` 每次加载都无条件归位，设置面板与配色浮层都不再提供入口。
 *   · 类型里仍保留 Neo 的 9 个键名，`THEME_PRESETS` 也留着那 9 档数据表：
 *     存档里可能有它们的旧值，且若日后要恢复「挑配色」不必重新抄表。
 *
 * 明暗仍然是独立维度（`ReaderThemeMode`）：跟随的是宿主的**颜色**，
 * 「深色模式」可以把跟随到的颜色适配成深色，这一档用户照样能选。
 */
export type ReaderTheme = "follow" | NeoPaletteKey;

/** 一套配色：亮色为准，深色档可选（有则直取，无则按明暗算法派生） */
export interface ThemePreset {
  label: string;
  bg: string;
  fg: string;
  fg2: string;
  /**
   * 界面层令牌的真实值（2026-12-01）。
   *
   * 书页只要 bg/fg/fg2 三个值，但工具栏/抽屉/弹层写的是宿主令牌
   * （`--b3-theme-surface` / `--b3-border-color`…）。装了 Neo 时这些值可以
   * **从 Neo 的配色表里原样读出来**（见 `neo-palette.ts`），比按 bg/fg 混色
   * 更贴近设计者本意；没装 Neo 就留空，由 `chromeTokensOf()` 混出来。
   */
  chrome?: Partial<import("./reader-style.ts").ChromeTokens>;
  /**
   * 原生深色档。
   *
   * 有值时深色模式**直接取这组**，不再交给 `adaptPresetToMode` 压暗 ——
   * 算法只保得住色相，调出来的灰调不如设计者亲手调过的深色档。
   * `follow` 没有这一项：它的颜色来自宿主，明暗由宿主自己给。
   */
  dark?: {
    bg: string;
    fg: string;
    fg2: string;
    chrome?: Partial<import("./reader-style.ts").ChromeTokens>;
  };
}

/**
 * 主题**明暗模式**（2026-10-07 新增）。
 *
 * 与配色的合成规则（见 `themeOf()` / `deriveStyleOutput()`）：
 *   · auto  → 跟随系统/思源的明暗，配色照用
 *   · light → 强制浅色，配色照用
 *   · dark  → 强制深色，配色照用
 * **关键**：无论选哪档，**配色字段都不被改写**。
 * 若配色本身与目标明暗冲突（如「杏仁黄」+ 深色模式），
 * 由样式层做明暗适配（提亮/压暗），而不是偷偷换成另一档配色。
 */
export type ReaderThemeMode = "auto" | "light" | "dark";

export type ReaderLineWidth = "narrow" | "normal" | "wide";
export type ReaderFlow = "paginated" | "scrolled";
// 2026-10-09：ReaderTurnStyle（default / slide / curl）随翻页动画 UI 一并删除。
// 翻页固定走 foliate 朴素推移（turn-style="" + animated 属性），无样式可选。
/**
 * 字体来源：跟随思源 / 自定义
 *
 * ## 2026-10-07：从四档砍到两档
 * 原先 `follow-siyuan | custom | system | classified` 四档并列在一个控件里，
 * 但它们**不是同一维度**：
 *   · 跟随思源 / 自定义 / 系统默认 → 「字体从哪来」（三选一，互斥）
 *   · 分类                      → 「接管之后怎么分工」（三条字体链各走哪条）
 * 两个维度塞进一个 segmented 只能靠试错理解，是「设置看不懂」的根因。
 *
 * 现在：来源两档；字族分配下沉为「自定义」态下的五个字段
 * （`defaultFontFamily` / `serifFont` / `sansSerifFont` / `monospaceFont` / `defaultCJKFont`），
 * 执行层以 `fontMode === "custom"` 作为它们的唯一开关。
 *
 * ## 为什么类型里仍保留 `system` / `classified`
 * **只为老设置档兼容**。改版前用户可能已存下这两个值；若从联合类型里删掉，
 * 载入旧档时类型对不上（`load()` 的浅合并不会校验值），容易在别处引发难查的分支错乱。
 * 执行层已不再消费它们 —— `system` 的分支删除，`classified` 由 `custom` 接管。
 */
export type ReaderFontMode = "follow-siyuan" | "custom" | "system" | "classified";

/** 正文默认走哪条字体链（2026-08-28，Readest 的「默认字体」概念） */
export type ReaderDefaultFontFamily = "serif" | "sans-serif";
/** 笔记插入位置：剪贴板 / 指定文档（2026-10-10 收敛：删除「当前文档」「笔记本」两条假成功去向） */
export type NoteInsertPosition = "clipboard" | "doc";
/** 笔记模板预设 */
export type NoteTemplatePreset = "simple" | "heading" | "quote" | "custom";
/** 进度样式：分数（如 5/100）/ 页码（如 12）/ 百分比（如 5%） */
export type ReaderProgressStyle = "fraction" | "page" | "percent";

/** 文本设置（2026-08-24 新增） */
export interface ReaderTextSettings {
  /** 字重 100-900，step 100（默认 400） */
  fontWeight: number;
  /**
   * 字距 0 ~ 0.3 em，step 0.01（默认 0）
   *
   * 2026-10-07 **去掉负值区间**（原 -1 ~ 4）。
   * 原因：`letter-spacing` 作用在**所有相邻字符之间（含词内）**，
   * 负值会让西文单词的字母互相粘连（`word` 的 w 与 o 挤在一起）。
   * 要调「词与词之间的疏密」应该用下面的 `wordSpacing`，那才是正确的旋钮。
   * Readest 的 letterSpacing 区间同样是 0~2。
   *
   * ⚠️ 2026-11-04 由 px 改 em：px 不随字号缩放 —— 17px 下 1px≈0.059em，
   * 调到 22px 只剩 0.045em，同一档观感会漂。老档由 `_migrateSpacingEm` 迁移。
   */
  letterSpacing: number;
  /**
   * 词间距 0 ~ 0.6 em，step 0.01（默认 0）
   *
   * 2026-10-07 新增（对标 Readest 的 `wordSpacing`，我们此前完全没有）。
   * 只作用在词与词之间，不影响词内 letter-spacing。
   * 对中文书籍的用处：调节西文单词之间、以及中西混排时的整体疏密。
   */
  wordSpacing?: number;
}

/** 段落设置（2026-08-24 新增） */
export interface ReaderParagraphSettings {
  /** 段距 0-2 em，step 0.1（默认 0.8） */
  paragraphSpacing: number;
  /** 首行缩进 0-4 em，step 0.5（默认 0） */
  textIndent: number;
}

/** 页面布局（2026-08-24 新增） */
export interface ReaderLayoutSettings {
  /** 4 边距（px）——上下边距仍直接生效；左右边距仅在「跟随思源页边」开启时使用（页宽语义下由 widthPct 派生） */
  marginTopPx: number;
  marginBottomPx: number;
  marginLeftPx: number;
  marginRightPx: number;
  /** 内容宽度占视口百分比（50-100；三档预设 铺满95 / 正常80 / 宽松70；左右 padding = (100-pct)/2 %，随窗口伸缩） */
  widthPct?: number;
  /** 页宽模式（2026-09-29）：pct = 随窗口百分比（原行为，默认）；fixed = 固定书页宽（Readst 式，居中） */
  widthMode?: "pct" | "fixed";
  /** 固定书页宽（widthMode=fixed 时生效，560-1440 px，默认 720；窗口窄于该值时退化撑满） */
  fixedWidthPx?: number;
  /** 分栏间距 0-40 px（默认 16，foliate 默认单列，预留多列扩展） */
  columnGapPx: number;
  /**
   * 正文分栏数（2026-10-07 新增）。
   *
   * 存在的理由：CSS `column-gap` **只在多栏布局下才生效**。
   * 在此之前项目里没有任何地方输出 `column-count`，
   * 导致「分栏间距」滑块永远无效（能拖、有反馈、视觉不变）。
   *
   * 语义：分页模式下决定一屏并排显示几页（对标 Readest 的 `maxColumnCount`）。
   * 1 = 单栏（默认，与既有行为一致）。
   */
  /**
   * CSS `column-count`（2026-10-07 新增）：**正文内部**的多栏排版（报纸式分栏）。
   *
   * ⚠️ 与 `maxColumnCount` 是**两套完全不同的机制**，切勿混淆：
   *  · `columnCount`    = body { column-count: N }，把一段正文在**栏内**纵向分栏
   *  · `maxColumnCount` = foliate 的 `--_max-column-count`，决定**一屏并排几页**
   */
  columnCount?: 1 | 2 | 3;
  /**
   * 一屏最多并排几页（2026-10-08 新增，对标 Readest 的 `maxColumnCount`）。
   *
   *## 为什么需要它
   * foliate 的 `#top` 默认样式里**硬编码** `--_max-column-count: 2`。
   * 此前我们没有覆盖它 ⇒ 无论把「书页宽度」调到多窄，**最多只有 2 栏**，
   * 「窄列 + 多栏」这种报纸式排版根本表达不出来。
   *
   * ## 语义边界
   * 它是**上限**，不是「实际栏数」。实际栏数由 foliate 依
   * `ceil(书区宽 / 每列舒适宽)` 算出后再被这个上限截断。
   *
   * 默认 2 = foliate 原生值，不改变既有观感。
   */
  maxColumnCount?: number;
  /** 显示页眉（默认 true） */
  showHeader: boolean;
  /** 显示页脚（默认 true） */
  showFooter: boolean;
  /** 显示阅读进度（默认 true） */
  showProgress: boolean;
  /** 进度样式（默认 fraction） */
  progressStyle: ReaderProgressStyle;
  /** 参考页数 0-2000（默认 0，0=不显示） */
  referencePageCount: number;
  /** 显示当前时间（默认 false） */
  showCurrentTime: boolean;
  /** 24 小时制（默认 false） */
  use24Hour: boolean;
  /** 跟随思源文档边距：用宿主 .protyle-wysiwyg 的水平 padding 作为阅读器左右边距（默认 false，2026-08-29） */
  followSiyuanMargin?: boolean;
  /**
   * 左侧功能竖条（2026-12-02）。
   *
   * 桌面档把「上下栏」合并成一条左侧常驻竖条（书架 / 目录 / 标记 / 双语胶囊 /
   * AI / 搜索 / 设置 / ⋯），顶栏只剩书名·章节信息条，底栏整条不渲染。
   * 手机档与窄视口**不走这条路**（`isCompactToolbar` 门控），仍用原上下栏 ——
   * 44px 宽的竖条在触屏上命中区不够，且手机底栏的翻页键是刚需。
   * 方案见 docs/左侧功能竖条-实施方案-2026-12-02.md。
   */
  railEnabled?: boolean;
  /**
   * 进度发丝线（竖条外侧 +7px 的 2px 细线）。
   *
   * 是 `progressText / etaText / remainingText / chapterMarks` 四份数据在桌面档的
   * **唯一出口**（填充比例 + 章节刻度 + 6px 游标点的 title 三段）。
   * 关掉只把 opacity 归零，**不回收**给它让出的 9px 空档 —— 否则每次开关，
   * 抽屉/菜单都会横向跳 9px。
   */
  progressHairline?: boolean;
  /** 竖条收起成 24×68 的把手（桌面档；与 railDock 同一条持久化） */
  railCollapsed?: boolean;
  /** 竖条吸附的边（四边吸附，贴上/下自动转横排） */
  railDock?: "left" | "right" | "top" | "bottom";
  /** 竖条沿吸附边方向的位置，0-1（0.5 = 居中）。窗口尺寸变化时按比例还原 */
  railOffset?: number;
  /** 重启思源后自动恢复上次打开的阅读 Tab（默认 true；思源不会自动恢复自定义插件 Tab） */
  restoreTabsOnLaunch?: boolean;
}

/** 笔记模板支持的变量（用于 linkFormat 模板） */
export type NoteTemplateVar =
  | "bookTitle"
  | "author"
  | "chapter"
  | "cfi"
  | "link"
  | "text"
  | "note"
  | "image"
  | "date";

/** 笔记插入（发送文档设计，2026-08-24 新增；2026-10-10 收敛：删除 4 个零消费死字段） */
export interface ReaderNoteSettings {
  /** 插入位置（默认 doc，2026-10-10 由 clipboard 改为 doc，与用户实际用法一致） */
  insertPosition: NoteInsertPosition;
  /** 模板预设（默认 simple） */
  templatePreset: NoteTemplatePreset;
  /** 链接格式（textarea，默认 simple 模板） */
  linkFormat: string;
  /** 标注标签预设（textarea，每行一个或中文逗号分隔） */
  tagPresets: string;
  /**
   * 发送笔记时附带回原文链接（默认 true，2026-12-12 新增）。
   *
   * 关掉后：划词模板里的 `{{link}}` 留空，AI 笔记的「> [回原文](…)」整行不写。
   * 为什么必须是开关、不能只让人删模板里的 `{{link}}`：AI 笔记那条路
   * （`ai-note-plan.ts composeNoteMarkdown`）**不读模板**，写死深链；只有
   * `buildBookDeepLinkUrl()` 一处收口才能同时管住两条路。
   * 只影响「以后生成的」笔记，旧笔记里的链接不动。
   */
  attachLink?: boolean;
}

/**
 * 正文字号的合法区间（2026-10-07）。
 *
 * ## 为什么上限给到 72（而不是原先的 28）
 * 思源自己的编辑器字号范围是 **9~72**（实测自思源前端产物 `common.*.js`：
 * `EDITOR_FONT_SIZE_MIN = 9` / `EDITOR_FONT_SIZE_MAX = 72` / `DEFAULT = 16`），
 * 你的截图里那个滑块就是它。
 * 「跟随思源」必须能接住思源允许的**每一个**值 —— 否则用户把编辑器字号设成
 * 32，我们这边因超界 `return 0` 静默不跟随，表现为「跟随不上、永远不变」。
 * 上限再高也没意义：滑块主体行程在 9~28，超过 28 的部分极少用到。
 *
 * ⚠️ schema 的滑块 min/max 与本常量必须一致（闭环测试会校验）。
 */
export const READER_FONT_SIZE_MIN = 9;
export const READER_FONT_SIZE_MAX = 72;
/** 思源的默认编辑器字号（对齐思源，首次安装时的观感一致） */
export const READER_FONT_SIZE_DEFAULT = 17;

/**
 * 正文字重的可调范围（2026-11-13）。
 *
 * 下界不是「产品口味」而是**字体本身的能力**：内置宋体是 wght 250–900 的
 * 可变字体，请求低于 250 时浏览器把值钳到轴的下界，渲染结果与 250 逐像素
 * 相同。把 min 写成 100 只会让 100 / 200 两档「点了没反应」，看着像控件坏了。
 *
 * ⚠️ schema 的 min/max 必须引用这两个常量（闭环测试会校验）。
 */
export const READER_FONT_WEIGHT_MIN = 250;
export const READER_FONT_WEIGHT_MAX = 900;

/**
 * 把任意字重夹进可调范围（2026-11-13）。
 *
 * 存量设置档里可能有旧版 stepper 留下的 100 / 150 / 200，它们落在字体轴
 * 之外：渲染时被钳到 250，stepper 按「−」又会算成 `100 − 25 → 夹回 250`，
 * 表现成「按减反而变粗」。加载时统一走这里。
 */
export function clampFontWeight(w: number): number {
  const n = Number(w);
  if (!Number.isFinite(n)) return READER_DEFAULT_SETTINGS.text.fontWeight;
  return Math.min(READER_FONT_WEIGHT_MAX, Math.max(READER_FONT_WEIGHT_MIN, n));
}

export interface ReaderSettings {
  /** 字号 12-28 px */
  fontSize: number;
  /**
   * 字号是否跟随思源笔记（2026-10-07 新增）。
   *
   * 思源没有 `--b3-font-size` 变量，能读到的是正文 **计算后** 的 `font-size`
   * （思源设置里那个「字号」，通常 12~20）。因此「跟随」= 每次打开阅读器
   * 与打开设置面板时读一次宿主计算值，写进 `fontSize`。
   *
   * ## 为什么需要这个开关（而不是每次都覆盖）
   * 用户**手动拖过滑块**就说明他有明确意图，此后不该再被系统值覆盖 ——
   * 否则「我明明调到了 20px，下次开书又变回14px」，是另一种「设了不生效」。
   * 故语义定为（方案 A）：
   *   · `true`  → 跟随宿主，用户一拖滑块即改写为 `false`（自动转「自定义」）
   *   · `false` → 用 `fontSize` 里用户填的值，**永不被覆盖**
   */
  fontSizeSync: boolean;
  /**
   * 最小字号 8-20 px（2026-10-06 设置弹窗补齐，对齐 Readest）。
   * 2026-10-07 执行层接通：作用于图注/脚注等小字，
   * 实际字号 = max(正文字号 × 0.82, minFontSize)，见 reader-style 的 minFontSizeStyles。
   */
  minFontSize: number;
  /** 行距 1.4-2.2 */
  lineHeight: number;
  theme: ReaderTheme;
  /**
   * 主题明暗模式（2026-10-07 新增，与 `theme` 配色**互不影响**）。
   *
   * 之前明暗与配色共用 `theme` 一个字段，导致「改主题模式」必然「改配色」。
   * 拆开后：调 themeMode 只改明暗，`theme`（配色）一个字节都不动。
   */
  themeMode: ReaderThemeMode;
  /** 两端对齐（2026-10-06 补齐，对齐 Readest 布局页） */
  textAlign: boolean;
  /** 断字 / 连字符（2026-10-06 补齐，对齐 Readest；西文换行优化） */
  hyphenate: boolean;
  /** 深色主题下把图片反色（2026-10-06 补齐，夜间阅读必备） */
  invertImagesInDark: boolean;
  /** 覆盖书籍自带配色（2026-10-06 补齐，夜间/亮色下白底黑字刺眼时用） */
  overrideBookColor: boolean;
  /** @deprecated 2026-09-29 设置整合：三档行宽 UI 已删（与「页宽模式」重叠）。字段保留兼容旧档，
   *  运行时不再消费（buildStyles 恒用 LINE_WIDTH_PRESETS.normal）。 */
  lineWidth: ReaderLineWidth;
  /** 阅读模式：分页 / 连续滚动 */
  flow: ReaderFlow;
  /**
   * ~~turnStyle / turnAnimated~~（2026-10-09 随 UI 一并移除，字段不再声明）
   *
   * ## 为什么字段也删掉，而不只是删 UI
   *
   * 保留无面板入口的字段 = 制造新的「有货无柜」死设置（settings-schema.ts 里
   * 记录过这类问题：`flow` 曾有 66 处执行层引用却零面板入口）。
   * 旧设置档里残留的 `turnStyle: "curl"` 等键会被 `_mergeDefaults` 忽略
   * （只做浅合并、不校验未知键），无需迁移。
   *
   * 翻页观感现在是**固定**的：foliate 朴素推移（`turn-style=""` + `animated` 属性）。
   * 见 ReaderView.applyTurnStyle。
   */
  /** 字体来源 */
  fontMode: ReaderFontMode;
  /** fontMode=custom 时选中的自定义字体 id */
  customFontId?: string;
  /* ---- 2026-08-28 分类字体（fontMode=classified，参考 Readest 字体面板） ---- */
  /** 正文默认走衬线还是无衬线链（默认 serif） */
  defaultFontFamily?: ReaderDefaultFontFamily;
  /** 衬线链首选字体（默认 Georgia，纯西文；汉字由 defaultCJKFont 决定） */
  serifFont?: string;
  /** 无衬线链首选字体（默认 Helvetica Neue，纯西文） */
  sansSerifFont?: string;
  /** 等宽链首选字体（默认「Fira Code」，代码块专用） */
  monospaceFont?: string;
  /**
   * 中文字体：**只作用于汉字**。
   * 空值 = 自动配对内置字体（衬线链→思源宋体 / 无衬线链→思源黑体），
   * 也可填内置字体的符号 id、系统中文族名、或用户导入的字体名。
   */
  defaultCJKFont?: string;
  /** 强制正文使用阅读器字体（霞鹜文楷），覆盖书籍自带死字体；默认开（参考 Readest/思阅「覆盖出版商字体」） */
  overridePublisherFont?: boolean;
  /** 统一正文字号：压平书籍自带 p/li 级字号（如 font-size: medium），让字号 A+/A- 全局生效；默认开 */
  overrideBookFontSize?: boolean;
  /**
   * 排版让位：书籍自带排版（行距/首行缩进/对齐/断词）是否让位给阅读器设置。
   * 默认开 = Readest 的 overrideLayout：先清洗出版方写在 body 上的脏排版值，
   * 再把用户设置以 !important 施加到段落级选择器，让滑块真正说了算。
   * 关闭 = 使用书籍原版排版：只保留颜色/字号/字体族与容器横向对齐，
   * 行距/缩进/对齐/断词全部交给书自己（适合排版考究的精排书）。
   * 与 overridePublisherFont / overrideBookFontSize 独立：那两项管字体与字号。
   */
  overrideBookLayout?: boolean;
  /**
   * 自动版式（2026-11-20）：按书籍语言 + 屏幕尺寸 + 字号自动推导
   * 页宽 / 栏数 / 行距 / 段距 / 首行缩进 / 上下边距。
   *
   * 自动模式下这些值**不写回设置档**，而是在渲染时派生（见 auto-typography.ts）：
   * 换书、拉窗口、改字号都会重算，关掉开关即恢复用户原来的手动值。
   * 想保留某次计算结果时，用「转为手动」把它一次性抄进设置。
   */
  autoTypography?: boolean;
  /**
   * 竖排（中文竖排阅读）：默认关。
   * - `false`（默认）= 横排，与之前一致。
   * - `true` = 竖排（`writing-mode: vertical-rl`，从右往左逐列）。
   *
   * 实现依据：vendored `paginator.js` 的 `getDirection()` **只看 CSS `writing-mode`**，
   * 不读任何插件配置；分页器自身在竖排下会自动把 `column-gap` 换成上下间距、
   * 把 body 的 `max-width` 换成 `max-height`、并翻转翻页方向（`rtl`）。
   * 所以插件侧只需**注入 writing-mode** + 做竖排专属的排版适配。
   */
  verticalWriting?: boolean;
  /**
   * 竖排标点替换（2026-10-06）：仅在 `verticalWriting` 开启时生效。
   * - `true`（默认）= 开启竖排时，把横排引号 `“”‘’「」『』` 换成竖排字形 `﹃﹄﹁﹂`。
   * - `false` = 保持横排引号形态（部分字体/个人习惯）。
   * 简体与繁体用不同映射表（与 Readest 一致），依据书籍语言或界面语言自动选择。
   */
  verticalPunctuation?: boolean;
  /** 专注模式：滚动时高亮视口中心段落、其余淡出（仅滚动模式生效）；默认关 */
  focusMode?: boolean;
  /**
   * 划词工具栏总开关（2026-10-08 新增，此前**强制开启、无法关闭**）。
   *
   * ## 为什么需要一个「关」的选项
   * ① 点书内链接时若恰好有选区，工具栏会误弹，遮挡刚点开的链接内容；
   * ② 批注/划线重度用户可能更想用其他入口（如摘录面板）而不是每次都弹。
   *
   * 默认 true = 保持既有行为，升级后观感不变。
   */
  selToolbarEnabled?: boolean;
  /**
   * 滚轮翻页（2026-10-24 新增）。
   *
   * ## 适用范围
   * 仅**分页模式**（flow === "paginated"）且**非 PDF**时生效：
   *   - 连续滚动模式下正文本来就能滚，滚轮归原生滚动管，不抢；
   *   - PDF 的滚轮已被 ⌘/Ctrl+滚轮缩放占用（见 ReaderView.onContentWheel）。
   *
   * ## 为什么默认开
   * 微信读书 / Readest 桌面端都默认「滚轮翻页」，用户肌肉记忆如此；
   * 关闭后滚轮在分页模式下无任何反应（分页模式没有原生滚动），
   * 等于把滚轮变成死键 —— 所以默认开，阈值可调（见 wheel-gesture.ts）。
   */
  wheelPageTurn?: boolean;
  /**
   * 连续滚动模式下**常显**滚动条（2026-12-07 新增，默认 false = 只在滚动时浮现）。
   *
   * ## 为什么需要这个开关
   * 滚动条压在书页右缘，深色主题下是一条亮线，有用户反馈「影响观感」；
   * 但也有人习惯用它判断「还有多长」，所以做成可选项而不是一把砍掉。
   *
   * ## 两种状态都**不占额外宽度**
   * 滚动条被自定义成固定 8px，关掉只是把 thumb 变透明（不是 `width:0`）——
   * 宽度一变正文就要重排，滚动时条一出现行末就跳位，比原来的问题更糟。
   * 关：静止时干净、滚动时浮现、停 1 秒淡出；开：常显。
   *
   * ## 适用范围
   * 仅 `flow === "scrolled"` 有意义（分页模式没有可滚区域）。
   * 实现见 `scrolled-scroll.ts`：样式注入 paginator 的 shadow root，
   * 因为 `#container` 不在 `setStyles()` 的作用域里。
   */
  scrolledScrollbar?: boolean;
  /**
   * 点按左右两侧翻页（触屏默认 true，2026-11-06 新增）。
   *
   * 关：左右点按不再翻页（中心开合另由 centerTapChrome 控制）。
   * 开：左 1/3 回退、右 1/3 前进，中间 1/3 按 centerTapChrome 处理。
   * 与上下栏开合不冲突 —— 栏或浮层打开时，任意点按先收起。
   */
  tapZoneTurn?: boolean;
  /**
   * 点正文中间开合上下栏（2026-11-06 新增，默认 false）。
   *
   * 主入口是顶栏收起时顶部中央的小圆点；这是第二模式 ——
   * 「点正文」会和划词、链接、PDF 标注抢手势，所以默认关闭。
   * 开启后：桌面点正文可见页中心 1/3、触屏点中心 1/3 都能同时开合两栏。
   * 与 tapZoneTurn 的左右 1/3 翻页不冲突，中心 1/3 归开合。
   */
  centerTapChrome?: boolean;
  /**
   * 划词工具栏是否显示「搜索」按钮（2026-10-08 新增）。
   *
   * 补的是 Readest 有、我们唯一**真正缺**的划词工具项：
   * copylink 在 EPUB 里是书内锚点不是可分享 URL ⇒ 抄了也没用；
   * proofread 是英文语法检查 ⇒ 中文书用不上。
   * 「搜索」是真需求：选中即查这个词在全书的其他用法。
   *
   * 默认 false —— 加一项按钮会让原本 6 个的横向工具栏变挤，按需开启。
   */
  selSearchEnabled?: boolean;
  /**
   * Shift + 悬浮预览批注（2026-12-08 新增，默认 true）。
   *
   * ## 为什么用 Shift 而不是 Option
   * Option/⌥ 已被即时词典占用（`e.altKey` + caretRangeFromPoint），
   * ⌘/Ctrl 归缩放、朗读、翻译、搜索；Shift 单独没人用。
   *
   * ## 只对「有笔记的批注」生效
   * 纯高亮没有可看的内容，悬浮弹一张空卡只会挡视线 —— 那条路径仍是点击进编辑工具栏。
   *
   * ## 为什么不影响点击
   * 悬浮只是多一条只读预览路径；点击仍按原逻辑进编辑/查看卡。
   * 手机没有 hover 语义，本项 hideInMobile。
   */
  noteHoverPeek?: boolean;
  /**
   * 摘录导出目标（2026-10-08 新增）。
   *
   * - `clipboard`：写入系统剪贴板（= 既有 `exportAnnots` 的行为，默认）
   * - `doc`：追加到 `exportDocId` 指定的那篇思源笔记文档末尾
   *
   * ⚠️ 刻意**只做追加、不做覆盖** —— 覆盖会销毁用户文档已有内容，
   * 属破坏性操作，与本项目既定原则冲突（底栏浮层、四边距都守这条）。
   */
  exportTarget?: "clipboard" | "doc";
  /**
   * 「导出到文档」的目标文档 ID（2026-10-08 新增）。
   *
   * 由文档选择二级页写入。空串 = 尚未选择 ⇒ 导出时应提示先选文档。
   *
   * 🔴 2026-10-09 语义调整：per-book 绑定上线后，本字段**降级为「全局兜底」**。
   *   解析顺序见 `export/resolve-target.ts`：
   *   `BookMeta.notebookTarget?.docId ?? settings.exportDocId`。
   *   用户已拍板「per-book 为唯一来源」，但保留本字段是为了：
   *   ① 老设置档不失效（零破坏升级）；② 未绑定时有明确引导而非硬失败。
   *
   * ⚠️ 标题/路径**可以**持久化（下一条），原注释里"刻意不持久化已解析的标题"已过时 ——
   *   那是 2026-10-08 的判断，2026-10-09 推翻：设置里只显示一串
   *   `20260124212504-490vtgy` 用户根本认不出选的是哪篇。
   */
  exportDocId?: string;
  /**
   * 目标文档的标题（2026-10-09 新增）。
   *
   * 由文档选择页回填（取列表项的 `d.name`，无需额外查询）。
   * ⚠️ 手动粘贴 ID 时会**清空** —— 拿不到名字就别留旧标题，
   *   显示"上一篇的标题"而 ID 已是另一篇，比不显示更糟。
   */
  exportDocTitle?: string;
  /** 目标文档所属笔记本 ID（2026-10-09 新增，留空 = 未知，不猜）。 */
  exportNotebookId?: string;
  /** 目标文档所属笔记本名（展示用，避免去查 lsNotebooks）。 */
  exportNotebookName?: string;
  /**
   * 自动建档位置（「按书名自动建档」用，2026-10-10 新增）。
   *
   * 按书名自动建档的文档统一建在这个笔记本下（**必填**）；
   * 未设置时所有「自动建档」入口禁用，绝不落到未知位置（G5 硬约束）。
   */
  autoNotebookId?: string;
  /** 自动建档笔记本名（展示用；与 id 一并回填） */
  autoNotebookName?: string;
  /**
   * 归档子路径（2026-10-10 新增；默认值为 "阅读手札"，2026-10-10 收敛设定）。
   *
   * 留空 = 建在笔记本根下；填了则统一收进 `/笔记本/子路径/《书名》`。
   * 所有书共用同一个固定子路径（或无），不为每本书建独立子目录。
   * 默认 "阅读手札" 让自动建档的《书名》与用户既有的手记笔记同列。
   */
  autoArchivePath?: string;
  /**
   * 自动建档兜底开关（2026-10-10 列表化收敛新增）。
   *
   * true（默认开）= 某本书**未单独设置**且**未命中全局默认**时，
   * 第一次导出笔记会自动在 `autoNotebookId` 锚点（经 `autoArchivePath` 子层）
   * 下建《书名》并绑定，之后再导出走 per-book。
   * 锚点（`autoNotebookId`）未配时不生效，绝不落到未知位置（G5 硬约束）。
   * 默认打开=用户配了锚点即生效；老用户升级后行为更省心（零操作绑定）。
   */
  autoArchiveEnabled?: boolean;
  /**
   * 导出模板（2026-10-09 新增，受限 Jinja2 子集语法）。
   *
   * 空串 = 用内置默认预设（`export/template-presets.ts` 的第一个）。
   *
   * 🔴 **不进 `BookMeta`**：模板是**个人偏好**，不是某本书的属性
   *   （与"每本书一个发送目标"不同）。
   *
   * ⚠️ 换预设 / 清空都必须能回到"默认预设"，
   *   所以这里是"模板正文"而不是"预设 id"——
   *   预设被改过之后无法再靠 id 还原（用户可能只改了一行）。
   *   `exportTemplatePreset` 只用于 UI 高亮当前选中的预设。
   */
  exportTemplate?: string;
  /** 已命中的预设 id，仅用于 UI 高亮；用户手改模板后应清空 */
  exportTemplatePreset?: string;
  /**
   * 查词弹窗的默认数据源（2026-10-08 新增）。
   *
   * `offline` = 离线词典；`online` = 海词（`corp.dict.cn`）。
   * 决定**打开弹窗时先查哪个**，用户仍可用弹窗内的 🌐 按钮即时切换。
   *
   * 🔴 这不是「在线兜底」：弹窗内两者是**二选一**（`dictPopupMode`），
   * 不是「离线查不到才走在线」。理由见默认设置处的注释。
   */
  dictDefaultSource?: "offline" | "online";
  /**
   * 是否允许使用在线词典（海词，2026-10-08 新增）。默认 `true`。
   *
   * 与 `dictDefaultSource` 分开的原因：用户可能想「留个 🌐 以备不时之需」
   *（查生僻词时手动切），但默认仍走离线 —— 这两个诉求不该被一个开关绑死。
   *
   * 关掉后：🌐 按钮禁用、弹窗**完全不发起网络请求**（私密书稿场景）。
   */
  onlineDictEnabled?: boolean;
  /** 双语对照：开启后每段正文后注入译文（2026-08-27 重设计） */
  bilingual?: boolean;
  /**
   * 双语模式是否显示原文（2026-10-07，对标 Readest 的「显示原文」开关）。
   *
   * 实现方式：译文是原文元素的**紧邻兄弟节点**（见 bilingual-v2/render.ts v2 方案），
   * 故「隐藏原文」只需一段 CSS：`p:has(+ .reword-bilingual) { display:none }`，
   * 关闭时只隐藏有译文的那些段落，纯原文段（无译文）不受影响。
   * 注意样式是注入 **iframe 内部**的（foliate setStyles），不能带 `.reader-view`
   * 前缀 —— 那是父文档容器，iframe 内匹配不到（2026-11-13 修复）。
   * 默认 true（显示原文）—— 关掉后对照阅读时视野只有译文，更专注。
   */
  bilingualShowSource?: boolean;
  /**
   * 悬停显示译文（2026-11-13）：译文默认淡出，悬停原文段或译文时显形。
   * 只淡出不收起，避免 hover 时正文上下跳动；触屏设备自动退化为常显。
   * 与 `bilingualShowSource=false` 互斥（原文已隐藏时该开关被忽略）。
   */
  bilingualHoverShow?: boolean;
  /**
   * 翻译服务选择（2026-10-07，对标 Readest 的「翻译服务」）。
   *
   * 取值对应 `src/translate/engine.ts` 的 `buildProviders(cfg, deps, engine)` 第三参：
   *   auto（自动：免费引擎链 + AI 兜底）/ tencent / youdao / baidu /
   *   microsoft / libretranslate / ai（强制 AI）
   * ⚠️ 注意与 `ai-settings` 里的 `bilingualStyle`（翻译提示词风格）区分，
   *    两者同名不同义，勿混。
   */
  bilingualEngine?: string;
  /** 双语目标语言（ISO-639-1，默认 "zh"） */
  bilingualTarget?: string;
  /** 译文风格：直译(default) / 简洁版(concise)。简洁版译文更短、更像学习者笔记（2026-08-31 重新启用） */
  bilingualStyle?: "default" | "concise";
  /** 隐藏译文集合（2026-08-31）：bookId → 已隐藏段落指纹(segHash)数组，关闭/重开双语后保持隐藏 */
  bilingualHidden?: Record<string, string[]>;
  /** 译文字号（em 倍数，相对正文；默认 0.70；思源 CJK 字体大，0.70≈书籍字体的 0.90；2026-08-28） */
  translationFontSize?: number;
  /**
   * 预取分节数（整数 0–4，默认 2）：渐进窗口与注入闸门共用的「当前 + N 分节」。
   * 2026-09-05 更名与复活：R6 新运行时重新消费它（此前「窗口页数」UI 改了无效）；
   * 值越大翻页等待越少但消耗额度越快。
   */
  bilingualPrefetchPages?: number;
  /** 双语调试信息：译文块显示引擎与 Token 明细（默认关，替代原写死的 DEBUG_BILINGUAL 常量；2026-08-30） */
  bilingualDebug?: boolean;
  /** 双语默认模式：点击「双语」时如何翻译
   *  - "ask"        （默认）弹窗询问「整书预翻译 / 渐进式」
   *  - "whole-book" 直接整书预翻译（后台填充缓存）
   *  - "progressive" 直接渐进式（当前页 + N 页窗口，翻页自动补译）
   *  2026-08-31 Phase 4：独立「双语翻译设置」Tab 的全局默认行为。 */
  bilingualDefaultMode?: "ask" | "whole-book" | "progressive";
  /** 双语源语言（ISO-639-1，默认 "en"；英文书为主，亦支持 "auto"/"ja"/"fr"/...） */
  bilingualSourceLang?: string;
  /** 渐进式：翻页自动补译当前窗口（默认 true） */
  bilingualProgressiveAuto?: boolean;
  /** 整书预翻译：边译边显示译文（默认 true；关则纯后台缓存，不注入 DOM） */
  bilingualRealtimePreview?: boolean;
  /**
   * 失败自动重试（默认 true）：翻译失败的段落按 5s→30s 退避最多重试 2 次。
   * 关闭后失败段不再自动重试（等下一轮翻页窗口自然重试）。2026-09-05 新增。
   * （2026-09-05 删除了 bilingualAlertRatio：R6 换运行时后无消费方，
   *   用量告警统一由监督中心 aiTokenAlertRatio 承担。）
   */
  bilingualRetry?: boolean;
  /* 2026-08-31：原 bilingualV2Enabled 开关已删除——v1（bilingual.ts）移除后，
   * v2 兄弟节点渲染成为唯一实现，无需再灰度切换。 */
  /** 段落悬停高亮：鼠标悬停段落时轻微底色（默认开，2026-08-28 增强项） */
  /* ---- 2026-08-31 Phase 2：译文归档到思源 SQLite ---- */
  /** 是否把译文同步写进思源笔记（可搜索 / 可 SQL 查询 / 随思源同步）。
   *  关闭时译文只存在插件自己的 JSON 缓存里。默认关闭——在用户思源里建文档是
   *  写入操作，需用户明确启用。 */
  translationArchiveEnabled?: boolean;
  /** 译文归档文档 ID（由 ensureTranslationArchiveDoc 自动创建并回填，一般无需手改） */
  translationArchiveDocId?: string;
  /* ---- 2026-09-01 笔记文档绑定：阅读摘录 / 书图谱 发送目标（替代写死的 /REword 路径） ---- */
  /** 阅读摘录绑定目标文档 ID：发送摘录时 append 到此文档 */
  excerptDocId?: string;
  /** 阅读摘录绑定文档标题（仅展示用） */
  excerptDocTitle?: string;
  /** 阅读摘录绑定文档所在笔记本 ID */
  excerptNotebookId?: string;
  /** 书图谱绑定目标文档 ID：导出书图谱时按书名去重 append 到此文档 */
  bookGraphDocId?: string;
  /** 书图谱绑定文档标题（仅展示用） */
  bookGraphDocTitle?: string;
  /** 书图谱绑定文档所在笔记本 ID */
  bookGraphNotebookId?: string;
  /* ---- 2026-08-29 PDF 显示设置（仅 PDF 书生效，对齐 Obsidian PDF++ 阅读菜单） ---- */
  /** PDF 视图模式：单页 / 双页 / 书籍（映射 foliate spread: none/both/portrait） */
  pdfViewMode?: "single" | "double" | "book";
  /** PDF 滚动方向：垂直 / 水平（仅「滚动」模式生效；映射 foliate scroll-direction） */
  pdfScrollDir?: "vertical" | "horizontal";
  /** PDF 反色 / 暗色：canvas 级 pageColors 反色，独立于阅读器通用主题 */
  pdfInvert?: boolean;
  /** 2026-09-04 P2：PDF 文本标注类型开关（精简聚焦，仅保留 3 类） */
  pdfAnnotHighlight?: boolean;  // 高亮（背景标注）
  pdfAnnotUnderline?: boolean;  // 直线段 / 波浪线（下划线类）
  pdfAnnotAnnotate?: boolean;   // 带批注内容的气泡
  /** 文本设置（2026-08-24 新增） */
  text: ReaderTextSettings;
  /** 段落设置（2026-08-24 新增） */
  paragraph: ReaderParagraphSettings;
  /** 页面布局（2026-08-24 新增） */
  layout: ReaderLayoutSettings;
  /** 笔记插入（2026-08-24 新增） */
  note: ReaderNoteSettings;
}

export const READER_DEFAULT_SETTINGS: ReaderSettings = {
  fontSize: 17,
  // 2026-10-07：默认跟随思源字号 —— 首次安装时用户什么都没配，
  // 与思源正文保持一致是最合理的默认（且拖一次滑块就会自动转为「自定义」）。
  fontSizeSync: true,
  // 2026-10-06 设置弹窗补齐：最小字号（Readest 面板有此项）。用于图片说明/脚注等小字兜底，
  // 避免书籍里的小字被整体放大到跟正文一样大。缺省取正文字号 −2，下限 10。
  minFontSize: 15,
  lineHeight: 1.7,
  // 2026-12-01：默认档从「白底」改为「跟随主题」。
  // 理由：绝大多数用户希望书页与思源界面同色（Neo 用户尤其明显），
  // 而旧默认（白底 + 隐式跟随）其实一直在跟 —— 只是没有入口、也回不去。
  theme: "follow",
  // 2026-10-07：明暗模式独立成字段。默认 auto = 跟随思源/系统，
  // 这是绝大多数用户想要的行为（跟宿主走），且**不影响配色**。
  themeMode: "auto",
  lineWidth: "normal",
  flow: "paginated",
  // 2026-10-09：turnStyle / turnAnimated 字段已随 UI 一并删除，
  // 翻页固定走 foliate 朴素推移（turn-style="" + animated 属性），无设置项。
  fontMode: "follow-siyuan",
  // 2026-10-06 设置弹窗补齐：段落级排版开关（对齐 Readest「两端对齐」「断字」）
  //
  // 2026-10-07 修正：textAlign 由false 改**true**。
  // 此前它是**完全死设置**（执行层硬编码 `text-align: justify`），
  // 所以「实际观感一直是两端对齐」，而这个 false 只是个从不生效的假象。
  // 现在真正接上线后，默认必须与实际观感一致 = true，
  // 否则老用户一升级就会突然变成顶格（观感突变，且他从没主动要求过）。
  // hyphenate 保持 false：断字对中文书无意义，仅西文书按需开启。
  textAlign: true,
  hyphenate: false,
  // 2026-10-06 设置弹窗补齐：夜间阅读痛点两项
  invertImagesInDark: false, // 深色主题下图片反色
  overrideBookColor: false, // 覆盖书籍自带配色
  // 2026-11-01 拉丁/中文分工（对标 Readest）：
  //   衬线/无衬线两槽改为**西文首选**（Readest 默认 serifFont='Bitter'/sansSerifFont='Roboto'，
  //   都是真·拉丁字体）。此前默认本身就是中文字体（衬线=霞鹜文楷 / 无衬线=苹方）⇒
  //   英文正文被中文字体的**拉丁字形**接管（宽、圆、字腔扁），这是英文观感不如
  //   Readest 的首要原因。
  //   中文改由「中文字体」槽（defaultCJKFont）承担：浏览器**按字符逐个回退**，
  //   拉丁字符命中西文首选、汉字落到中文槽 —— 天然分离，无需两套排版。
  //   ⚠️ 存量设置档靠 _migrateFontChain 迁移（把旧默认的中文字体搬进中文槽）。
  defaultFontFamily: "serif",
  serifFont: "Georgia",
  sansSerifFont: "Helvetica Neue",
  monospaceFont: "Fira Code",
  defaultCJKFont: "",
  overridePublisherFont: true,
  overrideBookFontSize: true,
  overrideBookLayout: true,
  autoTypography: false,
  verticalWriting: false,
  verticalPunctuation: true,
  focusMode: false,
  // 2026-10-08 行为 Tab：划词工具栏默认开（= 既有行为），
  // 「搜索」按钮默认关（加了会让原本 6 项的横向工具栏变挤）；
  // 导出目标默认剪贴板（= 既有 exportAnnots 的行为）。
  selToolbarEnabled: true,
  // 2026-10-24：滚轮翻页默认开（分页模式）。
  // 2026-12-07：连续滚动模式下滚轮不再是「交给原生」—— 原生根本收不到
  // （wheel 不跨 iframe 边界），改为插件转发，与分页模式的滚轮翻页互斥。
  wheelPageTurn: true,
  // 2026-12-07：滚动条默认**不常显**（只在滚动时浮现、停 1 秒淡出）。
  // 有用户明确反馈亮灰滚动条压在书页右缘影响观感；习惯看滚动条判断剩余长度的
  // 用户可自行打开（设置 → 行为 → 阅读与翻页 → 显示滚动条）。
  scrolledScrollbar: false,
  // 2026-11-06：触屏左右点按翻页默认开（既有行为），关掉后只保留中心开合上下栏。
  // 2026-12-06 改为**默认关**：触屏点按的默认语义改成「点正文即开合上下栏」，
  // 用户明确要求「点屏幕出现、再点收起」（原来只能点顶栏小圆点，手机上很难找）。
  // 开启本项才恢复左右 1/3 分区翻页；由 migrateTapZoneTurnDefault() 做一次性迁移。
  tapZoneTurn: false,
  // 2026-11-06：中心点击是第二模式，默认关 —— 主入口是顶部中央的小圆点。
  centerTapChrome: false,
  selSearchEnabled: false,
  // 2026-12-08：Shift + 悬浮预览批注默认开 —— 不改变点击行为，
  // 不干扰 Option 取词；觉得误触的用户可在「行为 → 注释工具」关掉。
  noteHoverPeek: true,
  exportTarget: "clipboard",
  exportDocId: "",
  exportDocTitle: "",
  exportNotebookId: "",
  exportNotebookName: "",
  autoNotebookId: "",
  autoNotebookName: "",
  autoArchivePath: "阅读手札",
  // 2026-10-10 列表化收敛：自动建档兜底默认开启（配了锚点即生效）。
  autoArchiveEnabled: true,
  exportTemplate: "",
  exportTemplatePreset: "",
  // 2026-10-08 词典：查词弹窗的**默认**数据源（offline=离线词典 / online=海词）。
  //
  // 🔴 这不是「在线兜底」开关，而是**默认落在哪个源**——
  //   弹窗内已有 🌐 按钮可在两者间即时切换（2026-09-07 起就有），
  //   但 `dictPopupMode` 原先只是内存里的一个 `let` 变量，**刷新页面就回到 offline**。
  //   本字段把它持久化，让「我习惯用海词查生僻词」这个偏好能留住。
  //
  // 为什么默认 offline：离线词典是用户自己装的、确定可用；
  // 在线每次划词都要等网络（Readest 的注释明确警告过这一点）。
  dictDefaultSource: "offline",
  // 在线词典开关（2026-10-08）。关掉后🌐 按钮不可用、弹窗不发起任何网络请求。
  // 与 dictDefaultSource 分开的原因：用户可能想「留个🌐 以备不时之需」，
  // 但默认仍走离线 —— 这两个诉求不该被一个开关绑死。
  onlineDictEnabled: true,
  bilingual: false,
  // 2026-10-07 对标 Readest 新增的三个字段（默认值必须给，否则面板读到 undefined 会崩）
  bilingualShowSource: true,   // 默认显示原文（关掉后只看译文）
  bilingualHoverShow: false,   // 译文常显；开启后改为悬停显形（无重排）
  bilingualEngine: "auto",      // 自动：免费引擎链 → AI 兜底
  bilingualTarget: "zh",
  bilingualStyle: "default",
  translationFontSize: 0.62,
  bilingualPrefetchPages: 2,
  bilingualDebug: false,
  // 2026-08-31 Phase 4：双语「独立设置 Tab」全局默认行为
  bilingualDefaultMode: "ask",
  bilingualSourceLang: "en",
  bilingualProgressiveAuto: true,
  bilingualRealtimePreview: true,
  bilingualRetry: true,
  // 2026-08-31 Phase 2：译文归档默认关闭（会在用户思源里建文档，需明确启用）
  translationArchiveEnabled: false,
  translationArchiveDocId: "",
  excerptDocId: "",
  excerptDocTitle: "",
  excerptNotebookId: "",
  bookGraphDocId: "",
  bookGraphDocTitle: "",
  bookGraphNotebookId: "",
  pdfViewMode: "single",
  pdfScrollDir: "vertical",
  pdfInvert: false,
  pdfAnnotHighlight: true,
  pdfAnnotUnderline: true,
  pdfAnnotAnnotate: true,
  text: {
    fontWeight: 400,
    letterSpacing: 0,
    wordSpacing: 0,
  },
  paragraph: {
    paragraphSpacing: 0.8,
    textIndent: 0,
  },
  layout: {
    // 2026-10-07 真机反馈「正文离上下边框太近，看着费劲」：
    //   原 16px（对齐 Readest 的左右边距）被误用成了上下边距。
    //   Readest 的 0.12.12 `DEFAULT_BOOK_LAYOUT` 是 **上下 44 / 左右 16**
    //   （上下本就该比左右宽裕 —— 视线纵向扫行，起止留白决定呼吸感）。
    //   2026-10-07 二次校准：32 → **44**（直接对齐 Readest 的 44）。
    //   32 是在「未知真机观感」时的保守取值，实测后确认仍偏挤：
    //   **分页模式下每页都撑满栏高、行数固定** ⇒ 末行到框线的距离
    //   就等于 marginBottomPx，32px 在缩略图上折合约 3px，肉眼看「几乎没有」。
    //   ⚠️ 老档通过 _migrateMargins 迁移（判定含 16 / 32 / 44 三档）。
    //
    // 2026-10-08 顶栏浮层化后**上边距再降到 24**：
    //   首行距顶从「顶栏占位 36 + 上边距 32 = 68px」变成「只有上边距 32px」——
    //   浮层化本身已经把文字靠近了 36px，但 32 仍偏松。
    //   收到 24 的两个理由：
    //   ① 阅读感：纵向起止的留白决定呼吸感，32 在缩略图上折合约 3px，肉眼看「几乎没有」；
    //   ② 几何：收起态顶栏只剩一个小圆点，其命中区高度被 clamp 到
    //      `min(28, marginTopPx - 4)`（Readest #4977/#5427：触发区压过正文顶边
    //      会吞掉第一行的划词与点击）⇒ 上边距 ≥28px 时圆点恒为满命中区，24 也够用。
    //   ⚠️ 必须与 LAYOUT_PRESETS.normal.top 保持一致（有测试锁住），
    //   否则用户点一下「正常」预设就会把刚调好的上边距打回旧值。
    marginTopPx: 24,
    marginBottomPx: 44,
    marginLeftPx: 16,
    marginRightPx: 16,
    // 2026-12-01：出厂页宽 75 → **80**，与「标准」预设重新对齐。
    //   上一版（v0.11.9）为让所有人耳目一新，把出厂 + 存量都强制成 75；
    //   这一版把三档重新划成 95 / 80 / 75，标准档回到 80。
    //   ⚠️ 存量档**不再二次强制迁移**：已落在 75 的用户就是「宽松」档，
    //   那是合法档位而不是脏数据，再去改一次等于推翻用户刚适应的比例。
    widthPct: 80,
    widthMode: "pct",
    fixedWidthPx: 720,
    columnGapPx: 16,
    columnCount: 1,
    // 2026-10-08 新增：foliate 的栏数上限。默认 2 = foliate 原生 #top 样式里的值，
    // 不改变既有观感；暴露成设置项才能实现「窄列 + 多栏」。
    maxColumnCount: 2,
    showHeader: true,
    showFooter: true,
    showProgress: true,
    progressStyle: "fraction",
    referencePageCount: 0,
    showCurrentTime: false,
    use24Hour: false,
    followSiyuanMargin: false,
    restoreTabsOnLaunch: true,
    // 2026-12-02 左侧功能竖条（原型 docs/2026-12-02/side-rail-demo.html）：
    //   出厂开——这是这一版的主视觉；老档合并默认值后同样打开（用户的旧档
    //   没有这几个键，`{...DEFAULTS.layout, ...data.layout}` 会补上 true）。
    railEnabled: true,
    progressHairline: true,
    railCollapsed: false,
    railDock: "left",
    railOffset: 0.5,
  },
  note: {
    insertPosition: "doc",
    templatePreset: "simple",
    // 2026-08-29：末行 {{link}} = 回跳原书的深链（siyuan://plugins/…），在思源文档里
    // 点击即打开该书并定位到摘录处。此前该变量恒为空串，模板里等于没有这个功能。
    linkFormat:
      "> {{text}}\n>\n> ——《{{bookTitle}}》{{author}} · {{chapter}}\n\n{{note}}\n\n{{link}}",
    tagPresets: "未分组\n生词\n句法\n文化\n逻辑",
    // 2026-12-12：出厂带链接（老档没有这个键，合并默认值后同样是 true）；
    // 不想要的人到「设置 → 模板定制 → 附带回原文链接」关掉。
    attachLink: true,
  },
};

/**
 * 字体来源预设（2026-10-07 从四档砍到两档）。
 *
 * ## 为什么砍掉「分类」与「系统默认」
 * 原先四档 `follow-siyuan / custom / system / classified` 并列在一个控件里，
 * 但它们**不是同一维度**：
 *   · 跟随思源 / 自定义 / 系统默认 → 「字体从哪来」（三选一，互斥）
 *   · 分类                      → 「接管之后怎么分工」（衬线/无衬线/等宽各走哪条链）
 * 把两个维度塞进一个 segmented，用户只能靠试错理解，是「设置看不懂」的根因。
 *
 * 现在：来源只有两档，字族分配下沉为「自定义」态下的分组（schema 用 showIf 控制）。
 *
 * - `system`（系统默认 = 不接管字体）已删：与「覆盖书籍字体」开关语义重叠，
 *   且真用到它的用户极少。**字段保留在 ReaderFontMode 类型里不做迁移**，
 *   老设置档里存着 "system" 也不会读出 undefined（执行层已不再消费该值）。
 */
export const FONT_MODE_PRESETS: Record<"follow-siyuan" | "custom", { label: string; hint: string }> = {
  "follow-siyuan": { label: t("跟随思源"), hint: t("使用思源笔记当前的字体（含字体插件/主题）") },
  custom: { label: t("自定义"), hint: t("分别指定衬线 / 无衬线 / 等宽 / 中文四条字体链") },
};

/** 正文默认链（Readest「默认字体」） */
export const DEFAULT_FONT_FAMILY_PRESETS: Record<
  ReaderDefaultFontFamily,
  { label: string; hint: string }
> = {
  serif: { label: t("衬线字体"), hint: t("笔画末端有饰线，长文阅读更省力，适合小说/文学") },
  "sans-serif": { label: t("无衬线字体"), hint: t("笔画均匀简洁，小字号更清晰，适合技术/新闻") },
};

/* ================= 分类字体候选池（2026-08-28，参考 Readest services/constants.ts） =================
 * 排序原则：思源笔记常用字体 → macOS → Windows → 跨平台开源 → 通用兜底。
 * 静态预设覆盖主流场景；未命中的字体浏览器自动跳过，由链尾 CJK 兜底栈接管。
 * 2026-10-14 方案 A：用 document.fonts 动态枚举 + 合并到 Svelte store，下拉自动更新。
 *
 * 2026-11-01 拉丁/中文分离（Readest 对标）：
 *   此前衬线池 10 个中文 + 3 个西文、无衬线池 6 个中文 + 5 个西文，且**默认值本身
 *   就是中文字体**（衬线=霞鹜文楷 / 无衬线=苹方）。后果：英文正文被中文字体的
 *   拉丁字形接管（霞鹜文楷的拉丁是宽/圆的 Lato 系）——实测这是英文观感不如
 *   Readest 的**首要原因**（Readest 默认 serifFont='Bitter'，真·拉丁衬线）。
 *   ⇒ 衬线/无衬线两槽改为**西文优先**，中文集中到「中文字体」槽（defaultCJKFont）。
 *   浏览器按**字符**逐个回退：拉丁字符命中西文首选，中文字符落到中文槽 —— 天然分离。
 */

/** 西文衬线候选池（英文正文首选；2026-11-01 与中文池分离） */
export const SERIF_LATIN_PRESETS: string[] = [
  "Georgia",
  "Times New Roman",
  "Literata",
  "Merriweather",
  "Charter",
  "Iowan Old Style",
  "Baskerville",
  "Hoefler Text",
  "Palatino",
  "Cambria",
  "Constantia",
  "PT Serif",
  "Source Serif 4",
  "EB Garamond",
];

/** 中文字体衬线候选池（衬线链尾部兜底；只放**可能真实存在**的中文族名） */
export const CJK_SERIF_PRESETS: string[] = [
  "Source Han Serif SC VF",
  "Source Han Serif SC",
  "Source Han Serif CN",
  "Noto Serif CJK SC",
  "Noto Serif SC",
  "Songti SC",
  "STSong",
  "霞鹜文楷",
  "LXGW WenKai",
  "LXGW WenKai Screen",
  "宋体",
  "SimSun",
];

/**
 * 衬线字体下拉候选池 —— **只含西文**（2026-11-13 收敛）。
 *
 * 旧实现 = 西文池 + 中文池合并（23 项）。实测后果：西文衬线字体没有汉字字形，
 * 汉字一路回退到链里第一个有汉字的字体 ⇒ 23 个选项里 22 个的中文渲染逐像素相同，
 * 用户看到的就是「选什么都没反应」。
 * 中文现在只有一个入口：「中文字体」槽（含两款内置字体）。职责不再重叠。
 */
export const SERIF_FONT_PRESETS: string[] = [...SERIF_LATIN_PRESETS];

/** 西文无衬线候选池（英文正文首选；2026-11-01 与中文池分离） */
export const SANS_SERIF_LATIN_PRESETS: string[] = [
  "Helvetica Neue",
  "Helvetica",
  "Arial",
  "Roboto",
  "Open Sans",
  "Noto Sans",
  "PT Sans",
  "Segoe UI",
  "Verdana",
  "Tahoma",
];

/**
 * 中文字体无衬线候选池（无衬线链尾部兜底）。
 *
 * ⚠️ 实测（Chrome + macOS）：本地化族名 `苹方` **不生效** —— 只有 `PingFang SC` 能被
 * CSS 匹配到（同一个字体，两个名字，Chrome 只认后者）。链里写 `苹方` 会静默跳过，
 * 于是「选了苹方却显示成宋体」。故池里只留 `PingFang SC`。
 * Windows 的 `微软雅黑` 反之是可用的（DirectWrite 暴露本地化族名），保留。
 */
export const CJK_SANS_SERIF_PRESETS: string[] = [
  "Source Han Sans SC VF",
  "Source Han Sans SC",
  "Source Han Sans CN",
  "Noto Sans CJK SC",
  "Noto Sans SC",
  "PingFang SC",
  "Hiragino Sans GB",
  "Heiti SC",
  "Microsoft YaHei",
  "微软雅黑",
  "黑体",
  "SimHei",
];

/** 无衬线字体下拉候选池 —— **只含西文**（同 SERIF_FONT_PRESETS 的收敛理由） */
export const SANS_SERIF_FONT_PRESETS: string[] = [...SANS_SERIF_LATIN_PRESETS];

/** 等宽链候选池（代码块 / <pre> / <code> 专用） */
export const MONOSPACE_FONT_PRESETS: string[] = [
  "Fira Code",
  "JetBrains Mono",
  "Source Code Pro",
  "SF Mono",
  "Menlo",
  "Monaco",
  "Consolas",
  "Courier New",
  "Noto Sans Mono CJK SC",
];

/**
 * 中文字体下拉的**展示分组**（2026-11-13 三次收敛，用户定版：中文留 8 项）。
 *
 * 上一版靠「别名组 + 像素去重」做减法，结果是**机器相关、且不稳定**：
 * 同一个族名在不同平台/不同 Chrome 版本下指纹可能略有差异，收敛结果就在 6～11 项之间飘。
 * 用户要的是「只留真正分得开的那几个」，所以改成**白名单式**：
 * 这里列出的组就是下拉的最终内容，每组只出一个族名（组内第一个本机存在的）。
 * 不在表里的族名一律不显示 —— 包括 `Hiragino Sans GB`（与苹方几乎分不出）、
 * 系统版思源宋/黑（与内置款重复）、以及 `微软雅黑`（无衬线风格已被内置思源黑体覆盖）。
 *
 * 为什么是一个组里放多个名字：同一款字体在 macOS / Windows / 思源内核清单里
 * 叫法不同（`Songti SC` / `宋体` / `SimSun`），组内按优先级取第一个**本机有**的，
 * 这样一份配置三个平台都能落到正确的那款，且下拉里只出现一行中文标签。
 */
export const CJK_VISIBLE_GROUPS: { label: string; names: string[] }[] = [
  // 内置两款单独处理（排在建制最前、带「· 内置」后缀），这里放的是它们的
  // 系统等价名：装了系统版思源宋/黑时，内置款吸收它们，不再多出一行。
  {
    label: "思源宋体",
    names: [
      BUILTIN_SERIF.id,
      "Source Han Serif SC VF",
      "Source Han Serif SC",
      "Source Han Serif CN",
      "Noto Serif CJK SC",
      "Noto Serif SC",
      "思源宋体",
    ],
  },
  {
    label: "思源黑体",
    names: [
      BUILTIN_SANS.id,
      "Source Han Sans SC VF",
      "Source Han Sans SC",
      "Source Han Sans CN",
      "Noto Sans CJK SC",
      "Noto Sans SC",
      "思源黑体",
    ],
  },
  // 楷书（瘦长秀气，阅读观感最「软」的一款）
  { label: "霞鹜文楷", names: ["霞鹜文楷", "LXGW WenKai", "LXGW WenKai Screen"] },
  // 宋体：mac 的叫法在前，Windows 的「宋体/SimSun」在后 —— 各平台各自命中
  { label: "宋体", names: ["Songti SC", "STSong", "华文宋体", "宋体", "SimSun"] },
  // 楷体：`华文楷体` 是 macOS 的本地化名，与 `Kaiti SC`/`STKaiti` 同一款（实测 0.0% 差异）
  { label: "楷体", names: ["Kaiti SC", "STKaiti", "华文楷体", "楷体", "KaiTi"] },
  { label: "仿宋", names: ["STFangsong", "华文仿宋", "仿宋", "FangSong"] },
  { label: "苹方", names: ["PingFang SC", "苹方"] },
];

/**
 * 中文字体下拉候选（系统字体部分）—— 由展示分组展开而来。
 *
 * 保留这个导出是因为布局/链构建模块把它当作「中文族池」使用；
 * 内容与 `CJK_VISIBLE_GROUPS` 保持一致，避免两处名单打对不上。
 */
export const CJK_FONT_PRESETS: string[] = CJK_VISIBLE_GROUPS.flatMap((g) => g.names);

/* ================= 动态字体枚举（2026-10-14 方案 A） =================
 * 用户反馈下拉字体太少。根因：以上 4 个数组是硬编码预设，不反映用户已安装的系统字体 /
 * 思源字体插件注入的字体。修复：
 *   1. 用 document.fonts.forEach() 枚举所有已注册 FontFace 的 family 名；
 *   2. 合并到预设数组 + 去重 + 保持预设优先序；
 *   3. 结果写入 Svelte writable store，RowControl.svelte 的 optionsFrom 响应式消费，
 *      下拉自动更新（无需重新渲染整个设置面板）。
 * 调用时机：设置面板 mount 后立即读一次（微任务），再等 document.fonts.ready 后读一次，
 *           并监听 document.fonts loadingdone 事件以覆盖面板打开期间的增量加载。
 */

/**
 * 是否应从动态枚举中剔除的「非阅读字体」（2026-10-14 方案 1）。
 * 思源主文档的 document.fonts 里混着大量 UI 用途字体：图标字体（fcicons / Symbola /
 * Font Awesome / Material Icons…）、emoji 回退字体、KaTeX 数学字体。它们不是正文字体，
 * 出现在阅读字体选择器里既无意义、又把列表撑得过长（原生 select 弹层超长后滚动会卡死）。
 * 这里按族名（去引号、转小写）做前缀/包含匹配过滤。
 */
export function isNonReadingFontFamily(family: string): boolean {
  const f = String(family || "").replace(/^["']|["']$/g, "").trim().toLowerCase();
  if (!f) return true;
  // 数学字体：KaTeX_Main / KaTeX_AMS / STIX...
  if (f.startsWith("katex")) return true;
  // emoji 回退：Apple Color Emoji / Noto Color Emoji / Emojis / Twemoji...
  if (f.includes("emoji")) return true;
  // 图标 / 符号字体
  const iconExact = [
    "fcicons", "symbola", "b-icon", "b3-icons", "iconfont", "feather",
    "lucide", "tabler icons", "phosphor", "remixicon",
  ];
  if (iconExact.includes(f)) return true;
  if (
    f.includes("font awesome") || f.startsWith("fontawesome") ||
    f.includes("material icons") || f.includes("material-icons") ||
    f.includes("material symbols")
  ) return true;
  return false;
}

/** 从 document.fonts 枚举所有已注册字体族名（去重、过滤掉图标/emoji/数学等非阅读字体） */
export function enumerateAvailableFontFamilies(doc?: Document): string[] {
  const d = doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!d) return [];
  const out: string[] = [];
  try {
    const fonts: any = (d as any).fonts;
    if (fonts && typeof fonts.forEach === "function") {
      fonts.forEach((face: any) => {
        const family = face?.family;
        if (family && typeof family === "string" && !out.includes(family) && !isNonReadingFontFamily(family)) {
          out.push(family);
        }
      });
    }
  } catch (__swallowErr) { logSwallow(__swallowErr, "reader-settings.ts · enumerateAvailableFontFamilies", "debug"); }
  return out;
}

/** 将动态枚举结果合并到预设数组：去重 + 保持预设优先序 */
function mergeDynamicWithPresets(presets: string[], dynamic: string[]): string[] {
  const seen = new Set(presets);
  const result = [...presets];
  for (const f of dynamic) {
    if (!seen.has(f)) {
      seen.add(f);
      result.push(f);
    }
  }
  return result;
}

/* ================= 字体下拉选项（2026-11-13 重构） =================
 *
 * 旧实现是 `string[]`，且「衬线字体」= 西文池 + 中文池合并 → 23 项里 22 项的中文
 * 渲染结果逐像素相同（用户反馈「选什么都没反应」）。
 * 现在的三个改动：
 *   ① 西文槽只列西文（SERIF_FONT_PRESETS / SANS_SERIF_FONT_PRESETS 收窄）；
 *   ② 选项带上「本机是否真有这个族」的信息，没装的标 `· 未安装`；
 *   ③ 中文槽前两项是内置字体（思源宋体 / 思源黑体），永远可选。
 *
 * 判定「有」的两个来源：
 *   · 内核 `/api/system/getSysFonts`（思源外观设置同一份数据，含别名）→ 系统字体；
 *   · `document.fonts` 已注册 face → 网页字体（霞鹜文楷这类思源字体插件注入的，
 *     没装到系统但**确实可用**，必须算「有」，否则会把能用的选项误标成未安装）。
 */

export interface FontOption {
  value: string;
  label: string;
}

/** 族名比较键：去引号、去空白、转小写（`"LXGW WenKai"` ≡ `LXGWWenKai`） */
function fontKey(name: string): string {
  return String(name || "").replace(/["']/g, "").replace(/\s+/g, "").toLowerCase();
}

/** 别名里混着的**样式名**（不是族名），参与匹配会让判定失真 */
const STYLE_ALIAS_RE =
  /^(regular|bold|italic|oblique|light|medium|thin|black|heavy|semibold|book|normal|常规|常规体|粗体|细体|中等|中黑|中粗体|特黑|黑体|纤细体|极细体|标准体)$/;

/**
 * 去掉显示名尾部的样式词：`宋体-简 常规体` → `宋体-简`，`苹方-简 中粗体` → `苹方-简`。
 *
 * 为什么要它：内核的 `aliases` 只有 PostScript 名与部分中文名，
 * `微软雅黑` 这种**本地化族名只出现在 displayName 里**；
 * 不剥样式词就会把「微软雅黑」判成未安装（而它其实能用）。
 */
function stripStyleSuffix(displayName: string): string {
  const s = String(displayName || "").trim();
  if (!s) return "";
  const tail = s.split(/\s+/).pop() || "";
  const head = s.slice(0, Math.max(0, s.length - tail.length)).trim();
  if (head && STYLE_ALIAS_RE.test(tail.toLowerCase())) return head;
  return s;
}

/** 内核系统字体索引；`null` = 尚未取到 → 一律不判「未安装」（宁可少标不可误标） */
let sysFontKeys: Set<string> | null = null;

/**
 * 用内核清单建立索引（`getSysFonts()` 的结果）。
 * 传空数组 / null 表示接口不可用：保持 `null`，不做任何未安装标记。
 */
export function setSysFontInventory(
  faces: { family: string; displayName?: string; aliases?: string[] }[] | null | undefined
): void {
  if (!faces || !faces.length) return;
  const keys = new Set<string>();
  const add = (raw?: string) => {
    const k = fontKey(raw || "");
    if (k && !STYLE_ALIAS_RE.test(k)) keys.add(k);
  };
  for (const f of faces) {
    add(f.family);
    // displayName 是**本地化族名**的唯一来源（微软雅黑 / 宋体-简），必须收
    add(f.displayName);
    add(stripStyleSuffix(f.displayName || ""));
    for (const a of f.aliases || []) add(a);
  }
  sysFontKeys = keys;
}

/** 测试用：读当前索引状态（未取到 → null） */
export function getSysFontInventorySize(): number | null {
  return sysFontKeys ? sysFontKeys.size : null;
}

/**
 * 判断内核清单里是否有这个族（清单未取到 → false，交给渲染指纹判定）。
 * 只当「指纹说是回退、但内核说有」时才会用到，属于双重保险。
 */
function isKnownSystemFamily(name: string): boolean {
  if (!sysFontKeys) return false;
  const k = fontKey(name);
  return !!k && sysFontKeys.has(k);
}

/* ===== 渲染指纹（2026-11-13 二次收敛）=====
 *
 * 用户第二次反馈的核心是「很多选项点了长得一模一样」「没装的也在列表里，很离谱」。
 * 上一版只是给没装的挂 `· 未安装`，仍在列表里 —— 这次改成**直接把这类项删掉**。
 *
 * 判定不用字体清单，也不用 `document.fonts.check()`（实测它对不存在的族名同样返回
 * true：它只回答「这段 font 描述能不能渲染」，回退字体当然能）。改用最朴素也最准的
 * 办法：**用 canvas 把同一句话画出来，比对像素**。
 *
 *   · 与「本机一定不存在的族名」画出的帧相同 → 这个族名根本没生效 → 删；
 *   · 与前面某个保留项画出的帧相同     → 两者观感完全一致 → 删后者。
 *
 * 这两个判断正好对应用户说的「没用的」和「都一样的」，且跨平台自动成立。
 */

/** 拉丁样本：大小写 + 数字 + 标点，足以区分绝大多数西文字体 */
const LATIN_SAMPLE = "Hamburgefonstiv 0123 &@%";
/** 中文样本：常用字，宋/黑/楷/仿宋的差异一眼可分 */
const CJK_SAMPLE = "为什么他们坐在讲台上读书";
/** 拍「基准帧」用的族名：本机不可能存在 ⇒ 画出来的是浏览器默认回退 */
const MISSING_FAMILY = "__REword_missing_family__";
/**
 * 相似度阈值：两项的墨迹差异低于这个比例就认为是「同一款字体的两个名字」，删后者。
 *
 * 为什么不是「完全相同才删」：同一款字体装了两份（子集版 / 完整版 / 系统与用户目录各一份）
 * 时 hinting 会有细微差别，逐像素必然不同，但观感完全一致。实测参考值：
 *   Times New Roman ↔ Times 13.3%、Helvetica ↔ Arial 26.9%（不同款，应各自保留）。
 * 取 15% 正好卡在两者之间 —— 前者合并，后者不动。
 */
const SIMILAR_THRESHOLD = 0.15;
/** 位图取样步长：隔一个像素取一个（内存降到 1/4，判定精度不受影响） */
const MASK_STRIDE = 2;

let probeCtx: CanvasRenderingContext2D | null | undefined;
/** 指纹缓存：同一文档内字体不会变，避免 loadingdone 反复触发时重算 */
const fpCache = new Map<string, { hash: string; mask: Uint8Array }>();

function probeContext(): CanvasRenderingContext2D | null {
  if (probeCtx !== undefined) return probeCtx;
  probeCtx = null;
  try {
    if (typeof document === "undefined" || !document.createElement) return null;
    const c = document.createElement("canvas");
    c.width = 520;
    c.height = 64;
    probeCtx = c.getContext("2d", { willReadFrequently: true });
  } catch {
    probeCtx = null;
  }
  return probeCtx;
}

/** 把两个位图按「有墨迹的像素」算差异率，0 = 完全一致 */
function pixelDiff(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  let diff = 0;
  let ink = 0;
  for (let i = 0; i < n; i++) {
    const va = a[i];
    const vb = b[i];
    if (va > 0 || vb > 0) ink++;
    if (Math.abs(va - vb) > 24) diff++;
  }
  return ink ? diff / ink : 0;
}

/**
 * 画一次样本，同时返回指纹哈希（判「是否安装」）与位图（判「是否相似」）。
 *
 * @param suffix 追加在族名后面的兜底链（`", serif"` / `", monospace"`）。
 *               用于「这个族名到底有没有生效」的判定，见 `tookOver()`。
 */
function fingerprint(
  ctx: CanvasRenderingContext2D,
  text: string,
  family: string,
  suffix = ""
): { hash: string; mask: Uint8Array } {
  const safe = family.replace(/"/g, "");
  const key = `${safe}\u0000${text}\u0000${suffix}`;
  const hit = fpCache.get(key);
  if (hit) return hit;
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#000";
  ctx.textBaseline = "top";
  ctx.font = `32px "${safe}"${suffix}`;
  ctx.fillText(text, 2, 4);
  const d = ctx.getImageData(0, 0, w, h).data;
  let hv = 2166136261;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] > 0) {
      hv ^= (d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2];
      // 必须用 Math.imul：hv * 16777619 会超过 2^53，浮点精度丢失后
      // 结果塌缩成同一个值 —— 所有字体都会指纹相同。
      hv = Math.imul(hv, 16777619) >>> 0;
    }
  }
  // 位图只取 alpha 通道，且隔点取样：判相似度够用，内存降到 1/4
  const mask = new Uint8Array(Math.ceil(w / MASK_STRIDE) * Math.ceil(h / MASK_STRIDE));
  let m = 0;
  for (let y = 0; y < h; y += MASK_STRIDE) {
    for (let x = 0; x < w; x += MASK_STRIDE) {
      mask[m++] = d[(y * w + x) * 4 + 3];
    }
  }
  const probe = { hash: hv.toString(36), mask };
  fpCache.set(key, probe);
  return probe;
}

/**
 * 这个族名有没有**真的接管渲染**（判定「是否安装」的第二个证据）。
 *
 * 原理：拿同一个样本渲两次，族名后面分别挂 `serif` 和 `monospace` 两个通用族。
 *   · 族名存在  → 两次都由它渲染 → 两张图一模一样；
 *   · 族名不存在 → 各自回退到 serif / monospace → 两张图不同。
 *
 * 为什么需要它：光看「和基准帧一不一样」有个盲点 —— 若某个族正好就是浏览器的
 * **默认回退字体**（macOS 上的苹方就是），它渲出来的图和「不存在的族名」完全相同，
 * 会被误判成未安装。实测就是苹方从下拉里消失。两个证据都指向「没有」才算没有。
 */
function tookOver(ctx: CanvasRenderingContext2D, text: string, family: string): boolean {
  return (
    fingerprint(ctx, text, family, ", serif").hash ===
    fingerprint(ctx, text, family, ", monospace").hash
  );
}

/**
 * 过滤 + 去重：只返回「本机真的能变出不同样子」的项。
 *
 * @param items  `value` 是存进设置的值；`render` 是真正拿去渲染的族名
 *               （内置字体两者不同：value 是 `__builtin_serif__`，render 是 woff2 的族名）
 * @param sample 比对「是否重复」用的样本（西文槽用拉丁串，中文槽用中文串）
 */
function renderableValues(
  items: { value: string; render?: string }[],
  sample: string
): string[] {
  const ctx = probeContext();
  // 无 canvas（Node 测试 / 极端环境）→ 不做判断，保留全部，宁可多不可少
  if (!ctx) return items.map((i) => i.value);

  // 「不存在」要三个样本**同时**与基准帧相同才成立。
  // 只看一个样本会误杀：macOS 上「不存在的族名」渲染汉字用的就是 PingFang SC，
  // 单看中文帧的话 PingFang SC 自己会被判成「未安装」。
  const base = {
    main: fingerprint(ctx, sample, MISSING_FAMILY),
    latin: fingerprint(ctx, LATIN_SAMPLE, MISSING_FAMILY),
    cjk: fingerprint(ctx, CJK_SAMPLE, MISSING_FAMILY),
  };
  const kept: { value: string; mask: Uint8Array }[] = [];
  const out: string[] = [];
  for (const item of items) {
    const render = (item.render ?? item.value).replace(/"/g, "");
    const probe = fingerprint(ctx, sample, render);
    // 两个证据都指向「没有」才算没有 —— 只看「和基准帧相同」会把默认回退字体
    // （macOS 的苹方）误杀，只看兜底链差异则可能在部分平台上漏判。
    const missing =
      probe.hash === base.main.hash &&
      fingerprint(ctx, LATIN_SAMPLE, render).hash === base.latin.hash &&
      fingerprint(ctx, CJK_SAMPLE, render).hash === base.cjk.hash &&
      !tookOver(ctx, sample, render);
    const builtin = item.value.startsWith("__builtin_");
    if (missing) {
      // 画出来和「不存在的字体」一模一样 = 本机没有这个族。
      // 例外：内置字体此刻可能还没加载完（face 未注册），永远保留；
      //       内核清单确认存在的族也保留（可能只是样本里的字它没有）。
      if (builtin || isKnownSystemFamily(item.value)) out.push(item.value);
      continue;
    }
    // 与已保留项相似度过高 → 观感就是同一款，删后者。
    // 用相似度而非哈希相等：同一款字体的两份（子集/完整、系统/用户目录）hinting
    // 略有差别，逐像素必然不同，但人眼看着一模一样。
    if (kept.some((k) => pixelDiff(k.mask, probe.mask) < SIMILAR_THRESHOLD)) continue;
    kept.push({ value: item.value, mask: probe.mask });
    out.push(item.value);
  }
  return out;
}

/** 西文槽选项：预设里「本机真的有」且「彼此长得不一样」的那些 */
function latinOptionList(presets: string[]): FontOption[] {
  const kept = renderableValues(presets.map((v) => ({ value: v })), LATIN_SAMPLE);
  return kept.map((v) => ({ value: v, label: v }));
}

/**
 * 中文槽选项：自动 → 七个展示组各一项（内置宋/黑永远在最前）。
 *
 * 为什么不再用「别名组 + 像素去重」：那套办法只能保证「不重复」，
 * 保证不了「一共有几项」—— 结果会随平台和字体版本在 6～11 项之间飘，
 * 用户看到的清单每次重开面板都可能不一样。现在改成白名单：
 * **有几组就几项**，组内只取第一个本机存在的族名。
 *
 * 一个组的名字全都不可用（比如 Windows 上没有苹方）时整组消失，
 * 于是 Windows 用户看到的是 自动/思源宋体/思源黑体/宋体/楷体/仿宋（6 项），
 * macOS 用户看到 8 项 —— 都是「本机真能用」的集合。
 */
function cjkOptionList(): FontOption[] {
  // 内置两款的 `value` 是内部 id，真正拿去渲染的是 woff2 的族名，必须分开传，
  // 否则指纹判定会拿 `__builtin_serif__` 这个不存在的族名去画（虽然内置项有豁免，
  // 但这样画出来的帧没有意义，也会让它和别的项比对失真）。
  const items = CJK_VISIBLE_GROUPS.flatMap((g) =>
    g.names.map((v) => ({
      value: v,
      render: v === BUILTIN_SERIF.id ? BUILTIN_SERIF.cssFamily : v === BUILTIN_SANS.id ? BUILTIN_SANS.cssFamily : undefined,
    }))
  );
  const available = new Set(renderableValues(items, CJK_SAMPLE));
  const out: FontOption[] = [
    // 值用空串（历史默认值）：`resolveCjkFamily()` 把空串和 `__auto__` 都当自动，
    // 用空串可以让老设置档直接回显，不必写迁移。
    { value: "", label: t("自动（衬线→思源宋体 · 无衬线→思源黑体）") },
  ];
  for (const group of CJK_VISIBLE_GROUPS) {
    // 组内顺序即优先级：mac 上 `Songti SC` 命中，Windows 上才轮到 `宋体`
    const hit = group.names.find((name) => available.has(name));
    if (!hit) continue;
    const builtin = hit.startsWith("__builtin_");
    out.push({
      value: hit,
      // 系统字体用中文标签（`Songti SC` 这种名字对用户没有信息量），
      // 内置款加后缀说明「随插件分发、不依赖本机安装」
      label: builtin ? `${t(group.label)} · ${t("内置")}` : t(group.label),
    });
  }
  return out;
}

/** 衬线字体下拉选项（Svelte store；模块加载时先算一次，面板打开后由 refreshFontOptions 重算） */
export const serifFontOptions = writable<FontOption[]>(latinOptionList(SERIF_FONT_PRESETS));

/** 无衬线字体下拉选项（Svelte store） */
export const sansSerifFontOptions = writable<FontOption[]>(
  latinOptionList(SANS_SERIF_FONT_PRESETS)
);

/** 等宽字体下拉选项（Svelte store） */
export const monospaceFontOptions = writable<FontOption[]>(
  latinOptionList(MONOSPACE_FONT_PRESETS)
);

/** 中文字体下拉选项（Svelte store，首项「自动」对应 CJK_AUTO） */
export const cjkFontOptions = writable<FontOption[]>(cjkOptionList());

/**
 * 刷新所有字体下拉选项。
 *
 * 每次都要清空指纹缓存：网页字体（内置宋/黑、思源字体插件注入的霞鹜文楷）
 * 在 face 注册前后渲染结果不同 —— 不清缓存，第一次算出的「回退帧」会一直被沿用，
 * 内置字体就永远被判成「未安装」。
 *
 * @param _doc 保留参数位（历史调用点传入 document；判定已改为直接在 document 上画）
 */
export function refreshFontOptions(_doc?: Document): void {
  fpCache.clear();
  probeCtx = undefined;
  serifFontOptions.set(latinOptionList(SERIF_FONT_PRESETS));
  sansSerifFontOptions.set(latinOptionList(SANS_SERIF_FONT_PRESETS));
  monospaceFontOptions.set(latinOptionList(MONOSPACE_FONT_PRESETS));
  cjkFontOptions.set(cjkOptionList());
}

/** 笔记插入位置选项（设置面板「发送位置」分段控件；2026-10-10 收敛为 2 选 1） */
export const NOTE_INSERT_POSITION_PRESETS: Record<NoteInsertPosition, { label: string; hint: string }> = {
  clipboard: { label: t("剪贴板"), hint: t("复制到剪贴板，手动粘贴") },
  doc: { label: t("指定文档"), hint: t("追加到本书绑定的笔记发送目标文档（与摘录「导出」同一目标）") },
};

/** 笔记模板预设 */
export const NOTE_TEMPLATE_PRESETS: Record<NoteTemplatePreset, { label: string; template: string }> = {
  simple: {
    label: t("简洁"),
    template: "> {{text}}\n\n——《{{bookTitle}}》{{chapter}}",
  },
  heading: {
    label: t("标题+引文"),
    template: "## {{bookTitle}}\n\n> {{text}}\n\n——{{chapter}}\n\n{{note}}",
  },
  quote: {
    label: t("纯引文"),
    template: "> {{text}}\n\n—— 《{{bookTitle}}》 {{author}}",
  },
  custom: {
    label: t("自定义"),
    template: "",
  },
};

/** 进度样式选项 */
export const PROGRESS_STYLE_PRESETS: Record<ReaderProgressStyle, { label: string; hint: string }> = {
  fraction: { label: t("分数"), hint: t("如 5/100") },
  page: { label: t("页码"), hint: t("如 12") },
  percent: { label: t("百分比"), hint: t("如 5%") },
};

/* ================= 旧配色档的深色意图判定（一次性迁移用） ================= */

/** `#rrggbb` → HSL（h:0-360, s/l:0-1）；非 6 位 hex 返回 null */
function hexToHslLite(color: string): { h: number; s: number; l: number } | null {
  const c = (color || "").trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(c)) return null;
  const r = parseInt(c.slice(0, 2), 16) / 255;
  const g = parseInt(c.slice(2, 4), 16) / 255;
  const b = parseInt(c.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s, l };
}

/**
 * 按色相挑最接近的一套内置配色。
 *
 * 只用于迁移「用户自定义过颜色」的存量档 —— 与其一律重置成默认，
 * 不如把他当初的色相留住（米黄 → 旧杂志、绿 → 远行、蓝紫 → 薰衣草）。
 */
function hueToPreset(h: number): ReaderTheme {
  const deg = ((h % 360) + 360) % 360;
  if (deg >= 60 && deg <= 175) return "voyage";
  if (deg >= 195 && deg <= 330) return "lavender";
  return "oldmagazine";
}

/**
 * 主题色板：跟随主题 + Neo 九套精选（2026-12-01 由 10 格收敛为 4 格，同日扩到 10 格）。
 *
 * 色值取自 Neo 主题同名配色的亮色档；`dark` 是它同名的深色档（**原样**，不是算法压出来的）。
 * 装了 Neo+ 时运行时色值由探针实时读取（`neo-palette.ts` + `presetSwatch` 的实时缓存），
 * 这份 hex 只在没装 Neo、或 Neo 改版读不到时兜底。
 *
 * fg2（次级文字：页码、作者、注脚）Neo 没有单独给（配色表不定义 `--b3-theme-on-surface`），
 * 按「bg → fg 混合、直到与底色对比度达标」反解：亮档目标 4.0:1、深档目标 5.0:1。
 * 比例不能再低：早期统一取 62% 时薰衣草亮档只有 2.8:1，页码会看不清。
 * 九套 × 两档共 18 组正文对比度 5.2~17.4（过 AA），fg2 对比度 3.5~7.8（均过 3:1）。
 */
export const THEME_PRESETS: Record<ReaderTheme, ThemePreset> = {
  /**
   * ⚠️ 这里的 bg/fg 只是**静态占位**（设置面板/单测的兜底），
   * 真实读色在运行时由 `ReaderView.siyuanPaletteOf()` 从宿主取，
   * 见 reader-settings.ts 顶部 ReaderTheme 的 follow 说明。
   */
  follow: { label: t("跟随主题"), bg: "#ffffff", fg: "#222222", fg2: "#888888" },
  oldmagazine: {
    label: t("旧杂志"),
    bg: "#f5f1e8",
    fg: "#17181c",
    fg2: "#555555",
    dark: { bg: "#26241f", fg: "#f5f1e8", fg2: "#bbb8b0" },
  },
  lavender: {
    label: t("薰衣草"),
    bg: "#faf4ed",
    fg: "#575279",
    fg2: "#857f99",
    dark: { bg: "#151320", fg: "#e0def4", fg2: "#a7a5b9" },
  },
  voyage: {
    label: t("远行"),
    bg: "#eaf0e2",
    fg: "#24364a",
    fg2: "#5b6a75",
    dark: { bg: "#141e1e", fg: "#d1dcdb", fg2: "#9ca7a6" },
  },
  gingko: {
    label: t("银杏"),
    bg: "#f7eecb",
    fg: "#4a2e1f",
    fg2: "#856f59",
    dark: { bg: "#17181c", fg: "#e9e2d2", fg2: "#8d8982" },
  },
  tundra: {
    label: t("苔原"),
    bg: "#f6f3ea",
    fg: "#3d4a36",
    fg2: "#717968",
    dark: { bg: "#292522", fg: "#ece1d7", fg2: "#9c948d" },
  },
  oxygen: {
    label: t("氧"),
    bg: "#fdf6e3",
    fg: "#5c6a72",
    fg2: "#6f7b80",
    dark: { bg: "#272e33", fg: "#e2dac5", fg2: "#9f9c90" },
  },
  opalite: {
    label: t("蛋白石"),
    bg: "#f9f7e4",
    fg: "#336260",
    fg2: "#5b807a",
    dark: { bg: "#2d353b", fg: "#ebdcbf", fg2: "#aca593" },
  },
  midnight: {
    label: t("午夜"),
    bg: "#fafafa",
    fg: "#383a42",
    fg2: "#7a7b81",
    dark: { bg: "#17181c", fg: "#fbfdff", fg2: "#87888b" },
  },
  lakeside: {
    label: t("湖畔"),
    bg: "#fefbf6",
    fg: "#27535a",
    fg2: "#638286",
    dark: { bg: "#0e0f1d", fg: "#d0ecf7", fg2: "#778693" },
  },
};

/**
 * 一套配色的「预览色」（2026-12-01，设置面板色卡 + 配色浮层共用）。
 *
 * 深浅模式必须参与：色卡不能永远画亮档 —— 用户处在深色模式时点「旧杂志」，
 * 拿到的其实是那张墨褐深色档，色卡却还是米黄，等于预览在骗人。
 *
 * 实时优先：装了 Neo+ 时调用方会先批量采样九套并写进 `neo-palette` 的实时缓存，
 * 此处命中就用**当前 Neo 的真值** —— 否则「色卡是抄表值、点下去是 Neo 真值」，
 * Neo 改版后两者会不一致（2026-12-01 用户诟病的「预览骗人」）。
 *
 * @param key    配色档
 * @param isDark 当前是否深色（由调用方按 `themeMode` + 宿主明暗算好）
 */
export function presetSwatch(
  key: ReaderTheme,
  isDark: boolean,
): { label: string; bg: string; fg: string } {
  const p = THEME_PRESETS[key] ?? THEME_PRESETS.oldmagazine;
  const live = key === "follow" ? null : getLiveNeoPalette(key, isDark);
  const c = isDark && p.dark ? p.dark : p;
  return { label: p.label, bg: live?.bg ?? c.bg, fg: live?.fg ?? c.fg };
}

/** 色板里除「跟随主题」外的精选套，顺序即 UI 顺序（真源在 `NEO_PALETTE_KEYS`） */
export const THEME_PRESET_KEYS = NEO_PALETTE_KEYS;

/** @deprecated 2026-09-29 设置整合：三档行宽 UI 已删；仅 normal 仍被 buildStyles 作为正文 padding 常量使用。 */
export const LINE_WIDTH_PRESETS: Record<ReaderLineWidth, { label: string; padding: string }> = {
  narrow: { label: t("窄"), padding: "2em 3em" },
  normal: { label: t("标准"), padding: "2em 1.5em" },
  wide: { label: t("宽"), padding: "2em 0.6em" },
};

/* ================= 阅读预设（2026-11-04 重构：固定三档，打包「页宽 + 节奏」） =================
 *
 * 语义：一键套用 widthPct + 上下边距 + 行距 + 段距 + 字距。
 * 「自定义」不是档位，而是「三项以上被手动改过」的状态（见 detectLayoutPreset），
 * UI 只渲染三格，进入自定义态时以文字提示 —— 这样档位永远清晰。
 *
 * 点击预设时须同时关掉「跟随思源页边」并切回 pct 模式：
 *   · 跟随思源页边 → 左右边距会被宿主 padding 覆盖；
 *   · fixed 模式 → widthPct 被执行层忽略。
 * 两者都是「点了没反应」的历史根因（真机报障过）。
 */
export const LAYOUT_PRESET_KEYS = ["fill", "normal", "loose"] as const;
export type ReaderLayoutPresetKey = (typeof LAYOUT_PRESET_KEYS)[number];
/** custom = 与任一档都不完全一致（不落盘，纯派生状态） */
export type ReaderLayoutPreset = ReaderLayoutPresetKey | "custom";

/**
 * 三档参数。
 *
 * 2026-10-07 边距口径统一为「上下比左右宽」（对标 Readest `DEFAULT_BOOK_LAYOUT`：
 * 上下 44 / 左右 16）。此前「正常」档上下只给 16~20，与左右同量级 ——
 * 真机观感是正文紧贴上下框线，扫行起止没有呼吸感。
 *
 * ⚠️ 2026-10-08 校准：normal 档的边距 / 行距 / 段距 / 字距必须与
 * `READER_DEFAULT_SETTINGS` **逐项相等**，否则点「标准」会把用户/出厂的
 * 默认值打回旧值（历史上就发生过 marginBottom 44 被打回 36）。
 * 有测试锁住这一点。
 */
export const LAYOUT_PRESETS: Record<
  ReaderLayoutPresetKey,
  {
    label: string;
    hint: string;
    widthPct: number;
    margins: { top: number; right: number; bottom: number; left: number };
    lineHeight: number;
    paragraphSpacing: number;
    /** em（随字号缩放） */
    letterSpacing: number;
  }
> = {
  fill: {
    label: t("紧凑"),
    hint: t("页宽铺满、行距段距收紧，一屏装更多字"),
    widthPct: 95,
    margins: { top: 16, right: 16, bottom: 32, left: 12 },
    // 2026-12-01：页宽最宽（940px 窗口约 53 字/行），行距必须抬到 1.6 ——
    // 旧的 1.55 是给 92% 配的，宽度再涨 3 个点就不够用了（行距 26px 会串行）。
    lineHeight: 1.6,
    paragraphSpacing: 0.5,
    letterSpacing: 0,
  },
  normal: {
    label: t("标准"),
    hint: t("出厂默认的页宽与节奏，长读最稳"),
    widthPct: 80,
    margins: { top: 24, right: 24, bottom: 44, left: 20 },
    lineHeight: 1.7,
    paragraphSpacing: 0.8,
    letterSpacing: 0,
  },
  loose: {
    label: t("宽松"),
    hint: t("窄页宽、大行距大段距，适合大屏慢读"),
    widthPct: 75,
    margins: { top: 40, right: 40, bottom: 60, left: 36 },
    // 2026-12-01：与标准档只差 5 个点页宽（约 3 字/行），差异必须由
    // **行距 + 段距**承担，否则两档看起来一模一样。故 1.9 / 1.25 不降。
    lineHeight: 1.9,
    paragraphSpacing: 1.25,
    // 字距归 0：W3C《中文排版需求》里「密排」才是中文默认，
    // 加字距（旧 0.02em）是需要理由的例外，不是舒适度旋钮。
    letterSpacing: 0,
  },
};

/**
 * 估算每行字数（中文满排口径），给预设卡的副标用。
 *
 * ## 为什么需要这个函数
 * `widthPct` 是「内容占视口百分比」（见 reader-style.ts 的 layoutMarginStyles），
 * 它不是排版单位 —— 同样的 75%，在 800px 窗口是 35 字/行，在 1300px 窗口是 57 字/行。
 * 用户看不懂「75%」，但看得懂「41 字/行」，所以卡片上要按**当前窗口**现算一次。
 *
 * 换算依据：中文全角 ≈ 1em ⇒ 每行字数 ≈ 内容宽 ÷ 字号；
 * 拉丁字均宽 ≈ 0.5em，同样宽度约为 2 倍。参考 W3C《中文排版需求》：
 * 正文一般 17–40 字/行，横排上限 48 字。
 *
 * @returns 取整后的字数；宽度/字号不可用时返回 0（调用方回退到旧文案）
 */
export function estimateCharsPerLine(
  widthPct: number,
  containerWidthPx: number,
  fontSizePx: number,
): number {
  const fw = Number(fontSizePx);
  const cw = Number(containerWidthPx);
  const pct = Number(widthPct);
  if (!(fw > 0) || !(cw > 0) || !(pct > 0)) return 0;
  return Math.round((cw * Math.min(pct, 100)) / 100 / fw);
}

/**
 * 反查当前落在哪一档（全部被预设接管的键都相等才算命中）。
 *
 * 只比 widthPct 会出现「行距早被改过、档位还亮着」的谎报，所以这里逐项比对。
 * 固定书页 / 跟随思源页边时页宽不由 widthPct 决定 ⇒ 一律视为自定义。
 */
export function detectLayoutPreset(input: {
  layout?: ReaderLayoutSettings;
  lineHeight?: number;
  paragraph?: ReaderParagraphSettings;
  text?: ReaderTextSettings;
}): ReaderLayoutPreset {
  const layout = input?.layout;
  if (!layout) return "custom";
  if (layout.widthMode === "fixed") return "custom";
  if (layout.followSiyuanMargin === true) return "custom";
  const near = (a: number | undefined, b: number) =>
    Math.abs(Number(a) - b) < 1e-6;
  for (const key of LAYOUT_PRESET_KEYS) {
    const p = LAYOUT_PRESETS[key];
    if (
      near(layout.widthPct, p.widthPct) &&
      near(layout.marginTopPx, p.margins.top) &&
      near(layout.marginBottomPx, p.margins.bottom) &&
      near(input.lineHeight, p.lineHeight) &&
      near(input.paragraph?.paragraphSpacing, p.paragraphSpacing) &&
      near(input.text?.letterSpacing, p.letterSpacing)
    ) {
      return key;
    }
  }
  return "custom";
}

/**
 * 设置深拷贝（2026-12-05）。
 *
 * 设置是纯 JSON 数据（字符串/数字/布尔/嵌套对象），`JSON.parse(JSON.stringify())`
 * 足够且没有 structuredClone 的兼容顾虑（旧移动端 WebView 里它并不总是可用）。
 * 必须深拷贝：`{...settings}` 只复制第一层，`layout` / `text` / `note` 仍是同一个
 * 对象引用 —— 共享基线与运行时值会一起被改，「还原设备字段」就永远是空操作。
 */
function cloneSettings<T>(s: T): T {
  return JSON.parse(JSON.stringify(s ?? {}));
}

export const FLOW_PRESETS: Record<ReaderFlow, { label: string }> = {
  paginated: { label: t("分页") },
  scrolled: { label: t("滚动") },
};

// 2026-10-09：TURN_STYLE_PRESETS 随翻页动画 UI 一并删除。
// 翻页观感固定为 foliate 朴素推移，不再有可选样式，也就没有预设表。

const STORAGE_KEY = "hiword-reader-settings.json";

/* ================= 页宽来源诊断（2026-12-08，只读，不改任何写盘行为） =================
 * 用户反馈「页宽重启后回默认」。页宽三字段属设备层：新值只写本机 localStorage，
 * 共享档写盘时被 restoreSharedFields 还原成旧值；重启先读共享档再叠本机层。
 * 本机层一旦缺失（换 origin / 清缓存 / 重置 / 分片串），就退回共享旧值。
 * 这里把三层原始值摊开给人看，纯展示 —— 不参与任何设置读写与判定。
 */
export type WidthSource = "本机" | "共享" | "默认" | "未知";

export interface WidthSourceDiag {
  /** 当前分片（book / pdf） */
  scope: ReaderSettingsScope;
  /** 当前排版模式对应的生效字段 */
  field: "layout.widthPct" | "layout.fixedWidthPx";
  /** 生效值（运行时，用户此刻看到的） */
  runtime: number | null;
  /** 共享档里的值（参与思源同步，重启先读它） */
  shared: number | null;
  /** 本机覆盖层里的值（localStorage；null = 该分片无记录） */
  device: number | null;
  /** 出厂默认 */
  fallback: number;
  /** 来源判定 */
  source: WidthSource;
  /** 本机层有没有该分片的记录（seed 会写入整份，故几乎总为 true） */
  deviceScoped: boolean;
}

/**
 * 来源判定（纯函数，可单测）。顺序有意义：
 *   ① 本机值与运行时一致且与共享不同 → 本机改动正盖着共享旧值（最值得让用户看到的状态）
 *   ② 共享值与运行时一致 → 值来自共享档（含首次播种后的「两层同值」）
 *   ③ 与出厂默认一致 → 两层都没接管
 *   ④ 本机值与运行时一致（共享缺失）→ 仍算本机
 */
export function classifyWidthSource(
  runtime: number | null,
  shared: number | null,
  device: number | null,
  fallback: number,
): WidthSource {
  if (runtime == null) return "未知";
  if (device != null && device === runtime && device !== shared) return "本机";
  if (shared != null && shared === runtime) return "共享";
  if (runtime === fallback) return "默认";
  if (device === runtime) return "本机";
  return "未知";
}

/** 诊断用的数值文案：null 显示「—」，否则带单位 */
function diagNum(v: number | null, unit: string): string {
  return v == null ? "—" : `${v}${unit}`;
}

/**
 * 把三层诊断摊成一行人话（中文原文即 key，走 t() 出英文）。
 * 例：`来源 本机 · 生效 70% · 本机 70% · 共享 80% · 默认 80%`
 * 供设置面板排版组 note 与环境诊断共用，避免两处口径不一致。
 */
export function formatWidthDiag(diag: WidthSourceDiag): string {
  const unit = diag.field === "layout.fixedWidthPx" ? "px" : "%";
  return t("来源 {src} · 生效 {cur} · 本机 {dev} · 共享 {shared} · 默认 {def}", {
    src: t(diag.source),
    cur: diagNum(diag.runtime, unit),
    dev: diagNum(diag.device, unit),
    shared: diagNum(diag.shared, unit),
    def: diagNum(diag.fallback, unit),
  });
}

/**
 * 设置作用域（2026-09-09 P0 设置双分家）：图书阅读器 / PDF 阅读器各一份独立设置。
 * 存储格式 `{ version: 2, book, pdf }`；旧版扁平数据加载时整体归入 book 分片，
 * pdf 分片从默认值起步（pdf 专属字段 pdfViewMode/pdfInvert 等从旧数据继承，不丢偏好）。
 * 未显式指定作用域的调用（插件级全局面板）一律路由到 book（历史主场景）。
 */
export type ReaderSettingsScope = "book" | "pdf";

/** 设置存储鸭子类型（2026-09-09 双分家）：ReaderSettingsStore 本体与 scopeView 返回的
 *  作用域视图共同满足——ReaderView 及子组件以此声明 prop，即插即用两种形态。 */
export interface ReaderSettingsLike {
  get(): ReaderSettings;
  update(patch: Partial<ReaderSettings>): ReaderSettings;
  subscribe(run: (value: ReaderSettings) => void, invalidate?: (value?: ReaderSettings) => void): () => void;
  load(): Promise<void>;
  /** 重置为默认（按 scope 重置整份设置；2026-11-03 补进接口 —— 实现早有，此处是调用方唯一入口） */
  resetAll(): void;
  /** 页宽来源诊断（只读；2026-12-08。可选以免第三方 mock 实现被破坏） */
  getWidthDiag?(): WidthSourceDiag;
}

export class ReaderSettingsStore {
  /** 双分片：book / pdf 各一份完整设置 */
  private slices: Record<ReaderSettingsScope, ReaderSettings> = {
    book: { ...READER_DEFAULT_SETTINGS },
    pdf: { ...READER_DEFAULT_SETTINGS },
  };
  /**
   * 共享基线快照（2026-12-05 设备覆盖层）。
   *
   * `slices` 是**本机运行时值**（共享 + 本机覆盖），`sharedSlices` 是**盘上原值**。
   * 写盘一律用 sharedSlices —— 这样手机上改的字号、栏数永远不会顺着思源同步
   * 跑到桌面去。两者只在 `DEVICE_FIELDS` 那几个路径上不同。
   * 详见 `device-scope.ts` 文件头。
   */
  private sharedSlices: Record<ReaderSettingsScope, ReaderSettings> = {
    book: cloneSettings(READER_DEFAULT_SETTINGS),
    pdf: cloneSettings(READER_DEFAULT_SETTINGS),
  };
  /** 每个 scope 一个 Svelte store：订阅按 scope 隔离，跨 Tab 同步互不串扰 */
  private _stores: Record<ReaderSettingsScope, Writable<ReaderSettings>> = {
    book: writable<ReaderSettings>({ ...READER_DEFAULT_SETTINGS }),
    pdf: writable<ReaderSettings>({ ...READER_DEFAULT_SETTINGS }),
  };
  private loaded = false;
  private saveTimer: any = null;
  /** 思源插件实例（loadData / saveData）。
   *  2026-08-28：原先这里用的是 TS **参数属性**写法（把 private 修饰符写进
   *  constructor 的参数列表），而 Node 的 strip-only 类型擦除不支持该语法，
   *  一旦有测试文件 import 本模块就会抛 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX 整个崩掉。
   *  改为显式字段 + 构造函数赋值（语义等价，且 strip 兼容）。
   *
   *  ⚠️ 本注释**刻意不复述**上面那种参数属性写法：测试 loader 靠正则判断
   *  「本文件是否用了参数属性」，若注释里出现那段源码文本会被误判为真代码，
   *  改写时把正常的 constructor 一并弄坏（表现为 `this.plugin` 变 undefined，
   *  症状是 load() 静默失败、设置全回默认值，极难定位）。 */
  private plugin: any;

  constructor(plugin: any) {
    this.plugin = plugin;
    // 2026-09-01：注册为全局单例，供非 Svelte 模块读取绑定文档 ID
    _globalSettingsStore = this;
  }

  /** 实现 Svelte store 契约：返回退订函数（支持 `$settingsStore` 自动订阅）。
   *  2026-09-09 双分家：不传 scope 时订阅 book 分片（历史主场景语义）。 */
  subscribe(run: (value: ReaderSettings) => void, invalidate?: (value?: ReaderSettings) => void, scope?: ReaderSettingsScope): () => void {
    return this._stores[scope ?? "book"].subscribe(run, invalidate as any);
  }

  async load(): Promise<void> {
    if (this.loaded) {
      // 已加载：重新推送当前值，唤醒（可能晚于 onMount 才订阅的）组件
      this._push();
      return;
    }
    try {
      const data = await this.plugin.loadData(STORAGE_KEY);
      if (data && typeof data === "object") {
        if ((data as any).book || (data as any).pdf) {
          // 新格式 { version:2, book, pdf }：两个分片各自浅合并 + 子对象逐层合并
          for (const s of ["book", "pdf"] as ReaderSettingsScope[]) {
            const d = (data as any)[s];
            if (d && typeof d === "object") this.slices[s] = this._mergeDefaults(d);
          }
        } else {
          // 旧版扁平格式：整体归入 book 分片；pdf 分片继承 pdf 专属偏好后用默认值
          this.slices.book = this._mergeDefaults(data);
          const d = data as any;
          this.slices.pdf = this._mergeDefaults({
            pdfViewMode: d.pdfViewMode,
            pdfScrollDir: d.pdfScrollDir,
            pdfInvert: d.pdfInvert,
            pdfAnnotHighlight: d.pdfAnnotHighlight,
            pdfAnnotUnderline: d.pdfAnnotUnderline,
            pdfAnnotAnnotate: d.pdfAnnotAnnotate,
          });
        }
      }
      // 2026-12-05：读到盘之后才接设备层。
      // ⚠️ 放在 try 内是有意的 —— loadData 抛错（文件锁/权限）时 slices 还是
      //    DEFAULT，这时若去「播种」，会把用户真正的本机设置整份覆盖成出厂值，
      //    下次进阅读器观感突变且不可恢复。读失败就保持原样，等下次 load。
      this._applyDeviceLayer();
    } catch (__swallowErr) { logSwallow(__swallowErr, "reader-settings.ts · load", "debug"); }
    this.loaded = true;
    // 加载完成后推送最新值 → 订阅者（含其它已开 Tab）立即生效
    this._push();
  }

  /**
   * 接设备覆盖层（2026-12-05）。
   *
   * 三步，顺序不能换：
   *   ① sharedSlices = 刚读完的共享值（含 `_mergeDefaults` 做的迁移结果，
   *      所以迁移只会落在共享基线里，不会被本机覆盖层吞掉）
   *   ② 播种：本机没记录时，用这份共享值克隆一套（老用户升级不丢设置）
   *   ③ 叠覆盖层成运行时值
   *
   * 播种放在叠之前 —— 若先叠，`slices` 已经掺了上次的本机值，播种会把它当成
   * 「共享值」再存一遍，等于把旧的本机设置固化成新的基线。
   */
  private _applyDeviceLayer(): void {
    for (const s of ["book", "pdf"] as ReaderSettingsScope[]) {
      this.sharedSlices[s] = cloneSettings(this.slices[s]);
      seedDeviceOverride(s, this.slices[s]);
      this.slices[s] = applyDeviceFields(this.slices[s], loadDeviceOverride(s));
    }
  }

  /**
   * 边距迁移（2026-10-07）。
   *
   * ## 为什么需要
   * 默认上下边距从 16 提到 32（对标 Readest 的「上下 44 / 左右 16」），
   * 但**改默认值只对新档生效** —— 老设置档里已经存着 16，
   * 于是「改了好几天代码、真机依然贴着框线」（本项目已踩过一次）。
   *
   * ## 判定条件（尽量保守）
   * **只看下边距**是否仍为老默认 16：
   * 用户实际存档是「上 36 / 下 16」—— 上边距是他自己拖滑块调的（有意愿），
   * 而下边距还是出厂值（没碰过）。若要求「上下都等于老默认才迁移」，
   * 这种「只调过一边」的最常见情况反而会被跳过，修复等于没做。
   * ⇒ 上边距一律尊重；下边距为 16 时抬到 32。
   * 若用户确实想要 16 的下边距（手动拖回去的），也尊重 —— 他可以再拖一次。
   *
   * ## 为什么不动左右
   * 左右边距从 16 起是 Readest 的口径（本就偏小），用户也没反馈过，不动。
   */
  /**
   * textAlign 迁移（2026-10-07）。
   *
   * ## 背景
   * 该字段此前是**死设置**——执行层硬编码 `text-align: justify`，
   * 设置文件里存的 `false` 从未产生任何效果。
   * 现在真正接上线后，若不迁移，所有老用户（档里都是 false）
   * 升级即观感突变：两端对齐 → 顶格。而这个变化**不是他们要求的**。
   *
   * ## 处理
   * 把「老档里显式存着 false」的，一律视为「无效历史值」迁到 true，
   * 使升级前后观感一致（都是两端对齐）。
   * 用户之后自己关掉开关，存的是 false —— 但那时它已经真生效了，
   * 下次加载时 `=== false` 仍会命中迁移……
   *
   * ⇒ 所以必须靠「是否已经迁过」区分。加显式标记字段做幂等保护。
   */
  private _migrateTextAlign(data: any): void {
    if (!data || typeof data !== "object") return;
    // 幂等标记：本迁移只应执行一次
    if (data.__migratedTextAlign === true) return;
    if (data.textAlign === false) data.textAlign = true;
    data.__migratedTextAlign = true;
  }

  /**
   * 存量设置迁移：拉丁/中文字体分工（2026-11-01，对标 Readest）。
   *
   * ## 背景
   * 旧版的「衬线 / 无衬线」两槽默认值本身就是**中文字体**（衬线=霞鹜文楷 / 无衬线=苹方），
   * 而浏览器是**按字符逐个回退**的：中文正文没问题，但**英文正文也被中文字体的拉丁字形
   * 接走了**（霞鹜文楷/苹方的拉丁是宽、圆、字腔扁的一路）⇒ 英文书的观感明显不如
   * Readest（Readest 两槽默认都是真·拉丁字体，中文另设 defaultCJKFont 槽）。
   *
   * ## 处理
   * 只在「该槽仍等于**历史默认值**」时才动（沿用 _migrateMargins 的口径：
   * 用户自己挑过的值一律尊重）：
   *   · serifFont    === "霞鹜文楷"（旧默认）→ 换成 "Georgia"，并把它搬进「中文字体」槽
   *   · sansSerifFont === "苹方"  （旧默认）→ 换成 "Helvetica Neue"，并把它搬进「中文字体」槽
   * 「中文字体」槽只有一个，若两个槽都是旧默认，则按当前正文族（衬线/无衬线）取对应的那个，
   * 保证**升级前后中文观感不变**（中文仍是同一个字体），只有英文换成拉丁字体。
   *
   * ⚠️ 已知取舍：用户在旧版里**主动**把「苹方」选成无衬线正文时，本迁移也会把它搬走 ——
   *   设置档无法区分「沿用默认」与「主动挑选」。但搬迁后该字体仍在链上（中文槽），
   *   中文观感不变，只有英文的字体来源改变 —— 这正是本次修复的目标，可接受。
   */
  private _migrateFontChain(data: any): void {
    if (!data || typeof data !== "object") return;
    // 幂等标记：本迁移只应执行一次
    if (data.__migratedFontChain === true) return;
    data.__migratedFontChain = true;

    const OLD_SERIF_DEFAULT = "霞鹜文楷";
    const OLD_SANS_DEFAULT = "苹方";
    const NEW_SERIF_DEFAULT = "Georgia";
    const NEW_SANS_DEFAULT = "Helvetica Neue";

    const serif = typeof data.serifFont === "string" ? data.serifFont.trim() : "";
    const sans = typeof data.sansSerifFont === "string" ? data.sansSerifFont.trim() : "";
    const cjk = typeof data.defaultCJKFont === "string" ? data.defaultCJKFont.trim() : "";

    const serifIsOld = serif === OLD_SERIF_DEFAULT;
    const sansIsOld = sans === OLD_SANS_DEFAULT;
    if (!serifIsOld && !sansIsOld) return;

    // 中文槽只塞一个：两个槽都是旧默认时按正文族取；否则取被迁走的那个
    let movedCJK = "";
    if (serifIsOld && sansIsOld) {
      movedCJK = (data.defaultFontFamily ?? "serif") === "serif" ? OLD_SERIF_DEFAULT : OLD_SANS_DEFAULT;
    } else if (serifIsOld) {
      movedCJK = OLD_SERIF_DEFAULT;
    } else {
      movedCJK = OLD_SANS_DEFAULT;
    }
    // 中文槽已有用户指定值 → 不覆盖，只换拉丁槽
    if (!cjk) data.defaultCJKFont = movedCJK;
    if (serifIsOld) data.serifFont = NEW_SERIF_DEFAULT;
    if (sansIsOld) data.sansSerifFont = NEW_SANS_DEFAULT;
  }

  /**
   * 一次性迁移（2026-12-06）：触屏点按的默认语义从「左右分区翻页」改为「开合上下栏」。
   *
   * ## 为什么要动存量值
   * 旧默认 `tapZoneTurn: true` ⇒ 点正文只有左右两个 1/3 有反应，中间 1/3 需要另外
   * 打开 `centerTapChrome`（默认关）才有反应。于是「点正文」在大多数位置**什么都不发生**，
   * 唤出菜单只能点顶栏收起后的那个小圆点 —— 手机上很难命中；左手持机时拇指天然落在
   * 左侧，想唤菜单反而会翻回上一页（2026-12-06 用户明确要求改掉）。
   *
   * ## 边界
   * · 只把**仍等于旧默认 true** 的档改成 false；已经是 false 的不动。
   * · 标记落盘后只跑一次 —— 用户之后在设置页手动打开「点按左右两侧翻页」不会被再次打回。
   * · 全新档没有该键，走 READER_DEFAULT_SETTINGS 的 false，无需处理。
   */
  private _migrateTapZoneTurnDefault(data: any): void {
    if (!data || typeof data !== "object") return;
    if (data.__migratedTapZoneTurnDefault === true) return;
    data.__migratedTapZoneTurnDefault = true;
    if (data.tapZoneTurn === true) data.tapZoneTurn = false;
  }

  /**
   * 一次性迁移（2026-11-30）：本次更新把**所有**设置档的页宽统一到 75%。
   *
   * 与 _migrateMargins 不同，这里不判定「仍等于旧默认 80」——用户明确要求
   * 这次更新后所有人直接看到 75% 的新比例。标记落盘后**只跑一次**：
   * 之后用户手动调到任意值（含改回 80）都会被尊重，不再被覆盖。
   */
  private _migrateWidthPct75(data: any): void {
    if (!data || typeof data !== "object") return;
    if (data.__migratedWidthPct75 === true) return;
    data.__migratedWidthPct75 = true;
    // 2026-12-01：加一道「确实是存量档」的判定。
    //   本迁移是给**已经存在**的设置档补 75 的；而 75 现在只是三档之一，
    //   出厂默认已改回 80。若不判空，全新安装（data 里没有 layout）也会被
    //   写成 75 ⇒ 新用户一进来就是「宽松」而不是「标准」，与出厂默认打架。
    if (typeof data.layout?.widthPct !== "number") return;
    if (!data.layout || typeof data.layout !== "object") data.layout = {};
    data.layout.widthPct = 75;
  }

  /**
   * 一次性迁移（2026-12-01）：把「上一版强制迁移过、且一字未改」的档从 75 归位到 80。
   *
   * ## 为什么需要这一步
   * v0.11.9 为了「耳目一新」把**所有**档强制写成 75。而这一版把三档划成
   * 95 / 80 / 75 —— 75 从「出厂默认」降级成了「宽松」。于是那批用户的设置
   * 变成「页宽 75 + 行距 1.7 + 段距 0.8」，与三档都不相等 ⇒ 面板显示「自定义」。
   * 用户什么都没动，却被判成自定义，观感就是坏了。
   *
   * ## 为什么敢动用户的值
   * 只在**完整命中 v0.11.9 迁移足迹**时才归位（75 + 1.7 + 0.8 + 上下 24/44）。
   * 只要用户手动改过其中任何一项，足迹就不成立，一概不碰 ——
   * 这与 `_migrateWidthPct75` 之后「尊重后改」的承诺一致。
   */
  private _migrateWidthPct80(data: any): void {
    if (!data || typeof data !== "object") return;
    if (data.__migratedWidthPct80 === true) return;
    data.__migratedWidthPct80 = true;
    const L = data.layout;
    if (!L || typeof L !== "object") return;
    if (L.widthPct !== 75) return;
    if (data.lineHeight !== 1.7) return;
    if (data.paragraph?.paragraphSpacing !== 0.8) return;
    if (L.marginTopPx !== 24 || L.marginBottomPx !== 44) return;
    L.widthPct = 80;
  }

  private _migrateMargins(data: any): void {
    // ⚠️ OLD_DEFAULTS 必须**枚举全部历史默认值**，不是只列第一个。
    //   只写 16 的话：已在上一轮迁到 32 的档（本项目实测档就是 32）
    //   判定「32 ∉ {16}」→ 不再迁移 → 永远停在 32，新默认值对它无效。
    //
    // 2026-10-08 顶栏浮层化：上下边距的「历史默认值」各有一份清单，不能共用 ——
    //   上边距：16（初版）→ 32（2026-10-07 二次校准）→ **24（本次，顶栏浮层化后）**
    //   下边距：16（初版）→ **44（2026-10-07 对齐 Readest）**
    // 合并写成一个数组会出事：上边距 44 从来不是合法默认值，若混进去，
    //   一个「下边距被用户手动设成 44」的档会被误判为「上边距还是老默认」而被改掉。
    const OLD_BOTTOM_DEFAULTS = [16, 32];
    const OLD_TOP_DEFAULTS = [16, 32, 44];
    const NEW_BOTTOM_DEFAULT = 44; // 与 READER_DEFAULT_SETTINGS.layout 保持一致
    const NEW_TOP_DEFAULT = 24;    // 同上
    if (!data || typeof data !== "object") return;
    const layout = data.layout;
    if (!layout || typeof layout !== "object") return;
    // ⚠️ 只在「仍等于历史默认值」时才改 —— 用户自己拖过的值一律尊重
    //（这条不能妥协：覆盖用户主动设置是本项目反复消灭的那类缺陷）。
    if (OLD_BOTTOM_DEFAULTS.includes(layout.marginBottomPx)) {
      layout.marginBottomPx = NEW_BOTTOM_DEFAULT;
    }
    if (OLD_TOP_DEFAULTS.includes(layout.marginTopPx)) {
      layout.marginTopPx = NEW_TOP_DEFAULT;
    }
  }

  /**
   * 存量设置迁移：字距 / 词距 px → em（2026-11-04）。
   *
   * ## 为什么要改
   * px 不随字号缩放：17px 下 1px ≈ 0.059em，调到 22px 只剩 0.045em ——
   * 同一档设置在换字号后观感会漂，用户会以为「字距自己变了」。
   *
   * ## 换算口径
   * `em = px / fontSize`（缺字号时退回出厂 17px），并按 UI 步长 0.005 吸附，
   * 保证「默认字号下升级前后视觉一致」。原有值为 0 的保持 0（不产生声明）。
   */
  private _migrateSpacingEm(data: any): void {
    if (!data || typeof data !== "object") return;
    if (data.__migratedSpacingEm === true) return;
    data.__migratedSpacingEm = true;
    const text = data.text;
    if (!text || typeof text !== "object") return;
    const base = Number(data.fontSize) > 0 ? Number(data.fontSize) : READER_DEFAULT_SETTINGS.fontSize;
    for (const key of ["letterSpacing", "wordSpacing"] as const) {
      const v = Number(text[key]);
      if (!Number.isFinite(v) || v === 0) continue;
      const em = Math.round(v / base / 0.005) * 0.005;
      text[key] = Math.max(0.005, Math.round(em * 1000) / 1000);
    }
  }

  /**
   * 存量设置迁移：字重下界对齐字体轴 250（2026-11-13）。
   *
   * 旧版 schema 的 min 写 100，但内置宋体的 wght 轴是 250–900。存了
   * 100 / 150 / 200 的用户，值在字体上被钳到 250 —— 而 stepper 按「−」
   * 走的是 `100 − 25 = 75` 再夹回 250，表现成「按减反而变粗」。
   * 这里一次性提到下界，让控件与字体能力对齐。
   */
  private _migrateFontWeight(data: any): void {
    if (!data || typeof data !== "object") return;
    if (data.__migratedFontWeight === true) return;
    data.__migratedFontWeight = true;
    const text = data.text;
    if (!text || typeof text !== "object") return;
    const w = Number(text.fontWeight);
    if (!Number.isFinite(w)) return;
    text.fontWeight = clampFontWeight(w);
  }

  /** 旧数据 → 补齐默认值（顶层 + text/paragraph/layout/note 子对象逐层合并） */
  private _mergeDefaults(data: any): ReaderSettings {
    this._migrateTheme(data);
    // 2026-12-01：把旧「深色专属档 / 深色自定义底色」换算成 themeMode（须在归位之前）
    this._migrateThemeDarkIntent(data);
    // 2026-12-01 配色维度固定为「跟随思源」：UI 里不再有选择入口，所以每次加载都无条件归位。
    //   为什么不用 `__migrated*` 标记：标记只迁一次，而旧值一旦活下来就没有 UI 能改回去。
    //   上面两个迁移只负责**明暗**（themeMode），配色本身一律归 follow。
    if (data && typeof data === "object") data.theme = "follow";
    // 2026-10-07：剔除已删除的 `paragraphHover`（段落悬停高亮）。
    // 该机制是为了「适配思源风格」自己加的，Readest 没有；用户反馈
    // 「鼠标停在文字上（没选中）就有一层浅深色背景」指的就是它，已整体删除。
    // 存量设置里若还留着这个键，在此显式删掉，避免每次 load 都带着无用字段
    // （`{...DEFAULTS, ...data}` 的展开会把它带进结果对象）。
    if (data && typeof data === "object" && "paragraphHover" in data) {
      delete data.paragraphHover;
    }
    this._migrateMargins(data);
    // 2026-11-30：本次一次性把页宽统一到 75%（标记后不再改）
    this._migrateWidthPct75(data);
    // 2026-12-01：把上一步刚压到 75 且一字未改的档归位到 80（标准档）
    this._migrateWidthPct80(data);
    // 2026-12-06：触屏点按语义改为「点正文即开合上下栏」，旧默认 true 的档一次性归位
    this._migrateTapZoneTurnDefault(data);
    this._migrateTextAlign(data);
    // 2026-11-04：字距/词距 px → em（依赖 fontSize，须在合并默认值前跑）。
    this._migrateSpacingEm(data);
    // 2026-11-13：字重下界对齐字体轴（wght 250），越界的存量值提到下界。
    this._migrateFontWeight(data);
    // 2026-11-01：拉丁/中文字体分工迁移（把旧默认的中文字体搬进「中文字体」槽）。
    // 放在最后：它依赖 defaultFontFamily 与另两个字体槽的**旧值**，需在其它迁移后判定。
    this._migrateFontChain(data);
    return {
      ...READER_DEFAULT_SETTINGS,
      ...data,
      text: { ...READER_DEFAULT_SETTINGS.text, ...(data.text ?? {}) },
      paragraph: { ...READER_DEFAULT_SETTINGS.paragraph, ...(data.paragraph ?? {}) },
      layout: { ...READER_DEFAULT_SETTINGS.layout, ...(data.layout ?? {}) },
      note: { ...READER_DEFAULT_SETTINGS.note, ...(data.note ?? {}) },
    };
  }

  /**
   * 存量设置迁移：拆分 theme → themeMode + theme（2026-10-07）。
   *
   * 旧版本一个 `theme` 字段同时表达「明暗模式」与「配色」，导致：
   *   · `theme: "auto"`        → 明暗=跟随系统，配色=（被思源接管）
   *   · `theme: "light"`       → 明暗=浅色，配色=白底
   *   · `theme: "night"|"dark"|"gold"` → 既是深色配色，也意味着「我要深色」
   *   · `theme: "almond"` 等   → 浅色配色
   *
   * 拆分后目标：
   *   · theme     = 配色（2026-12-01 起恒为 follow，本函数不再写它）
   *   · themeMode = auto（跟随） / dark（强制深色）
   *
   * 判定规则：深色配色档（night / dark / gold）→ themeMode=dark；`auto` 与其余档 → auto。
   * 这样「夜间配色」的老用户观感不变，其它配色从此不再被明暗设置改写。
   */
  private _migrateTheme(data: any): void {
    if (!data || typeof data !== "object") return;
    const t = data.theme as string | undefined;
    if (t === undefined) return;
    if (data.themeMode !== undefined) return; // 已迁移过（新档）

    if (t === "auto") {
      data.themeMode = "auto";
      return;
    }
    if (t === "night" || t === "dark" || t === "gold") {
      // 只把「深色」这个意图搬到 themeMode（配色由 _mergeDefaults 统一归位成 follow）
      data.themeMode = "dark";
      return;
    }
    data.themeMode = "auto";
  }

  /**
   * 存量迁移：旧「深色档」→ `themeMode = "dark"`（2026-12-01 配色固定跟随思源之后）。
   *
   * 配色字段每次加载都会被 `_mergeDefaults` 无条件归位成 follow，所以这里**只管明暗**：
   * 当初选 night / dark / gold，或亲手取过一个**深底**颜色，说明用户要的是深色阅读，
   * 不能因为配色档下线就被抹回「跟随系统」。浅色档（almond / autumn / green / blue / light）
   * 只是颜色偏好、不携带明暗意图，一律不动。
   *
   * 不需要幂等标记：归位之后 theme 恒为 follow，本函数第二次进来就直接返回。
   */
  private _migrateThemeDarkIntent(data: any): void {
    if (!data || typeof data !== "object") return;
    const old = data.theme as string | undefined;
    if (!old || old === "follow") return;
    if (old === "night" || old === "dark" || old === "gold") {
      data.themeMode = "dark";
      return;
    }
    if (old === "custom") {
      const hsl = hexToHslLite(data.customBg);
      if (hsl && hsl.l < 0.42) data.themeMode = "dark";
    }
  }

  /** 把两个分片的当前值推给各自的订阅者 */
  private _push(): void {
    for (const s of ["book", "pdf"] as ReaderSettingsScope[]) {
      this._stores[s].set({ ...this.slices[s] });
    }
  }

  get(scope?: ReaderSettingsScope): ReaderSettings {
    return { ...this.slices[scope ?? "book"] };
  }

  /**
   * 页宽来源诊断（2026-12-08）：把三层原始值摊开，纯只读。
   * scopeView 调用时用它自己闭包里的 scope；本体直接调用默认 book。
   * 不写任何字段、不触发 store 推送、不排程保存 —— 纯观察。
   */
  getWidthDiag(scope?: ReaderSettingsScope): WidthSourceDiag {
    const s = scope ?? "book";
    const mode = this.slices[s]?.layout?.widthMode === "fixed" ? "fixed" : "pct";
    const field = mode === "fixed" ? "layout.fixedWidthPx" : "layout.widthPct";
    const key = field.slice("layout.".length) as "widthPct" | "fixedWidthPx";
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const runtime = num(this.slices[s]?.layout?.[key]);
    const shared = num(this.sharedSlices[s]?.layout?.[key]);
    const override = loadDeviceOverride(s);
    const device = num(override?.[field]);
    const fallback = mode === "fixed"
      ? (READER_DEFAULT_SETTINGS.layout?.fixedWidthPx ?? 720)
      : (READER_DEFAULT_SETTINGS.layout?.widthPct ?? 80);
    return {
      scope: s,
      field,
      runtime,
      shared,
      device,
      fallback,
      source: classifyWidthSource(runtime, shared, device, fallback),
      deviceScoped: override !== null,
    };
  }

  /** 更新指定（或默认 book）分片并立即返回新设置；保存防抖 300ms；推送该分片通知订阅者（跨 Tab 同步） */
  update(patch: Partial<ReaderSettings>, scope?: ReaderSettingsScope): ReaderSettings {
    const s = scope ?? "book";
    this.slices[s] = { ...this.slices[s], ...patch };

    // 2026-12-05 设备覆盖层：patch 里出现的设备字段只写本机 localStorage。
    // ⚠️ 必须传原始 patch：saveDeviceOverride 内部会 pickDeviceFields 一次。
    // 2026-12-08 修复：此前在这里先 pick 再传入，扁平 key（如 `layout.widthPct`）
    // 被二次 pick 当成对象路径取不到而静默丢弃 —— 所有嵌套设备字段（页宽、栏数、
    // 边距等）的改动从未真正落进 localStorage，重启就回共享档的默认值。
    // patch 的两种形状（`{fontSize}` 与 `{layout: 完整对象}`）都能正确抽出。
    saveDeviceOverride(s, patch);
    // 共享基线跟上：非设备字段用新值，设备字段还原成原值（下次写盘照它走）
    this.sharedSlices[s] = restoreSharedFields(this.slices[s], this.sharedSlices[s]);

    this._stores[s].set({ ...this.slices[s] });
    this._scheduleSave();
    return this.get(s);
  }

  /**
   * 防抖写盘（300ms）。
   *
   * ⚠️ 写的是 `sharedSlices` 而不是 `slices` —— 这是「本机改动不外流」的唯一保障。
   * 误写成 slices 时症状是：手机上把字号调到 20，桌面同步后也变 20，
   * 且用户改回去会把手机再带跑，两边互相拆台。
   */
  private _scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.plugin
        .saveData(STORAGE_KEY, {
          version: 2,
          book: this.sharedSlices.book,
          pdf: this.sharedSlices.pdf,
        })
        .catch(() => {});
    }, 300);
  }

  /** 双分片作用域视图：duck-typed 与 ReaderSettingsStore 同签名（get/update/subscribe/load），
   *  但读写固定路由到指定 scope——ReaderView 及其子组件零改动即可按 Tab 类型隔离。 */
  scopeView(scope: ReaderSettingsScope): ReaderSettingsLike {
    return {
      get: () => this.get(scope),
      update: (patch) => this.update(patch, scope),
      subscribe: (run, invalidate) => this.subscribe(run, invalidate, scope),
      load: () => this.load(),
      getWidthDiag: () => this.getWidthDiag(scope),
      // 2026-11-03：scopeView 此前**没有** resetAll，而 ReaderView 的「重置阅读设置」
      // 调的正是 settingsStore.resetAll()，settingsStore 传进来的又是 scopeView 的返回值
      // ⇒ 点该按钮直接 TypeError（resetAll is not a function）。
      // 语义与本体一致：两个分片一起恢复出厂。
      resetAll: () => this.resetAll(),
    };
  }

  /**
   * 数据面板「重置阅读设置」：两个分片一起恢复出厂。
   *
   * 2026-12-05：顺带清掉本机设备层。否则「恢复出厂」之后，字号/栏数会被
   * localStorage 里那份旧覆盖层再盖回去，用户看到的是「点了重置没反应」。
   * 这里不走 update()：update 会把 DEFAULT 的设备字段写回 localStorage（重建
   * 覆盖层），而我们要的是**连覆盖层一起消失**。
   */
  resetAll(): void {
    for (const s of ["book", "pdf"] as ReaderSettingsScope[]) {
      clearDeviceOverride(s);
      this.slices[s] = cloneSettings(READER_DEFAULT_SETTINGS);
      this.sharedSlices[s] = cloneSettings(READER_DEFAULT_SETTINGS);
      this._stores[s].set({ ...this.slices[s] });
    }
    this._scheduleSave();
  }
}
