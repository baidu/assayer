//:graph-interp strategy —— argument parsing (inputs → --flag / --case file), dry-run plan, fake session runs one case and writes files, blocked → failed.
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { iterV3, loadIterFile, strategyResolver, type Iter, type IterRunContext } from '@assayer/shared';
import { seedInit } from '../seedInit.js';
import { graphInterpStrategy, parseCaseArgs, runGraphInterp } from './graphInterp.js';
import { registerBuiltinStrategies } from './index.js';
import { loadTopic } from '../v3/topics/index.js';

const REPO = join(import.meta.dirname, '../../../../..');
const tmps: string[] = [];
process.on('exit', () => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
beforeAll(registerBuiltinStrategies);

/** Temp repo: wrapper template + the ppt-seed produced by seed init; returns the 0.2 wrapper (used as ctx.iter). */
const setup = (): { repo: string; iter: Iter; v3File: string } => {
  const repo = mkdtempSync(join(tmpdir(), 'graphinterp-')); tmps.push(repo);
  mkdirSync(join(repo, 'iters')); writeFileSync(join(repo, 'iters', 'seed-min.iter.json'), readFileSync(join(REPO, 'iters', 'seed-min.iter.json')));
  const r = seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'make a 10-slide tech-talk deck', name: 'ppt-seed', repoRoot: repo });
  if (!r.ok) throw new Error(r.error);
  const iter = loadIterFile(r.wrapperFile, { resolver: (ref) => ref === 'registry://optimizer/graph-interp' || strategyResolver(ref) }).iter!;
  return { repo, iter, v3File: r.graphFile };
};
const ctxOf = (repo: string, iter: Iter, argv: string[], live: boolean): IterRunContext => ({ iter, live, repoRoot: repo, outDir: join(repo, 'archive', 'iter-runs', 'r1'), task: { kind: 'issue', argv, workdir: repo },
  spawn: async () => { throw new Error('should not spawn'); } });

// Fake session: the producer writes a deck.md from the goal in the prompt; the judge gives 0.8 whenever a deck exists
const usage = { input: 10, cacheRead: 0, output: 2 };
const fakeSessions = (log: string[]) => (workDir: string): { session: iterV3.RawSession; judge: (req: Record<string, unknown>) => Promise<unknown> } => ({
  session: async (req) => {
    const p = String(req.prompt); log.push(p);
    if (p.includes('[LAZY]')) return { body: 'I do not feel like it', usage };
    mkdirSync(join(workDir, 'artifact'), { recursive: true });
    writeFileSync(join(workDir, 'artifact', 'deck.md'), `# Tech talk\n\n${p.includes('make a 10-slide tech-talk deck') ? 'goal read' : 'goal missing'}`);
    return { body: 'done', usage };
  },
  judge: async (req) => { log.push(`judge:${String(req.prompt).slice(0, 40)}`); return { body: '{"pass": true, "score": 0.8, "reasons": ["ok"]}' }; },
});

