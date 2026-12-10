import { describe, expect, it } from 'vitest';
import { runGraph, type NodeRunners } from './interpret.js';
import type { IterGraph } from '../schemas/iter.js';

// 子图 exhausted(卡死/预算耗尽)→ claim 节点的 onExhausted 去向(如回 resume),而非终止整条。

const parent = (withOnExhausted: boolean): IterGraph => ({
  entry: 'M',
  nodes: [
    {
      id: 'M', kind: 'claim', role: 'm', output: { contract: 'c', claims: [] },
      ...(withOnExhausted ? { onExhausted: { to: 'R' } } : {}),
      next: { to: 'R' },
      subgraph: {
        entry: 'sA',
        nodes: [
          { id: 'sA', kind: 'claim', role: 'a', output: { contract: 'c', claims: [] }, next: { to: 'sg' } },
          { id: 'sg', kind: 'check', impl: 'registry://gate/x', on: { fail: { retry: 'sA', limit: 1 } } },
        ],
      },
    },
    { id: 'R', kind: 'claim', role: 'r', output: { contract: 'c', claims: [] }, next: 'done' },
  ],
} as unknown as IterGraph);

const failRunners: NodeRunners = { claim: async () => {}, check: async () => 'fail' };

describe('子图 exhausted → onExhausted 路由', () => {
  it('声明 onExhausted:子图卡死后走到 R、整条 done(不终止)', async () => {
    const r = await runGraph(parent(true), failRunners, { retryBudget: 99, backtrackBudget: 99 });
    expect(r.status).toBe('done');
    expect(r.terminal).toBe('R');
  });

  it('未声明 onExhausted:子图卡死直接上抛 exhausted(旧行为不变)', async () => {
    const r = await runGraph(parent(false), failRunners, { retryBudget: 99, backtrackBudget: 99 });
    expect(r.status).toBe('exhausted');
  });
});
