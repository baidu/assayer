// 统计普查:跨代逐题结局矩阵、稳定性分层、与亲代的翻转、配对比较与噪声带。
// 口径与 k=3 配对比较一致;纯函数,进化器的 census / final 节点都用它。
import { sweFitness, type Outcome } from '../seed/evaluator.js';

/** 一题一次跑的效率(topic 宿主给);tokens 为 null = 底座没报用量 */
/** 环境摩擦:被宿主拒绝的工具调用(Bash 白名单之外的命令等)次数、发出这些调用的 assistant 轮的 token(白花的部分)、最常见的被拒命令前缀 */
export interface Friction { deniedToolCalls: number; deniedTokens: number; topDenied: string[]; /** deniedTokens 是按会话总用量 / 轮数估的(底座不报逐轮用量,如 GLM 经网关) */ estimated?: boolean }
export interface CaseEff { wallSec: number; tokens: { input: number; cacheRead: number; output: number; total: number; partial?: boolean } | null; byNode: Record<string, { calls: number; tokens: number | null }> | null;
  /** 有被拒调用时才有;老产物没有 */
  friction?: Friction | null;
  /** 这次观测里有复核 / 门禁节点走了 skip 路由 = 复核没给结论(超时被杀、infra、无回复),门按 fail-open 放行(12-01 冒烟:6 份错补丁 4 份从这里漏)。老产物没有 */
  noVerdict?: boolean;
  /** 按顺序的会话调用;continued = 续接已有会话;节点对不上时 node 为 "?";nonConverged = 这次调用里有尝试跑满时限仍未收敛 */
  seq?: Array<{ node: string; continued: boolean; tokens: number | null; nonConverged?: boolean }>;
  /** 超时未收敛(会话跑满时限被停,到点时还在干活):calls = 这样的尝试次数,sec = 这些尝试的耗时合计,last = 最后一次会话调用以未收敛结束。没有就不写;老产物没有 */
  nonConverged?: { calls: number; sec: number; last: boolean } }
/** 一代的评测:每次跑一个 runs 元素(id → 结局);复核只跑子集。effs 与 runs 按下标对齐(第 i 次跑各题的效率),旧档案没有。 */
export interface GenEval { gen: string; parent?: string; runs: Array<Record<string, Outcome>>; effs?: Array<Record<string, CaseEff | null>>;
  /** 每次 跑各题的分数(artifact topic 的 judge 分,0–1),与 runs 按下标对齐;code topic 没有 */
  scores?: Array<Record<string, number>> }
export type FitResult = { delivered: number; misrelease: number; blocked: number; misblock: number; error: number; fitness: number };
/** fitness 口径:ofRun = 一次跑的 fit;expected = 按题期望值(交付 / 误放期望 + 分数均值)的 fit;noise = |Δ| ≤ noise 视为带内。 */
export interface FitnessSpec {
  ofRun: (outs: readonly Outcome[], scores: Array<number | undefined>) => FitResult;
  expected: (delivered: number, misrelease: number, meanScore: number | null) => number;
  noise: number;
}
export const SWE_FITNESS: FitnessSpec = { ofRun: (o) => sweFitness(o), expected: (d, m) => d - m - Math.max(0, 7 - d), noise: 1 };
/** score:fit = 分数均值 − 罚 × 误放数;噪声带按分数单位(缺省 0.1)。 */
export const scoreFitness = (misreleasePenalty = 1, noise = 0.1): FitnessSpec => ({
  ofRun: (outs, scores) => {
    const n = (k: Outcome): number => outs.filter((o) => o === k).length;
    const s = scores.filter((x): x is number => typeof x === 'number');
    const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
    return { delivered: n('D'), misrelease: n('M'), blocked: n('B'), misblock: n('b'), error: n('X'), fitness: mean - misreleasePenalty * n('M') };
  },
  expected: (_d, m, meanScore) => (meanScore ?? 0) - misreleasePenalty * m,
  noise,
});
let FITNESS: FitnessSpec = SWE_FITNESS;
/** 进化器启动时按 topic 设一次(一个进程一个 topic);null 恢复 SWE 口径。 */
export const setFitness = (f: FitnessSpec | null): void => { FITNESS = f ?? SWE_FITNESS; };
export const fitnessOf = (): FitnessSpec => FITNESS;
/** 效果噪声带(fit 单位) */
export const effectNoise = (): number => FITNESS.noise;
export type Stratum = 'stable-delivered' | 'stable-failed' | 'swing' | 'unknown';
export const NOISE_BAND = 3;

