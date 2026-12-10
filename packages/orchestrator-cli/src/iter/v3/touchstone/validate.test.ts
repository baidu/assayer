//:外部验证集(val)——每代候选 k=1 记 val.json,census/archive 展示 val fit,终选用 val 作平局判断
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3 } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { TouchstoneState, type Evaluate } from './state.js';
import type { CaseEff } from './census.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 6 }, (_, i) => `repo__repo-${1000 + i}`);
const VAL = Array.from({ length: 3 }, (_, i) => `repo__repo-${2000 + i}`);
const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); iterV3.registerExecTier('shell', { bash: 'all' }); });

const trainEv: Evaluate = async (_iterPath, ids) => Object.fromEntries(ids.map((id) => [id, { outcome: 'D' as const }]));
const valEv: Evaluate = async (_iterPath, ids) => Object.fromEntries(ids.map((id) => [id, { outcome: 'M' as const }]));

describe('外部验证集 val(Task 38.2)', () => {
  it('validate 记 val.json,census/archive 展示 val fit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-val-'));
    try {
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'train', ids: IDS }, evaluate: trainEv, lintWords: [], validate, valIds: VAL, valEvaluate: valEv });
      st.init(); await st.evaluate('gen-0', { suite: 'train' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
      const r = await st.validate('gen-0');
      expect(r.status).toBe('ok'); expect(r.runs).toBe(1);
      expect(existsSync(join(root, 'gens/gen-0/val.json'))).toBe(true);
      expect(st.valFitOf('gen-0')).toBe(-10);   // val 全 M:0 - 3 - max(0, 7-0)
      const ws = st.workspace();
      expect(ws.censusText).toContain('# val(外部验证集');
      expect(ws.censusText).toContain('val fit -10.00');
      expect(ws.archiveText).toContain('val fit -10.00');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('没有 val 配置时 validate 跳过', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-val-'));
    try {
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'train', ids: IDS }, evaluate: trainEv, lintWords: [], validate });
      st.init(); await st.evaluate('gen-0', { suite: 'train' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
      const r = await st.validate('gen-0');
      expect(r.skipped).toBe(true);
      expect(existsSync(join(root, 'gens/gen-0/val.json'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('val 停跑 / 申请重跑 / 终选补跑', () => {
  const NC: CaseEff = { wallSec: 10000, tokens: null, byNode: null, nonConverged: { calls: 2, sec: 3000, last: true } };
  /** 假 val 评测:v0 的结局由 mode 决定(nc = 超时未收敛 → B;ok = 交付),其余题固定;记下每次真跑的题 */
  function valScripted() {
    const calls: string[][] = []; let mode: 'nc' | 'ok' = 'nc';
    const ev: Evaluate = async (_iterPath, ids) => { calls.push([...ids]); return Object.fromEntries(ids.map((id) => [id, id === VAL[0]
      ? (mode === 'nc' ? { outcome: 'B' as const, efficiency: NC } : { outcome: 'D' as const }) : { outcome: 'M' as const }])); };
    return { ev, calls, set: (m: 'nc' | 'ok') => { mode = m; } };
  }
  async function nextGen(st: TouchstoneState, gen: string, parent: string): Promise<void> {
    const pf = join(st.workspace().dir, 'candidate/prompts/gen0-modify.md');   // 候选改一个 prompt 文件,才能派生成下一代;工作区的 candidate 会跨代保留,先去掉上一代的标记
    writeFileSync(pf, readFileSync(pf, 'utf8').replace(/\n<!-- gen-\d+ -->\n?/g, '') + `\n<!-- ${gen} -->\n`);
    const mt = st.materialize(gen, parent); expect(mt.ok, gen + ' ' + JSON.stringify(mt.errors)).toBe(true); await st.evaluate(gen, { parent }); st.admit({ gen, parent, status: 'evaluated' });
  }
  /** 只读汇总文本:refresh 会建下一代的工作目录,读完删掉,免得影响后面 workspace() 算出的代号 */
  const textsOf = (st: TouchstoneState, root: string) => { const n = `gen-${st.gens().length}`; const r = st.refresh(n); rmSync(join(root, 'gens', n), { recursive: true, force: true }); return r; };
  const valJson = (root: string, gen: string) => JSON.parse(readFileSync(join(root, 'gens', gen, 'val.json'), 'utf8'));

  it('连续 2 代未收敛 → 第 3 代停跑并沿用;汇总行只在有情况时追加', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-val-stop-'));
    const { ev, calls } = valScripted();
    try {
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'train', ids: IDS }, evaluate: trainEv, lintWords: [], validate, valIds: VAL, valEvaluate: ev,
        hostDefaults: { timeoutMs: 1_500_000 } });
      st.init(); await st.evaluate('gen-0', { suite: 'train' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
      await st.validate('gen-0');
      expect(calls).toEqual([[...VAL]]);
      expect(valJson(root, 'gen-0').carried).toBeUndefined();
      // gen-1 的汇总行:带未收敛段(次数 / 耗时 / 时限),还没有停跑
      await nextGen(st, 'gen-1', 'gen-0'); await st.validate('gen-1');
      const line = (g: string) => textsOf(st, root).censusText.split('\n').find((l) => l.startsWith(`- ${g}:val fit`))!;
      expect(line('gen-1')).toBe('- gen-1:val fit -9.00 / 交付 0.00 / 误放 2.00(1 跑);1 题有会话跑满 25 分钟时限仍未收敛(2 次,共 50 分钟)');
      expect(valJson(root, 'gen-1').carried).toBeUndefined();
      // gen-2:停跑,只跑其余 2 题;结局沿用 gen-1 的最后一次真跑
      await nextGen(st, 'gen-2', 'gen-1'); const r2 = await st.validate('gen-2');
      expect(calls.at(-1)).toEqual(VAL.slice(1));
      expect(r2.carried).toEqual([VAL[0]]);
      expect(valJson(root, 'gen-2').carried).toEqual({ [VAL[0]!]: { from: 'gen-1' } });
      expect(valJson(root, 'gen-2').runs[0][VAL[0]!]).toBe('B'); expect(valJson(root, 'gen-2').effs[0][VAL[0]!]).toEqual(NC);
      expect(line('gen-2')).toBe('- gen-2:val fit -9.00 / 交付 0.00 / 误放 2.00(1 跑);1 题因连续 2 代超时未收敛停跑,沿用上次结局(未交付)');
      expect(textsOf(st, root).archiveText).not.toContain('申请重跑');
      // gen-3:继续停跑,沿用来源仍是 gen-1(gen-2 那次是沿用,不算真跑)
      await nextGen(st, 'gen-3', 'gen-2'); await st.validate('gen-3');
      expect(valJson(root, 'gen-3').carried).toEqual({ [VAL[0]!]: { from: 'gen-1' } });
      // 申请重跑(有理由,未达上限):连同停跑题一起跑;仍未收敛 → 继续停跑,记进档案与累计
      const rt = await st.validate('gen-3', 1, { retest: '把改码节点时限调到 40 分钟' });
      expect(calls.at(-1)).toEqual([...VAL]);
      expect(rt.retest).toEqual({ reason: '把改码节点时限调到 40 分钟', approved: true, ids: [VAL[0]], still: [VAL[0]] });
      expect(valJson(root, 'gen-3').carried).toBeUndefined();
      expect(line('gen-3')).toBe('- gen-3:val fit -9.00 / 交付 0.00 / 误放 2.00(2 跑);1 题有会话跑满 25 分钟时限仍未收敛(2 次,共 50 分钟);按申请重跑停跑题 1 题:仍未收敛(50 分钟)');
      expect(textsOf(st, root).censusText).toContain('- 申请重跑累计:已申请 1 次 / 上限 3 次,均仍未收敛');
      expect(textsOf(st, root).archiveText).toContain('申请重跑 val:已批准,1 / 1 题仍未收敛;理由:把改码节点时限调到 40 分钟');
      // 没写理由:照常停跑
      await nextGen(st, 'gen-4', 'gen-3'); await st.validate('gen-4');
      expect(calls.at(-1)).toEqual(VAL.slice(1)); expect(valJson(root, 'gen-4').carried).toEqual({ [VAL[0]!]: { from: 'gen-3' } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('申请重跑后不再未收敛 → 解除停跑;用完上限后再申请按停跑处理', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-val-retest-'));
    const { ev, calls, set } = valScripted();
    const line = (st: TouchstoneState, g: string) => textsOf(st, root).censusText.split('\n').find((l) => l.startsWith(`- ${g}:val fit`))!;
    try {
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'train', ids: IDS }, evaluate: trainEv, lintWords: [], validate, valIds: VAL, valEvaluate: ev, valRetestMax: 1 });
      st.init(); await st.evaluate('gen-0', { suite: 'train' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
      await st.validate('gen-0'); await nextGen(st, 'gen-1', 'gen-0'); await st.validate('gen-1'); await nextGen(st, 'gen-2', 'gen-1'); await st.validate('gen-2');
      set('ok');
      const rt = await st.validate('gen-2', 1, { retest: '改成先写逐页稿再生产' });
      expect(rt.retest).toMatchObject({ approved: true, ids: [VAL[0]], still: [] });
      expect(line(st, 'gen-2')).toContain(';按申请重跑停跑题 1 题:已交付,解除停跑');
      // 之后不再停跑,照常全量跑
      await nextGen(st, 'gen-3', 'gen-2'); const r = await st.validate('gen-3');
      expect(calls.at(-1)).toEqual([...VAL]); expect(r.carried).toBeUndefined();
      expect(line(st, 'gen-3')).not.toContain('停跑');
      expect(textsOf(st, root).censusText).toContain('已申请 1 次 / 上限 1 次,1 题次已解除停跑');
      // 上限用完:即使再出现停跑题,申请也不批准
      set('nc');
      await nextGen(st, 'gen-4', 'gen-3'); await st.validate('gen-4'); await nextGen(st, 'gen-5', 'gen-4'); await st.validate('gen-5');
      expect(valJson(root, 'gen-5').carried).toBeUndefined();   // gen-3 真跑是交付,重新数:gen-4、gen-5 才连续 2 次
      await nextGen(st, 'gen-6', 'gen-5'); const r6 = await st.validate('gen-6', 1, { retest: '再试一次' });
      expect(r6.retest).toMatchObject({ approved: false, ids: [VAL[0]] });
      expect(calls.at(-1)).toEqual(VAL.slice(1)); expect(valJson(root, 'gen-6').carried).toEqual({ [VAL[0]!]: { from: 'gen-5' } });
      expect(line(st, 'gen-6')).toContain(';1 题因连续 2 代超时未收敛停跑,沿用上次结局(未交付);申请重跑停跑题但已达上限(1 / 1),按停跑处理');
      expect(st.retestCount()).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('终选:前两名各有停跑题时,比较前各补跑一次,用补跑结果替换沿用值', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-val-final-'));
    const { ev, calls, set } = valScripted();
    try {
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'train', ids: IDS }, evaluate: trainEv, lintWords: [], validate, valIds: VAL, valEvaluate: ev });
      st.init(); await st.evaluate('gen-0', { suite: 'train' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
      await st.validate('gen-0'); await nextGen(st, 'gen-1', 'gen-0'); await st.validate('gen-1'); await nextGen(st, 'gen-2', 'gen-1');
      const r2 = await st.validate('gen-2');
      expect(r2.carried).toEqual([VAL[0]]);
      set('ok'); calls.length = 0;
      const fin = await st.final(3);
      const top = (fin.table as Array<{ gen: string }>).map((x) => x.gen);
      expect(top).toHaveLength(2);
      // 只对有停跑题的那一代补跑,且只跑停跑题
      const expectGen = top.includes('gen-2') ? 'gen-2' : null;
      expect(Object.keys(fin.valRetested ?? {})).toEqual(expectGen ? [expectGen] : []);
      if (expectGen) {
        expect(calls).toEqual([[VAL[0]]]);
        expect(valJson(root, expectGen).finalRetest).toEqual([VAL[0]]);
        expect(valJson(root, expectGen).carried).toBeUndefined();
        expect(valJson(root, expectGen).runs.at(-1)).toEqual({ [VAL[0]!]: 'D', [VAL[1]!]: 'M', [VAL[2]!]: 'M' });
        expect(st.valFitOf(expectGen)).toBeGreaterThan(st.valFitOf('gen-1')!);
      }
      // 没有停跑题时 final 不碰 val
      const n = calls.length; await st.final(3); expect(calls.length).toBe(n);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
