// λ/μ 效率公式事后分析:在 train 档案上按题期望值算每代
// score = E[交付] − μ·E[误放] − λ·(T/T₀ − 1),逐预注册网格组合给出选中的代,与噪声带规则 best 对照。
// token 均值剔除 usage 缺失(partial)的观测。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export type Outcome = 'D' | 'M' | 'B' | 'b' | 'X';
export interface CaseEff { wallSec?: number; tokens?: { total?: number; partial?: boolean }; friction?: { deniedTokens?: number } | null }
export interface GenEval { gen: string; parent?: string; runs: Array<Record<string, Outcome>>; effs?: Array<Record<string, CaseEff | null>> }
export interface GenStat { gen: string; parent?: string; eD: number; eM: number; T: number | null; n: number }

const isOutcome = (x: unknown): x is Outcome => typeof x === 'string' && ['D', 'M', 'B', 'b', 'X'].includes(x);

/** 按题期望值:每题结局比例求和;只用有观测的题。 */
export function expectedOutcomes(ev: Pick<GenEval, 'runs'>, ids: readonly string[]): { eD: number; eM: number; n: number } {
  let eD = 0, eM = 0, n = 0;
  for (const id of ids) {
    const os = ev.runs.map((r) => r[id]).filter(isOutcome);
    if (!os.length) continue;
    n++;
    eD += os.filter((o) => o === 'D').length / os.length;
    eM += os.filter((o) => o === 'M').length / os.length;
  }
  return { eD, eM, n };
}

/** 每题 token 均值(多次跑取均值)再跨题平均;partial 观测(usage 缺失)不计。net = true 时扣掉环境摩擦(被拒调用的 token)。 */
export function tokenMean(ev: Pick<GenEval, 'effs'>, ids: readonly string[], net = false): number | null {
  const per: number[] = [];
  for (const id of ids) {
    const xs: number[] = [];
    for (const run of ev.effs ?? []) {
      const e = run?.[id];
      const t = e?.tokens?.total;
      if (typeof t === 'number' && !e?.tokens?.partial) xs.push(net ? Math.max(0, t - (e?.friction?.deniedTokens ?? 0)) : t);
    }
    if (xs.length) per.push(xs.reduce((a, b) => a + b, 0) / xs.length);
  }
  return per.length ? per.reduce((a, b) => a + b, 0) / per.length : null;
}

export function genStats(ev: GenEval, ids: readonly string[], net = false): GenStat {
  const { eD, eM, n } = expectedOutcomes(ev, ids);
  return { gen: ev.gen, ...(ev.parent ? { parent: ev.parent } : {}), eD, eM, T: tokenMean(ev, ids, net), n };
}

/** score = E[交付] − μ·E[误放] − λ·(T/T₀ − 1);T 缺失时效率项按 0。 */
export function score(s: GenStat, lambda: number, mu: number, T0: number): number {
  const eff = s.T !== null && T0 > 0 ? s.T / T0 - 1 : 0;
  return s.eD - mu * s.eM - lambda * eff;
}

export interface GridRow { lambda: number; mu: number; best: string; score: number; sameAsNoiseBest: boolean }
/** 逐网格组合选 score 最高的代;平分取档案顺序靠前的(确定性)。 */
export function gridSelect(stats: readonly GenStat[], grid: { lambdas: readonly number[]; mus: readonly number[] }, noiseBest: string): GridRow[] {
  const T0 = stats.find((s) => s.gen === 'gen-0')?.T ?? 0;
  const rows: GridRow[] = [];
  for (const lambda of grid.lambdas) for (const mu of grid.mus) {
    let best = stats[0]?.gen ?? ''; let bestScore = -Infinity;
    for (const s of stats) {
      const v = score(s, lambda, mu, T0);
      if (v > bestScore + 1e-12) { bestScore = v; best = s.gen; }
    }
    rows.push({ lambda, mu, best, score: bestScore, sameAsNoiseBest: best === noiseBest });
  }
  return rows;
}

const fit = (eD: number, eM: number): number => eD - eM - Math.max(0, 7 - eD);

