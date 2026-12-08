/**
 * 滚轮翻页手势判定（纯逻辑，无 DOM 依赖，可单测）。
 *
 * ## 为什么要单独抽一层
 * 滚轮翻页最容易出问题的不是"翻不翻"，而是**翻几次**：
 *   - 触控板一次惯性滑会连发几十个 wheel 事件 → 不做抑制就会一次滑过好几页；
 *   - 鼠标滚轮一格 = deltaY 100~120px，阈值太小则一格翻两页；
 *   - 慢速拖动几秒钟才累计够阈值 → 用户以为没反应。
 * 这些都是**纯数值判定**，与 foliate / DOM 无关 ⇒ 抽成纯函数，用单测钉死，
 * 视图层只负责"把 wheel 事件喂进来 + 按返回值翻页"。
 *
 * ## 参数取值参考 Readest 0.12.12
 *   apps/readest-app/src/app/reader/utils/wheelGesture.ts
 *     DEFAULT_THRESHOLD = 30        触发阈值（px）
 *     DEFAULT_IDLE_RESET_MS = 200   空闲复位窗口（ms）
 *     DEFAULT_LINE_HEIGHT = 40      deltaMode=1（行）折算用
 *     DEFAULT_PAGE_HEIGHT = 800     deltaMode=2（页）折算用
 *
 * ## 2026-12-07 重构：固定抑制窗口 → 位移配额
 * 原实现只有"翻页后 180ms 内吞掉事件"一道防线。这在 macOS 上失效：
 * Mos / Mac Mouse Fix / SmoothScroll / LinearMouse 这类**平滑滚动软件**会把
 * 物理滚轮的一格重采样成一长串间隔 ~16ms 的事件流（还带惯性尾巴），
 * 于是每过 180ms 就重新攒够 30px 再翻一页 —— 用户"稍微滚一下"就翻 4~5 页。
 *
 * 现在改成**按位移配额**（一格 = 一页，滚几格翻几页）：
 *   ① **离散格通道**：位移 ≥ max(40, threshold) 且与上一事件隔 ≥ 60ms，
 *      认定"物理滚轮一格" ⇒ 一格一页，且不受 suppressMs 节流（否则连滚丢格）。
 *   ② **平滑流通道**：第 1 页攒 threshold；之后**每页恒定再攒 spillPx**（≈ 一格行程）。
 *      恒定是为了"滚几格翻几页" —— 曾用"每页代价 ×3"，结果越翻越难推动，手感发顿。
 *   ③ **抑制期不丢位移**：suppressMs 只是"两次翻页的最小时间间隔"（节流上限 ≈4 页/秒），
 *      期间的事件照样计入 acc，节流一过立刻按已攒到的位移翻，不要求重新蓄力。
 *   ④ **反向纠正**：已翻过页后反向攒够 threshold ⇒ 立刻翻回，且不受节流限制。
 *
 * 三条合起来：轻滚 = 1 页；连滚 = 每滚一格一页、节奏均匀；滚过头一碰就回。
 *
 * ⚠️ 不要照抄 CSS scroll-snap：Readest 自己也没有用 scroll-snap，
 *    我们同样不用（分页模式的翻页由 foliate 的 #scrollToPage 负责）。
 */

/** 翻页方向：prev=往回，next=往前（逻辑方向，与书写方向无关） */
export type WheelDirection = "prev" | "next";

export interface WheelSample {
  /** 横向滚动量 */
  deltaX: number;
  /** 纵向滚动量 */
  deltaY: number;
  /** 事件时间戳（ms） */
  timeStamp: number;
  /** WheelEvent.deltaMode：0=像素 1=行 2=页 */
  deltaMode?: number;
}

