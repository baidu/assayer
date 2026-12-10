// 模型上下文窗口表:上下文守卫按"所用模型的窗口 × 阈值"算上限。
// 宿主可用 EVO_MODEL_CONTEXT_WINDOWS(JSON:{"模型名片段": token 数})覆盖或补充;按片段(不分大小写)最长匹配,查不到用保守缺省。
// 窗口取"底座实际开始自动压缩的用量",不是模型标称窗口:claude-code + Claude Sonnet 5 实测约 127k 时就压缩(11-26 回放 dp9),
// 按标称 200k 的 90% 设守卫会晚于压缩。
const DEFAULTS: Record<string, number> = {
  claude: 128_000,
  'gpt-5': 272_000, 'gpt-6': 272_000, gpt: 128_000,
  glm: 128_000, grok: 256_000, gemini: 1_000_000, deepseek: 128_000, qwen: 128_000, kimi: 128_000,
};
export const CONSERVATIVE_WINDOW = 128_000;

export function contextWindowOf(model: string | undefined, env: Record<string, string | undefined> = process.env): number {
  let table: Record<string, number> = { ...DEFAULTS };
  try { if (env.EVO_MODEL_CONTEXT_WINDOWS) table = { ...table, ...JSON.parse(env.EVO_MODEL_CONTEXT_WINDOWS) as Record<string, number> }; } catch { /* 坏配置按缺省 */ }
  const m = (model ?? '').toLowerCase();
  const hit = Object.keys(table).filter((k) => m.includes(k.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  return hit ? table[hit]! : CONSERVATIVE_WINDOW;
}

/** 节点的稳定性策略 → 上下文阈值:liveness.killOn 里的 `context>N%` 优先;选了 context-handoff 实现时缺省 80%(12-01 用户定:回放里 90% 停下后续写笔记仍被 claude-code 自动压缩,降到 80% 留余量);都没有返回 undefined(不守卫)。 */
export function contextRatioOf(res: { impl?: string; liveness?: { killOn?: string[] } } | undefined): number | undefined {
  for (const k of res?.liveness?.killOn ?? []) {
    const m = k.match(/^context\s*>\s*(\d{1,3})\s*%$/);
    if (m) return Math.min(100, Number(m[1])) / 100;
  }
  return /context-handoff/.test(res?.impl ?? '') ? 0.8 : undefined;
}
