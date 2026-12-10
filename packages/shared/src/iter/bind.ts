// P2 载入即编译:把 iter 的节点按 registry 引用绑定到已注册 runner,交通用 runGraph 驱动整张图。
// claim → ProduceRunner(引用取 skills[0] 或 prompt.template);check → RouteRunner(引用取 impl);store 由 runGraph 自动打开。
// 没注册到具体 runner 时可回落 opts.fallback*(测试/占位用);都没有则抛清晰错误。真实 runner 实现随各模块注册。
import type { Iter, IterProduceNode } from '../schemas/iter.js';
import { runGraph, type NodeRunners, type GraphRunOpts, type GraphRunResult } from './interpret.js';
import { resolveRunner, type ProduceRunner, type RouteRunner, type StoreHandle } from './runners.js';

export interface BindOpts {
  fallbackProduce?: ProduceRunner;
  fallbackRoute?: RouteRunner;
}

const produceRef = (node: IterProduceNode): string | undefined => node.skills?.[0] ?? node.prompt?.template;

/** 把 iter 编译成 NodeRunners:每个节点按引用在注册表里取 runner(取不到用 fallback,再取不到报错)。 */
export function bindRunners(iter: Iter, opts: BindOpts = {}): NodeRunners {
  void iter;
  return {
    claim: async (node, _t, ctx) => {
      const ref = produceRef(node);
      const r = ref ? resolveRunner(ref) : undefined;
      const runner = (r && 'produce' in r ? r : opts.fallbackProduce) as ProduceRunner | undefined;
      if (!runner) throw new Error(`claim "${node.id}" has no available ProduceRunner (ref=${ref ?? '(none)'})`);
      await runner.produce(node, ctx!);
    },
    check: async (node, _t, ctx) => {
      const r = resolveRunner(node.impl);
      const runner = (r && 'route' in r ? r : opts.fallbackRoute) as RouteRunner | undefined;
      if (!runner) throw new Error(`check "${node.id}" has no available RouteRunner (impl=${node.impl})`);
      return (await runner.route(node, ctx!)).routeKey;
    },
  };
}

export interface DriveOpts extends BindOpts {
  stores?: Record<string, StoreHandle>;
  vars?: Record<string, unknown>;
  materialize?: GraphRunOpts['materialize'];
  maxSteps?: number;
}

/** 载入一个 iter 并按图驱动(预算从 scheduler 取)。= 系统"载入后运行"的最小闭环(不含真实 runner 时用 fallback 跑控制流)。 */
export async function driveIter(iter: Iter, opts: DriveOpts = {}): Promise<GraphRunResult> {
  const sched = iter.iterator.scheduler;
  return runGraph(iter.iterator.graph, bindRunners(iter, opts), {
    retryBudget: sched.retryBudget,
    backtrackBudget: sched.backtrackBudget,
    ...(opts.stores ? { stores: opts.stores } : {}),
    ...(opts.vars ? { vars: opts.vars } : {}),
    ...(opts.materialize ? { materialize: opts.materialize } : {}),
    ...(opts.maxSteps ? { maxSteps: opts.maxSteps } : {}),
  });
}
