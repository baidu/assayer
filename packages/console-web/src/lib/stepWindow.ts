import { tr } from '../i18n';
// 步骤窗口(console-polish 12.2):图复杂时上方步骤条只画当前附近的几格,其余折成省略段。纯函数,便于单测。
// 规则:不超过 max 格就全画;否则按**实际执行顺序**(trace)取最近 recent 个跑过的 + 当前 + 接下来可能去的地方
// (当前节点的出边,包括没过时退回去的回边),按图上的顺序排开,中间没选中的连续几格折成一个省略段。

export interface WinNode { id: string; state: 'pending' | 'running' | 'done' | 'failed'; visits: number }
export type WinItem<N extends WinNode> =
  | { t: 'node'; node: N; next?: 'forward' | 'back' }
  | { t: 'gap'; ids: string[]; done: number; pending: number };

export interface WindowOpts { max?: number; recent?: number; maxNext?: number }

export function stepWindow<N extends WinNode>(nodes: N[], trace: string[], current: string | null, outs: Array<{ to: string; back?: boolean }>, o: WindowOpts = {}): WinItem<N>[] {
  const max = o.max ?? 7; const recent = o.recent ?? 2; const maxNext = o.maxNext ?? 2;
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  const nextOf = new Map<string, 'forward' | 'back'>();
  if (current) {
    const ci = order.get(current) ?? -1;
    for (const e of outs) {
      if (nextOf.size >= maxNext || e.to === current || !order.has(e.to)) continue;
      nextOf.set(e.to, e.back || (order.get(e.to)! < ci) ? 'back' : 'forward');
    }
  }
  const tag = (n: N): WinItem<N> => ({ t: 'node', node: n, ...(nextOf.has(n.id) ? { next: nextOf.get(n.id)! } : {}) });
  if (nodes.length <= max) return nodes.map(tag);

  const keep = new Set<string>();
  if (current) {
    keep.add(current);
    for (let i = trace.length - 1; i >= 0 && keep.size < 1 + recent; i--) if (trace[i] !== current && order.has(trace[i]!)) keep.add(trace[i]!);
    for (const id of nextOf.keys()) keep.add(id);
  } else if (trace.length) {
    // 已结束 / 停住:最后跑过的几步
    for (let i = trace.length - 1; i >= 0 && keep.size < 1 + recent; i--) if (order.has(trace[i]!)) keep.add(trace[i]!);
  } else {
    // 还没开始:前几步
    for (const n of nodes.slice(0, max - 1)) keep.add(n.id);
  }
  const out: WinItem<N>[] = [];
  let gap: N[] = [];
  const flush = (): void => {
    if (!gap.length) return;
    out.push({ t: 'gap', ids: gap.map((g) => g.id), done: gap.filter((g) => g.state === 'done' || g.state === 'failed').length, pending: gap.filter((g) => g.state === 'pending' || g.state === 'running').length });
    gap = [];
  };
  for (const n of nodes) {
    if (keep.has(n.id)) { flush(); out.push(tag(n)); } else gap.push(n);
  }
  flush();
  return out;
}

/** 省略段的说明:全是做完的 / 全是没到的 / 混着的 */
export function gapText(g: { done: number; pending: number }): string {
  if (!g.pending) return tr('…{0} steps done', g.done);
  if (!g.done) return tr('…{0} more steps', g.pending);
  return tr('…{0} more steps', g.done + g.pending);
}
