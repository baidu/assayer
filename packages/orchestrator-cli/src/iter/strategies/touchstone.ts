import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { Iter, IterInvocation, IterStrategy, IterRunContext, IterRunResult } from '@assayer/shared';
import { v3IterPathOf } from '../select.js';
import { SEED_NAME_RE, seedInit } from '../seedInit.js';
import { parseDataset, splitDatasetFile, splitIds, validateRows } from '../dataset.js';
import { caseIdOf, listTopics, loadTopic } from '../v3/topics/index.js';

// evolver 策略:把 .iter 的 inputs 按 runTouchstone.ts 的 Spec 映射,写 spec.json 后起进化器脚本。
// 子进程 stdio 继承到本进程:进度逐行进控制台的 SSE(不走 ctx.spawn 的整体缓冲 —— 进化以小时计,过程中要能看)。
// 不走 file: runner:schema 规定 file: runner 只能是断网纯计算,进化器要起评测 worker / 容器 / LLM 网关。

const opt = (argv: string[], n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const num = (v: string | undefined): number | undefined => { const n = Number(v); return v !== undefined && Number.isFinite(n) && n > 0 ? n : undefined; };
const sha256 = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');
const countIds = (f: string): number => readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).length;

/** runTouchstone.ts 的 Spec(与进化器 runTouchstone.ts 同形;这里只负责从任务参数拼出来)。 */
export interface EvolverSpec {
  runId: string; root: string; seedIter: string; touchstoneIter: string;
  topic?: string;              // 缺省 seed(朴素种子);artifact / image 走制品分支
  /** artifact topic:制品类 / 进化目标 / 测试集(终选后跑一次写 final_test.json)/ 仓库根 */
  artifact?: string; goal?: string; test?: { idsFile: string; sha256: string }; repoRoot?: string;
  /** 模型(对话回填;都可选):评测判官(进化中冻结)、被进化 iter 的起点模型(进化中可改);resumerModel 已有 */
  judgeModel?: string; seedModel?: string;
  /** 预算估算:会话数 = 代数 × 训练题数 × 每题会话(生产 + 判官);超 threshold 启动前要 --confirm-budget */
  budget: { gens: number; train: number; sessionsPerCase: number; sessions: number; threshold: number };
  harness?: string;
  suite: { name: string; idsFile: string; sha256: string }; dataset: string;
  val?: { idsFile: string; sha256: string };
  conc: number; tail?: number; lock: string; goldDir?: string; maxGens?: number;
  env?: Record<string, string>; resumerModel?: string; mustHide?: string[];
}

export const BUDGET_THRESHOLD = 2000;
/** 不给 --max-gens 时的代数(与进化器图 genGate 的缺省一致) */
export const DEFAULT_GENS = 9;
export const budgetOfCount = (gens: number, train: number): EvolverSpec['budget'] => ({ gens, train, sessionsPerCase: 2, sessions: gens * train * 2, threshold: BUDGET_THRESHOLD });
export const budgetOf = (gens: number, idsFile: string): EvolverSpec['budget'] => budgetOfCount(gens, countIds(idsFile));

/** `--split 0.6/0.2/0.2` → 比例(归一化);不是三个 ≥ 0 的数就报错。 */
export function parseSplit(v: string, errors: string[]): { train: number; val: number; test: number; seed: number } | null {
  const parts = v.split('/').map(Number);
  if (parts.length !== 3 || parts.some((x) => !Number.isFinite(x) || x < 0)) { errors.push(`Invalid --split: expected 0.6/0.2/0.2 (got ${v})`); return null; }
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum <= 0) { errors.push(`Invalid --split: ratios must sum to > 0 (got ${v})`); return null; }
  return { train: parts[0]! / sum, val: parts[1]! / sum, test: parts[2]! / sum, seed: 0 };
}

/** seedIter:给路径就用路径;给 id(iters/ 顶层包装 iter 的 id)就找同名的 0.3 图文件(进化器校验 / 评测都要 0.3 文件,包装 iter 只是描述)。 */
const seedIterPath = (v: string, repoRoot: string, errors: string[]): string => {
  const p = v.includes('/') || v.endsWith('.json') ? resolve(repoRoot, v) : v3IterPathOf(repoRoot, v, errors);
  if (v.includes('/') && !existsSync(p)) errors.push(`seedIter not found: ${p}`);
  return p;
};