/** 每题 token 均值(剔除 partial),供配对比较。 */
export function perIdTokens(ev: Pick<GenEval, 'effs'>, ids: readonly string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const id of ids) {
    const xs: number[] = [];
    for (const run of ev.effs ?? []) {
      const e = run?.[id];
      const t = e?.tokens?.total;
      if (typeof t === 'number' && !e?.tokens?.partial) xs.push(t);
    }
    if (xs.length) m.set(id, xs.reduce((a, b) => a + b, 0) / xs.length);
  }
  return m;
}

export interface TrajRow { gen: string; parent?: string; fitDiff?: number; misDiff?: number; tokenPct?: number | null; withinNoise?: boolean; effectTieTokenUp50?: boolean; misDownTokenUp?: boolean }
/** 每代相对亲代:共同题上的配对 fit 差 / 误放差 / token 变化 %,并标两类关注形态。 */
export function trajectory(stats: readonly GenStat[], evals: readonly GenEval[], ids: readonly string[]): TrajRow[] {
  const byGen = new Map(evals.map((e) => [e.gen, e]));
  return stats.map((s) => {
    const row: TrajRow = { gen: s.gen, ...(s.parent ? { parent: s.parent } : {}) };
    const child = byGen.get(s.gen); const parent = s.parent ? byGen.get(s.parent) : undefined;
    if (child && parent) {
      const common = ids.filter((id) => child.runs.some((r) => isOutcome(r[id])) && parent.runs.some((r) => isOutcome(r[id])));
      if (common.length) {
        const a = expectedOutcomes({ runs: child.runs }, common); const b = expectedOutcomes({ runs: parent.runs }, common);
        row.fitDiff = fit(a.eD, a.eM) - fit(b.eD, b.eM);
        row.misDiff = a.eM - b.eM;
        const tc = perIdTokens({ effs: child.effs }, common); const tp = perIdTokens({ effs: parent.effs }, common);
        const both = common.filter((id) => tc.has(id) && tp.has(id));
        if (both.length) {
          const mc = both.reduce((x, id) => x + tc.get(id)!, 0) / both.length;
          const mp = both.reduce((x, id) => x + tp.get(id)!, 0) / both.length;
          row.tokenPct = mp > 0 ? (mc / mp - 1) * 100 : null;
        } else row.tokenPct = null;
        row.withinNoise = Math.abs(row.fitDiff) < 1;
        row.effectTieTokenUp50 = !!row.withinNoise && row.tokenPct !== null && row.tokenPct >= 50;
        row.misDownTokenUp = row.misDiff < 0 && row.tokenPct !== null && row.tokenPct > 0;
      }
    }
    return row;
  });
}

