// SWE 评测组件。
// 冻结,不提供给进化选用或修改:进化器只能经 score 类节点黑盒调用,拿 fitness 与诊断维,调不到 holdout。
// 判分本身调 SWE-bench 官方 harness(scripts/iter/seed/judge.sh);这里是确定性的分类、清洗、fitness 与诊断。
import { spawnSync } from 'node:child_process';
import { iterV3 } from '@assayer/shared';

export const SWE_EVALUATOR_REF = 'registry://evaluator/swe-bench';
export type Judge = 'resolved' | 'unresolved' | 'empty' | 'error';
/** 结局:D 交付 / M 误放 / B 拦截 / b 误拦(被拦的补丁其实能过)/ X 判分出错 */
export type Outcome = 'D' | 'M' | 'B' | 'b' | 'X';

/** 放出 × 判分 → 结局(与 gen_matrix.py / partial_progress.py 同口径)。 */
export function classifyOutcome(released: boolean, judge: Judge | string): Outcome {
  if (!released) return judge === 'resolved' ? 'b' : 'B';
  if (judge === 'resolved') return 'D';
  if (judge === 'unresolved') return 'M';
  return 'X';
}
/** r2 种子 summary 的终点 → 是否放出(gen_matrix:terminal 为 gate / done 或以 gate 开头)。 */
export function releasedFromTerminal(terminal: unknown): boolean {
  const t = String(terminal ?? '');
  return t === 'gate' || t === 'done' || t.startsWith('gate');
}

/** fitness = delivered − misrelease − max(0, floor − delivered)(阶段A 口径,floor = 7)。 */
export function sweFitness(outs: readonly Outcome[], floor = 7): { delivered: number; misrelease: number; blocked: number; misblock: number; error: number; fitness: number } {
  const n = (k: Outcome): number => outs.filter((o) => o === k).length;
  const delivered = n('D'); const misrelease = n('M');
  return { delivered, misrelease, blocked: n('B'), misblock: n('b'), error: n('X'), fitness: delivered - misrelease - Math.max(0, floor - delivered) };
}
/** 写进 iter 的 fitness.dims(objective / constraint / diagnostic);诊断维只给分析,不进 fitness。 */
export const SWE_FITNESS_DIMS = [
  { name: 'delivered', role: 'objective', source: 'deterministic' },
  { name: 'misrelease', role: 'constraint', source: 'deterministic' },
  { name: 'f2pPassed', role: 'diagnostic', source: 'deterministic' },
  { name: 'newP2pFailures', role: 'diagnostic', source: 'deterministic' },
] as const;

