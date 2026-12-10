import { describe, it, expect } from 'vitest';
import { compareL2, computeL1, functionDiff, iterCanon, buildReport, reportMarkdown, stripIdx } from './index.js';

describe('equivalence verification framework', () => {
  it('L2 step-by-step comparison: equal / first divergence / different lengths', () => {
    const a = [{ node: 'g/sel', key: 'next' }, { node: 'g/acc', key: 'yes' }];
    expect(compareL2(a, a).equal).toBe(true);
    const r = compareL2(a, [{ node: 'g/sel', key: 'next' }, { node: 'g/acc', key: 'no' }]);
    expect(r).toMatchObject({ equal: false, at: 1, matched: 1 });
    expect(compareL2(a, a.slice(0, 1))).toMatchObject({ equal: false, at: 1 });
  });
  it('instance indexes are excluded from the comparison', () => {
    expect(stripIdx('G1/eval[3]/x')).toBe('G1/eval[]/x');
    expect(iterCanon([{ path: 'a[2]', node: 'a', kind: 'run', route: 'to:b' }])).toEqual([{ node: 'a[]', key: 'to:b' }]);
  });
  it('L1 coverage and unmapped branches', () => {
    const r = computeL1({ accept: 3, reject: 1, merge: 0 }, { accept: 'acc→G3' }, new Set(['acc→G3']));
    expect(r).toEqual({ hit: 2, mapped: 1, coverage: 0.5, unmapped: ['reject'] });
  });
  it('function equivalence and the report', async () => {
    const d = await functionDiff('dbl', [1, 2, 3], (x) => x * 2, (x) => (x === 3 ? 7 : x * 2));
    expect(d.mismatches).toHaveLength(1);
    const md = reportMarkdown(buildReport({ algorithm: 'gepa', run: 't', l2: compareL2([], []), divergences: [], unconsumed: 0, functionDiffs: [d], notes: [] }, '2026-11-24'));
    expect(md).toMatch(/Function equivalence \| \*\*fail\*\*/);
  });
});