/**
 * artifact topic 的字段:--artifact / --goal / --dataset 必填;题集 = --suite-ids(现成文件,+ 可选 --val-ids / --test-ids)
 * 或 --split 0.6/0.2/0.2(自动划分到 <root>/split/);seedIter 缺 → 从通用种子 seed init(<artifact>-seed,已存在复用)。
 */
function buildArtifactSpec(argv: string[], o: { runId: string; root: string; repoRoot: string; dry?: boolean }, missing: string[], errors: string[], topicName: string): Partial<EvolverSpec> {
  const need = (flag: string, label: string): string => { const v = opt(argv, flag); if (!v) missing.push(`${flag} (${label})`); return v ?? ''; };
  const artifact = need('--artifact', 'Artifact type, e.g. ppt / image'); const goal = need('--goal', 'Evolution goal'); const dataset = need('--dataset', 'Dataset jsonl (one case per line)');
  if (missing.length) return {};
  if (!SEED_NAME_RE.test(artifact)) errors.push(`--artifact must use lowercase letters/digits/hyphens: ${artifact}`);
  const datasetFile = resolve(o.repoRoot, dataset); if (!existsSync(datasetFile)) errors.push(`dataset not found: ${datasetFile}`);
  if (errors.length) return {};
  let topic: ReturnType<typeof loadTopic>;
  try { topic = loadTopic(topicName); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); return {}; }
  let suite: EvolverSpec['suite'] | undefined; let val: EvolverSpec['val'] | undefined; let test: EvolverSpec['test'] | undefined;
  let trainCount: number | undefined;   // dry-run 不写 ids 文件,题数从划分结果直接拿
  const suiteIds = opt(argv, '--suite-ids');
  if (suiteIds) {
    const f = resolve(o.repoRoot, suiteIds); if (!existsSync(f)) { errors.push(`suiteIds not found: ${f}`); return {}; }
    suite = { name: opt(argv, '--suite-name') ?? `${artifact}-train`, idsFile: f, sha256: sha256(f) };
    for (const [flag, key] of [['--val-ids', 'val'], ['--test-ids', 'test']] as const) {
      const v = opt(argv, flag); if (!v) continue;
      const vf = resolve(o.repoRoot, v); if (!existsSync(vf)) { errors.push(`${key} ids not found: ${vf}`); continue; }
      const e = { idsFile: vf, sha256: sha256(vf) }; if (key === 'val') val = e; else test = e;
    }
  } else {
    const sv = opt(argv, '--split');
    if (!sv) { errors.push('Suite: pass --suite-ids (an existing ids file) or --split 0.6/0.2/0.2 (automatic split)'); return {}; }
    const ratios = parseSplit(sv, errors); if (!ratios) return {};
    const out = join(o.root, 'split');
    const name = opt(argv, '--suite-name') ?? `${artifact}-train`;
    if (o.dry) {
      // dry-run(控制台估算预算):只算划分比例,不写文件;ids 文件路径按真跑时的位置预报
      try {
        const rows = parseDataset(readFileSync(datasetFile, 'utf8')); validateRows(rows, topic);
        const sp = splitIds(rows.map((r) => caseIdOf(topic, r)), ratios);
        trainCount = sp.train.length;
        suite = { name, idsFile: join(out, 'train.ids'), sha256: '' };
        if (sp.val.length) val = { idsFile: join(out, 'val.ids'), sha256: '' };
        if (sp.test.length) test = { idsFile: join(out, 'test.ids'), sha256: '' };
      } catch (e) { errors.push(`Invalid dataset: ${e instanceof Error ? e.message : String(e)}`); return {}; }
    } else {
      try {
        const m = splitDatasetFile(datasetFile, topic.name, ratios, out);
        suite = { name, idsFile: join(out, 'train.ids'), sha256: sha256(join(out, 'train.ids')) };
        if (m.counts.val > 0) val = { idsFile: join(out, 'val.ids'), sha256: sha256(join(out, 'val.ids')) };
        if (m.counts.test > 0) test = { idsFile: join(out, 'test.ids'), sha256: sha256(join(out, 'test.ids')) };
      } catch (e) { errors.push(`Automatic split failed: ${e instanceof Error ? e.message : String(e)}`); return {}; }
    }
  }
  let seed = '';
  const si = opt(argv, '--seed-iter');
  if (si) seed = seedIterPath(si, o.repoRoot, errors);
  else {
    const r = seedInit({ topic: topic.name, artifact, goal, name: `${artifact}-seed`, repoRoot: o.repoRoot });
    if (!r.ok) errors.push(`seed init failed: ${r.error}`); else seed = r.graphFile;
  }
  if (errors.length) return {};
  const maxGens = num(opt(argv, '--max-gens')) ?? DEFAULT_GENS;
  return { topic: topic.name, artifact, goal, dataset: datasetFile, suite: suite!, ...(val ? { val } : {}), ...(test ? { test } : {}), seedIter: seed, repoRoot: o.repoRoot, maxGens, budget: trainCount !== undefined ? budgetOfCount(maxGens, trainCount) : budgetOf(maxGens, suite!.idsFile),
    ...(opt(argv, '--judge-model') ? { judgeModel: opt(argv, '--judge-model') } : {}), ...(opt(argv, '--seed-model') ? { seedModel: opt(argv, '--seed-model') } : {}), ...(opt(argv, '--resumer-model') ? { resumerModel: opt(argv, '--resumer-model') } : {}) };
}

