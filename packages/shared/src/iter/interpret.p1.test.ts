import { describe, expect, it } from 'vitest';
import { runGraph, type NodeRunners } from './interpret.js';
import './stores.js';   // 触发内置 counter/kv store 注册
import type { IterGraph } from '../schemas/iter.js';

// P1:回边 limit 分别记数(替全局预算)+ store 节点读写经 ctx。

describe('P1 back-edge limit: counted per back edge, not against the global budget', () => {
  it('fail→retry(limit=2) is exhausted after two retries even with a large global retryBudget', async () => {
    const g = {
      entry: 'A',
      nodes: [
        { id: 'A', kind: 'claim', role: 'a', output: { contract: 'c', claims: [] }, next: { to: 'g' } },
        { id: 'g', kind: 'check', impl: 'registry://gate/x', on: { fail: { retry: 'A', loop: 'small', limit: 2 } } },
      ],
    } as unknown as IterGraph;
    const runners: NodeRunners = { claim: async () => {}, check: async () => 'fail' };
    const r = await runGraph(g, runners, { retryBudget: 99, backtrackBudget: 99 });
    expect(r.status).toBe('exhausted');
    expect(r.terminal).toContain('loop small limit 2 exhausted');
  });
});

describe('P1 store: claim writes, check reads, via ctx handles (filtered by reads/writes)', () => {
  it('counter increments to the threshold, then check lets it finish as done', async () => {
    const g = {
      entry: 'A',
      nodes: [
        { id: 'cnt', kind: 'store', impl: 'registry://store/counter' },
        { id: 'A', kind: 'claim', role: 'a', output: { contract: 'c', claims: [] }, writes: ['cnt'], next: { to: 'g' } },
        { id: 'g', kind: 'check', impl: 'registry://gate/x', reads: ['cnt'], on: { done: 'done', loop: { retry: 'A', limit: 9 } } },
      ],
    } as unknown as IterGraph;
    let lastSeen = -1;
    const runners: NodeRunners = {
      claim: async (_n, _t, ctx) => { await ctx!.stores.cnt!.query('inc'); },
      check: async (_n, _t, ctx) => { const n = Number(await ctx!.stores.cnt!.read()); lastSeen = n; return n >= 2 ? 'done' : 'loop'; },
    };
    const r = await runGraph(g, runners, { retryBudget: 0, backtrackBudget: 0 });
    expect(r.status).toBe('done');
    expect(lastSeen).toBe(2);
  });
});
