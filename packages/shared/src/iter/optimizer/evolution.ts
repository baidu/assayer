// 进化即图(统一迭代解释器 M1):外层进化循环 = 一张 iter 图,同一个 runGraph 跑。
// 通用骨架 + 算子化 check/claim;算法的"智能"只在三个通用叶子插件里:backend(agent 产出)、materializer(输出→候选)、scorer(输出→逐实例分)。
// 没有任何 bespoke 的 propose/evalOne 函数 —— 换算法 = 换声明 + 换 backend/materializer/scorer,引擎零改动。
import type { IterGraph } from '../../schemas/iter.js';
import type { NodeRunners } from '../interpret.js';
import { selectParent, accept, type SelectParent, type Accept } from './operators.js';
import { computeFitness, type FitnessDim, type InstanceResult } from './fitness.js';
import type { ArchiveNode, FitnessVec } from './types.js';

/** 进化图模板:select -> propose -> evaluate(map over __tasks) -> score -> accept -> admit|reject -> genGate -loop- select | done。 */
export function evolutionGraph(generations: number): IterGraph {
  return {
    entry: 'select',
    nodes: [
      { id: 'select', kind: 'check', impl: 'registry://check/select', reads: ['archive'], on: { ok: { to: 'propose' } } },
      { id: 'propose', kind: 'agent', role: 'propose', output: { contract: 'c', claims: [] }, next: { to: 'evaluate' } },
      { id: 'evaluate', kind: 'map', over: '__tasks', gather: 'evalG', next: { to: 'score' },
        body: { entry: 'evalOne', nodes: [{ id: 'evalOne', kind: 'agent', role: 'eval', output: { contract: 'c', claims: [] }, writes: ['evalG'], next: 'return' }] } },
      { id: 'score', kind: 'run', role: 'score', output: { contract: 'c', claims: [] }, reads: ['evalG'], next: { to: 'accept' } },
      { id: 'accept', kind: 'check', impl: 'registry://check/accept', on: { admit: { to: 'admit' }, reject: { to: 'reject' } } },
      { id: 'admit', kind: 'run', role: 'admit', output: { contract: 'c', claims: [] }, writes: ['archive'], next: { to: 'genGate' } },
      { id: 'reject', kind: 'run', role: 'reject', output: { contract: 'c', claims: [] }, writes: ['archive'], next: { to: 'genGate' } },
      { id: 'genGate', kind: 'check', impl: 'registry://check/gen-gate', reads: ['genCount'], writes: ['genCount'],
        on: { continue: { backTo: 'select', loop: 'gen', limit: generations + 2 }, done: 'done' } },
      { id: 'archive', kind: 'store', impl: 'registry://store/archive' },
      { id: 'evalG', kind: 'store', impl: 'registry://store/kv' },
      { id: 'genCount', kind: 'store', impl: 'registry://store/counter' },
    ],
  } as IterGraph;
}

/** 通用叶子:agent 产出(propose 造子代 / eval 跑候选)。real=调 coding agent/LLM,test=stub。 */
export interface AgentReq { role: 'propose' | 'eval'; parent: ArchiveNode | null; candidate?: unknown; item?: unknown; inputs: Record<string, unknown> }
export interface AgentBackend { run(req: AgentReq): Promise<{ output: string }> }
/** 候选编解码:把 agent 输出落成新候选(knowledge=prompt 替换 / code=diff apply…)。 */
export interface Materializer { toCandidate(parentCandidate: unknown, output: string): unknown }
/** 打分器:把 eval 输出 + 任务 算成逐实例结果(domain/task 相关,= fitness.score)。 */
export interface Scorer { score(candidate: unknown, item: unknown, output: string): InstanceResult }

export interface EvolutionConfig {
  backend: AgentBackend; materializer: Materializer; scorer: Scorer;
  dims: FitnessDim[]; select: SelectParent; accept: Accept; acceptEqual?: boolean; generations: number;
}

/** 把通用叶子插件 + 算子包成进化图的 NodeRunners;无算法分支,全由 config 的 backend/materializer/scorer + 枚举驱动。 */
export function makeEvolutionRunners(cfg: EvolutionConfig): NodeRunners {
  return {
    async claim(node, _t, ctx) {
      const v = ctx!.vars as Record<string, unknown>;
      if (node.id === 'propose') {
        const parent = (v.__parent as ArchiveNode | null) ?? null;
        const out = await cfg.backend.run({ role: 'propose', parent, inputs: {} });
        v.__candidate = cfg.materializer.toCandidate(parent ? parent.candidate : null, out.output);
      } else if (node.id === 'evalOne') {
        const out = await cfg.backend.run({ role: 'eval', parent: null, candidate: v.__candidate, item: v.__item, inputs: {} });
        await ctx!.stores['evalG']!.write(cfg.scorer.score(v.__candidate, v.__item, out.output), String(v.__index));
      } else if (node.id === 'score') {
        const tasks = (v.__tasks as unknown[]) ?? [];
        const all = (await ctx!.stores['evalG']!.read()) as Record<string, InstanceResult>;
        v.__fit = computeFitness(tasks.map((_x, i) => all[String(i)] ?? { ok: false }), cfg.dims);
      } else if (node.id === 'admit' || node.id === 'reject') {
        const parent = (v.__parent as ArchiveNode | null) ?? null;
        await ctx!.stores['archive']!.write({ id: '', parentId: parent ? parent.id : null, gen: Number(v.__gen ?? 0), candidate: v.__candidate, fitness: v.__fit as FitnessVec, verdict: node.id === 'admit' ? 'accepted' : 'refuted' } as ArchiveNode);
      }
    },
    async check(node, _t, ctx) {
      const v = ctx!.vars as Record<string, unknown>;
      if (node.id === 'select') {
        const nodes = (await ctx!.stores['archive']!.read()) as ArchiveNode[];
        const parent = selectParent(nodes, cfg.select);
        v.__parent = parent; v.__parentFit = parent ? parent.fitness : null; v.__gen = nodes.length;
        return 'ok';
      }
      if (node.id === 'accept') {
        return accept(v.__fit as FitnessVec, (v.__parentFit as FitnessVec | null) ?? null, cfg.accept, { acceptEqual: cfg.acceptEqual }) ? 'admit' : 'reject';
      }
      if (node.id === 'genGate') {
        return Number(await ctx!.stores['genCount']!.query('inc')) >= cfg.generations ? 'done' : 'continue';
      }
      return 'ok';
    },
  };
}
