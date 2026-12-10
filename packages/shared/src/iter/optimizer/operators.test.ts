import { describe, it, expect } from 'vitest';
import { selectParent, accept, promote, childrenPerRound, instanceFrontier } from './operators.js';
import { dominates, sumInst, type ArchiveNode, type FitnessVec } from './types.js';

const fit = (perInstance: number[], ok = true, objectives: Record<string, number> = {}): FitnessVec => ({ perInstance, objectives, constraintsOk: ok });
const node = (id: string, perInstance: number[], ok = true, gen = 0, verdict: 'accepted' | 'refuted' = 'accepted'): ArchiveNode =>
  ({ id, parentId: null, gen, candidate: id, fitness: fit(perInstance, ok), verdict });

describe('optimizer 通用算子', () => {
  it('dominates / sumInst:支配需全不劣且一处更优,constraint 未过不支配', () => {
    expect(sumInst(fit([1, 2, 3]))).toBe(6);
    expect(dominates(fit([2, 2]), fit([1, 2]))).toBe(true);
    expect(dominates(fit([2, 1]), fit([1, 2]))).toBe(false);
    expect(dominates(fit([2, 2], false), fit([1, 1]))).toBe(false);
  });

  it('selectParent single-line = 最新;greedy-rank = 总分最高;无存活返回 null', () => {
    const ns = [node('a', [3, 0], true, 0), node('b', [1, 1], true, 1)];
    expect(selectParent(ns, 'single-line')!.id).toBe('b');
    expect(selectParent(ns, 'greedy-rank')!.id).toBe('a');   // a 总分 2 < b 总分 3 → b?  见下修正
    expect(selectParent([], 'single-line')).toBeNull();
    expect(selectParent([node('r', [9, 9], true, 0, 'refuted')], 'single-line')).toBeNull();
  });

  it('instanceFrontier + pareto-weighted:取各实例最优者,按领先实例数加权抽样', () => {
    const a = node('a', [5, 0]), b = node('b', [0, 5]), c = node('c', [1, 1]);
    const front = instanceFrontier([a, b, c]).map((n) => n.id).sort();
    expect(front).toEqual(['a', 'b']);   // c 在任一实例都非最优
    expect(selectParent([a, b, c], 'pareto-weighted', () => 0)!.id).toBe('a');    // r=0 命中第一个
    expect(selectParent([a, b, c], 'pareto-weighted', () => 0.99)!.id).toBe('b');
  });

  it('accept:absolute-gate 只看门;relative 看相对父;gate-then-relative 两者;acceptEqual', () => {
    expect(accept(fit([1], true), null, 'absolute-gate')).toBe(true);
    expect(accept(fit([1], false), null, 'absolute-gate')).toBe(false);
    expect(accept(fit([2]), fit([1]), 'relative-to-parent')).toBe(true);
    expect(accept(fit([1]), fit([1]), 'relative-to-parent')).toBe(false);
    expect(accept(fit([1]), fit([1]), 'relative-to-parent', { acceptEqual: true })).toBe(true);
    expect(accept(fit([2], false), fit([1]), 'gate-then-relative')).toBe(false);   // 更优但门没过
    expect(accept(fit([2], true), fit([1]), 'gate-then-relative')).toBe(true);
  });

  it('promote:always / passes-gate / beats-parent', () => {
    expect(promote(fit([1], false), null, 'always')).toBe(true);
    expect(promote(fit([1], false), null, 'passes-gate')).toBe(false);
    expect(promote(fit([2]), fit([1]), 'beats-parent')).toBe(true);
    expect(promote(fit([1]), fit([1]), 'beats-parent')).toBe(false);
  });

  it('childrenPerRound:single-mutation=1,same-parent-n 按 params.n', () => {
    expect(childrenPerRound('single-mutation')).toBe(1);
    expect(childrenPerRound(undefined)).toBe(1);
    expect(childrenPerRound('same-parent-n', { n: 4 })).toBe(4);
    expect(childrenPerRound('independent-n', { selfimproveSize: 3 })).toBe(3);
  });
});