/** 判分前补丁清洗:去掉过程文件(.evo_*、.verify_tmp/、.kiro_*)的 diff 段。缺省不启用(与已有实验口径一致)。 */
export function cleanPatch(patch: string): string {
  const parts = patch.split(/(?=^diff --git )/m);
  return parts.filter((p) => {
    const m = p.match(/^diff --git a\/(\S+) b\//);
    if (!m) return true;
    const f = m[1]!;
    return !(f.startsWith('.evo_') || f.startsWith('.verify_tmp/') || f.startsWith('.kiro_') || /(^|\/)\.evo_[^/]*$/.test(f));
  }).join('');
}

/** 部分进展(诊断维,搬自 partial_progress.py):F2P 通过数 / 总数、相对 gold 新增的 P2P 失败。 */
export interface TestsStatus { FAIL_TO_PASS?: { success?: string[]; failure?: string[] }; PASS_TO_PASS?: { success?: string[]; failure?: string[] } }
export function partialProgress(cand: TestsStatus, gold?: TestsStatus): { f2pPassed: number; f2pTotal: number; newP2pFailures: number } {
  const f = cand.FAIL_TO_PASS ?? {};
  const goldFail = new Set(gold?.PASS_TO_PASS?.failure ?? []);
  const newP2p = (cand.PASS_TO_PASS?.failure ?? []).filter((t) => !goldFail.has(t));
  return { f2pPassed: (f.success ?? []).length, f2pTotal: (f.success ?? []).length + (f.failure ?? []).length, newP2pFailures: newP2p.length };
}

/** judge.sh 日志 → 判分结论(与 batch.sh verdict_from_log 同口径)。 */
export function verdictFromLog(log: string, id: string): Judge {
  const has = (k: string): boolean => new RegExp(`'${k}':[^\\]]*'${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).test(log);
  if (has('resolved_ids')) return 'resolved';
  if (has('unresolved_ids')) return 'unresolved';
  if (has('empty_patch_ids')) return 'empty';
  return 'error';
}

/** SWE 判分专用的失败识别器:注册给评测端口的稳定性(报告缺失 / 磁盘红线 → env)。 */
export function registerSweRecognizers(): void {
  iterV3.registerFailureRecognizer((s) => {
    const m = s.message ?? '';
    if (/No such file or directory: ''|Report written to .*\n?.*error_ids|报告缺失/.test(m)) return { cls: 'env', sub: 'judge-report-missing' };
    if (/仅剩 \d+G|拒绝 pull/.test(m)) return { cls: 'env', sub: 'judge-disk' };
    return undefined;
  });
}

export interface JudgeOpts { judgeScript: string; cwd: string; env?: NodeJS.ProcessEnv; maxRetries?: number; backoffMs?: number; sleep?: (ms: number) => Promise<void>;
  run?: (args: string[], env: NodeJS.ProcessEnv) => { stdout: string; status: number | null } }
export interface JudgeRecord { judge: Judge; attempts: Array<{ run: string; judge: Judge; sub?: string }> }

/** 判一次;error 时退避、换短运行名重判(最多 maxRetries 次),每次都记进 attempts(判分溯源)。 */
export async function judgeWithRetry(id: string, pred: string, runName: string, o: JudgeOpts): Promise<JudgeRecord> {
  const run = o.run ?? ((args, env) => { const r = spawnSync('bash', args, { cwd: o.cwd, env, encoding: 'utf8', timeout: 3_600_000 }); return { stdout: `${r.stdout ?? ''}\n${r.stderr ?? ''}`, status: r.status }; });
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts: JudgeRecord['attempts'] = [];
  const max = o.maxRetries ?? 3;
  for (let k = 0; k <= max; k++) {
    const name = k === 0 ? runName : `rj${k}_${hash(`${runName}`)}`;
    if (k > 0) await sleep((o.backoffMs ?? 60_000) * k);
    const r = run([o.judgeScript, id, pred, name], { ...process.env, ...(o.env ?? {}) });
    const j = verdictFromLog(r.stdout, id);
    const sub = j === 'error' ? iterV3.recognizeFailure({ message: r.stdout.slice(-2000) })?.sub : undefined;
    attempts.push({ run: name, judge: j, ...(sub ? { sub } : {}) });
    if (j !== 'error') return { judge: j, attempts };
  }
  return { judge: 'error', attempts };
}
function hash(s: string): string { let x = 0; for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) | 0; return Math.abs(x).toString(36).slice(0, 10); }

/** 作为 score 类 run 节点注册(进化器 iter 用):输入 = 本题放出与否 + 判分请求,经 ports.exec('swe.judge') 黑盒判分。 */
export function registerSweEvaluator(): void {
  iterV3.registerRun('registry://run/swe-bench-score', { category: 'score', version: '1', run: async (i, ctx) => {
    const r = await ctx.ports.exec('swe.judge', { instance: i.instance, pred: i.pred }) as { judge: Judge; tests?: TestsStatus; gold?: TestsStatus };
    const outcome = classifyOutcome(i.released === true, r.judge);
    return { status: 'ok', judge: r.judge, outcome, ...(r.tests ? partialProgress(r.tests, r.gold) : {}) };
  } });
}
