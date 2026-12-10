// /终选( → 噪声带口径)
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3 } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator, type Outcome } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { TouchstoneState, type Evaluate } from './state.js';
import { changeSize, strata, renderCensus, census, type GenEval } from './census.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 8 }, (_, i) => `repo__repo-${1000 + i}`);
const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); iterV3.registerExecTier('shell', { bash: 'all' }); });

/** 假评测:按 (代, 题, 第几次观测) 查表;tokens 给了就带每题效率(该代每题固定 token 数) */
function scripted(table: Record<string, (id: number, nth: number) => Outcome>, tokens?: Record<string, number>): { ev: Evaluate; calls: string[] } {
  const seen: Record<string, number> = {}; const calls: string[] = [];
  const ev: Evaluate = async (iterPath, ids, tag) => {
    const gen = iterPath.match(/gens\/(gen-\d+)\//)![1]!;
    calls.push(`${tag}:${ids.length}`);
    return Object.fromEntries(ids.map((id) => {
      const k = `${gen}|${id}`; const nth = seen[k] = (seen[k] ?? 0) + 1;
      const t = tokens?.[gen];
      return [id, { outcome: table[gen]!(IDS.indexOf(id), nth), ...(t !== undefined ? { efficiency: { wallSec: 60, tokens: { input: t, cacheRead: 0, output: 0, total: t }, byNode: null } } : {}) }];
    }));
  };
  return { ev, calls };
}

/** gen-0(种子)+ gen-1(亲代 gen-0,prompt 多一行);gen-0 在题 3、gen-1 在题 6 上各补到 3 次 */
async function setup(root: string, table: Record<string, (id: number, nth: number) => Outcome>, tokens?: Record<string, number>) {
  const { ev, calls } = scripted(table, tokens);
  const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'train', ids: IDS }, evaluate: ev, lintWords: [], validate });
  st.init(); await st.evaluate('gen-0', { suite: 'train' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
  await st.evaluate('gen-0', { ids: [IDS[3]!], k: 2 });
  const ws = st.workspace();
  appendFileSync(join(ws.dir, 'candidate/prompts/gen0-modify.md'), '\n改完先自检');
  expect(st.materialize('gen-1', 'gen-0').ok).toBe(true);
  await st.evaluate('gen-1', { parent: 'gen-0' }); st.admit({ gen: 'gen-1', parent: 'gen-0', status: 'evaluated' });
  await st.evaluate('gen-1', { ids: [IDS[6]!], k: 2 });
  return { st, calls };
}
// 第 1 次:gen-0 D 于 0..3;gen-1 D 于 0,1,2,4(两代 D4 M4 打平,结局不同的题是 3 和 4)
const g0 = (id: number): Outcome => (id <= 3 ? 'D' : 'M');
const g1first = (id: number): Outcome => (id <= 2 || id === 4 ? 'D' : 'M');

describe('终选(噪声带口径)', () => {
  const run = async (table: Record<string, (id: number, nth: number) => Outcome>, tokens?: Record<string, number>) => {
    const root = mkdtempSync(join(tmpdir(), 'evo-final-'));
    try {
      const { st, calls } = await setup(root, table, tokens);
      const r = await st.final(3);
      return { r, calls, file: JSON.parse(readFileSync(join(root, 'final.json'), 'utf8')) };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };

  it('① 并集补跑(已有次数不重跑)→ ② 配对 fit 差 ≥ 1 题选 fit 高的', async () => {
    const { r, calls, file } = await run({ 'gen-0': g0, 'gen-1': (id, nth) => (id === 3 && nth > 1 ? 'D' : g1first(id)) });
    expect([...(r.union as string[])].sort()).toEqual([IDS[3], IDS[4]]);
    // gen-0 的题 3 已有 3 次,只补题 4;gen-1 题 3、4 各补 2 次
    expect(calls.filter((c) => c.startsWith('gen-0_')).slice(-2)).toEqual(['gen-0_r4:1', 'gen-0_r5:1']);
    expect(calls.filter((c) => c.startsWith('gen-1_')).slice(-2)).toEqual(['gen-1_r4:2', 'gen-1_r5:2']);
    expect([r.step, r.decidedBy, r.final]).toEqual([2, 'fit', 'gen-1']);
    expect(r.fitDiff as number).toBeCloseTo(-2);   // gen-0 − gen-1(gen-0 排第一)
    expect(file.step).toBe(2);
  });

  it('③ fit 差 < 1 题但误放期望差 ≥ 1 题 → 误放低的(不看 token)', async () => {
    // gen-1:题 3 B/D/D(交付 −1/3)、题 4 恒 B(误放 −1)、题 6 M/B/M(误放 −1/3)→ fit 差 +2/3、误放差 −4/3;gen-1 token 更多
    const t = (id: number, nth: number): Outcome => (id === 3 ? (nth === 1 ? 'B' : 'D') : id === 4 ? 'B' : id === 6 ? (nth === 2 ? 'B' : 'M') : g0(id));
    const { r } = await run({ 'gen-0': g0, 'gen-1': t }, { 'gen-0': 1e6, 'gen-1': 9e6 });
    expect([r.step, r.decidedBy, r.final]).toEqual([3, 'misrelease', 'gen-1']);
    expect(Math.abs(r.fitDiff as number)).toBeLessThan(1);
  });

  it('③ 效果一样(fit 差、误放差都 < 1 题)→ token 均值低的;final.json 记 token 与墙钟', async () => {
    const { r, file } = await run({ 'gen-0': g0, 'gen-1': g1first }, { 'gen-0': 10e6, 'gen-1': 4e6 });
    expect([r.step, r.decidedBy, r.final]).toEqual([3, 'tokens', 'gen-1']);
    expect(file.tokens).toMatchObject({ 'gen-0': 10e6, 'gen-1': 4e6, diff: 6e6, cases: 8 });
    expect(file.wallSec).toMatchObject({ 'gen-0': 60, 'gen-1': 60 });
  });

  it('④ token 相同或缺失 → 改动轻的(祖先优先)', async () => {
    const same = await run({ 'gen-0': g0, 'gen-1': g1first }, { 'gen-0': 5e6, 'gen-1': 5e6 });
    expect([same.r.step, same.r.ancestor, same.r.final]).toEqual([4, 'gen-0', 'gen-0']);
    const none = await run({ 'gen-0': g0, 'gen-1': g1first });
    expect([none.r.step, none.r.final, (none.r.tokens as { diff: unknown }).diff]).toEqual([4, 'gen-0', null]);
    expect((none.r.changeSize as Record<string, number>)['gen-1']).toBeGreaterThan(0);
  });

  it('单跑 fit 差不再直接定胜负:单跑领先 1 题,补跑后差 < 1 题 → 按 token 选', async () => {
    // gen-1 题 4 第 1 次拦下、之后两次误放(B/M/M):单跑 fit 高 1,期望值只高 1/3
    const t = (id: number, nth: number): Outcome => (id === 4 ? (nth === 1 ? 'B' : 'M') : g0(id));
    const { r } = await run({ 'gen-0': g0, 'gen-1': t }, { 'gen-0': 2e6, 'gen-1': 3e6 });
    expect((r.table as Array<{ gen: string }>)[0]!.gen).toBe('gen-1');
    expect(r.fitDiff as number).toBeCloseTo(1 / 3);
    expect([r.step, r.decidedBy, r.final]).toEqual([3, 'tokens', 'gen-0']);
  });
});

describe('改动量与分层', () => {
  it('改动量按节点归并 JSON 路径,再加改到的文件数', () => {
    expect(changeSize(['/iterator/graph/nodes/3/prompt', '/iterator/graph/nodes/3/policy/x', '/iterator/templates/solve/nodes/2/a'], ['file:p.md'])).toBe(3);
    expect(changeSize([], [])).toBe(0);
  });
  it('只观测过 1 次的题标 unknown,普查文本写"未知(单跑)"并提示 precheck', () => {
    const gens: GenEval[] = [{ gen: 'gen-0', runs: [{ a: 'D', b: 'M' }, { a: 'D' }] }];
    const s = strata(gens, ['a', 'b']);
    expect(s).toEqual({ a: 'stable-delivered', b: 'unknown' });
    const t = renderCensus(census(gens, ['a', 'b']));
    expect(t).toContain('未知(单跑)');
    expect(t).toContain('precheck');
  });
});