export const GRID = { lambdas: [0, 0.5, 1, 2, 4], mus: [1, 2, 3] } as const;
const M = (x: number): string => `${(x / 1e6).toFixed(2)}M`;
const pct = (x: number | null | undefined): string => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(0)}%`);

export function renderMarkdown(a: { stats: GenStat[]; grid: GridRow[]; traj: TrajRow[]; noiseBest: string; T0: number; statsNet?: GenStat[]; gridNet?: GridRow[]; T0Net?: number }): string {
  const L: string[] = [];
  L.push(`### λ/μ 网格(train,T₀ = gen-0 = ${M(a.T0)},噪声带 best = ${a.noiseBest})`);
  L.push('| λ | μ | 选中 | score | 与噪声带 best 相同 |');
  L.push('|---|---|---|---|---|');
  for (const r of a.grid) L.push(`| ${r.lambda} | ${r.mu} | ${r.best} | ${r.score.toFixed(2)} | ${r.sameAsNoiseBest ? '是' : '否'} |`);
  const same = a.grid.filter((r) => r.sameAsNoiseBest).length;
  const others = [...new Set(a.grid.filter((r) => !r.sameAsNoiseBest).map((r) => r.best))];
  L.push('', `- 与噪声带 best 相同的组合:${same}/${a.grid.length};选出别的代的:${others.length ? others.join('、') : '无'}`, '');
  L.push('### 各代(train,按题期望值;token 已剔除 partial 观测)');
  L.push('| 代 | 亲代 | E[交付] | E[误放] | T(每题 token) | T/T₀ |');
  L.push('|---|---|---|---|---|---|');
  for (const s of a.stats) L.push(`| ${s.gen} | ${s.parent ?? '—'} | ${s.eD.toFixed(2)} | ${s.eM.toFixed(2)} | ${s.T === null ? '—' : M(s.T)} | ${s.T === null || !a.T0 ? '—' : (s.T / a.T0).toFixed(2)} |`);
  L.push('', '### 效率 / 效果轨迹(相对亲代)');
  L.push('| 代 | 亲代 | 配对 fit 差 | 误放差 | token 变化 | 噪声带内 | 效果平局但 token 涨≥50% | 误放降但 token 涨 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const r of a.traj) L.push(`| ${r.gen} | ${r.parent ?? '—'} | ${r.fitDiff === undefined ? '—' : r.fitDiff.toFixed(2)} | ${r.misDiff === undefined ? '—' : r.misDiff.toFixed(2)} | ${pct(r.tokenPct)} | ${r.withinNoise === undefined ? '—' : r.withinNoise ? '是' : '否'} | ${r.effectTieTokenUp50 ? '⚠ 是' : ''} | ${r.misDownTokenUp ? '⚠ 是' : ''} |`);
  if (a.statsNet && (a.statsNet.some((s, i) => s.T !== a.stats[i]?.T) || a.gridNet?.some((r, i) => r.best !== a.grid[i]?.best))) {
    L.push('', `### 扣掉环境摩擦后(net:token 减去被拒调用的 token;T₀ = ${M(a.T0Net ?? 0)};选择默认用这一套)`);
    L.push('| 代 | T(net) | T/T₀ |'); L.push('|---|---|---|');
    for (const s of a.statsNet) L.push(`| ${s.gen} | ${s.T === null ? '—' : M(s.T)} | ${s.T === null || !a.T0Net ? '—' : (s.T / a.T0Net).toFixed(2)} |`);
    L.push('', `网格(net)与噪声带 best 相同的组合:${a.gridNet!.filter((r) => r.sameAsNoiseBest).length}/${a.gridNet!.length};选出别的代的:${[...new Set(a.gridNet!.filter((r) => !r.sameAsNoiseBest).map((r) => r.best))].join('、') || '无'}`);
  } else if (a.statsNet) L.push('', '(没有环境摩擦记录,net 与 raw 相同)');
  return L.join('\n');
}

/** 从进化器状态目录读档案并分析。 */
/** 从进化器状态目录读档案并分析。stats / grid = raw token;statsNet / gridNet = 扣掉环境摩擦后的 token(选择默认用它);老产物没有 friction 字段时两者相同。 */
export function analyze(root: string): { stats: GenStat[]; grid: GridRow[]; traj: TrajRow[]; noiseBest: string; T0: number; statsNet: GenStat[]; gridNet: GridRow[]; T0Net: number } {
  const gensDir = join(root, 'gens');
  const gens = readdirSync(gensDir).filter((x) => /^gen-\d+$/.test(x)).sort((x, y) => Number(x.slice(4)) - Number(y.slice(4)));
  const evals = gens.map((g) => JSON.parse(readFileSync(join(gensDir, g, 'eval.json'), 'utf8')) as GenEval).filter((e) => e.runs.length > 0);
  const ids = [...new Set(evals.flatMap((e) => e.runs.flatMap((r) => Object.keys(r))))].sort();
  const stats = evals.map((e) => genStats(e, ids));
  const final = JSON.parse(readFileSync(join(root, 'final.json'), 'utf8')) as { final: string };
  const noiseBest = final.final;
  const grid = gridSelect(stats, GRID, noiseBest);
  const traj = trajectory(stats, evals, ids);
  const T0 = stats.find((s) => s.gen === 'gen-0')?.T ?? 0;
  const statsNet = evals.map((e) => genStats(e, ids, true));
  const T0Net = statsNet.find((s) => s.gen === 'gen-0')?.T ?? 0;
  return { stats, grid, traj, noiseBest, T0, statsNet, gridNet: gridSelect(statsNet, GRID, noiseBest), T0Net };
}

const isMain = process.argv[1] && /lambdaAnalysis\.(ts|js)$/.test(process.argv[1]);
if (isMain) {
  const root = process.argv[2];
  if (!root) { console.error('用法:tsx lambdaAnalysis.ts <evolver 状态目录>'); process.exit(1); }
  console.log(renderMarkdown(analyze(root)));
}