export function buildEvolverSpec(_iter: Iter, argv: string[], o: { runId: string; root: string; repoRoot: string }): { spec: EvolverSpec; missing: string[]; errors: string[] } {
  const missing: string[] = [];
  const errors: string[] = [];
  const topicName = opt(argv, '--topic') ?? 'seed';
  const common = { runId: o.runId, root: o.root, touchstoneIter: join(o.repoRoot, 'iters', 'v3', 'touchstone', 'resumer.iter.json'),
    conc: num(opt(argv, '--conc')) ?? 1, lock: opt(argv, '--lock') ?? join(o.repoRoot, 'archive', 'iter-runs', '_touchstone.lock') };
  let spec: EvolverSpec;
  if (topicName !== 'seed') {
    if (!listTopics().includes(topicName)) return { missing, errors: [`Unknown topic: ${topicName} (available: code / ${listTopics().join(' / ')})`], spec: null as unknown as EvolverSpec };
    const part = buildArtifactSpec(argv, o, missing, errors, topicName);
    if (missing.length || errors.length || !part.budget) return { missing, errors, spec: null as unknown as EvolverSpec };
    spec = { ...common, ...part } as EvolverSpec;
  } else {
    const need = (flag: string, label: string): string => { const v = opt(argv, flag); if (!v) missing.push(`${flag} (${label})`); return v ?? ''; };
    const path_ = (v: string, label: string): string => { const p = resolve(o.repoRoot, v); if (v && !existsSync(p)) errors.push(`${label} not found: ${p}`); return p; };
    const seedIter = need('--seed-iter', 'iter to evolve');
    const harness = need('--harness', 'Evaluation experiment directory');
    const suiteIds = need('--suite-ids', 'Training suite id list');
    const suiteName = need('--suite-name', 'Suite name');
    const dataset = need('--dataset', 'SWE-bench dataset');
    if (missing.length) return { missing, errors, spec: null as unknown as EvolverSpec };
    const harnessDir = path_(harness, 'harness');
    const suiteIdsFile = path_(suiteIds, 'suiteIds');
    const datasetFile = path_(dataset, 'dataset');
    const valIds = opt(argv, '--val-ids');
    const goldDir = opt(argv, '--gold-dir');
    const valIdsFile = valIds ? path_(valIds, 'valIds') : '';
    const goldDirPath = goldDir ? path_(goldDir, 'goldDir') : '';
    const seedPath = seedIterPath(seedIter, o.repoRoot, errors);
    if (errors.length) return { missing, errors, spec: null as unknown as EvolverSpec };
    if (!existsSync(join(harnessDir, 'scripts', 'batch.sh'))) errors.push(`harness has no scripts/batch.sh: ${harnessDir}`);
    if (errors.length) return { missing, errors, spec: null as unknown as EvolverSpec };
    const maxGens = num(opt(argv, '--max-gens')) ?? DEFAULT_GENS;
    spec = { ...common,
      harness: harnessDir, seedIter: seedPath,
      suite: { name: suiteName, idsFile: suiteIdsFile, sha256: sha256(suiteIdsFile) },
      dataset: datasetFile,
      ...(valIdsFile ? { val: { idsFile: valIdsFile, sha256: sha256(valIdsFile) } } : {}),
      ...(goldDirPath ? { goldDir: goldDirPath } : {}),
      ...(opt(argv, '--resumer-model') ? { resumerModel: opt(argv, '--resumer-model') } : {}), ...(opt(argv, '--seed-model') ? { seedModel: opt(argv, '--seed-model') } : {}),
      maxGens, budget: budgetOf(maxGens, suiteIdsFile) };
  }
  if (spec.budget.sessions > spec.budget.threshold && !argv.includes('--confirm-budget')) {
    errors.push(`Estimated budget of ${spec.budget.sessions} sessions (${spec.budget.gens} generations × ${spec.budget.train} cases × ${spec.budget.sessionsPerCase}) exceeds ${spec.budget.threshold}: add --confirm-budget to run anyway`);
  }
  return { spec, missing, errors };
}

