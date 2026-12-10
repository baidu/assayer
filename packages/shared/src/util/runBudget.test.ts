import { describe, it, expect } from 'vitest';
import { startRunBudget, budgetLeftMs, budgetExhausted, capTimeout, runDeadline, enterWrapUp } from './runBudget.js';

describe('runBudget', () => {
  it('不配预算:不限时,超时原样', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(startRunBudget(env, 0)).toBeNull();
    expect(budgetExhausted(env)).toBe(false);
    expect(capTimeout(900_000, env)).toBe(900_000);
  });
  it('配了预算:截止点 = 开跑 + 预算 − 预留;续跑沿用同一个截止点;超时按剩余截断', () => {
    const env: NodeJS.ProcessEnv = { EVO_RUN_BUDGET_MS: String(60 * 60_000), EVO_RUN_BUDGET_RESERVE_MS: String(20 * 60_000) };
    expect(startRunBudget(env, 1_000)).toBe(1_000 + 40 * 60_000);
    expect(startRunBudget(env, 999_999_999)).toBe(1_000 + 40 * 60_000);
    expect(runDeadline(env)).toBe(1_000 + 40 * 60_000);
    expect(budgetLeftMs(env, 1_000 + 30 * 60_000)).toBe(10 * 60_000);
    expect(capTimeout(900_000, env, 1_000 + 30 * 60_000)).toBe(600_000);
    expect(capTimeout(900_000, env, 1_000 + 40 * 60_000)).toBe(30_000);
    expect(budgetExhausted(env, 1_000 + 40 * 60_000)).toBe(true);
  });
  it('收尾顺延一次预留时间', () => {
    const env: NodeJS.ProcessEnv = { EVO_RUN_BUDGET_MS: String(60 * 60_000), EVO_RUN_BUDGET_RESERVE_MS: String(20 * 60_000) };
    startRunBudget(env, 0);
    enterWrapUp(env); enterWrapUp(env);
    expect(runDeadline(env)).toBe(60 * 60_000);
  });
});
