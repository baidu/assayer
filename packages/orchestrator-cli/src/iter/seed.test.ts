import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseIter, strategyResolver, runGraph, type IterGraph, type IterClaimNode, type IterCheckNode, type NodeRunners } from '@assayer/shared';

// 种子 S0(路线二 gen-0)应:① schema 合法(过 validate);② 能被图解释器真走通。
const seedPath = join(process.cwd(), 'iters/seed-min.iter.json');
const seedText = readFileSync(seedPath, 'utf8');

describe('种子 iter seed-min', () => {
  it('schema 合法(含 graph-interp 策略 ref 可解析)', () => {
    const v = parseIter(seedText, { resolver: (ref) => ref === 'registry://optimizer/graph-interp' || strategyResolver(ref) });
    for (const e of v.errors) console.error('seed ERR', e.path, e.message);
    expect(v.ok).toBe(true);
    expect(v.iter!.iterator.graph.entry).toBe('modify');
    const kinds = v.iter!.iterator.graph.nodes.map((n) => `${n.id}:${n.kind}`);
    expect(kinds).toEqual(['modify:claim', 'gate:check']);
  });

  it('图解释器能按种子图真走:claim 写补丁 → gate pass → done', async () => {
    const v = parseIter(seedText, { resolver: () => true });
    const graph = v.iter!.iterator.graph as IterGraph;
    const log: string[] = [];
    const runners: NodeRunners = {
      async claim(n: IterClaimNode) { log.push(`claim:${n.id}`); },
      async check(n: IterCheckNode) { log.push(`check:${n.id}`); return 'pass'; },
    };
    const sch = v.iter!.iterator.scheduler;
    const r = await runGraph(graph, runners, { retryBudget: sch.retryBudget, backtrackBudget: sch.backtrackBudget });
    expect(r.status).toBe('done');
    expect(log).toEqual(['claim:modify', 'check:gate']);
  });

  it('门禁 fail 时按 scheduler.loops 的 redo 回 modify 重写(预算内)', async () => {
    const v = parseIter(seedText, { resolver: () => true });
    const graph = v.iter!.iterator.graph as IterGraph;
    let calls = 0;
    const runners: NodeRunners = {
      async claim() { /* 写补丁 */ },
      async check() { calls += 1; return calls >= 2 ? 'pass' : 'fail'; },   // 第一次 fail→retry,第二次 pass
    };
    const r = await runGraph(graph, runners, { retryBudget: 3, backtrackBudget: 0 });
    expect(r.status).toBe('done');
    expect(calls).toBe(2);
  });
});