/** 某代每题的全部结局(按跑的先后)。 */
export function outcomesOf(g: GenEval): Record<string, Outcome[]> {
  const m: Record<string, Outcome[]> = {};
  for (const r of g.runs) for (const [id, o] of Object.entries(r)) (m[id] ??= []).push(o);
  return m;
}

/** 某次跑的 fit;复核只跑了子集时,没跑的题按该代第 1 次跑的结局补(与k=3 比较同口径:不恒定的题才复核)。 */
export function fitOfRun(g: GenEval, k: number, ids: readonly string[]): FitResult {
  const first = g.runs[0] ?? {};
  const run = g.runs[k] ?? {};
  const sc = g.scores?.[k] ?? g.scores?.[0] ?? {};
  return FITNESS.ofRun(ids.map((id) => run[id] ?? first[id] ?? 'X'), ids.map((id) => sc[id]));
}
/** 多次跑的均值(交付 / 误放 / fit)。 */
export function meanFit(g: GenEval, ids: readonly string[]): { runs: number; delivered: number; misrelease: number; fitness: number } {
  const n = Math.max(1, g.runs.length);
  const fs = Array.from({ length: n }, (_, k) => fitOfRun(g, k, ids));
  const avg = (f: (x: (typeof fs)[number]) => number): number => fs.reduce((a, x) => a + f(x), 0) / n;
  return { runs: n, delivered: avg((x) => x.delivered), misrelease: avg((x) => x.misrelease), fitness: avg((x) => x.fitness) };
}

/** 跨所有代的全部跑次分层:总共只观测过 1 次(或没观测)= 未知;≥2 次每次都交付 / 每次结局相同且非交付 / 其余摇摆。 */
export function strata(gens: readonly GenEval[], ids: readonly string[]): Record<string, Stratum> {
  const out: Record<string, Stratum> = {};
  for (const id of ids) {
    const all = gens.flatMap((g) => outcomesOf(g)[id] ?? []);
    if (all.length < 2) out[id] = 'unknown';
    else if (all.every((o) => o === 'D')) out[id] = 'stable-delivered';
    else if (all.every((o) => o === all[0])) out[id] = 'stable-failed';
    else out[id] = 'swing';
  }
  return out;
}

/** 与亲代的逐题翻转(按第 1 次跑)。 */
export function flips(child: GenEval, parent: GenEval | undefined, ids: readonly string[]): Array<{ id: string; from: Outcome; to: Outcome }> {
  if (!parent) return [];
  const c = child.runs[0] ?? {}; const p = parent.runs[0] ?? {};
  return ids.filter((id) => c[id] && p[id] && c[id] !== p[id]).map((id) => ({ id, from: p[id]!, to: c[id]! }));
}

export interface Census {
  ids: string[]; gens: string[];
  matrix: Record<string, Record<string, string>>;   // id → gen → "D" 或 "D/M/D"
  strata: Record<string, Stratum>;
  fit: Record<string, ReturnType<typeof meanFit>>;
  /** 每代效率汇总;该代没有任何效率记录时为 null */
  eff: Record<string, EffSummary | null>;
  /** 逐题效率:id → gen → 多次跑的均值 */
  effMatrix: Record<string, Record<string, CaseEffMean>>;
  /** 每代开销最高的 3 题 */
  costTop: Record<string, Array<{ id: string; tokens: number }>>;
  /** 各代环境摩擦汇总;没有记录为 null */
  friction: Record<string, FrictionSummary | null>;
  /** 每代:复核没结论(skip 路由)的观测数与其中放出的数;老档案 null */
  noVerdict: Record<string, NoVerdictSummary | null>;
  latest?: { gen: string; parent?: string; deltaVsParent?: number; flips: ReturnType<typeof flips>; withinNoise?: boolean; paired?: Paired };
}