export interface WheelGestureOptions {
  /** 累计多少 px 才翻一页 */
  threshold?: number;
  /** 超过这个空闲时长就清零累计（ms） */
  idleResetMs?: number;
  /** deltaMode=1 时的行高折算基准 */
  lineHeight?: number;
  /** deltaMode=2 时的页高折算基准 */
  pageHeight?: number;
  /** 平滑流里两次翻页的最小时间间隔（ms）：节流上限，不是"丢弃位移" */
  suppressMs?: number;
  /** 单次位移达到这个量且间隔够久 ⇒ 视为"物理滚轮一格" */
  discreteDelta?: number;
  /** 判定"一格"所需的最小事件间隔（ms）：平滑流的事件间隔远小于此 */
  discreteGapMs?: number;
  /** 同一手势内第 2 页起，每翻一页要再攒多少 px（恒定） */
  spillPx?: number;
  /** 反向纠正要攒多少 px 才翻回去（大于 threshold，避免惯性回弹误翻） */
  reversePx?: number;
  /** 惯性尾巴的速度门槛（px/ms）：低于它且已翻过页 ⇒ 按 tailDamp 计入 */
  tailSpeed?: number;
  /** 惯性尾巴的打折比例（0~1）。不能取 0：慢速软件整格都可能低于门槛 */
  tailDamp?: number;
}

export interface WheelGestureDetector {
  /**
   * 喂入一个 wheel 采样；返回翻页方向，或 null（本次不翻）。
   *
   * `opts.suppressMs` 可覆盖本次的节流窗口 —— 滚轮翻页的动画时长是自适应的
   * （见 ReaderView 的 wheelTurnDuration），节流必须**不短于动画**，否则下一页
   * 会在 foliate 还锁着的时候到达，被 `#turnPage` 静默吞掉：用户滚了、页面没动。
   */
  feed(sample: WheelSample, opts?: { suppressMs?: number }): WheelDirection | null;
  /** 清空累计（切书 / 换模式 / 失焦时调用） */
  reset(): void;
  /** 当前是否处于抑制窗口（两次翻页的最小间隔内） */
  isSuppressed(timeStamp: number): boolean;
}

export const DEFAULT_WHEEL_THRESHOLD = 50;
export const DEFAULT_WHEEL_IDLE_RESET_MS = 200;
export const DEFAULT_WHEEL_LINE_HEIGHT = 40;
export const DEFAULT_WHEEL_PAGE_HEIGHT = 800;
/** 平滑流节流：两次翻页至少隔这么久（≈ 4 页/秒），期间位移照常累计 */
export const DEFAULT_WHEEL_SUPPRESS_MS = 250;
/** 单次位移够大才可能是"物理滚轮一格" */
export const DEFAULT_WHEEL_DISCRETE_DELTA = 80;
/** 平滑滚动软件的事件间隔通常 8~16ms；机械滚轮一格之间常 ≥60ms */
export const DEFAULT_WHEEL_DISCRETE_GAP_MS = 60;
/**
 * 第 2 页起每页要攒的位移。
 *
 * 这个值本质上就是"平滑软件把一格放大成了多少 px"，只能靠覆盖常见区间来定：
 * 320（一格 8px×40 帧）到 560（慢速软件放得更狠）。取 560 是**偏保守**的一侧 ——
 * 用户反馈"稍微滚一下就翻两页"比"连滚时少一页"更烦人，宁可少翻不超发。
 *
 * 曾经取 440，实测"一格 500px + 尾巴"仍会翻两页（见下方 ④ 的 history）。
 */
export const DEFAULT_WHEEL_SPILL_PX = 560;
/** 反向纠正要攒的位移：取大一点，避免惯性回弹把页面"翻回去" */
export const DEFAULT_WHEEL_REVERSE_PX = 100;
/**
 * 惯性尾巴判定：速度低于这个值（px/ms）且已经翻过页 ⇒ 只按 damp 比例计入。
 *
 * ⚠️ 阈值不能太高、damp 不能到 0 —— Mos 这类软件把一格摊在 1s 以上时，
 *    整格的瞬时速度也就 0.3px/ms 左右，判太狠会"完全翻不动"。
 */
export const DEFAULT_WHEEL_TAIL_SPEED = 0.3;
export const DEFAULT_WHEEL_TAIL_DAMP = 0.15;

/** deltaMode 归一化：统一折算成"像素"再比较阈值。 */
export function normalizeWheelDelta(
  delta: number,
  mode: number | undefined,
  lineHeight: number,
  pageHeight: number
): number {
  if (mode === 1) return delta * lineHeight;
  if (mode === 2) return delta * pageHeight;
  return delta;
}