describe('parseCaseArgs', () => {
  const { iter } = setup();
  it('reads values by the flags in the inputs section; optional fields may be missing; missing required / unknown flag / missing value all report', () => {
    expect(parseCaseArgs(iter, ['--brief', 'make a deck', '--material', '/data/refs'], '/r')).toEqual({ input: { brief: 'make a deck', material: '/data/refs' }, judge: {}, errors: [] });
    expect(parseCaseArgs(iter, ['--brief', 'b'], '/r').errors).toEqual([]);
    // Generic model args: --model overrides the producer, --judge-model picks the judge; accepted even if the iter does not declare them
    expect(parseCaseArgs(iter, ['--brief', 'b', '--model', 'Grok-4.7', '--judge-model', 'GLM-5.4'], '/r')).toMatchObject({ model: 'Grok-4.7', judgeModel: 'GLM-5.4', errors: [] });
    expect(parseCaseArgs(iter, ['--brief', 'b', '--model'], '/r').errors[0]).toMatch(/--model is missing a value/);
    expect(parseCaseArgs(iter, ['--material', '/x'], '/r').errors[0]).toMatch(/Missing required fields --brief/);
    expect(parseCaseArgs(iter, ['--brief', 'b', '--nope', '1'], '/r').errors[0]).toMatch(/Unknown argument --nope/);
    expect(parseCaseArgs(iter, ['--brief'], '/r').errors[0]).toMatch(/--brief is missing a value/);
  });
  it('--case file: input section is the input, judge section is carried along; a row without an input section is the input itself; missing file / bad JSON report', () => {
    const d = mkdtempSync(join(tmpdir(), 'case-')); tmps.push(d);
    writeFileSync(join(d, 'a.json'), JSON.stringify({ id: 'a', input: { brief: 'A' }, judge: { rubric: 'strict' } }));
    writeFileSync(join(d, 'b.json'), JSON.stringify({ brief: 'B', material: '/m' }));
    expect(parseCaseArgs(iter, ['--case', join(d, 'a.json')], '/r')).toEqual({ input: { brief: 'A' }, judge: { rubric: 'strict' }, errors: [] });
    expect(parseCaseArgs(iter, ['--case', join(d, 'b.json')], '/r').input).toEqual({ brief: 'B', material: '/m' });
    expect(parseCaseArgs(iter, ['--case', 'nope.json'], d).errors[0]).toMatch(/--case file not found/);
    writeFileSync(join(d, 'bad.json'), '{x');
    expect(parseCaseArgs(iter, ['--case', join(d, 'bad.json')], d).errors[0]).toMatch(/--case is not valid JSON/);
  });
});

