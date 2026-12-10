import { describe, expect, it } from 'vitest';
import { bandOf, evoSteps, foldGraph, fmtDelta } from './evo';
import type { EvoGraphNode, EvoProgress } from '../api/iter';

// 代条 / Noise band annotation / 折叠图
const P = (o: Partial<EvoProgress>): EvoProgress => ({ maxGens: 3, gen: 'gen-2', phase: 'evaluate', phases: ['read', 'propose', 'derive', 'evaluate', 'admit'], noise: 1, gens: [], cases: null, final: null, ...o });

describe('evoSteps: progress snapshot → generation bar', () => {
  it('Lays out gen-0..N + final pick per maxGens; evaluated done, rejected failed, current generation running with phase cells', () => {
    const steps = evoSteps(P({ gens: [
      { gen: 'gen-0', parent: null, status: 'evaluated', fit: -13, delta: null, nodes: 0, tok: null, min: null, iterRel: null },
      { gen: 'gen-1', parent: 'gen-0', status: 'rejected', reason: 'Within noise', fit: -12.8, delta: 0.2, nodes: 2, tok: null, min: null, iterRel: null },
      { gen: 'gen-2', parent: 'gen-0', status: 'running', fit: null, delta: null, nodes: 0, tok: null, min: null, iterRel: null },
    ] }), true);
    expect(steps.map((s) => [s.label, s.state])).toEqual([['g0', 'done'], ['g1', 'failed'], ['g2', 'running'], ['g3', 'pending'], ['Final pick', 'pending']]);
    expect(steps[1]!.note).toBe('Fitness -12.8 · vs parent +0.20 (within noise)');
    expect(steps[2]!.note).toBe('Evaluate');
    expect(steps[2]!.segs?.map((g) => g.state)).toEqual(['done', 'done', 'done', 'running', '']);
    expect(steps[2]!.segs?.map((g) => g.label)).toEqual(['Read evidence', 'Propose', 'Derive', 'Evaluate', 'Admit']);
  });
  it('Without maxGens, laid out by the generations seen so far; terminal state: final = done, none = failed; no snapshot = empty', () => {
    const done = evoSteps(P({ maxGens: null, gen: 'gen-1', phase: 'done', gens: [{ gen: 'gen-0', parent: null, status: 'evaluated', fit: 1, delta: null, nodes: 0, tok: null, min: null, iterRel: null }] }), false);
    expect(done.map((s) => s.label)).toEqual(['g0', 'g1', 'Final pick']);
    expect(done.at(-1)!.state).toBe('failed');
    expect(evoSteps(P({ phase: 'done', final: 'gen-1' }), false).at(-1)).toMatchObject({ state: 'done', note: 'g1' });
    expect(evoSteps(null, true)).toEqual([]);
  });
});

describe('Noise band annotation', () => {
  it('|Δ| ≤ noise means within noise', () => {
    expect(bandOf(0.2, 1)).toBe('in'); expect(bandOf(1, 1)).toBe('in'); expect(bandOf(-1.01, 1)).toBe('out'); expect(bandOf(5, null)).toBe('out');
    expect(fmtDelta(0.2, 1)).toBe('+0.20 (within noise)'); expect(fmtDelta(-4.8, 1)).toBe('-4.80 (outside noise)');
  });
});

describe('foldGraph: folds consecutive unchanged nodes', () => {
  const n = (id: string, state: EvoGraphNode['state'], parent: string | null = null): EvoGraphNode => ({ id, path: parent ? `${parent}/${id}` : id, kind: 'run', detail: '', parent, state });
  it('Two or more unchanged nodes with the same parent fold into one row; changed / added / removed get their own row; nodes in the expanded set get their own row', () => {
    const nodes = [n('a', 'unchanged'), n('b', 'unchanged'), n('c', 'changed'), n('d', 'unchanged'), n('e', 'added'), n('f', 'unchanged'), n('g', 'unchanged'), n('h', 'removed')];
    const rows = foldGraph(nodes, new Set());
    expect(rows.map((r) => r.kind === 'fold' ? `fold(${r.nodes.length}:${r.first}..${r.last})` : r.node.id)).toEqual(['fold(2:a..b)', 'c', 'd', 'e', 'fold(2:f..g)', 'h']);
    expect(foldGraph(nodes, new Set(['b'])).map((r) => (r.kind === 'fold' ? 'fold' : r.node.id))).toEqual(['a', 'b', 'c', 'd', 'e', 'fold', 'h']);
  });
  it('Different parents (template nesting) are not merged; a single unchanged node is not folded', () => {
    const nodes = [n('a', 'unchanged'), n('p', 'unchanged', 'g'), n('q', 'unchanged', 'g')];
    expect(foldGraph(nodes, new Set()).map((r) => r.kind === 'fold' ? `fold(${r.first}..${r.last})` : r.node.id)).toEqual(['a', 'fold(p..q)']);
    expect(foldGraph([n('x', 'unchanged')], new Set())).toHaveLength(1);
    expect(foldGraph([], new Set())).toEqual([]);
  });
});
