import { describe, it, expect } from 'vitest';
import { expectedOutcomes, tokenMean, score, gridSelect, trajectory, type GenEval, type GenStat } from './lambdaAnalysis.js';

const ev = (gen: string, parent: string | undefined, runs: GenEval['runs'], effs?: GenEval['effs']): GenEval => ({ gen, ...(parent ? { parent } : {}), runs, ...(effs ? { effs } : {}) });
const stat = (gen: string, parent: string | undefined, eD: number, eM: number, T: number | null): GenStat => ({ gen, ...(parent ? { parent } : {}), eD, eM, T, n: 2 });

describe('lambdaAnalysis', () => {
  it('expectedOutcomes 按题期望值求和', () => {
    const r = expectedOutcomes(ev('g', undefined, [{ a: 'D', b: 'M' }, { a: 'D', b: 'D' }]), ['a', 'b']);
    expect(r.eD).toBeCloseTo(1.5); expect(r.eM).toBeCloseTo(0.5); expect(r.n).toBe(2);
  });
  it('tokenMean 剔除 partial 观测', () => {
    const t = tokenMean(ev('g', undefined, [], [{ a: { tokens: { total: 1e6 } }, b: { tokens: { total: 2e6, partial: true } } }]), ['a', 'b']);
    expect(t).toBeCloseTo(1e6);
    expect(tokenMean(ev('g', undefined, [], [{ a: null }]), ['a'])).toBeNull();
  });
  it('score 公式', () => {
    const s = stat('g', undefined, 2, 1, 1.5e6);
    expect(score(s, 0, 1, 1e6)).toBeCloseTo(1);          // 2 - 1*1 - 0
    expect(score(s, 2, 1, 1e6)).toBeCloseTo(0);          // 2 - 1 - 2*0.5
    expect(score(stat('g', undefined, 2, 1, null), 4, 1, 1e6)).toBeCloseTo(1); // T 缺失按效率项 0
  });
  it('gridSelect 按网格确定性选代并与噪声带 best 对照', () => {
    const stats = [stat('gen-0', undefined, 1, 1, 1e6), stat('gen-1', 'gen-0', 2, 0, 1.5e6), stat('gen-2', 'gen-0', 0, 2, 0.5e6)];
    const rows = gridSelect(stats, { lambdas: [0, 10], mus: [1] }, 'gen-1');
    expect(rows.find((r) => r.lambda === 0 && r.mu === 1)?.best).toBe('gen-1');
    expect(rows.find((r) => r.lambda === 0 && r.mu === 1)?.sameAsNoiseBest).toBe(true);
    expect(rows.find((r) => r.lambda === 10 && r.mu === 1)?.best).toBe('gen-2');
    expect(rows.find((r) => r.lambda === 10 && r.mu === 1)?.sameAsNoiseBest).toBe(false);
    // 平分取档案顺序靠前的
    const tie = gridSelect([stat('a', undefined, 1, 1, 1e6), stat('b', undefined, 1, 1, 1e6)], { lambdas: [0], mus: [1] }, 'a');
    expect(tie[0]!.best).toBe('a');
  });
  it('trajectory 配对差与两类标记', () => {
    const stats = [stat('gen-0', undefined, 1, 1, 1e6), stat('gen-1', 'gen-0', 2, 0, 1.5e6), stat('gen-2', 'gen-0', 0, 2, 0.5e6)];
    const evals = [
      ev('gen-0', undefined, [{ a: 'D', b: 'M' }], [{ a: { tokens: { total: 1e6 } }, b: { tokens: { total: 1e6 } } }]),
      ev('gen-1', 'gen-0', [{ a: 'D', b: 'D' }], [{ a: { tokens: { total: 1.5e6 } }, b: { tokens: { total: 1.5e6 } } }]),
      ev('gen-2', 'gen-0', [{ a: 'M', b: 'M' }], [{ a: { tokens: { total: 0.5e6 } }, b: { tokens: { total: 0.5e6 } } }]),
    ];
    const rows = trajectory(stats, evals, ['a', 'b']);
    const r1 = rows.find((r) => r.gen === 'gen-1')!;
    expect(r1.fitDiff).toBeCloseTo(3);      // (2-0-5) - (1-1-6)
    expect(r1.misDiff).toBeCloseTo(-1);
    expect(r1.tokenPct).toBeCloseTo(50);
    expect(r1.misDownTokenUp).toBe(true);
    expect(r1.effectTieTokenUp50).toBe(false);
    const r2 = rows.find((r) => r.gen === 'gen-2')!;
    expect(r2.fitDiff).toBeCloseTo(-3);
    expect(r2.tokenPct).toBeCloseTo(-50);
    expect(r2.misDownTokenUp).toBe(false);
  });
});