export const touchstoneEvolverStrategy: IterStrategy = {
  ref: 'registry://optimizer/touchstone',
  supports(iter) {
    return iter.meta.role === 'evolve' ? null : `The evolver strategy only serves iters with meta.role=evolve (got ${iter.meta.role ?? 'use'})`;
  },
  async run(ctx: IterRunContext): Promise<IterRunResult> {
    const runId = basename(ctx.outDir);
    const built = buildEvolverSpec(ctx.iter, ctx.task.argv, { runId, root: ctx.outDir, repoRoot: ctx.repoRoot, ...(!ctx.live ? { dry: true } : {}) });
    if (built.missing.length) return { status: 'blocked', ungoverned: false, detail: `Missing required fields: ${built.missing.join(';')}` };
    if (built.errors.length) return { status: 'blocked', ungoverned: false, detail: built.errors.join('\n') };
    const { spec } = built;
    const specFile = join(ctx.outDir, 'spec.json');
    const inv: IterInvocation = {
      cmd: 'npx', args: ['tsx', join(ctx.repoRoot, 'packages', 'orchestrator-cli', 'src', 'iter', 'v3', 'touchstone', 'runTouchstone.ts'), specFile],
      env: {}, cwd: ctx.repoRoot,
    };
    const what = spec.topic === 'artifact'
      ? `artifact ${spec.artifact}, goal "${spec.goal!.slice(0, 60)}${spec.goal!.length > 60 ? '…' : ''}", suite ${spec.suite.name} (${spec.budget.train} cases${spec.test ? ' + test' : ''}), up to ${spec.maxGens} generations`
      : `seed ${spec.seedIter}, suite ${spec.suite.name}, concurrency ${spec.conc}${spec.maxGens ? `, max ${spec.maxGens}` : ''}`;
    if (!ctx.live) {
      return { status: 'planned', ungoverned: false, plan: { ...inv, jobFile: specFile, job: spec },
        detail: `dry-run: would write ${specFile} and start the evolver (${what}; estimated budget ${spec.budget.sessions} sessions)` };
    }
    await mkdir(ctx.outDir, { recursive: true });
    await writeFile(specFile, JSON.stringify(spec, null, 2) + '\n');
    const code = await new Promise<number | null>((res) => {
      const c = spawn(inv.cmd, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, stdio: 'inherit' });
      c.on('error', (e) => { console.error(`[touchstone] spawn failed: ${e instanceof Error ? e.message : String(e)}`); res(1); });
      c.on('close', (c2) => res(c2));
    });
    let final: { final?: string; iterPath?: string } | null = null;
    try { final = JSON.parse(readFileSync(join(ctx.outDir, 'final.json'), 'utf8')); } catch { /* 没到终选 */ }
    const test = (() => { try { return JSON.parse(readFileSync(join(ctx.outDir, 'final_test.json'), 'utf8')) as { meanScore?: number | null; delivered?: number; misrelease?: number; ids?: string[] }; } catch { return null; } })();
    const summary = final?.final ? `Final pick ${final.final} → ${final.iterPath}${test ? `; test: ${test.ids?.length ?? 0} cases, mean ${test.meanScore ?? '—'}, delivered ${test.delivered ?? 0} / misreleased ${test.misrelease ?? 0}` : ''}` : 'No final pick (see touchstone_result.json / archive.md)';
    if (code === 0) console.log(JSON.stringify({ status: 'done', outDir: ctx.outDir, final: final?.final ?? null }));
    else console.log(JSON.stringify({ status: 'failed', outDir: ctx.outDir, detail: `Evolver exited with code=${code ?? 'signal'}` }));
    return { status: code === 0 ? 'done' : 'failed', ungoverned: false, outDir: ctx.outDir,
      detail: `${summary}${code === 0 ? '' : `\nEvolver exited with code = ${code ?? 'signal'} (stopped manually = interrupted; can be resumed)`}` };
  },
};
