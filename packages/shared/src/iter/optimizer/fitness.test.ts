import { describe, it, expect } from 'vitest';
import { computeFitness, type FitnessDim } from './fitness.js';

const dims: FitnessDim[] = [{ name: 'solved', role: 'objective' }, { name: 'noRegress', role: 'constraint' }];

describe('fitness computeFitness(M1)', () => {
  it('objective 逐实例求和 + 跨实例总和;constraint 全过', () => {
    const r = computeFitness([{ ok: true, dims: { solved: 1, noRegress: 1 } }, { ok: true, dims: { solved: 0, noRegress: 1 } }], dims);
    expect(r.perInstance).toEqual([1, 0]);
    expect(r.objectives.solved).toBe(1);
    expect(r.constraintsOk).toBe(true);
  });
  it('某实例 constraint 不满足 → 一票否决', () => {
    expect(computeFitness([{ ok: true, dims: { solved: 1, noRegress: 0 } }], dims).constraintsOk).toBe(false);
  });
  it('失败实例记 0 分且否决', () => {
    const r = computeFitness([{ ok: false }], dims);
    expect(r.perInstance).toEqual([0]);
    expect(r.constraintsOk).toBe(false);
  });
  it('无 constraint 维(纯 objective,GEPA)→ constraintsOk=全部跑成', () => {
    const only: FitnessDim[] = [{ name: 's', role: 'objective' }];
    expect(computeFitness([{ ok: true, dims: { s: 2 } }, { ok: true, dims: { s: 3 } }], only).perInstance).toEqual([2, 3]);
    expect(computeFitness([{ ok: true, dims: { s: 2 } }], only).constraintsOk).toBe(true);
    expect(computeFitness([{ ok: false }], only).constraintsOk).toBe(false);
  });
});