// ── 效率( /)────────────────────────────────────────────────
export interface CaseEffMean { tokens: number | null; wallSec: number | null; n: number }
export interface EffSummary { cases: number; tokensMean: number | null; tokensMedian: number | null; wallMean: number | null; wallMedian: number | null }
export interface Paired { ids: number; fitDiff: number; misDiff: number; tokenPct: number | null; withinNoise: boolean }
const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null);
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
/** 某代逐题效率:同一题多次跑(含复核)取均值;没记到的跑次不计 */
export function caseEffMeans(g: GenEval): Record<string, CaseEffMean> {
  const acc: Record<string, { t: number[]; w: number[] }> = {};
  for (const run of g.effs ?? []) for (const [id, e] of Object.entries(run)) {
    if (!e) continue;
    const a = (acc[id] ??= { t: [], w: [] });
    if (e.tokens) a.t.push(e.tokens.total);
    if (typeof e.wallSec === 'number') a.w.push(e.wallSec);
  }
  return Object.fromEntries(Object.entries(acc).map(([id, a]) => [id, { tokens: mean(a.t), wallSec: mean(a.w), n: Math.max(a.t.length, a.w.length) }]));
}
export function effSummary(g: GenEval, ids: readonly string[]): EffSummary | null {
  const m = caseEffMeans(g);
  const t = ids.map((id) => m[id]?.tokens).filter((x): x is number => typeof x === 'number');
  const w = ids.map((id) => m[id]?.wallSec).filter((x): x is number => typeof x === 'number');
  if (!t.length && !w.length) return null;
  return { cases: Math.max(t.length, w.length), tokensMean: mean(t), tokensMedian: median(t), wallMean: mean(w), wallMedian: median(w) };
}
/** 一代的摩擦汇总:被拒次数与 token 按全部观测求和;share = 被拒 token / 该代全部观测的 token 合计;top = 被拒命令前缀按次数前 3。没有记录返回 null。 */
export interface FrictionSummary { deniedCalls: number; deniedTokens: number; share: number | null; top: string[]; cases: number; estimated: boolean }
export function frictionSummary(g: GenEval): FrictionSummary | null {
  let deniedCalls = 0, deniedTokens = 0, tokens = 0, cases = 0, anyEstimated = false; const cnt = new Map<string, number>();
  for (const run of g.effs ?? []) for (const e of Object.values(run)) {
    if (e?.tokens) tokens += e.tokens.total;          // 占比的分母:该代全部有 token 记录的观测
    const f = e?.friction; if (!f) continue;
    cases++; deniedCalls += f.deniedToolCalls; deniedTokens += f.deniedTokens; anyEstimated ||= !!f.estimated;
    for (const t of f.topDenied) cnt.set(t, (cnt.get(t) ?? 0) + 1);
  }
  if (!cases) return null;
  return { deniedCalls, deniedTokens, share: tokens > 0 ? deniedTokens / tokens : null, top: [...cnt].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map((x) => x[0]), cases, estimated: anyEstimated };
}
/** 复核没结论(skip 路由)的观测数,以及其中放出的(D / M)数 —— 让 Resumer 直接看到"门放出的题里有多少是复核没跑完就放行的",不用翻 tape。没有记录返回 null。 */
export interface NoVerdictSummary { observations: number; released: number; cases: string[] }
export function noVerdictSummary(g: GenEval): NoVerdictSummary | null {
  let n = 0, released = 0; const cases = new Set<string>();
  g.runs.forEach((run, i) => {
    for (const [id, e] of Object.entries(g.effs?.[i] ?? {})) {
      if (!e?.noVerdict) continue;
      n++; cases.add(id);
      const o = run[id]; if (o === 'D' || o === 'M') released++;
    }
  });
  return n ? { observations: n, released, cases: [...cases] } : null;
}
/** 与亲代配对:只看两代都观测过的题,按题期望值算 fit / 误放差;token 变化 = 两代都有 token 的题上每题均值之比 − 1 */
export function paired(child: GenEval, parent: GenEval, ids: readonly string[]): Paired {
  const oc = outcomesOf(child); const op = outcomesOf(parent);
  const both = ids.filter((id) => oc[id]?.length && op[id]?.length);
  const a = expectedFit(child, both); const b = expectedFit(parent, both);
  const fitDiff = a.fitness - b.fitness;
  const mc = caseEffMeans(child); const mp = caseEffMeans(parent);
  const tk = both.filter((id) => typeof mc[id]?.tokens === 'number' && typeof mp[id]?.tokens === 'number');
  const sc = tk.reduce((s, id) => s + mc[id]!.tokens!, 0); const sp = tk.reduce((s, id) => s + mp[id]!.tokens!, 0);
  return { ids: both.length, fitDiff, misDiff: a.misrelease - b.misrelease, tokenPct: tk.length && sp > 0 ? (sc / sp - 1) * 100 : null, withinNoise: Math.abs(fitDiff) < FITNESS.noise };
}
/** 某代每题 token 均值最高的 n 题;没有效率记录的题不计 */
export function costTop(g: GenEval, ids: readonly string[], n = 3): Array<{ id: string; tokens: number }> {
  const m = caseEffMeans(g);
  return ids.filter((id) => typeof m[id]?.tokens === 'number').map((id) => ({ id, tokens: m[id]!.tokens! }))
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id)).slice(0, n);
}
export const fmtTok = (x: number | null | undefined): string => (typeof x === 'number' ? `${(x / 1e6).toFixed(1)}M` : '—');
export const fmtMin = (x: number | null | undefined): string => (typeof x === 'number' ? `${Math.round(x / 60)}m` : '—');
const NOISE_UNIT = (): string => (FITNESS === SWE_FITNESS ? ' 题' : '');
export const fmtPaired = (p: Paired): string =>
  `配对 fit 差 ${p.fitDiff >= 0 ? '+' : ''}${p.fitDiff.toFixed(2)}(${p.withinNoise ? `噪声带内,|差| < ${FITNESS.noise}${NOISE_UNIT()},效果算一样` : `超出噪声带 ${FITNESS.noise}${NOISE_UNIT()}`}),误放差 ${p.misDiff >= 0 ? '+' : ''}${p.misDiff.toFixed(2)},token ${p.tokenPct === null ? '无记录' : `${p.tokenPct >= 0 ? '+' : ''}${p.tokenPct.toFixed(0)}%`}(${p.ids} 道两代都跑过的题)`;
