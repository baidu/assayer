//:进化器接线(artifact topic)—— makeArtifactEvolver 的 evaluate / lintWords / catalog / topicText / summarize,
// 以及终选后 test 跑一次(final_test.json)。用假会话(生产者按题面写产物,判官按内容给分),真种子图(seed init 出来的)。
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { iterV3, loadIterFile, strategyResolver } from '@assayer/shared';
import { seedInit } from '../../../seedInit.js';
import { sha256OfIds } from '../../seed/scheduler.js';
import { catalogOf, makeArtifactEvolver, runFinalTest, topicTextOf } from './evolver.js';
import { judgeScoresOf } from './summary.js';
import { applyModelOverride, applySeedContext } from '../../touchstone/runTouchstone.js';
import { loadTopic } from '../index.js';
import { fitnessOf, setFitness } from '../../touchstone/census.js';

const tmps: string[] = [];
afterEach(() => { setFitness(null); for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** 临时仓库 + 数据集 + 划分 + seed init → spec 片段。 */
const setup = (n = 4): { repo: string; spec: ReturnType<typeof specOf>; rows: Array<Record<string, unknown>> } => {
  const repo = mkdtempSync(join(tmpdir(), 'evo-wire-')); tmps.push(repo);
  mkdirSync(join(repo, 'iters')); writeFileSync(join(repo, 'iters', 'seed-min.iter.json'), readFileSync(join(import.meta.dirname, '../../../../../../../iters/seed-min.iter.json')));
  const rows = Array.from({ length: n }, (_, i) => ({ id: `ppt-${i + 1}`, input: { brief: i === 2 ? '做一份分享 [LOWQUALITY]' : '做一份分享' }, ...(i === 1 ? { judge: { rubric: '要 10 页' } } : {}) }));
  const ds = join(repo, 'ds.jsonl'); writeFileSync(ds, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const ids = (name: string, list: string[]): string => { const f = join(repo, name); writeFileSync(f, list.join('\n') + '\n'); return f; };
  const train = ids('train.ids', rows.slice(0, n - 1).map((r) => String(r.id))); const test = ids('test.ids', [String(rows[n - 1]!.id)]);
  const s = seedInit({ topic: 'artifact', artifact: 'ppt', goal: '做技术分享幻灯片', name: 'ppt-seed', repoRoot: repo });
  if (!s.ok) throw new Error(s.error);
  const spec = specOf(repo, ds, train, test, s.graphFile);
  return { repo, spec, rows };
};
const specOf = (repo: string, ds: string, train: string, test: string, seed: string) => ({ runId: 'evo-test', root: join(repo, 'evo'), seedIter: seed, goal: '做技术分享幻灯片', dataset: ds,
  suite: { name: 'ppt-train', idsFile: train, sha256: sha256OfIds(readFileSync(train, 'utf8')) }, test: { idsFile: test, sha256: sha256OfIds(readFileSync(test, 'utf8')) }, conc: 2, repoRoot: repo });

const usage = { input: 10, cacheRead: 0, output: 2 };
const fakeSessions = (log: string[]) => (workDir: string): { session: iterV3.RawSession; judge: (req: Record<string, unknown>) => Promise<unknown> } => ({
  session: async (req) => {
    const p = String(req.prompt); log.push(`producer:${p.slice(0, 30)}`);
    mkdirSync(join(workDir, 'artifact'), { recursive: true });
    writeFileSync(join(workDir, 'artifact', 'deck.md'), `# 分享\n质量:${p.includes('[LOWQUALITY]') ? '差' : '好'}`);
    return { body: '完成', usage };
  },
  judge: async (req) => {
    const p = String(req.prompt); log.push(`judge:${p.includes('要 10 页') ? 'rubric' : 'norubric'}`);
    let deck = ''; try { deck = readFileSync(join(workDir, 'artifact', 'deck.md'), 'utf8'); } catch { /* 没产物 */ }
    return { body: deck.includes('质量:差') ? '{"pass": false, "score": 0.3, "reasons": ["内容空洞"]}' : deck ? '{"pass": true, "score": 0.8, "reasons": ["ok"]}' : '{"pass": false, "score": 0, "reasons": ["没有产物"]}' };
  },
});

describe('makeArtifactEvolver', () => {
  it('topicText = goal + resumer-topic.md; catalog comes from the topic; fitness switched to the score formula', () => {
    const t = loadTopic('artifact');
    const text = topicTextOf(t, '做技术分享幻灯片');
    expect(text).toContain('进化目标');
    expect(text).toContain('做技术分享幻灯片');
    expect(text).toContain('常见失败模式');
    expect(catalogOf(t, '/fallback/CATALOG.md')).toBe(join(import.meta.dirname, '../../../../../../../iters/v3/topics/artifact/CATALOG.md'));
    expect(catalogOf({ ...t, name: 'code' }, '/fallback/CATALOG.md')).toBe('/fallback/CATALOG.md');
  });
  it('cases missing from the dataset / missing goal → throws', () => {
    const { spec } = setup(3);
    expect(() => makeArtifactEvolver({ ...spec, test: { idsFile: spec.test!.idsFile, sha256: spec.test!.sha256 } }, 'artifact', {}, fakeSessions([]))).not.toThrow();
    expect(() => makeArtifactEvolver({ ...spec, goal: ' ' }, 'artifact', {}, fakeSessions([]))).toThrow(/spec.goal/);
    const bad = join(spec.root + '-x', 'test.ids'); mkdirSync(join(spec.root + '-x'), { recursive: true }); writeFileSync(bad, 'ghost\n');
    expect(() => makeArtifactEvolver({ ...spec, root: spec.root + '-x', test: { idsFile: bad, sha256: sha256OfIds('ghost\n') } }, 'artifact', {}, fakeSessions([]))).toThrow(/Cases missing from the dataset: ghost/);
  });
  it('evaluation runs the seed graph + judge: the single-agent seed does no self-check, every artifact goes to the judge and a bad one counts as misrelease; eval.json has scores, fitness = mean score − misrelease; after final selection test runs once and writes final_test.json, running again does not repeat it', async () => {
    const { spec } = setup(4);
    const log: string[] = [];
    const e = makeArtifactEvolver(spec, 'artifact', {}, fakeSessions(log));
    expect(fitnessOf().noise).toBe(0.1);
    expect(e.st.o.lintWords).toEqual(['ppt-1', 'ppt-2', 'ppt-3']);   // topic 词 ∪ 训练题 id(去实例化 lint)
    expect(e.st.o.topicText).toContain('做技术分享幻灯片');
    expect(e.st.o.catalog).toContain('topics/artifact/CATALOG.md');
    e.st.init();
    await e.st.evaluate('gen-0', {});
    const ev = e.st.evalOf('gen-0')!;
    expect(ev.runs[0]).toEqual({ 'ppt-1': 'D', 'ppt-2': 'D', 'ppt-3': 'M' });   // 种子里没有门:差的制品照样交出去,判官不过 = M(误放)
    expect(ev.scores).toEqual([{ 'ppt-1': 0.8, 'ppt-2': 0.8, 'ppt-3': 0.3 }]);
    // 种子里没有 judge 节点:带 rubric 的那题(ppt-2)只有宿主判官调一次(旧种子是图内 judge + 宿主判官共两次);逐题 rubric 传到了判官
    expect(log.filter((l) => l.startsWith('judge:rubric')).length).toBe(1);
    const { meanFit } = await import('../../touchstone/census.js');
    expect(meanFit(ev, e.ids).fitness).toBeCloseTo(0.633 - 1);   // 均分 0.633 − 1 个误放
    const work = e.st.workspace();
    const summary = readFileSync(join(work.dir, 'evidence', 'gen-0', 'SUMMARY.md'), 'utf8');
    expect(summary).toContain('| ppt-3 | M | 0.3 |');
    expect(summary).toContain('内容空洞');
    expect(existsSync(join(work.dir, 'CATALOG.md'))).toBe(true);
    expect(readFileSync(join(work.dir, 'CATALOG.md'), 'utf8')).toContain('artifact-selfcheck');
    expect(work.topicText).toContain('进化目标');
    // 终选后 test:只跑 test 题(1 题),写 final_test.json;第二次不再跑
    const before = log.length;
    const t = await runFinalTest(e, e.st.iterPath('gen-0'), 'gen-0');
    expect(t).toMatchObject({ final: 'gen-0', ids: ['ppt-4'], outcomes: { 'ppt-4': 'D' }, meanScore: 0.8, delivered: 1, misrelease: 0, fitness: 0.8 });
    expect(existsSync(join(spec.root, 'final_test.json'))).toBe(true);
    expect(await runFinalTest(e, e.st.iterPath('gen-0'), 'gen-0')).toBeNull();
    expect(log.length).toBeGreaterThan(before);
    expect(judgeScoresOf({ a: { outcomes: ['D'], dir: t!.evidence['ppt-4']! } })).toEqual({ a: 0.8 });
    expect(t!.baseline).toBeNull();   // 终选就是 gen-0:不再跑对照
  });
  it('final selection is not gen-0: the same test cases run once more on gen-0 as the baseline, written into final_test.json baseline', async () => {
    const { spec } = setup(4);
    const e = makeArtifactEvolver(spec, 'artifact', {}, fakeSessions([]));
    e.st.init();
    const t = await runFinalTest(e, e.st.iterPath('gen-0'), 'gen-1');
    expect(t?.baseline).toMatchObject({ final: 'gen-0', ids: ['ppt-4'], outcomes: { 'ppt-4': 'D' }, meanScore: 0.8 });
    expect(t?.evidence['ppt-4']).not.toBe(t?.baseline?.evidence['ppt-4']);
    expect(JSON.parse(readFileSync(join(spec.root, 'final_test.json'), 'utf8')).baseline.final).toBe('gen-0');
  });
  it('sandbox input preparation (prepareInput): path inputs are copied into workDir/input/, the task gets the copied path (the producer only sees the workspace, never the reference image in the dataset)', async () => {
    const { repo, spec, rows } = setup(3);
    const imgDir = join(repo, 'imgs'); mkdirSync(imgDir); writeFileSync(join(imgDir, 'orig.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'));
    writeFileSync(join(imgDir, 'ref.png'), 'reference');
    writeFileSync(spec.dataset, [{ ...rows[0], input: { ...(rows[0]!.input as Record<string, unknown>), image: join(imgDir, 'orig.png') }, judge: { rubric: 'r', reference: join(imgDir, 'ref.png') } }, ...rows.slice(1)].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const prompts: string[] = [];
    const e = makeArtifactEvolver({ ...spec, root: spec.root + '-pi' }, 'artifact', {}, (workDir) => ({
      session: async (req) => { prompts.push(String(req.prompt)); mkdirSync(join(workDir, 'artifact'), { recursive: true }); writeFileSync(join(workDir, 'artifact', 'a.md'), 'x'); return { body: 'ok', usage: { input: 1, cacheRead: 0, output: 1 } }; },
      judge: async () => ({ body: '{"pass": true, "score": 1}' }),
    }));
    e.st.init();
    await e.st.evaluate('gen-0', { ids: [rows[0]!.id as string], k: 1 });
    const workDir = join(spec.root + '-pi', 'eval', 'gen-0_r1', rows[0]!.id as string);
    expect(existsSync(join(workDir, 'input', 'orig.png'))).toBe(true);
    expect(existsSync(join(workDir, 'input', 'ref.png'))).toBe(false);           // 参考图只给判官,不进生产者工作区
    expect(prompts[0]).toContain(join(workDir, 'input', 'orig.png').replace('//g', '/').slice(0, 20));
    expect(prompts[0]).not.toContain(join(imgDir, 'orig.png'));
  });
  it('seedModel: applyModelOverride only changes iterator.config.model of the gen-0 iter (other config and referenced files untouched)', () => {
    const { spec } = setup(3);
    const e = makeArtifactEvolver({ ...spec, root: spec.root + '-sm', seedModel: 'Grok-4.7' }, 'artifact', {}, fakeSessions([]));
    e.st.init();
    const f = e.st.iterPath('gen-0')!;
    const before = JSON.parse(readFileSync(f, 'utf8')) as { iterator: { config: Record<string, unknown> } };
    expect(before.iterator.config.model).toBe('GLM-5.2');
    applyModelOverride(f, 'Grok-4.7');
    const after = JSON.parse(readFileSync(f, 'utf8')) as { iterator: { config: Record<string, unknown> } };
    // 共用种子里不带目标与 topic 名:由 runTouchstone 在 init 后写进 gen-0(applySeedContext),这里只验证模型覆盖
    expect([after.iterator.config.model, after.iterator.config.goal, after.iterator.config.topic]).toEqual(['Grok-4.7', '做技术分享幻灯片', 'artifact']);   // 目标来自渲染种子(seedInit)
    applySeedContext(f, { topic: 'srmetric', goal: '做超分' });
    const ctx = JSON.parse(readFileSync(f, 'utf8')) as { iterator: { config: Record<string, unknown> } };
    expect([ctx.iterator.config.model, ctx.iterator.config.goal, ctx.iterator.config.topic]).toEqual(['Grok-4.7', '做超分', 'srmetric']);
    expect(existsSync(join(f, '..', 'prompts', 'produce.md'))).toBe(true);
  });
  it('evolver graph and Resumer prompt: propose node inputs carry topic = ws.topicText, the prompt has a {{#topic}} section; the wrapper iter inputs include artifact fields', () => {
    const graph = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../../../../iters/v3/touchstone/resumer.iter.json'), 'utf8')) as { iterator: { templates: Record<string, { nodes: Array<{ id: string; inputs?: Record<string, string> }> }> } };
    const propose = graph.iterator.templates['generation']!.nodes.find((n) => n.id === 'propose')!;
    expect(propose.inputs!.topic).toBe('ws.topicText');
    const prompt = readFileSync(join(import.meta.dirname, '../../../../../../../iters/v3/touchstone/prompts/resumer.md'), 'utf8');
    expect(prompt).toContain('{{#topic}}');
    expect(prompt).toContain('{{topic}}');
    const w = loadIterFile(join(import.meta.dirname, '../../../../../../../iters/touchstone.iter.json'), { resolver: (ref) => ref === 'registry://optimizer/touchstone' || strategyResolver(ref) }).iter!;
    expect(w.inputs!.map((i) => i.id)).toEqual(expect.arrayContaining(['topic', 'artifact', 'goal', 'dataset', 'split', 'seedIter', 'testIds']));
    expect(w.inputs!.find((i) => i.id === 'topic')!.default).toBe('seed');
    expect(w.inputs!.find((i) => i.id === 'seedIter')!.required).toBeFalsy();
    expect(w.inputs!.find((i) => i.id === 'dataset')!.required).toBe(true);
  });
});
