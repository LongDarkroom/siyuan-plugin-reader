/**
 * 阅读器 · 书库同步 —— 数据模型
 * ----------------------------------------------------------------
 * 三条原则（对应 `docs/RE书库同步-设计方案-2026-12-04.md` §4.3）：
 *
 * 1. **两个 rev 必须分开**。书文件版本（`rev`）和阅读数据版本（`configRev`）
 *    是两条独立的线。合成一个的话，每次翻页都会让引擎以为"书变了"，
 *    于是重传整本书 —— 这是最容易犯、后果最贵的错。
 * 2. **不信时钟**。冲突判定只用 rev 与 baseRev 的分叉（等同 git 的
 *    fast-forward 判断），`updatedAt` 只用于展示和墓碑。
 * 3. **删除不传播**。云端没有某本书 ≠ 本地要删它。只写墓碑，由用户手动清理。
 */

/** 云端 library.json 里的一本书 */
export interface RemoteBookEntry {
  bookId: string;
  /** 原始文件名（含扩展名）。刻意不放进对象路径 —— 书名带 `/`、emoji、Windows 保留字都会出事 */
  fileName: string;
  title: string;
  author?: string;
  format: string;
  /** 字节数，用于 HEAD 比对与进度估算 */
  size: number;
  etag?: string;
  hasCover: boolean;
  /** 书文件版本：导入时 1，重新导入同一 bookId 才 ++。与阅读进度无关 */
  rev: number;
  /** 阅读数据版本（冗余缓存，权威在 `books/<id>/config.json`） */
  configRev: number;
  /** 最近一次任一侧变化的时间，仅用于展示与诊断 */
  updatedAt: number;
  /** 上传它的设备名，仅用于诊断（不参与合并决策） */
  uploadedBy?: string;
}

/** 云端全库清单。唯一真相，引擎永远先读它再干活 */
export interface RemoteLibrary {
  version: 1;
  updatedAt: number;
  books: RemoteBookEntry[];
  /** 已移出云端的书。只记不删，防止"删了又被另一台设备传回来" */
  tombstones: { bookId: string; at: number }[];
}

/** 书内批注（云端信封里的一份拷贝，软删 + updatedAt LWW） */
export interface RemoteAnnotation {
  id: string;
  type: "highlight" | "note" | "bookmark";
  cfi?: string;
  page?: number;
  text?: string;
  note?: string;
  color?: string;
  createdAt: number;
  updatedAt: number;
  /** 软删除：靠 updatedAt 赢，不靠"数组里没有" */
  deleted?: boolean;
}

/** 阅读信封：裁剪过的进度 + 书内批注，不含书名作者（那在 library.json） */
export interface RemoteConfig {
  version: 1;
  bookId: string;
  rev: number;
  updatedAt: number;
  progress?: {
    fraction?: number;
    cfi?: string;
    page?: number;
    chapter?: number;
    label?: string;
  };
  annotations?: RemoteAnnotation[];
  stats?: { readingMs?: number; sessions?: number };
}

/** 单本书在书架索引里存的同步状态（`meta.sync`） */
export interface BookSyncState {
  /** 书文件版本 */
  bookRev: number;
  /** 阅读数据版本 */
  configRev: number;
  /** 上次成功同步时的书文件版本 —— 与云端 rev 的分叉检测靠它 */
  baseBookRev: number;
  /** 上次成功同步时的阅读数据版本 */
  baseConfigRev: number;
  /** 用户是否把这本书加入云端（opt-in 的唯一开关，默认 false） */
  inCloud: boolean;
  updatedAt: number;
  /** 最近一次成功同步的时间 */
  syncedAt?: number;
  /** 最近一次失败的原因（面向用户的一句话） */
  lastError?: string;
}

/** 行状态：UI 只有这 7 个，不要更多 */
export type BookRowState =
  | "synced" // 两侧一致
  | "pending-up" // 本地比云端新
  | "pending-down" // 云端比本地新
  | "local-only" // 本地有、不在云端（未加入同步）
  | "cloud-only" // 云端有、本地没有（可下载）
  | "cloud-removed" // 曾在云端、现在没了（不自动重传）
  | "conflict" // 两侧都改过，等策略
  | "failed"; // 上次失败

/** 差异计算用的本地快照（从 BookMeta 派生，不碰 store） */
export interface LocalBookSnapshot {
  bookId: string;
  title: string;
  fileName: string;
  size: number;
  bookRev: number;
  configRev: number;
  baseBookRev: number;
  baseConfigRev: number;
  inCloud: boolean;
  updatedAt: number;
  lastError?: string;
}

/** 同步方向。`upload-only` / `download-only` 是 Readest 的 Send only / Receive only */
export type SyncMode = "two-way" | "upload-only" | "download-only";

/** 冲突策略。`ask` 是默认 —— 静默覆盖进度是最不可接受的行为 */
export type ConflictPolicy = "ask" | "local" | "remote";

/** 要传哪几部分 */
export type SyncPart = "book" | "config";

/** 一条可执行动作 */
export type SyncAction =
  | { kind: "upload"; bookId: string; parts: SyncPart[]; bytes: number; reason: string }
  | { kind: "download"; bookId: string; parts: SyncPart[]; bytes: number; reason: string }
  | { kind: "conflict"; bookId: string; localRev: number; remoteRev: number; field: "book" | "config" }
  | { kind: "cleanup-remote"; bookId: string };

/** 一行（UI 表格的一行 = 一本书） */
export interface PlanRow {
  bookId: string;
  title: string;
  state: BookRowState;
  action?: SyncAction;
  localRev?: number;
  remoteRev?: number;
  lastError?: string;
}

/** planSync 的产物 */
export interface SyncPlan {
  rows: PlanRow[];
  counts: {
    upload: number;
    download: number;
    conflict: number;
    skipped: number;
  };
  /** 本次预计上传/下载的字节数（只算书文件，配置几十 KB 忽略不计） */
  uploadBytes: number;
  downloadBytes: number;
}

export interface PlanOptions {
  mode: SyncMode;
  conflictPolicy: ConflictPolicy;
  /**
   * 是否自动接收云端新书（cloud-only 行直接下）。
   * 默认 **false**：另一台设备加了一本书，这台只在面板里显示"可下载"，
   * 点一下才拉。304 MB 的量级下，自动下载是会出事的。
   */
  autoPullBooks?: boolean;
}