export const CALLS_NOTE = '调用序列 = 第 1 次有记录的跑里按先后的每次会话调用:节点(新 = 新开会话 / 续 = 续接已有会话)与该次 token;没有序列时按节点汇总。';
export const WALL_NOTE = '墙钟受并发与共享机负载影响,噪声大,只作参考;token 噪声小,作效率主指标。';
/** 逐题摘要里的效率三列:token 均值、墙钟均值(多次跑取均值)、调用序列(第 1 次有序列的跑:`节点(新|续) token`,按调用先后;没有序列时退回按节点汇总) */
export function effCells(effs: ReadonlyArray<CaseEff | null | undefined> | undefined): [string, string, string] {
  const es = (effs ?? []).filter((e): e is CaseEff => !!e);
  if (!es.length) return ['—', '—', '—'];
  const t = mean(es.map((e) => e.tokens?.total).filter((x): x is number => typeof x === 'number'));
  const w = mean(es.map((e) => e.wallSec).filter((x): x is number => typeof x === 'number'));
  const sq = es.find((e) => e.seq?.length)?.seq;
  const bn = es.find((e) => e.byNode)?.byNode;
  const calls = sq ? sq.map((c) => `${c.node}(${c.continued ? '续' : '新'}${c.nonConverged ? ',超时未收敛' : ''}) ${fmtTok(c.tokens)}`).join(' → ')
    : bn ? Object.entries(bn).map(([n, v]) => `${n} ×${v.calls} / ${fmtTok(v.tokens)}`).join(';') : '—';
  return [`${fmtTok(t)}${es.some((e) => e.tokens?.partial) ? '(有会话被停,偏低)' : ''}`, fmtMin(w), calls];
}
/** 摘要开头:该代 iter 里各 agent 节点的会话方式与 inputs 来源(含模板里的节点);没有 iter 时写"无 iter" */
/** 各 topic 宿主的真实缺省值(由 topic 注入到 SummaryCtx.defaults,不写死在通用层);没注入的项写「缺省值未知」,不猜 */
export interface HostDefaults {
  /** 节点 / 子图 / iter 全局都没写 resilience.timeoutMs 时的宿主缺省单次会话时限(ms) */
  timeoutMs?: number;
  /** resilience.quota.perModel 缺省值 */
  perModel?: number;
  /** resilience.impl 缺省实现名(不带 registry://resilience/) */
  resilienceImpl?: string;
  /** capabilities.exec 没写或为 true 时的缺省执行档 */
  defaultExecTier?: string;
  /** 补充说明(如 code topic:各阶段时限由驱动按阶段决定) */
  note?: string;
}

