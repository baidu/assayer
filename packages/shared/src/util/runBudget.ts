// 流水线总时间预算:EVO_RUN_BUDGET_MS 配总预算(不设 = 不限,行为与以前一致)。
// 开跑时算出截止点写进 EVO_RUN_DEADLINE_AT(进程内所有模块共用,续跑也不重置);截止点 = 开跑 + 预算 − 收尾预留。
// 到点后:不再开新阶段 / 新一轮 ③④ 打回 / 新的 Resumer 续跑,由 Resumer「收尾」模式从已有候选里挑一份交付。
// 正在跑的底座调用按剩余时间截断(capTimeout),不等它自然结束。
const num = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

export const DEFAULT_BUDGET_RESERVE_MS = 20 * 60_000;

/** 收尾预留(给收尾 Resumer + 写交付);缺省 20 分钟 */
export function budgetReserveMs(env: NodeJS.ProcessEnv = process.env): number {
  return num(env.EVO_RUN_BUDGET_RESERVE_MS) ?? DEFAULT_BUDGET_RESERVE_MS;
}

/** 开跑时调用:配了预算且还没有截止点就设上,返回截止点(epoch ms);没配预算返回 null。已设过的(续跑)沿用 */
export function startRunBudget(env: NodeJS.ProcessEnv = process.env, now = Date.now()): number | null {
  const existing = num(env.EVO_RUN_DEADLINE_AT);
  if (existing) return existing;
  const budget = num(env.EVO_RUN_BUDGET_MS);
  if (!budget) return null;
  const at = now + Math.max(0, budget - budgetReserveMs(env));
  env.EVO_RUN_DEADLINE_AT = String(at);
  return at;
}

export function runDeadline(env: NodeJS.ProcessEnv = process.env): number | null {
  return num(env.EVO_RUN_DEADLINE_AT);
}

/** 离截止点还剩多少毫秒;没有预算为 Infinity */
export function budgetLeftMs(env: NodeJS.ProcessEnv = process.env, now = Date.now()): number {
  const at = runDeadline(env);
  return at === null ? Number.POSITIVE_INFINITY : at - now;
}

export function budgetExhausted(env: NodeJS.ProcessEnv = process.env, now = Date.now()): boolean {
  return budgetLeftMs(env, now) <= 0;
}

/** 底座调用的超时按剩余时间截断(至少留 30 秒让它收尾);没有预算原样返回 */
export function capTimeout(ms: number, env: NodeJS.ProcessEnv = process.env, now = Date.now()): number {
  const left = budgetLeftMs(env, now);
  return Number.isFinite(left) ? Math.max(30_000, Math.min(ms, left)) : ms;
}

/** 进入收尾:截止点顺延到「开跑 + 预算」(把预留的那段给收尾 Resumer),只顺延一次 */
export function enterWrapUp(env: NodeJS.ProcessEnv = process.env): void {
  const at = runDeadline(env);
  if (at === null || env.EVO_RUN_WRAPUP === '1') return;
  env.EVO_RUN_DEADLINE_AT = String(at + budgetReserveMs(env));
  env.EVO_RUN_WRAPUP = '1';
}
