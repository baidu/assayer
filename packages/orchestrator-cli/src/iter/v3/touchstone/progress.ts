// 进化进度快照:进化器每次相位切换、评测每题完成、终选时原子写 <root>/progress.json,
// 控制台的代条 / 代表 / 当前代摘要只读这一个文件(不解析进化器的目录布局);回放(replay.ts)走同一入口,画面可复现。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { effSummary, meanFit, effectNoise, type GenEval } from './census.js';
import type { ArchiveEntry } from './state.js';
import type { Outcome } from '../seed/evaluator.js';

export type Phase = 'read' | 'propose' | 'precheck' | 'respond' | 'derive' | 'lint' | 'badAudit' | 'goldAudit' | 'evaluate' | 'admit' | 'final';
/** 一代内的相位(IterStrip 当代小格按这个顺序);read = 建工作区 / 读证据,final = 代数用完后的终选。 */
export const PHASES: Phase[] = ['read', 'propose', 'precheck', 'derive', 'evaluate', 'admit'];

export interface ProgressGen {
  gen: string; parent: string | null;
  status: 'evaluated' | 'rejected' | 'running';
  reason?: string;
  fit: number | null;          // meanFit.fitness(k 次跑均值);没评测过 = null
  delta: number | null;        // 相对亲代 fit
  nodes: number;               // entry.actual.nodes.length(宿主算出的改动节点数;gen-0 = 0)
  tok: number | null;          // 评测 token 均值(effSummary.tokensMean)
  min: number | null;          // 评测墙钟均值(分钟)
  iterRel: string | null;      // 候选 iter 文件(相对 root)
}
export interface ProgressCases { done: number; total: number; outcomes: Record<string, Outcome> }
/** 预算估算:会话数 = 代数 × 训练题数 × 每题会话(生产 + 判官);超 threshold 启动前要确认 */
export interface ProgressBudget { gens: number; train: number; sessionsPerCase: number; sessions: number; threshold: number }
/** 终选后 test 上的一次评测(制品 topic;只跑一次):逐题结局 / 判官分 + 汇总 */
export interface ProgressTest { final: string; ids: string[]; outcomes: Record<string, Outcome>; scores: Record<string, number | null>; meanScore: number | null; delivered: number; misrelease: number; blocked: number; misblock: number; error: number; fitness: number | null }
export interface Progress {
  maxGens: number | null;
  gen: string;                 // 当前代(见 currentGen)
  phase: Phase | 'done';
  phases: Phase[];
  noise: number;               // 噪声带(fit 单位):Δ| ≤ noise 视为带内
  gens: ProgressGen[];
  cases: ProgressCases | null; // 评测阶段逐题进度;不在评测 = null
  final: string | null;        // final.json 的终选代
  budget: ProgressBudget | null;   // spec.json 里的预算估算;没有 = null
  test: ProgressTest | null;       // final_test.json;没跑 = null
}

const J = (p: string): unknown => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; } };

/** 节点路径(exec 的 path,如 generation/eval、eval0、final)→ 相位;检查节点归到它前面的 run 节点。 */
export function phaseOf(path: string): Phase | null {
  const id = path.split('/').pop() ?? path;
  switch (id) {
    case 'init': case 'workspace': case 'ws': case 'genCount': return 'read';
    case 'propose': case 'proposeOk': case 'cool': case 'rej': return 'propose';
    case 'precheck': return 'precheck';
    case 'respond': case 'respCheck': return 'respond';
    case 'mat': case 'materialize': case 'matCheck': return 'derive';
    case 'lint': case 'lintCheck': return 'lint';
    case 'badAudit': case 'badCheck': return 'badAudit';
    case 'goldGate': case 'goldAudit': case 'goldaudit': case 'goldCheck': return 'goldAudit';
    case 'eval': case 'evaluate': case 'eval0': case 'recheck': case 'recheckGate': return 'evaluate';
    case 'admit': case 'admit0': case 'rejectGen': case 'genGate': return 'admit';
    case 'final': return 'final';
    default: return null;
  }
}

/** 当前代:最后一个有目录但还没入档(没有 entry.json)的代;都在档 = 下一代的下标(gen-0 是种子,不算一代进化)。 */
export function currentGen(root: string): string {
  const d = join(root, 'gens');
  const gens = existsSync(d) ? readdirSync(d).filter((x) => /^gen-\d+$/.test(x)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))) : [];
  for (const g of gens) if (!existsSync(join(d, g, 'entry.json'))) return g;
  return `gen-${gens.length}`;
}

function iterRelOf(dir: string, root: string): string | null {
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).find((x) => x.endsWith('.iter.json'));
  return f ? relative(root, join(dir, f)) : null;
}

/** 从磁盘拼快照(不依赖进程内状态,中断 / 回放 / 事后都能重建)。 */
export function buildProgress(o: { root: string; ids: readonly string[]; maxGens: number | null; phase: Phase | 'done'; cases?: ProgressCases | null }): Progress {
  const gensDir = join(o.root, 'gens');
  const names = existsSync(gensDir) ? readdirSync(gensDir).filter((x) => /^gen-\d+$/.test(x)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))) : [];
  const fits = new Map<string, number>();
  const gens: ProgressGen[] = names.map((gen) => {
    const gd = join(gensDir, gen);
    const e = J(join(gd, 'entry.json')) as ArchiveEntry | undefined;
    const ev = J(join(gd, 'eval.json')) as GenEval | undefined;
    const hasEval = !!ev && ev.runs.length > 0;
    const m = hasEval ? meanFit(ev!, o.ids) : null;
    if (m) fits.set(gen, m.fitness);
    const eff = hasEval ? effSummary(ev!, o.ids) : null;
    return {
      // 中断后续跑补记的 entry 只有 status/reason,亲代从 eval.json 取
      gen, parent: e?.parent ?? ev?.parent ?? null,
      status: e ? e.status : 'running',
      ...(e?.reason ? { reason: e.reason } : {}),
      fit: m ? Number(m.fitness.toFixed(2)) : null,
      delta: null,
      nodes: e?.actual?.nodes.length ?? 0,
      tok: eff?.tokensMean ?? null,
      min: eff?.wallMean != null ? Number((eff.wallMean / 60).toFixed(1)) : null,
      iterRel: iterRelOf(join(gd, 'iter'), o.root),
    };
  });
  for (const g of gens) {
    const p = g.parent && fits.get(g.parent) !== undefined ? fits.get(g.parent) : null;
    g.delta = g.fit != null && p != null ? Number((g.fit - p).toFixed(2)) : null;
  }
  const fin = J(join(o.root, 'final.json')) as { final?: string } | undefined;
  const spec = J(join(o.root, 'spec.json')) as { budget?: ProgressBudget } | undefined;
  const test = J(join(o.root, 'final_test.json')) as ProgressTest | undefined;
  return {
    maxGens: o.maxGens, gen: currentGen(o.root), phase: o.phase, phases: PHASES, noise: effectNoise(),
    gens, cases: o.cases ?? null, final: fin?.final ?? null,
    budget: spec?.budget ?? null, test: test && typeof test === 'object' && test.final ? test : null,
  };
}

/** 原子写(tmp + rename):控制台按 5s 轮询读,不能读到半截文件。 */
export function writeProgress(p: Progress, root: string): void {
  mkdirSync(root, { recursive: true });
  const tmp = join(root, `.progress.${process.pid}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(p));
  renameSync(tmp, join(root, 'progress.json'));
}

export function readProgress(root: string): Progress | null {
  const v = J(join(root, 'progress.json'));
  return v && typeof v === 'object' ? v as Progress : null;
}
