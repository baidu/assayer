import { describe, it, expect, beforeAll } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadIterFile, toGraphView, __clearIterStrategies, type Iter, type Spawner } from '@assayer/shared';
import { buildGepaJob } from './strategies/gepa.js';
import { buildDgmArgs } from './strategies/dgm.js';
import { registerBuiltinStrategies } from './strategies/index.js';
import { runIter } from './runIter.js';
import { suggestIters, listIters } from './select.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const load = (id: string): Iter => { const v = loadIterFile(`${REPO}/iters/${id}.iter.json`); if (!v.iter) throw new Error(JSON.stringify(v.errors)); return v.iter; };

beforeAll(() => { __clearIterStrategies(); registerBuiltinStrategies(); });


describe('GEPA job 映射(对齐 api.py)', () => {
  it('默认 gepa.iter → pareto/instance/minibatch=3/round_robin/strict + budget', () => {
    const j = buildGepaJob(load('gepa'), ['--trainset', '/t.jsonl', '--max-metric-calls', '8']);
    expect(j).toMatchObject({ candidate_selection_strategy: 'pareto', frontier_type: 'instance', reflection_minibatch_size: 3, module_selector: 'round_robin', acceptance_criterion: 'strict_improvement', use_merge: false, max_metric_calls: 8, trainset: '/t.jsonl' });
  });
  it('加 merge / greedy-rank / acceptEqual / 改 minibatch 都如实映射', () => {
    const g = load('gepa') as unknown as { optimizer: Record<string, unknown>; };
    (g.optimizer as { merge?: unknown }).merge = { impl: 'registry://merge/system-aware', maxTimes: 5 };
    (g.optimizer as { selectParent: string }).selectParent = 'greedy-rank';
    (g.optimizer as { params?: unknown }).params = { acceptEqual: true };
    (g.optimizer as { evalStages: { tasks: string; size?: number }[] }).evalStages[0]!.size = 5;
    const j = buildGepaJob(g as unknown as Iter, ['--trainset', '/t.jsonl']);
    expect(j).toMatchObject({ use_merge: true, max_merge_invocations: 5, candidate_selection_strategy: 'current_best', acceptance_criterion: 'improvement_or_equal', reflection_minibatch_size: 5 });
  });
});

describe('DGM argv 映射(含 choices 缺逗号坑)', () => {
  it('默认 dgm.iter → max_generation/selfimprove/keep_all,score-child-prop 不传 choose 参数', () => {
    const a = buildDgmArgs(load('dgm'), []);
    expect(a).toContain('--max_generation'); expect(a).toContain('--update_archive'); expect(a[a.indexOf('--update_archive') + 1]).toBe('keep_all');
    expect(a).toContain('--selfimprove_size'); expect(a).toContain('--eval_noise');
    expect(a).not.toContain('--choose_selfimproves_method');  // score-child-prop 走默认,躲坑
  });
  it('greedy-rank→score_prop;single-line→run_baseline no_darwin;keepRefuted=false→keep_better', () => {
    const g = load('dgm') as unknown as { optimizer: { selectParent: string; archive: { keepRefuted: boolean } } };
    g.optimizer.selectParent = 'greedy-rank';
    expect(buildDgmArgs(g as unknown as Iter, [])).toEqual(expect.arrayContaining(['--choose_selfimproves_method', 'score_prop']));
    g.optimizer.selectParent = 'single-line';
    expect(buildDgmArgs(g as unknown as Iter, [])).toEqual(expect.arrayContaining(['--run_baseline', 'no_darwin']));
    g.optimizer.archive.keepRefuted = false;
    const a = buildDgmArgs(g as unknown as Iter, []);
    expect(a[a.indexOf('--update_archive') + 1]).toBe('keep_better');
  });
});

