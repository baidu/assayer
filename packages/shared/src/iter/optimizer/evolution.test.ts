import { describe, it, expect } from 'vitest';
import { runGraph } from '../interpret.js';
import '../stores.js';
import { evolutionGraph, makeEvolutionRunners, type AgentBackend, type Materializer, type Scorer } from './evolution.js';
import { archiveStore } from './archiveStore.js';
import type { ArchiveNode } from './types.js';

const B = { retryBudget: 50, backtrackBudget: 50 };
const nOf = (c: unknown): number => (c as { n?: number } | null | undefined)?.n ?? 0;

// 通用叶子插件(引擎零改动):backend=agent 智能(爬山 +1 / 回显),materializer=解析输出成候选,scorer=打分。
const hillBackend: AgentBackend = { run: async (req) => ({ output: String(req.role === 'propose' ? nOf(req.parent ? req.parent.candidate : null) + 1 : nOf(req.candidate)) }) };
const numMat: Materializer = { toCandidate: (_p, output) => ({ n: Number(output) }) };
const scoreScorer: Scorer = { score: (_c, _item, output) => ({ ok: true, dims: { score: Number(output) } }) };
const dims = [{ name: 'score', role: 'objective' as const }];

describe('进化即图:零 bespoke 函数,纯声明 + backend/materializer/scorer(M1)', () => {
  it('single-line 爬山跑满 generations,archive [1,2,3] 全 accepted(功能与旧 plug 版一致)', async () => {
    const arch = archiveStore();
    const runners = makeEvolutionRunners({ backend: hillBackend, materializer: numMat, scorer: scoreScorer, dims, select: 'single-line', accept: 'relative-to-parent', generations: 3 });
    const r = await runGraph(evolutionGraph(3), runners, { ...B, vars: { __tasks: ['t0'] }, stores: { archive: arch } });
    expect(r.status).toBe('done');
    const nodes = (await arch.read()) as ArchiveNode[];
    expect(nodes.map((n) => nOf(n.candidate))).toEqual([1, 2, 3]);
    expect(nodes.every((n) => n.verdict === 'accepted')).toBe(true);
    expect(nodes[1]!.parentId).toBe(nodes[0]!.id);
  });

  it('pareto-weighted + 2 实例 + gate-then-relative:同引擎同插件接口,另一声明也跑到 done', async () => {
    const arch = archiveStore();
    const runners = makeEvolutionRunners({ backend: hillBackend, materializer: numMat, scorer: scoreScorer, dims, select: 'pareto-weighted', accept: 'gate-then-relative', generations: 2 });
    const r = await runGraph(evolutionGraph(2), runners, { ...B, vars: { __tasks: ['t0', 't1'] }, stores: { archive: arch } });
    expect(r.status).toBe('done');
    expect(((await arch.read()) as ArchiveNode[]).length).toBe(2);
  });
});
