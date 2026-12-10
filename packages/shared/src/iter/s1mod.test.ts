import { describe, expect, it } from 'vitest';
import type { IterGraph, IterCheckNode } from '../schemas/iter.js';
import { graphTraceToCanon, compareCanon, pipelineToCanon, type PipelineRound } from './equivalence.js';
import { routeKeyForVerdict, runModInterpreted, type GateVerdict, type ModStage } from './s1mod.js';

// runModInterpreted 是【逐阶段】通用执行器(claim=产阶段、check=门禁)。touchstone 的 ② 已塌成
// 「modify 单 claim + gate 链」(combine 模型),不再是逐阶段形;故这里用一个合成的逐阶段子图当夹具,
// 专测通用驱动器 + 路由键 + 回边 limit 语义。touchstone 的真 ② 形状由 fullgraph/view 测覆盖。
const G = (s: ModStage, to: string, on: Record<string, unknown>): IterGraph['nodes'] => ([
  { id: `mod.${s}`, kind: 'claim', role: s, output: { contract: `stage${s}`, claims: [] }, next: { to: `mod.gate.${s}` } },
  { id: `mod.gate.${s}`, kind: 'check', impl: `registry://gate/modifier/stage-${s.toLowerCase()}`, on },
] as unknown as IterGraph['nodes']);

function modSubgraph(): IterGraph {
  return {
    entry: 'mod.A',
    nodes: [
      ...G('A', 'mod.B', { pass: { to: 'mod.B' }, fail: { retry: 'mod.A', loop: 'retry.A', limit: 3 } }),
      ...G('B', 'mod.C', { pass: { to: 'mod.C' }, fail: { retry: 'mod.B', loop: 'retry.B', limit: 3 } }),
      ...G('C', 'mod.D', { pass: { to: 'mod.D' }, fail: { retry: 'mod.C', loop: 'retry.C', limit: 3 } }),
      ...G('D', 'mod.V', { pass: { to: 'mod.V' }, fail: { retry: 'mod.D', loop: 'retry.D', limit: 3 } }),
      ...G('V', 'mod.E', { pass: { to: 'mod.E' }, 'pass-with-concerns': { to: 'mod.E', concern: true }, 'premise-mismatch': { retry: 'mod.V', loop: 'retry.V', limit: 3 }, 'motive-refuted': { backTo: 'mod.D' } }),
      ...G('E', 'mod.F', { pass: { to: 'mod.F' }, fail: { retry: 'mod.E', loop: 'retry.E', limit: 3 }, 'root-cause-wrong': { backTo: 'mod.A' }, 'patch-wrong': { backTo: 'mod.D' } }),
      ...G('F', 'return', { pass: 'return', fail: { retry: 'mod.F', loop: 'retry.F', limit: 3 }, 'criteria-failed': { backTo: 'mod.C' }, 'still-crashing': { backTo: 'mod.A', loop: 'small', limit: 2 }, 'repro-wrong': { backTo: 'mod.E' } }),
    ],
  } as unknown as IterGraph;
}

async function runScripted(verdicts: GateVerdict[]): Promise<ReturnType<typeof graphTraceToCanon>> {
  let i = 0;
  const r = await runModInterpreted({
    subgraph: modSubgraph(), retryBudget: 3, backtrackBudget: 2,
    produceStage: async () => {},
    gateStage: async (stage: ModStage) => {
      const v = verdicts[i++];
      if (!v) throw new Error(`not enough scripted gate verdicts (call ${i} @${stage})`);
      return v;
    },
  });
  return graphTraceToCanon(r.trace);
}

describe('P1: stage-by-stage generic executor (runModInterpreted) control flow is equivalent to the pipeline', () => {
  it('all A..F pass → matches the all-pass pipeline trace', async () => {
    const g = await runScripted(Array.from({ length: 7 }, () => ({ ok: true })));
    const oracle = pipelineToCanon((['A', 'B', 'C', 'D', 'V', 'E', 'F'] as const).map((stage) => ({ stage, result: 'pass' })));
    expect(compareCanon(oracle, g)).toEqual({ equal: true });
  });

  it('F sends back to E then recovers → same shape as the pipeline', async () => {
    const verdicts: GateVerdict[] = [
      { ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: true },
      { ok: false, backTo: 'E' },
      { ok: true }, { ok: true },
    ];
    const g = await runScripted(verdicts);
    const oracleRounds: PipelineRound[] = [
      { stage: 'A', result: 'pass' }, { stage: 'B', result: 'pass' }, { stage: 'C', result: 'pass' },
      { stage: 'D', result: 'pass' }, { stage: 'V', result: 'pass' }, { stage: 'E', result: 'pass' },
      { stage: 'F', result: 'coherence-review', backTo: 'E' }, { stage: 'E', result: 'pass' }, { stage: 'F', result: 'pass' },
    ];
    expect(compareCanon(pipelineToCanon(oracleRounds), g)).toEqual({ equal: true });
  });

  it('V passes with concern → hits the pass-with-concerns branch', () => {
    const gateV = modSubgraph().nodes.find((n) => n.id === 'mod.gate.V') as IterCheckNode;
    expect(routeKeyForVerdict(gateV, { ok: true, concern: true })).toBe('pass-with-concerns');
    expect(routeKeyForVerdict(gateV, { ok: false, backTo: 'D' })).toBe('motive-refuted');
  });

  it('small loop back-edge limit=2: F keeps returning still-crashing (→A) and is exhausted after two, not against the global backtrack budget', async () => {
    const r = await runModInterpreted({
      subgraph: modSubgraph(), retryBudget: 9, backtrackBudget: 99,
      produceStage: async () => {},
      gateStage: async (stage) => (stage === 'F' ? { ok: false, backTo: 'A' } : { ok: true }),
    });
    expect(r.status).toBe('exhausted');
    expect(r.terminal).toContain('loop small limit 2 exhausted');
  });
});