export function createWheelGestureDetector(options: WheelGestureOptions = {}): WheelGestureDetector {
  const threshold = options.threshold ?? DEFAULT_WHEEL_THRESHOLD;
  const idleResetMs = options.idleResetMs ?? DEFAULT_WHEEL_IDLE_RESET_MS;
  const lineHeight = options.lineHeight ?? DEFAULT_WHEEL_LINE_HEIGHT;
  const pageHeight = options.pageHeight ?? DEFAULT_WHEEL_PAGE_HEIGHT;
  const suppressMs = options.suppressMs ?? DEFAULT_WHEEL_SUPPRESS_MS;
  // 离散格的位移门槛不能低于 threshold —— 否则自定义大阈值时会被绕过。
  const discreteDelta = Math.max(options.discreteDelta ?? DEFAULT_WHEEL_DISCRETE_DELTA, threshold);
  const discreteGapMs = options.discreteGapMs ?? DEFAULT_WHEEL_DISCRETE_GAP_MS;
  const spillPx = options.spillPx ?? DEFAULT_WHEEL_SPILL_PX;
  const reversePx = Math.max(options.reversePx ?? DEFAULT_WHEEL_REVERSE_PX, threshold);
  const tailSpeed = options.tailSpeed ?? DEFAULT_WHEEL_TAIL_SPEED;
  const tailDamp = options.tailDamp ?? DEFAULT_WHEEL_TAIL_DAMP;

  /** 同一手势内累计的位移（带符号，翻页后才清零） */
  let acc = 0;
  /** 反向纠正累计（恒为非负，表示"朝反方向走了多少"） */
  let revAcc = 0;
  /** 本手势内已经翻了几页（决定下一页要攒多少） */
  let pages = 0;
  /** 本手势的翻页方向（1=next / -1=prev），0=还没定 */
  let dirSign = 0;
  let lastTs = Number.NEGATIVE_INFINITY;
  let firedAt = Number.NEGATIVE_INFINITY;

  /** 本手势内第 pages+1 页需要攒多少像素（第 1 页 threshold，之后每页恒为 spillPx）
   *  ⚠️ 不能写真 `threshold + done * spillPx` —— 那会变成"第 2 页 1 格、第 3 页 2 格、
   *     第 4 页 3 格"的三角数，滚 3 格只翻 2 页，手感就是越来越推不动。 */
  const needFor = (done: number): number => (done === 0 ? threshold : spillPx);

  const resetAll = () => {
    acc = 0;
    revAcc = 0;
    pages = 0;
    dirSign = 0;
    lastTs = Number.NEGATIVE_INFINITY;
    firedAt = Number.NEGATIVE_INFINITY;
  };

  const reset = () => {
    acc = 0;
    revAcc = 0;
    pages = 0;
    dirSign = 0;
  };

  return {
    feed(sample: WheelSample, opts?: { suppressMs?: number }): WheelDirection | null {
      const now = sample.timeStamp;
      // ⓪ 时钟回退防御：调用方应喂同一时钟（Date.now()）。万一喂进来的时间戳
      //    比已记录的还早（换了时钟源 / 系统时间被回调），旧的 firedAt 会永远
      //    在"未来"，抑制窗口永远命中 ⇒ 滚轮彻底失灵。此时作废旧窗口重新开始。
      if (now < lastTs || now < firedAt) {
        resetAll();
      }

      const dy = normalizeWheelDelta(sample.deltaY, sample.deltaMode, lineHeight, pageHeight);
      const dx = normalizeWheelDelta(sample.deltaX, sample.deltaMode, lineHeight, pageHeight);

      // ① 主轴判定：横向分量占优 ⇒ 不是翻页意图（触控板横滑 / 横向滚动）
      if (Math.abs(dx) > Math.abs(dy)) {
        acc = 0;
        revAcc = 0;
        return null;
      }
      if (dy === 0) return null;

      // ② 与上一事件的间隔：决定"这是同一手势的延续，还是新的一格"
      const gap = now - lastTs;
      // 超过空闲窗口 ⇒ 之前的累计与配额全部作废（慢慢拖不会"突然"翻）
      if (gap > idleResetMs) {
        acc = 0;
        revAcc = 0;
        pages = 0;
        dirSign = 0;
      }
      // ⚠️ lastTs 必须在任何 return 之前更新：抑制期内手势仍是连续的，
      //    否则抑制一结束就会因为"看起来闲置了 250ms"把配额和累计误清零，
      //    平滑流的下一批事件又从 0 开始攒够 30px ⇒ 回到"每 250ms 翻一页"。
      lastTs = now;

      // ③ 离散格通道：位移够大 + 间隔够久 ⇒ 这是一次明确的"滚了一格"。
      //    机械滚轮每格之间天然有 60ms 以上的间隔；平滑流的惯性尾巴是 16ms，
      //    所以这条不会把尾巴误判成连续格。**不受 suppressMs 节流** ——
      //    "一格一页"本身就是明确意图，再加节流会让机械滚轮连滚时丢格。
      if (Math.abs(dy) >= discreteDelta && gap >= discreteGapMs) {
        acc = 0;
        revAcc = 0;
        // ⚠️ 这里**不能**写成 pages = 0。
        //    平滑软件常常"先甩一个大的、再跟一串小的"：大事件走本通道翻一页，
        //    若把配额清零，随后的惯性尾巴就按"第 1 页只需 threshold(50px)"重新计价，
        //    几百 px 的尾巴轻松凑满 ⇒ **一次物理滚动翻两页**。
        //    置 1 表示"本手势已经翻过一页"，后续尾巴必须按 spillPx 计。
        //    机械滚轮连滚不受影响：每格都先命中本通道，直接返回一页。
        pages = 1;
        dirSign = dy > 0 ? 1 : -1;
        firedAt = now;
        return dy > 0 ? "next" : "prev";
      }

      // ④ 反向纠正：本手势已经翻过页，用户往回滚 ⇒ 一碰就回。
      //    不受 suppressMs 限制 —— 纠正要跟手，不能让人"等半秒才翻回去"。
      //    ⚠️ 门槛要比 threshold 大得多：平滑软件停手时会有几像素的回弹，
      //       用 30px 会被误判成"用户想翻回去"，表现是页面自己跳回一页。
      if (pages > 0 && dirSign !== 0 && Math.sign(dy) !== dirSign) {
        acc = 0;
        revAcc -= dy * dirSign;
        if (revAcc >= reversePx) {
          revAcc = 0;
          pages = 1;                 // 纠正也算本手势翻了一页
          dirSign = -dirSign;
          firedAt = now;
          return dirSign > 0 ? "next" : "prev";
        }
        return null;
      }
      revAcc = 0;

      // ⑤ 先累计（关键）：抑制期内的事件**不丢弃**，位移照记。
      //    只丢弃位移的话，节流结束还得从头攒，手感就是"翻一页 → 卡住 → 再翻一页"。
      //
      //    ⚠️ 但**惯性尾巴要打折**：平滑软件一格之后还会持续减速地发 100~200px
      //       的小事件，全量计入就会攒够下一页 ⇒ "有时候多翻一页"。用速度
      //       （px/ms）而不是单次位移判定，才不会把"8ms 间隔 4px"这种正常速度误伤。
      const speed = Math.abs(dy) / Math.max(1, gap);
      const damp = pages > 0 && speed < tailSpeed ? tailDamp : 1;
      acc += dy * damp;

      // ⑥ 节流：两次翻页之间至少 suppressMs（≈4 页/秒的上限）。
      //    已累计的 acc 保留 ⇒ 一过节流就按实际位移结算。
      //    ⚠️ 调用方会传入"动画时长 + 余量"：节流短于动画时，下一页会在 foliate
      //       还锁着（#turnPage 的 #locked）时到达并被静默吞掉 —— 那就不是"顿"，
      //       是"滚了完全没反应"。这个不等式是整个手感的地基。
      const throttle = Math.max(0, opts?.suppressMs ?? suppressMs);
      if (now - firedAt < throttle) return null;

      // ⑦ 位移配额：第 1 页 30px，之后每页再 300px（线性）
      if (Math.abs(acc) < needFor(pages)) return null;

      const dir: WheelDirection = acc > 0 ? "next" : "prev";
      dirSign = acc > 0 ? 1 : -1;
      acc = 0;
      pages += 1;
      firedAt = now;
      return dir;
    },
    reset,
    isSuppressed(timeStamp: number): boolean {
      return timeStamp - firedAt < suppressMs;
    },
  };
}