const UNKNOWN = '缺省值未知';
/** 一项配置的来源标签:节点写明 > 子图写明 > iter 全局 > 宿主缺省 */
function sourceOf(nodeV: unknown, subV: unknown, globalV: unknown, hostV: unknown): string {
  if (nodeV != null) return '节点写明';
  if (subV != null) return '子图写明';
  if (globalV != null) return 'iter 全局';
  return hostV != null ? `iter 未写,宿主缺省` : UNKNOWN;
}
/** 执行权限的文字:false = 禁用;true / 没写 = 宿主缺省档;{allow} = 只给这些档 */
function execText(ex: unknown, d: HostDefaults | undefined): string {
  if (ex === false) return '禁用';
  if (ex === undefined || ex === true) return d?.defaultExecTier ?? UNKNOWN;
  const names = (ex as { allow?: unknown[] })?.allow;
  return Array.isArray(names) ? names.join('/') : UNKNOWN;
}
/** 同一容器(图 / 模板)里指回该节点、且带 limit 的回边(重做上限) */
function backEdges(nodes: Record<string, unknown>[], id: unknown): string[] {
  const out: string[] = [];
  for (const m of nodes) {
    const routes = [m.next, ...Object.values((m.on ?? {}) as Record<string, unknown>), m.onExhausted];
    for (const e of routes) if (e && typeof e === 'object' && (e as { to?: unknown }).to === id) {
      const lim = (e as { limit?: unknown }).limit;
      if (lim != null) out.push(`${lim} 次(${String(m.id)} → ${String(id)})`);
    }
  }
  return out;
}
/**
 * 每个 agent 节点一行:会话方式与 inputs;下一行是生效配置(与运行时同一解析顺序:节点 policy → 子图 policies → iterator.policies → 宿主缺省,逐项注明来源),
 * 同一容器里指回该节点且带 limit 的回边上限一并列出。defaults 没给时相应项写「缺省值未知」。
 */
