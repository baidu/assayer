import type { LooseJson } from '../util/json.js';
import { describe, expect, it } from 'vitest';
import { runGraph, type NodeRunners } from './interpret.js';
import type { IterGraph } from '../schemas/iter.js';

// 验「子图每次进入重置内层预算」:外层 loop 重入子图时,子图内的阶段重试额度要重新满额,
// 而不是被首次进入耗尽后一直为 0。对齐手写管线"每个 macro 轮给 ② 满额重试"。
const claim = (id: string, extra: Record<string, unknown>) => ({
  id, kind: 'claim', role: id, output: { contract: 'c', claims: [] }, ...extra,
} as LooseJson);
const check = (id: string, on: Record<string, unknown>) => ({
  id, kind: 'check', impl: 'registry://check/x', on,
} as LooseJson);

// 内层子图:a → ga,ga 永远 fail,retry 回 a,limit=2(= 1 初 + 2 retry = 3 次 a),耗尽即 exhausted。
const subgraph: IterGraph = {
  entry: 'a',
  nodes: [
    claim('a', { next: { to: 'ga' } }),
    check('ga', { fail: { retry: 'a', loop: 'inner', limit: 2 } }),
  ],
};
// 顶层:outer(带子图,卡死→reenter)、reenter(前两次 again 回 outer,第三次 stop→done)。
const graph: IterGraph = {
  entry: 'outer',
  nodes: [
    claim('outer', { subgraph, onExhausted: { to: 'reenter' }, next: 'done' }),
    check('reenter', { again: { backTo: 'outer', loop: 're', limit: 5 }, stop: 'done' }),
  ],
};

describe('子图每次进入重置内层重试额度', () => {
  it('重入 3 次,每次都拿到满额内层重试(a 共 9 次,而非 5 次)', async () => {
    let aCalls = 0;
    let reenterSeen = 0;
    const runners: NodeRunners = {
      claim: async (node) => { if (node.id === 'a') aCalls++; },
      check: async (node) => {
        if (node.id === 'ga') return 'fail';            // 内层永远失败 → 子图必 exhausted
        if (node.id === 'reenter') return (++reenterSeen <= 2) ? 'again' : 'stop';
        throw new Error(`unexpected check ${node.id}`);
      },
    };
    const r = await runGraph(graph, runners, { retryBudget: 0, backtrackBudget: 0, maxSteps: 2000 });
    expect(r.status).toBe('done');
    expect(reenterSeen).toBe(3);        // 卡死 3 次(初次 + 2 次重入后)
    expect(aCalls).toBe(9);             // 每次进子图都满额:3 次 × 3 轮 = 9(全局不重置会是 3+1+1=5)
  });
});
