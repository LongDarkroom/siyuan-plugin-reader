/**
 * 阅读器 · 书库同步 —— 差异判定
 * ----------------------------------------------------------------
 * **纯函数，零 IO**。所有"该传哪本、该拉哪本、哪本冲突"的判断都在这里，
 * 引擎只负责按输出的动作列表干活。这样 `smoke-sync-diff` 能把判定表逐行钉死 ——
 * 这类"看起来简单、边界一堆"的逻辑，边写边试必然出 bug。
 *
 * ## 判定表（对应设计方案 §4.4）
 *
 * | 本地 | 云端 | 结论 |
 * |---|---|---|
 * | 有，未加入云端 | 无 | local-only，**不传**（opt-in） |
 * | 有，曾同步过 | 无 | cloud-removed，**不自动重传** |
 * | 有，从未同步过 | 无 | 首次上传 |
 * | 无 | 有 | cloud-only，默认不自动下 |
 * | 两侧 rev 相同 | 有 | synced（零请求） |
 * | local > remote 且 remote ≤ base | 有 | 上传 |
 * | local < remote 且 local ≤ base | 有 | 下载 |
 * | 两侧都 > base | 有 | **冲突** |
 *
 * ## 两个容易错的地方
 *
 * 1. **base = 0 表示"从未同步过"，此时不判冲突**。一台设备第一次看到某本书，
 *    本地 v1、云端 v2，那是"云端更新"而不是"两边都改了"。只有曾经同步过
 *    （base > 0）才有资格谈分叉。
 * 2. **书文件和阅读数据是两条独立的线**。书文件 up + 配置 same 是完全正常的状态
 *    （重新导入了同一本书，但没读），不能因为有 up 就把 config 也写一遍。
 */
import type {
  BookRowState,
  LocalBookSnapshot,
  PlanOptions,
  PlanRow,
  RemoteBookEntry,
  RemoteLibrary,
  SyncAction,
  SyncPart,
  SyncPlan,
} from "./sync-types.ts";

type Cmp = "same" | "up" | "down" | "conflict";

/**
 * 单个维度（书文件 / 阅读数据）的比较。
 * @param base 上次成功同步时的本地版本，0 表示从未同步
 */
export function compareRev(local: number, remote: number, base: number): Cmp {
  if (local === remote) return "same";
  // 从未同步过 ⇒ 没有分叉的资格，谁大听谁的
  if (base <= 0) return local > remote ? "up" : "down";
  if (local > remote) return remote > base ? "conflict" : "up";
  return local > base ? "conflict" : "down";
}

function mkRow(
  bookId: string,
  title: string,
  state: BookRowState,
  action?: SyncAction,
  extra: Partial<PlanRow> = {}
): PlanRow {
  return { bookId, title, state, action, ...extra };
}

function uploadAction(
  bookId: string,
  parts: SyncPart[],
  size: number,
  reason: string
): SyncAction {
  return { kind: "upload", bookId, parts, bytes: parts.includes("book") ? size : 0, reason };
}

function downloadAction(
  bookId: string,
  parts: SyncPart[],
  size: number,
  reason: string
): SyncAction {
  return { kind: "download", bookId, parts, bytes: parts.includes("book") ? size : 0, reason };
}

