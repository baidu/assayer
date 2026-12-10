import { describe, it, expect } from 'vitest';
import { runGraph, type NodeRunners } from './interpret.js';
import type { IterGraph, IterClaimNode, IterCheckNode, IterMapNode, IterStoreNode } from '../schemas/iter.js';
import type { StoreHandle } from './runners.js';

const claim = (id: string, next: IterClaimNode['next'], subgraph?: IterGraph): IterClaimNode =>
  ({ id, kind: 'claim', role: id, output: { contract: 'c', claims: [] }, ...(next ? { next } : {}), ...(subgraph ? { subgraph } : {}) }) as IterClaimNode;
const check = (id: string, on: IterCheckNode['on']): IterCheckNode =>
  ({ id, kind: 'check', impl: 'registry://gate/x', on }) as IterCheckNode;

// 固定 check 结果的桩:按节点 id 给路由键
function runners(checkKeys: Record<string, string>, log?: string[]): NodeRunners {
  return {
    async claim(n) { log?.push(`claim:${n.id}`); },
    async check(n) { log?.push(`check:${n.id}`); return checkKeys[n.id] ?? 'pass'; },
  };
}
const B = { retryBudget: 3, backtrackBudget: 2 };

describe('图解释器 runGraph', () => {
  it('最简种子:claim(写补丁)→ check(门禁 pass)→ done', async () => {
    const g: IterGraph = { entry: 'mod', nodes: [
      claim('mod', { to: 'gate' }),
      check('gate', { pass: 'done', fail: { retry: 'mod' } }),
    ] };
    const log: string[] = [];
    const r = await runGraph(g, runners({ gate: 'pass' }, log), B);
    expect(r.status).toBe('done');
    expect(log).toEqual(['claim:mod', 'check:gate']);
    expect(r.trace.map((s) => s.node)).toEqual(['mod', 'gate']);
  });

  it('门禁 fail → retry 回 claim,直到预算耗尽判 exhausted', async () => {
    const g: IterGraph = { entry: 'mod', nodes: [
      claim('mod', { to: 'gate' }),
      check('gate', { pass: 'done', fail: { retry: 'mod' } }),
    ] };
    const r = await runGraph(g, runners({ gate: 'fail' }), { retryBudget: 2, backtrackBudget: 0 });
    expect(r.status).toBe('exhausted');
    expect(r.trace.filter((s) => s.node === 'mod')).toHaveLength(3);   // 初次 + 2 次 retry
  });

  it('backTo 打回上游 + 预算;带 concern 的放行记入 concerns', async () => {
    const g: IterGraph = { entry: 'a', nodes: [
      claim('a', { to: 'ga' }),
      check('ga', { pass: { to: 'b', concern: true }, redo: { backTo: 'a' } }),
      claim('b', { to: 'gb' }),
      check('gb', { pass: 'done' }),
    ] };
    const r = await runGraph(g, runners({ ga: 'pass', gb: 'pass' }), B);
    expect(r.status).toBe('done');
    expect(r.concerns).toEqual(['ga']);
  });

  it('escalate → escalated;未知路由键 → error', async () => {
    const g: IterGraph = { entry: 'a', nodes: [
      claim('a', { to: 'g' }),
      check('g', { pass: 'done', bad: { escalate: 'human' } }),
    ] };
    expect((await runGraph(g, runners({ g: 'bad' }), B)).status).toBe('escalated');
    expect((await runGraph(g, runners({ g: 'nope' }), B)).status).toBe('error');
  });

  it('子图:claim 带 subgraph,子图 return 后走父 next;子图 done 直接整轮结束', async () => {
    const sub: IterGraph = { entry: 's1', nodes: [
      claim('s1', { to: 'sg' }),
      check('sg', { pass: 'return' }),
    ] };
    const g: IterGraph = { entry: 'mod', nodes: [
      claim('mod', { to: 'gate' }, sub),
      check('gate', { pass: 'done' }),
    ] };
    const log: string[] = [];
    const r = await runGraph(g, runners({ sg: 'pass', gate: 'pass' }, log), B);
    expect(r.status).toBe('done');
    expect(log).toEqual(['claim:s1', 'check:sg', 'check:gate']);   // 子图跑完 return,再过父 gate
  });
});