describe('graph-interp runs one case', () => {
  it('dry-run: planned, plan points at the 0.3 graph and the inputs; incomplete args → blocked; no spawn', async () => {
    const { repo, iter } = setup();
    const r = await runGraphInterp(ctxOf(repo, iter, ['--brief', 'make a deck'], false));
    expect(r.status).toBe('planned');
    expect(r.plan).toMatchObject({ cmd: 'graph-interp', cwd: join(repo, 'archive', 'iter-runs', 'r1'), job: { goal: 'make a 10-slide tech-talk deck', input: { brief: 'make a deck' } } });
    expect(r.plan!.jobFile).toBe(join(repo, 'iters', 'v3', 'ppt-seed', 'ppt-seed.iter.json'));
    expect((await runGraphInterp(ctxOf(repo, iter, [], false))).status).toBe('blocked');
    expect(existsSync(join(repo, 'archive'))).toBe(false);
  });
  it('live: runs the single-agent seed graph (produce → done, no self-check and no in-graph judge), artifacts land in outDir/artifact/, result.json / trace.json are written; the prompt renders goal and case', async () => {
    const { repo, iter, v3File } = setup();
    const log: string[] = [];
    const r = await runGraphInterp(ctxOf(repo, iter, ['--brief', 'make a deck about iter', '--material', '/data/refs'], true), { v3File, makeSessions: fakeSessions(log) });
    expect(r.status).toBe('done');
    const outDir = join(repo, 'archive', 'iter-runs', 'r1');
    expect(existsSync(join(outDir, 'artifact', 'deck.md'))).toBe(true);
    expect(readFileSync(join(outDir, 'artifact', 'deck.md'), 'utf8')).toContain('goal read');
    const res = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
    expect(res).toMatchObject({ released: true, selfScore: null, blockedReason: null, error: null });
    expect(res.trace.map((t: { node: string }) => t.node)).toEqual(['produce']);
    expect(existsSync(join(outDir, 'trace.json'))).toBe(true);
    // 逐节点进度:首行 graph(顶层节点),中间 enter/exit 成对,末行 end
    const steps = readFileSync(join(outDir, 'steps.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { t: string; node?: string; nodes?: Array<{ id: string }>; released?: boolean });
    expect(steps[0]!.t).toBe('graph');
    expect(steps[0]!.nodes!.map((n) => n.id)).toEqual(['produce']);   // 全部顶层节点(store 除外),含没走到的
    expect(steps.filter((s) => s.t === 'enter').map((s) => s.node)).toEqual(['produce']);
    expect(steps.filter((s) => s.t === 'exit').length).toBe(1);
    expect(steps.at(-1)).toMatchObject({ t: 'end', released: true });
    expect(log[0]).toContain('进化目标');
    expect(log[0]).toContain('make a deck about iter');
    expect(log[0]).toContain('/data/refs');
    expect(log.some((l) => l.startsWith('judge:'))).toBe(false);   // 种子里没有判官节点,图内不判分
    expect(r.detail).toContain('Artifacts:');
  });
  it('live: the single-agent seed has no gate: a producer that hands over no artifact is still released (artifact quality is judged by the host evaluation); graph file missing → blocked', async () => {
    const { repo, iter } = setup();
    const outDir = join(repo, 'archive', 'iter-runs', 'r1');
    const r = await runGraphInterp(ctxOf(repo, iter, ['--brief', 'make a deck [LAZY]'], true), { v3File: join(repo, 'iters', 'v3', 'ppt-seed', 'ppt-seed.iter.json'), makeSessions: fakeSessions([]) });
    expect(r.status).toBe('done');
    expect(JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'))).toMatchObject({ released: true, blockedReason: null });
    expect(existsSync(join(outDir, 'artifact'))).toBe(false);
    const missing = await runGraphInterp({ ...ctxOf(repo, { ...iter, meta: { ...iter.meta, id: 'ghost' } }, ['--brief', 'b'], true), outDir: join(repo, 'archive', 'iter-runs', 'r2') }, { makeSessions: fakeSessions([]) });
    expect(missing.status).toBe('blocked');
    expect(missing.detail).toMatch(/has no 0\.3 graph file/);
  });
  it('--model override: the temp graph (_iter/) gets iterator.config.model replaced, the original file is untouched; topic is picked from iterator.config.topic (default artifact)', async () => {
    const { repo, iter, v3File } = setup();
    const log: string[] = [];
    const r = await runGraphInterp(ctxOf(repo, iter, ['--brief', 'b', '--model', 'Grok-4.7'], true), { v3File, makeSessions: fakeSessions(log) });
    expect(r.status).toBe('done');
    const outDir = join(repo, 'archive', 'iter-runs', 'r1');
    const tmpGraph = JSON.parse(readFileSync(join(outDir, '_iter', 'ppt-seed.iter.json'), 'utf8')) as { iterator: { config: Record<string, unknown> } };
    expect(tmpGraph.iterator.config.model).toBe('Grok-4.7');
    expect(tmpGraph.iterator.config.goal).toBe('make a 10-slide tech-talk deck');                     // 其它配置原样
    expect(existsSync(join(outDir, '_iter', 'prompts', 'produce.md'))).toBe(true);             // 引用文件一起拷
    expect((JSON.parse(readFileSync(v3File, 'utf8')) as { iterator: { config: { model: string } } }).iterator.config.model).toBe('GLM-5.2');
    // 图配置写 topic: image → 用 image topic(不存在则 blocked 并说明)
    const img = join(repo, 'iters', 'v3', 'ppt-seed', 'img.iter.json');
    const raw0 = JSON.parse(readFileSync(v3File, 'utf8')) as { iterator: { config: Record<string, unknown> } };
    writeFileSync(img, JSON.stringify({ ...raw0, iterator: { ...raw0.iterator, config: { ...raw0.iterator.config, goal: 'g', topic: 'image' } } }));
    const r2 = await runGraphInterp({ ...ctxOf(repo, { ...iter, meta: { ...iter.meta, id: 'ghost' } }, ['--brief', 'b'], true), outDir: join(repo, 'archive', 'iter-runs', 'r3') }, { v3File: img, makeSessions: fakeSessions([]) });
    // image topic 已入库 → 用它的 caseSchema 跑通(种子里没有判官节点,图内不判分)
    expect(r2.status).toBe('done');
    const rs = JSON.parse(readFileSync(join(repo, 'archive', 'iter-runs', 'r3', 'result.json'), 'utf8')) as { selfScore: number | null; released: boolean };
    expect([rs.selfScore, rs.released]).toEqual([null, true]);
  });
  it('strategy entry: strategy.run(ctx) matches runGraphInterp; supports is null for artifact classes', async () => {
    const { repo, iter } = setup();
    expect(graphInterpStrategy.ref).toBe('registry://optimizer/graph-interp');
    expect(graphInterpStrategy.supports(iter)).toBeNull();
    const r = await graphInterpStrategy.run(ctxOf(repo, iter, ['--brief', 'b'], false));
    expect(r.status).toBe('planned');
    expect(loadTopic('artifact').judge!.kind).toBe('llm');
  });
});