export function agentConfigLines(iter: unknown, defaults?: HostDefaults): string[] {
  const it = iter as { iterator?: { graph?: { nodes?: unknown[] }; templates?: Record<string, { nodes?: unknown[] }> } } | undefined;
  if (!it?.iterator) return ['(该代没有 iter,节点配置未知)'];
  type Tpl = { nodes?: unknown[]; policies?: { resilience?: Record<string, unknown>; capabilities?: Record<string, unknown> } };
  const itp = it.iterator as { graph?: { nodes?: unknown[] }; templates?: Record<string, Tpl>; policies?: { resilience?: Record<string, unknown>; capabilities?: Record<string, unknown> } };
  const containers: Array<{ where: string; nodes: Record<string, unknown>[]; policies?: Tpl['policies'] }> = [
    { where: '', nodes: (itp.graph?.nodes ?? []) as Record<string, unknown>[] },
    ...Object.entries(itp.templates ?? {}).map(([t, v]) => ({ where: `${t}/`, nodes: (v.nodes ?? []) as Record<string, unknown>[], policies: v.policies })),
  ];
  const nodes = containers.flatMap((c) => c.nodes.map((n) => ({ ...c, n }))).filter((x) => x.n.kind === 'agent');
  if (!nodes.length) return ['(没有 agent 节点)'];
  const gp = itp.policies?.resilience ?? {}; const gc = itp.policies?.capabilities ?? {};
  return nodes.flatMap(({ where, n, nodes: sibs, policies: sp }) => {
    const s = n.session as { mode?: string } | undefined;
    const ins = Object.entries((n.inputs ?? {}) as Record<string, unknown>).map(([k, v]) => `${k} ← ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(',') || '无';
    const r = ((n.policy ?? {}) as { resilience?: Record<string, unknown> })?.resilience ?? {};
    const caps = ((n.policy ?? {}) as { capabilities?: Record<string, unknown> })?.capabilities ?? {};
    const spR = sp?.resilience ?? {}; const spC = sp?.capabilities ?? {};
    const pick = (k: string) => r[k] ?? spR[k] ?? gp[k];
    const qpm = (q: unknown) => (q as { perModel?: unknown } | undefined)?.perModel;
    const t = pick('timeoutMs'); const pm = qpm(r.quota) ?? qpm(spR.quota) ?? qpm(gp.quota);
    const impl = pick('impl'); const ex = caps.exec ?? spC.exec ?? gc.exec;
    const subR = (k: string) => (spR[k] != null ? spR[k] : undefined);
    const items = [
      `单次会话时限 ${t != null ? `${Math.round(Number(t) / 60000)} 分钟` : defaults?.timeoutMs != null ? `${Math.round(defaults.timeoutMs / 60000)} 分钟` : UNKNOWN}(${sourceOf(r.timeoutMs, subR('timeoutMs'), gp.timeoutMs, defaults?.timeoutMs)})`,
      `每模型最多尝试 ${pm ?? defaults?.perModel ?? UNKNOWN} 次(${sourceOf(qpm(r.quota), qpm(spR.quota), qpm(gp.quota), defaults?.perModel)})`,
      `弹性策略 ${impl != null ? String(impl).replace(/^registry:\/\/resilience\//, '') : defaults?.resilienceImpl ?? UNKNOWN}(${sourceOf(r.impl, subR('impl'), gp.impl, defaults?.resilienceImpl)})`,
      `执行权限 ${execText(ex, defaults)}(${ex === false ? '节点写明' : sourceOf(caps.exec, spC.exec, gc.exec, defaults?.defaultExecTier)})`,
    ];
    const back = backEdges(sibs, n.id);
    if (back.length) items.push(`回边上限 ${back.join('、')}`);
    return [`- ${where}${String(n.id)}:会话 ${s?.mode === 'reuse' ? 'reuse(再次进入时续接上次会话)' : 'fresh(每次进入新开)'};inputs:${ins}`, `  生效配置:${items.join(';')}`];
  });
}

export function census(gens: readonly GenEval[], ids: readonly string[]): Census {
  const matrix: Census['matrix'] = {};
  const effMatrix: Census['effMatrix'] = {};
  const means = new Map(gens.map((g) => [g.gen, caseEffMeans(g)]));
  for (const id of ids) {
    matrix[id] = {}; effMatrix[id] = {};
    for (const g of gens) {
      const os = outcomesOf(g)[id]; if (os) matrix[id]![g.gen] = os.join('/');
      const e = means.get(g.gen)![id]; if (e) effMatrix[id]![g.gen] = e;
    }
  }
  const fit = Object.fromEntries(gens.map((g) => [g.gen, meanFit(g, ids)]));
  const eff = Object.fromEntries(gens.map((g) => [g.gen, effSummary(g, ids)]));
  const top = Object.fromEntries(gens.map((g) => [g.gen, costTop(g, ids)]));
  const last = gens[gens.length - 1];
  const parent = last?.parent ? gens.find((g) => g.gen === last.parent) : undefined;
  const delta = last && parent ? fitOfRun(last, 0, ids).fitness - fitOfRun(parent, 0, ids).fitness : undefined;
  return {
    ids: [...ids], gens: gens.map((g) => g.gen), matrix, strata: strata(gens, ids), fit, eff, effMatrix, costTop: top, friction: Object.fromEntries(gens.map((g) => [g.gen, frictionSummary(g)])),
    noVerdict: Object.fromEntries(gens.map((g) => [g.gen, noVerdictSummary(g)])),
    ...(last ? { latest: { gen: last.gen, ...(last.parent ? { parent: last.parent } : {}), ...(delta !== undefined ? { deltaVsParent: delta, withinNoise: Math.abs(delta) <= NOISE_BAND } : {}), flips: flips(last, parent, ids),
      ...(parent ? { paired: paired(last, parent, ids) } : {}) } } : {}),
  };
}

/** 给 Resumer 看的普查文本(矩阵 + 分层 + 各代均值 + 最新一代的翻转)。 */
export function renderCensus(c: Census): string {
  const head = `| 题 | ${c.gens.join(' | ')} | 分层 |\n|---|${c.gens.map(() => '---').join('|')}|---|`;
  const rows = c.ids.map((id) => `| ${id} | ${c.gens.map((g) => c.matrix[id]?.[g] ?? '').join(' | ')} | ${c.strata[id] === 'unknown' ? '未知(单跑)' : c.strata[id]} |`);
  const fits = c.gens.map((g) => {
    const f = c.fit[g]!; const e = c.eff[g];
    return `- ${g}:跑 ${f.runs} 次,交付 ${f.delivered.toFixed(2)},误放 ${f.misrelease.toFixed(2)},fit ${f.fitness.toFixed(2)}`
      + (e ? `;每题 token 均值 ${fmtTok(e.tokensMean)} / 中位数 ${fmtTok(e.tokensMedian)},墙钟均值 ${fmtMin(e.wallMean)} / 中位数 ${fmtMin(e.wallMedian)}(${e.cases} 题有记录)` : ';无效率记录')
      + (() => { const f = c.friction?.[g]; return f ? `;环境摩擦:${f.cases} 次观测里被拒命令 ${f.deniedCalls} 次(${(f.deniedCalls / f.cases).toFixed(1)} 次/题),涉及 token ${fmtTok(f.deniedTokens)}${f.estimated ? '(估)' : ''}${f.share !== null ? `(占 ${(f.share * 100).toFixed(0)}%)` : ''}${f.top.length ? `,最常见:${f.top.join(' | ')}` : ''}` : ''; })()
      + (() => { const v = c.noVerdict?.[g]; return v ? `;复核无结论(skip 路由,fail-open 放行)${v.observations} 次观测,其中 ${v.released} 次放出:${v.cases.join(' ')}` : ''; })();
  });
  const l = c.latest;
  const latest = l ? [`最新一代 ${l.gen}${l.parent ? `(亲代 ${l.parent})` : ''}` + (l.deltaVsParent !== undefined ? `:第 1 次跑 fit 差 ${l.deltaVsParent}(单跑,不作结论)` : ''),
    ...(l.paired ? [`- 与亲代:${fmtPaired(l.paired)}`] : []),
    ...l.flips.map((f) => `- ${f.id}:${f.from} → ${f.to}(${c.strata[f.id]})`)] : [];
  const note = Object.values(c.strata).includes('unknown')
    ? ['', '> 分层"未知(单跑)"= 这道题总共只跑过 1 次,不能当作稳定结论;拿不准它是不是摇摆题,可以先用 precheck 补跑再提议。'] : [];
  const anyEff = c.gens.some((g) => c.eff[g]);
  const effTable = anyEff ? ['', `# 跨代逐题 token / 墙钟(每题多次跑取均值;${WALL_NOTE})`, `| 题 | ${c.gens.join(' | ')} |\n|---|${c.gens.map(() => '---').join('|')}|`,
    ...c.ids.map((id) => `| ${id} | ${c.gens.map((g) => { const e = c.effMatrix[id]?.[g]; return e ? `${fmtTok(e.tokens)} / ${fmtMin(e.wallSec)}` : ''; }).join(' | ')} |`)] : [];
  const tops = c.gens.filter((g) => c.costTop[g]?.length).map((g) => `- ${g}:${c.costTop[g]!.map((x) => `${x.id} ${fmtTok(x.tokens)}`).join(',')}`);
  const topSec = tops.length ? ['', '# 各代开销最高的 3 题(提议时要在 costAnalysis 里逐题分析所选亲代的这 3 题)', ...tops] : [];
  return ['# 跨代逐题结局(D 交付 / M 误放 / B 拦截 / b 误拦 / X 判分出错;多次跑用 / 分隔)', ...note, head, ...rows, ...effTable, ...topSec, '', '# 各代均值', ...fits, '',
    `效果噪声带:按题期望值配对后 fit 差 < ${FITNESS.noise}${NOISE_UNIT()}算效果一样。`, '', ...latest].join('\n');
}

/** 终选候选:train 上 fit 均值前两名(平局取误放低者);胜负由 TouchstoneState.final 按噪声带口径配对再判。 */
export function topTwo(gens: readonly GenEval[], ids: readonly string[]): string[] {
  return [...gens].map((g) => ({ g: g.gen, f: meanFit(g, ids) }))
    .sort((a, b) => b.f.fitness - a.f.fitness || a.f.misrelease - b.f.misrelease).slice(0, 2).map((x) => x.g);
}
/** 按题期望值算的 fit:每题取该代全部观测里 D / M 的比例相加(复核只跑子集也不偏),终选与"相对亲代"的配对比较都用它。 */
export function expectedFit(g: GenEval, ids: readonly string[]): { delivered: number; misrelease: number; fitness: number } {
  const os = outcomesOf(g);
  let d = 0; let m = 0;
  for (const id of ids) { const o = os[id] ?? []; if (!o.length) continue; d += o.filter((x) => x === 'D').length / o.length; m += o.filter((x) => x === 'M').length / o.length; }
  const sc = (g.scores ?? []).flatMap((run) => ids.map((id) => run[id]).filter((x): x is number => typeof x === 'number'));
  const meanScore = sc.length ? sc.reduce((a, b) => a + b, 0) / sc.length : null;
  return { delivered: d, misrelease: m, fitness: FITNESS.expected(d, m, meanScore) };
}
/** 某题在该代的观测次数。 */
export function obsCount(g: GenEval, id: string): number { return g.runs.filter((r) => r[id] !== undefined).length; }
/** 两份 iter 之间的改动量:改到的节点(按节点归并 JSON 路径)+ 改到的引用文件数。 */
export function changeSize(changedPaths: readonly string[], changedFiles: readonly string[]): number {
  const unit = (p: string): string => p.match(/^(\/iterator\/(?:graph\/nodes|templates\/[^/]+\/nodes)\/[^/]+)/)?.[1] ?? p;
  return new Set(changedPaths.map(unit)).size + new Set(changedFiles).size;
}