/** 把"哪个维度要传"翻译成行状态 + 动作 */
function resolveRow(
  L: LocalBookSnapshot,
  R: RemoteBookEntry,
  bookCmp: Cmp,
  configCmp: Cmp,
  opts: PlanOptions
): PlanRow {
  const parts: SyncPart[] = [];
  if (bookCmp === "up") parts.push("book");
  if (configCmp === "up") parts.push("config");

  // ── 冲突优先 ──
  if (bookCmp === "conflict" || configCmp === "conflict") {
    const field: "book" | "config" = bookCmp === "conflict" ? "book" : "config";
    if (opts.conflictPolicy === "ask") {
      return mkRow(
        L.bookId,
        L.title,
        "conflict",
        { kind: "conflict", bookId: L.bookId, localRev: L.bookRev, remoteRev: R.rev, field },
        { localRev: L.bookRev, remoteRev: R.rev }
      );
    }
    if (opts.conflictPolicy === "local") {
      if (opts.mode === "download-only") {
        return mkRow(L.bookId, L.title, "conflict", undefined, { localRev: L.bookRev, remoteRev: R.rev });
      }
      return mkRow(
        L.bookId,
        L.title,
        "pending-up",
        uploadAction(L.bookId, bookCmp === "conflict" ? ["book", "config"] : ["config"], L.size, "冲突：按本机覆盖"),
        { localRev: L.bookRev, remoteRev: R.rev }
      );
    }
    // remote 赢
    if (opts.mode === "upload-only") {
      return mkRow(L.bookId, L.title, "conflict", undefined, { localRev: L.bookRev, remoteRev: R.rev });
    }
    return mkRow(
      L.bookId,
      L.title,
      "pending-down",
      downloadAction(L.bookId, bookCmp === "conflict" ? ["book", "config"] : ["config"], R.size, "冲突：按云端覆盖"),
      { localRev: L.bookRev, remoteRev: R.rev }
    );
  }

  // ── 本地要上传 ──
  if (parts.length) {
    if (opts.mode === "download-only") {
      return mkRow(L.bookId, L.title, "pending-up", undefined, { localRev: L.bookRev, remoteRev: R.rev });
    }
    return mkRow(L.bookId, L.title, "pending-up", uploadAction(L.bookId, parts, L.size, "本地更新"), {
      localRev: L.bookRev,
      remoteRev: R.rev,
    });
  }

  // ── 云端要下本地 ──
  const downParts: SyncPart[] = [];
  if (bookCmp === "down") downParts.push("book");
  if (configCmp === "down") downParts.push("config");
  if (downParts.length) {
    if (opts.mode === "upload-only") {
      return mkRow(L.bookId, L.title, "pending-down", undefined, { localRev: L.bookRev, remoteRev: R.rev });
    }
    return mkRow(
      L.bookId,
      L.title,
      "pending-down",
      downloadAction(L.bookId, downParts, R.size, "云端更新"),
      { localRev: L.bookRev, remoteRev: R.rev }
    );
  }

  return mkRow(L.bookId, L.title, "synced", undefined, { localRev: L.bookRev, remoteRev: R.rev });
}

export function planSync(
  local: LocalBookSnapshot[],
  remote: RemoteLibrary,
  opts: PlanOptions
): SyncPlan {
  const tomb = new Set(remote.tombstones.map((t) => t.bookId));
  const remoteMap = new Map<string, RemoteBookEntry>();
  for (const b of remote.books) {
    if (tomb.has(b.bookId)) continue; // 墓碑优先于条目（并发情况下可能出现两者都在）
    remoteMap.set(b.bookId, b);
  }

  const rows: PlanRow[] = [];
  const seen = new Set<string>();

  for (const L of local) {
    seen.add(L.bookId);
    const R = remoteMap.get(L.bookId);

    if (!R) {
      if (!L.inCloud) {
        rows.push(mkRow(L.bookId, L.title, "local-only", undefined, { localRev: L.bookRev }));
        continue;
      }
      // 曾经同步过 ⇒ 云端是被移除了，绝不自动重传（可能是用户主动清理的）
      if (L.baseBookRev > 0 || L.baseConfigRev > 0) {
        rows.push(
          mkRow(L.bookId, L.title, "cloud-removed", undefined, {
            localRev: L.bookRev,
            lastError: "云端已移除，本机保留",
          })
        );
        continue;
      }
      if (opts.mode === "download-only") {
        rows.push(mkRow(L.bookId, L.title, "local-only", undefined, { localRev: L.bookRev }));
        continue;
      }
      rows.push(
        mkRow(L.bookId, L.title, "pending-up", uploadAction(L.bookId, ["book", "config"], L.size, "首次上传"), {
          localRev: L.bookRev,
        })
      );
      continue;
    }

    const bookCmp = compareRev(L.bookRev, R.rev, L.baseBookRev);
    const configCmp = compareRev(L.configRev, R.configRev, L.baseConfigRev);
    rows.push(resolveRow(L, R, bookCmp, configCmp, opts));
  }

  // 云端独有
  for (const R of remoteMap.values()) {
    if (seen.has(R.bookId)) continue;
    const autoPull = opts.mode === "download-only" || (opts.mode === "two-way" && opts.autoPullBooks);
    if (autoPull) {
      rows.push(
        mkRow(R.bookId, R.title, "pending-down", downloadAction(R.bookId, ["book", "config"], R.size, "云端新书"), {
          remoteRev: R.rev,
        })
      );
    } else {
      rows.push(mkRow(R.bookId, R.title, "cloud-only", undefined, { remoteRev: R.rev }));
    }
  }

  const counts = { upload: 0, download: 0, conflict: 0, skipped: 0 };
  let uploadBytes = 0;
  let downloadBytes = 0;
  for (const r of rows) {
    if (r.state === "conflict") counts.conflict++;
    else if (r.action?.kind === "upload") {
      counts.upload++;
      uploadBytes += r.action.bytes;
    } else if (r.action?.kind === "download") {
      counts.download++;
      downloadBytes += r.action.bytes;
    } else counts.skipped++;
  }

  return { rows, counts, uploadBytes, downloadBytes };
}