describe('runIter', () => {
  const noSpawn: Spawner = async () => { throw new Error('不应被调用'); };

  it('找不到 iter / 策略未注册 → blocked', async () => {
    expect((await runIter({ iterRef: 'nope', taskArgv: [], repoRoot: REPO, spawn: noSpawn })).status).toBe('blocked');
  });
  it('策略未注册 → blocked(内联临时 iter)', async () => {
    const r = await runIter({ iterRef: `${REPO}/iters/seed-min.iter.json`, taskArgv: [], repoRoot: REPO, spawn: noSpawn });
    expect(r.status).toBe('blocked');  // seed-min 的 strategy(graph-interp)未注册
  });
  it('ungoverned 的 gepa --live 缺 --allow-ungoverned → blocked 且不 spawn', async () => {
    const r = await runIter({ iterRef: 'gepa', taskArgv: ['--trainset', '/t.jsonl'], live: true, repoRoot: REPO, spawn: noSpawn });
    expect(r.status).toBe('blocked');
    expect(r.ungoverned).toBe(true);
  });
  it('gepa dry-run 给出 bridge plan(ungoverned)', async () => {
    const r = await runIter({ iterRef: 'gepa', taskArgv: ['--trainset', '/t.jsonl'], repoRoot: REPO, spawn: noSpawn });
    expect(r.status).toBe('planned');
    expect(r.plan?.args.some((a) => a.includes('gepa_bridge.py'))).toBe(true);
  });
  it('dgm --instance dry-run → 单题闭环 plan(bash dgm_solve_one.sh)', async () => {
    const r = await runIter({ iterRef: 'dgm', taskArgv: ['--instance', 'astropy__astropy-12907'], repoRoot: REPO, spawn: noSpawn });
    expect(r.status).toBe('planned');
    expect(r.plan?.cmd).toBe('bash');
    expect(r.plan?.args.some((a) => a.includes('dgm_solve_one.sh'))).toBe(true);
    expect(r.plan?.args).toContain('astropy__astropy-12907');
  });
  it('dgm 无 --instance → 给 DGM_outer 多代计划', async () => {
    const r = await runIter({ iterRef: 'dgm', taskArgv: [], repoRoot: REPO, spawn: noSpawn });
    expect(r.status).toBe('planned');
    expect(r.plan?.args.some((a) => a.includes('DGM_outer.py'))).toBe(true);
  });

  it('gepa --live --dir:结果回写目录 gepa/ 且完整日志落盘;无 --dir 不回写', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'gepa-live-'));
    const RESULT = { best_candidate: { system_prompt: 'best' }, best_score: 1, num_candidates: 2 };
    // 假 bridge:把结果写到 --out 指向的 resultFile,再返回带尾巴的 stdout/stderr
    const fakeBridge: Spawner = async (inv) => {
      const out = inv.args[inv.args.indexOf('--out') + 1]!;
      await writeFile(out, JSON.stringify(RESULT));
      return { code: 0, stdout: 'line1\nbest_score=1.0\n', stderr: 'litellm warn\nProvider List\n' };
    };
    const abs = `${REPO}/iters/gepa.iter.json`;
    // 带 --dir:回写 <dir>/gepa/
    const withDir = await runIter({ iterRef: abs, dir: 'proj', taskArgv: ['--trainset', '/t.jsonl'], live: true, allowUngoverned: true, repoRoot: tmp, spawn: fakeBridge });
    expect(withDir.status).toBe('done');
    const gepaDir = join(tmp, 'proj', 'gepa');
    expect(JSON.parse(await readFile(join(gepaDir, 'best-candidate.json'), 'utf8'))).toEqual(RESULT.best_candidate);
    expect(JSON.parse(await readFile(join(gepaDir, 'gepa-result.json'), 'utf8'))).toEqual(RESULT);
    const outDir = withDir.outDir!;
    expect(await readFile(join(outDir, 'gepa-stdout.log'), 'utf8')).toContain('line1');
    expect(await readFile(join(outDir, 'gepa-stderr.log'), 'utf8')).toContain('Provider List');
    // 无 --dir(workdir=repoRoot):不回写
    const noDir = await runIter({ iterRef: abs, taskArgv: ['--trainset', '/t.jsonl'], live: true, allowUngoverned: true, repoRoot: tmp, spawn: fakeBridge });
    expect(noDir.status).toBe('done');
    expect(existsSync(join(tmp, 'gepa', 'best-candidate.json'))).toBe(false);
  });
});

describe('select / view', () => {
  it('suggest 对"优化 prompt"把 gepa 排第一', () => {
    const s = suggestIters('优化这个 skill 的 prompt 指令遵循', undefined, REPO);
    expect(s[0]!.id).toBe('gepa');
  });
  it('明确说"进化"时只推进化器,不混入普通 iter 让人挑', () => {
    const s = suggestIters('我要跑进化实验,把 ppt 的评测改一下', undefined, REPO);
    expect(s.length).toBeGreaterThan(0);
    expect(s.every((x) => x.role === 'evolve')).toBe(true);
    expect(s[0]!.id).toBe('touchstone');
  });
  it('策略未实现的 iter 不可载入、也不进推荐', () => {
    const byId = new Map(listIters(undefined, REPO).map((e) => [e.id, e] as const));
    // 已注册策略 → 可载入
    expect(byId.get('gepa')?.loadable).toBe(true);
    expect(byId.get('dgm')?.loadable).toBe(true);
    expect(byId.get('touchstone')?.loadable).toBe(true);
    // 未注册策略(seed-min 的 graph-interp)→ 不可载入
    expect(byId.get('seed-min')?.loadable).toBe(false);
  });
  it('toGraphView 把 scheduler.loops 声明的回边标成 loop(seed-min:gate → modify 为 redo)', () => {
    const edges = toGraphView(load('seed-min')).edges;
    const looped = edges.filter((e) => e.loop);
    expect(looped).toEqual([expect.objectContaining({ from: 'gate', to: 'modify', kind: 'retry', loop: 'redo' })]);   // modify → gate、gate → done 不是回流
  });
});

describe('inputs(0.2.0)', () => {
  it('4 个参考 iter 都是 0.2.0 且声明了 inputs;非代码 iter 的字段都带 flag', () => {
    for (const id of ['seed-min', 'gepa', 'dgm', 'touchstone']) {
      const it0 = load(id);
      expect(it0.formatVersion).toBe('0.2.0');
      expect(it0.inputs?.length).toBeGreaterThan(0);
      if (id !== 'seed-min') for (const x of it0.inputs!) expect(x.flag).toMatch(/^--/);
    }
    expect(load('seed-min').inputs!.find((x) => x.id === 'issue')?.required).toBe(true);
  });
});
