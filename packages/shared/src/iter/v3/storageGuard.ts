// 存储监测(系统运行稳定性):进化工作目录所在的盘剩余空间不足时,运行必须直接失败。
// 溢出之后再评测、再分析都没有意义,所以这里只回答一个问题——这些目录所在的盘还够不够写。
import { existsSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** 环境故障(存储不足):执行器不把它转成「节点出错」,而是让整个运行以异常结束。 */
export class StorageExceededError extends Error {
  readonly fatal = true;
  readonly path: string;
  readonly freeGb: number | null;
  readonly minFreeGb: number;
  readonly detail?: string;
  constructor(path: string, freeGb: number | null, minFreeGb: number, detail?: string) {
    super(`Out of storage: the disk holding ${path} ${freeGb == null ? 'cannot be checked' : `has only ${freeGb.toFixed(1)}G free`} (at least ${minFreeGb}G required)${detail ? `; ${detail}` : ''}`);
    this.name = 'StorageExceededError';
    this.path = path; this.freeGb = freeGb; this.minFreeGb = minFreeGb; this.detail = detail;
  }
}

export interface StorageStatus {
  /** 被检查的目录 */
  path: string;
  /** 实际取文件系统信息的目录(目录还不存在时是它最近的已存在的上级目录) */
  at: string;
  /** 所在盘的剩余空间(GiB);取不到时为 null */
  freeGb: number | null;
  ok: boolean;
  detail?: string;
}

const GB = 2 ** 30;

function nearestExisting(p: string): string {
  let cur = resolve(p);
  for (;;) {
    if (existsSync(cur)) return cur;
    const parent = dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

/** 逐个目录取所在盘的剩余空间;取不到文件系统信息不算通过。 */
export function storageStatus(paths: readonly string[], minFreeGb: number): StorageStatus[] {
  return paths.map((p) => {
    const at = nearestExisting(p);
    try {
      const s = statfsSync(at);
      const freeGb = Number(s.bavail) * Number(s.bsize) / GB;
      return { path: p, at, freeGb, ok: freeGb >= minFreeGb };
    } catch (e) {
      const detail = `Filesystem information unavailable (${String((e as Error)?.message ?? e).slice(0, 200)})`;
      return { path: p, at, freeGb: null, ok: false, detail };
    }
  });
}

/**
 * 检查这些目录所在的盘是否还有不少于 minFreeGb 的剩余空间;不足就抛出 StorageExceededError。
 * 阈值不大于 0 表示不检查。返回每个目录的检查结果(供中止时记录)。
 */
export function checkStorage(paths: readonly string[], minFreeGb: number): StorageStatus[] {
  if (!(minFreeGb > 0)) return [];
  const out = storageStatus(paths, minFreeGb);
  const bad = out.find((s) => !s.ok);
  if (bad) throw new StorageExceededError(bad.path, bad.freeGb, minFreeGb, bad.detail);
  return out;
}
