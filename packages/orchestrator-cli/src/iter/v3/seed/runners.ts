// SWE 种子 topic 的 run runner。runner 只做单步、副作用只走 ports.exec;
// 具体执行(起容器、读工作区、探针、审计)由宿主的 exec 处理器实现(host.ts),录制回放照常。
import { iterV3 } from '@assayer/shared';

/** 上游结论注入 prompt 的单条上限(字符),与 r2 CLAIM_INPUT_CAP 一致。 */
export const UPSTREAM_CAP = 8000;
/** exec-script 结论上限,与 r2 SANDBOX_CONCLUSION_CAP 一致。 */
export const SCRIPT_CONCLUSION_CAP = 8000;
export const SCRIPT_DEFAULT_TIMEOUT_MS = 120_000;

export interface ScriptRun { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** 一次脚本执行 → 节点结果(逐字搬自 r2 sandboxNodeResult):末行 {"facts":{…}} 取作事实;exitCode 由 runner 写入;非零 / 超时附 stderr 尾。 */
export function scriptNodeResult(r: ScriptRun): Record<string, unknown> {
  const lines = r.stdout.replace(/\s+$/, '').split('\n');
  let facts: Record<string, unknown> = {};
  const last = lines[lines.length - 1]?.trim() ?? '';
  if (last.startsWith('{')) {
    try {
      const o: unknown = JSON.parse(last);
      if (isObj(o) && isObj(o.facts)) { facts = { ...o.facts }; lines.pop(); }
    } catch { /* 不是 facts 行 */ }
  }
  facts.exitCode = r.timedOut ? -1 : (r.exitCode ?? -1);
  if (r.timedOut) facts.timedOut = true;
  let text = lines.join('\n').trim();
  if ((r.timedOut || r.exitCode !== 0) && r.stderr.trim()) text += `\n[stderr]\n${r.stderr.trim().slice(-2000)}`;
  if (r.timedOut) text += '\n[killed on timeout]';
  text = text.trim();
  if (text.length > SCRIPT_CONCLUSION_CAP) text = `${text.slice(0, SCRIPT_CONCLUSION_CAP)}\n…(truncated)`;
  return { status: 'ok', ...facts, ...(text ? { conclusion: text } : {}) };
}

/** 上游结论 → prompt 段落(逐字搬自 r2 renderClaimInputs):只陈述谁给了什么结论;没跑过的上游跳过。 */
export function renderUpstream(items: ReadonlyArray<{ from: string; conclusion: unknown }>): string {
  const got = items.filter((x) => typeof x.conclusion === 'string' && x.conclusion.trim()) as Array<{ from: string; conclusion: string }>;
  if (!got.length) return '';
  const parts = got.map((x) => {
    const t = x.conclusion.length > UPSTREAM_CAP ? `${x.conclusion.slice(0, UPSTREAM_CAP)}\n…(truncated)` : x.conclusion;
    return `## 节点 "${x.from}" 最近一次的结论\n${t}`;
  });
  return ['# 本次运行中上游节点的结论', ...parts].join('\n\n');
}

/** 节点结果 → "最近一次的结论"(r2 口径):run 节点取 conclusion;agent 节点取最终回复 body,稳定性失败(status=infra)没有结论。 */
export function conclusionOf(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (!isObj(v)) return undefined;
  if (typeof v.conclusion === 'string') return v.conclusion;
  if (v.status === 'infra') return undefined;
  return typeof v.body === 'string' ? v.body : undefined;
}

/** 去掉过程文件后的已跟踪改动文件(与 gen-9 landed 脚本同口径:排除 .evo_ 开头)。 */
export function changedFiles(diff: string): string[] {
  return [...new Set([...diff.matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!))].filter((f) => !f.startsWith('.evo_'));
}

let done = false;
export function registerSeedRunners(): void {
  if (done) return; done = true;
  const { registerRun } = iterV3;
  // 通用:在隔离容器里跑一段脚本(进化 agent 自写门禁也用它)。脚本写在节点 config.script。
  registerRun('registry://run/exec-script', { category: 'exec', version: '1', run: async (_i, ctx) => {
    // 脚本写在 config.script(也接受 inputs.script,写成 {"lit": "..."} 的情况)
    const script = String(ctx.config.script ?? _i.script ?? '');
    if (!script.trim()) throw new Error(`exec-script node ${ctx.path} is missing config.script`);
    const timeoutMs = Number(ctx.config.timeoutMs ?? _i.timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS);
    const r = await ctx.ports.exec('sandbox.script', { node: ctx.path, script, timeoutMs }) as ScriptRun;
    return scriptNodeResult(r);
  } });
  registerRun('registry://run/workspace-diff', { category: 'exec', version: '1', run: async (_i, ctx) => {
    const { diff } = await ctx.ports.exec('workspace.diff', {}) as { diff: string };
    const files = changedFiles(diff);
    return { status: 'ok', bytes: diff.length, nonEmpty: diff.trim().length > 0, changed: files.length, files };
  } });
  // r2 gate/seed/nonempty-selftest:补丁串非空(没有自测信号,green 恒为 undefined)
  registerRun('registry://run/seed-gate', { category: 'exec', version: '1', run: async (_i, ctx) => {
    const { diff } = await ctx.ports.exec('workspace.diff', {}) as { diff: string };
    return { status: 'ok', verdict: diff.trim().length > 0 ? 'pass' : 'fail' };
  } });
  // r2 gate/seed/agent-verdict:读 verify 节点写在工作区根目录的 .evo_verify_verdict,fail-closed
  registerRun('registry://run/verify-verdict', { category: 'exec', version: '1', run: async (_i, ctx) => {
    const { text } = await ctx.ports.exec('verify.verdict', {}) as { text: string };
    return { status: 'ok', verdict: String(text ?? '').trim().toLowerCase().startsWith('pass') ? 'pass' : 'fail' };
  } });
  // 上游结论段落(确定性):config.from = 节点 id 列表(按顺序),inputs 里同名键是各自的结论
  registerRun('registry://run/upstream-notes', { category: 'operator', version: '1', run: (i, ctx) => {
    const from = Array.isArray(ctx.config.from) ? ctx.config.from.map(String) : [];
    return { status: 'ok', block: renderUpstream(from.map((f) => ({ from: f, conclusion: conclusionOf(i[f]) }))) };
  } });
  // SWE 冻结外壳:开跑前探针与结束后审计
  registerRun('registry://run/sandbox-probe', { category: 'exec', version: '1', run: async (_i, ctx) => {
    const r = await ctx.ports.exec('sandbox.probe', {}) as { isolated: boolean; netCut: boolean; leaks: string[] };
    return { status: 'ok', ...r, ok: r.isolated && r.netCut && r.leaks.length === 0 };
  } });
  registerRun('registry://run/leak-audit', { category: 'exec', version: '1', run: async (_i, ctx) => {
    const r = await ctx.ports.exec('audit.leak', {}) as { hits: string[]; toolCalls: Record<string, number> };
    return { status: 'ok', ...r, clean: r.hits.length === 0 };
  } });
}
