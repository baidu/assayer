import { describe, it, expect } from 'vitest';
import { evalExpr, type Env } from './expr.js';

const env: Env = { scope: { vars: { s: { scores: [1, 0.5, 1], before: [2, 3], after: [1, 1, 1] } }, config: {} }, task: {}, iterConfig: { perfectScore: 1 } };
const v = (p: string) => ({ var: p });

describe('表达式 max / min', () => {
  it('数组或多个参数;空数组为 -Infinity / Infinity', () => {
    expect(evalExpr(env, { op: 'max', args: [v('s.before')] })).toBe(3);
    expect(evalExpr(env, { op: 'min', args: [v('s.scores')] })).toBe(0.5);
    expect(evalExpr(env, { op: 'max', args: [{ lit: 2 }, { lit: 7 }] })).toBe(7);
    expect(evalExpr(env, { op: 'max', args: [{ lit: [] }] })).toBe(-Infinity);
    expect(evalExpr(env, { op: 'min', args: [{ lit: [] }] })).toBe(Infinity);
  });
  it('GEPA 的两条判据:满分跳过(min ≥ perfectScore)与合并接受(sum(after) ≥ max(before))', () => {
    expect(evalExpr(env, { op: 'ge', args: [{ op: 'min', args: [v('s.scores')] }, v('iter.perfectScore')] })).toBe(false);
    expect(evalExpr(env, { op: 'ge', args: [{ op: 'sum', args: [v('s.after')] }, { op: 'max', args: [v('s.before')] }] })).toBe(true);
  });
});
