// 对话时间线里的运行卡片(console-polish 13):每次运行一张「开始」、跑完一张「结束」,按时间插在对应位置。纯函数,便于单测。
import { tr } from '../i18n';
import type { RunSummary } from '../api/iter';

export interface RunCardEvent { key: string; at: number; kind: 'start' | 'end'; run: RunSummary; nth: number }

export function runCardEvents(runs: RunSummary[]): RunCardEvent[] {
  const out: RunCardEvent[] = [];
  runs.forEach((r, i) => {
    const s = Date.parse(r.startedAt);
    if (Number.isFinite(s)) out.push({ key: `${r.runId}:start`, at: s, kind: 'start', run: r, nth: i + 1 });
    const e = r.endedAt ? Date.parse(r.endedAt) : NaN;
    if (r.status !== 'running' && Number.isFinite(e)) out.push({ key: `${r.runId}:end`, at: e, kind: 'end', run: r, nth: i + 1 });
  });
  return out.sort((a, b) => a.at - b.at);
}

/**
 * 卡片放在「时间在它之后的第一条记录」前面;比所有记录都晚的放在末尾。
 * 返回:before[i] = 排在第 i 条记录前面的卡片;tail = 末尾的卡片。
 */
export function placeByTime<T extends { at: number }>(entries: Array<{ at: number }>, extras: T[]): { before: Map<number, T[]>; tail: T[] } {
  const before = new Map<number, T[]>();
  const tail: T[] = [];
  for (const x of extras) {
    const i = entries.findIndex((e) => e.at > x.at);
    if (i < 0) tail.push(x);
    else before.set(i, [...(before.get(i) ?? []), x]);
  }
  return { before, tail };
}

/** 结束卡片上的关键数字 */
export function runCardFacts(r: RunSummary): string[] {
  const f: string[] = [];
  if (r.final) f.push(tr('Final pick {0}', r.final));
  if (r.testScore != null) f.push(tr('test {0}', r.testScore));
  if (r.score != null) f.push(tr('Judge {0}', r.score));
  if (r.wallSec != null) f.push(r.wallSec >= 60 ? tr('{0} min', Math.round(r.wallSec / 60)) : `${r.wallSec}s`);
  if (r.tokens != null) f.push(`${r.tokens >= 10_000 ? `${Math.round(r.tokens / 1000)}K` : r.tokens} token`);
  return f;
}