describe('图解释器预算(iter-keepverified-budget B)', () => {
  const loopG: IterGraph = { entry: 'mod', nodes: [
    claim('mod', { to: 'gate' }),
    check('gate', { pass: 'done', fail: { retry: 'mod' } }),
  ] };

  it('deadlineAt 到点 → exhausted terminal=budget:wallClock', async () => {
    const r = await runGraph(loopG, runners({ gate: 'fail' }), { ...B, deadlineAt: 1000, now: () => 2000 });
    expect(r.status).toBe('exhausted');
    expect(r.terminal).toBe('budget:wallClock');
  });

  it('maxClaimRuns 超限 → exhausted terminal=budget:llmCalls', async () => {
    const r = await runGraph(loopG, runners({ gate: 'fail' }), { retryBudget: 5, backtrackBudget: 0, maxClaimRuns: 2 });
    expect(r.status).toBe('exhausted');
    expect(r.terminal).toBe('budget:llmCalls');
    expect(r.trace.filter((s) => s.node === 'mod')).toHaveLength(2);   // 跑满 2 次 claim,第 3 次被拦
  });

  it('不设预算 → 行为不变(正常 done,非 budget 终端)', async () => {
    const r = await runGraph(loopG, runners({ gate: 'pass' }), B);
    expect(r.status).toBe('done');
    expect(r.terminal).not.toMatch(/^budget:/);
  });
});

describe('map 并行节点(iter IR 扩展)', () => {
  const mkStore = (): { h: StoreHandle; m: Record<string, unknown> } => {
    const m: Record<string, unknown> = {};
    return { m, h: { read: async () => m, write: async (v: unknown, k?: string) => { if (k !== undefined) m[k] = v; }, query: async () => m } };
  };
  const gStore: IterStoreNode = { id: 'G', kind: 'store', impl: 'registry://store/kv' };
  const writeBody: IterGraph = { entry: 'e', nodes: [{ id: 'e', kind: 'claim', role: 'e', output: { contract: 'c', claims: [] }, writes: ['G'], next: 'return' } as IterClaimNode] };
  const mapNode = (body: IterGraph): IterMapNode => ({ id: 'm', kind: 'map', over: 'tasks', body, gather: 'G', next: 'done' });
  const writeRunner = (): NodeRunners => ({
    async claim(n, _t, ctx) { if (n.id === 'e') await ctx!.stores['G']?.write({ item: ctx!.vars.__item }, String(ctx!.vars.__index)); },
    async check() { return 'pass'; },
  });

  it('对 vars[over] 每元素跑 body,逐元素写 gather', async () => {
    const { h, m } = mkStore();
    const g: IterGraph = { entry: 'm', nodes: [mapNode(writeBody), gStore] };
    const r = await runGraph(g, writeRunner(), { ...B, vars: { tasks: ['x', 'y'] }, stores: { G: h } });
    expect(r.status).toBe('done');
    expect(m['0']).toEqual({ item: 'x' });
    expect(m['1']).toEqual({ item: 'y' });
  });

  it('空集合:map 跳过直接走 next', async () => {
    const { h } = mkStore();
    const g: IterGraph = { entry: 'm', nodes: [mapNode(writeBody), gStore] };
    const r = await runGraph(g, writeRunner(), { ...B, vars: { tasks: [] }, stores: { G: h } });
    expect(r.status).toBe('done');
  });

  it('body 失败(check 返回未知键)→ 该元素记 fail,不炸整体', async () => {
    const { h, m } = mkStore();
    const failBody: IterGraph = { entry: 'c', nodes: [check('c', { pass: 'return' })] };
    const g: IterGraph = { entry: 'm', nodes: [mapNode(failBody), gStore] };
    const r = await runGraph(g, runners({ c: 'nope' }), { ...B, vars: { tasks: ['a'] }, stores: { G: h } });
    expect(r.status).toBe('done');
    expect((m['0'] as { ok?: boolean })?.ok).toBe(false);
  });
});
