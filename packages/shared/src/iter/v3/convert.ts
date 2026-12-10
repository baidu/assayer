// 0.2 → 0.3 转换( 兼容):结构性转换 + 需要人工处理的告警。
// 迁移后的三个算法是手写的 0.3 图;本转换用于把现有 0.2 文件纳入 0.3 校验和可视化,并给出迁移清单。
import type { Iter, IterGraph, IterNode, IterRoute } from '../../schemas/iter.js';
import { ITER_V3_VERSION, type V3Graph, type V3Node, type V3Route, type V3Iter, type V3Resilience } from './schema.js';

export interface ConvertResult { iter: V3Iter; warnings: string[] }

const CHANNEL = new Set(['no-reply', 'content-filter', 'refusal', 'truncated', 'gateway']);
const ENV = new Set(['docker-ip', 'docker-daemon', 'docker-cgroup', 'host-disk']);
const ACTION_OF: Record<string, NonNullable<V3Resilience['actions']>['channel']> = {
  'registry://infra/same-model-retry': 'same-model-retry',
  'registry://infra/next-model': 'next-model',
  'registry://infra/retry-then-stop': 'retry-then-stop',
  'registry://infra/stop': 'stop',
};

export function convertRoute(r: IterRoute, self: string, warn: (m: string) => void): V3Route {
  if (r === 'return' || r === 'done') return r;
  if ('escalate' in r) return { escalate: r.escalate };
  if ('to' in r) return { to: r.to, ...(r.loop ? { loop: r.loop } : {}), ...(r.limit ? { limit: r.limit } : {}), ...(r.concern ? { concern: true } : {}) };
  if ('retry' in r) return { to: r.retry, ...(r.loop ? { loop: r.loop } : {}), ...(r.limit ? { limit: r.limit } : {}) };
  if ('backTo' in r) return { to: r.backTo, ...(r.loop ? { loop: r.loop } : {}), ...(r.limit ? { limit: r.limit } : {}) };
  warn(`node ${self}: the rotate edge has been removed and model switching is now handled by policies.resilience; temporarily converted into an edge back to itself`);
  return { to: self };
}

function storeBackend(impl: string): 'counter' | 'kv' | 'archive' | 'rng' {
  if (impl.endsWith('/counter')) return 'counter';
  if (impl.endsWith('/archive') || impl.endsWith('/candidate-pool')) return 'archive';
  return 'kv';
}

/** 0.2 的 store 是全局平铺的命名空间,转换时一律提到顶层图(保持语义;模板实例隔离是 0.3 新写法的事)。 */
export function convertGraph(g: IterGraph, warn: (m: string) => void, path = '', hoisted?: V3Node[]): V3Graph {
  const isRoot = hoisted === undefined;
  const pool: V3Node[] = hoisted ?? [];
  const sub = (x: IterGraph, p: string) => convertGraph(x, warn, p, pool);
  const nodes: V3Node[] = g.nodes.map((n: IterNode): V3Node => {
    const at = `${path}${n.id}`;
    const rt = (r: IterRoute | undefined) => (r === undefined ? undefined : convertRoute(r, n.id, warn));
    if (n.kind === 'store') {
      const backend = storeBackend(n.impl);
      return { id: n.id, kind: 'store', backend, ...(n.params ? { params: n.params } : {}) };
    }
    if (n.kind === 'check') {
      return { id: n.id, kind: 'check', eval: 'legacy', impl: n.impl, ...(n.params ? { params: n.params } : {}),
        on: Object.fromEntries(Object.entries(n.on).map(([k, r]) => [k, rt(r)!])),
        ...(n.reads ? { reads: n.reads } : {}), ...(n.writes ? { writes: n.writes } : {}) };
    }
    if (n.kind === 'map') {
      return { id: n.id, kind: 'subgraph', graph: sub(n.body, `${at}/`),
        over: { items: n.over, ...(n.concurrency ? { concurrency: n.concurrency } : {}), gather: n.gather },
        ...(n.next ? { next: rt(n.next) } : {}), ...(n.reads ? { reads: n.reads } : {}), ...(n.writes ? { writes: n.writes } : {}) };
    }
    // claim / agent / run
    if (n.subgraph) {
      return { id: n.id, kind: 'subgraph', role: n.role, graph: sub(n.subgraph, `${at}/`),
        ...(n.next ? { next: rt(n.next) } : {}), ...(n.onExhausted ? { onExhausted: rt(n.onExhausted) } : {}),
        ...(n.reads ? { reads: n.reads } : {}), ...(n.writes ? { writes: n.writes } : {}) };
    }
    const isRun = n.kind === 'run' || (n.kind === 'claim' && !!n.impl && !n.prompt && !n.skills);
    if (isRun) {
      if (!n.impl) warn(`node ${at}: run has no impl; temporarily using registry://legacy/dispatch/${n.id} (previously dispatched by the host by id)`);
      return { id: n.id, kind: 'run', category: 'exec', impl: n.impl ?? `registry://legacy/dispatch/${n.id}`, role: n.role,
        ...(n.next ? { next: rt(n.next) } : {}), ...(n.reads ? { reads: n.reads } : {}), ...(n.writes ? { writes: n.writes } : {}) };
    }
    if (n.impl) warn(`node ${at}: agent no longer selects a runner; impl ${n.impl} is dropped, and the behavior must be written into config (prompt / output.parser / models)`);
    if (n.kind === 'claim') warn(`node ${at}: claim converted as agent (backend=${n.skills?.length ? 'coding-agent' : 'llm'}); please verify`);
    return { id: n.id, kind: 'agent', backend: n.skills?.length ? 'coding-agent' : 'llm', role: n.role,
      ...(n.prompt ? { prompt: { template: n.prompt.template } } : {}),
      ...(n.models ? { models: n.models } : {}),
      ...(n.capabilities ? { policy: { capabilities: n.capabilities } } : {}),
      ...(n.next ? { next: rt(n.next) } : {}), ...(n.reads ? { reads: n.reads } : {}), ...(n.writes ? { writes: n.writes } : {}) };
  });
  const kept = nodes.filter((n) => n.kind !== 'store');
  pool.push(...nodes.filter((n) => n.kind === 'store'));
  return { entry: g.entry, nodes: isRoot ? [...kept, ...pool] : kept };
}

function convertResilience(sched: Iter['iterator']['scheduler'], warn: (m: string) => void): V3Resilience | undefined {
  const r: V3Resilience = {};
  if (sched.stability) {
    r.impl = sched.stability.impl.replace('registry://stability/', 'registry://resilience/');
    if (sched.stability.watchdog) r.liveness = { ...sched.stability.watchdog };
  }
  if (sched.modelRetry) r.quota = { ...sched.modelRetry };
  const actions: NonNullable<V3Resilience['actions']> = {};
  for (const [cls, ref] of Object.entries(sched.infra ?? {})) {
    const big = CHANNEL.has(cls) ? 'channel' : ENV.has(cls) ? 'env' : undefined;
    const act = ACTION_OF[ref];
    if (!big || !act) { warn(`infra.${cls}=${ref} cannot be classified as channel/env or has an unknown action; ignored`); continue; }
    if (actions[big] && actions[big] !== act) warn(`infra: inconsistent actions under class ${big} (${actions[big]} vs ${act}); keeping the first one that appeared`);
    actions[big] = actions[big] ?? act;
  }
  if (Object.keys(actions).length) r.actions = actions;
  return Object.keys(r).length ? r : undefined;
}

export function convertIter(it: Iter): ConvertResult {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  const graph = convertGraph(it.iterator.graph, warn);
  const resilience = convertResilience(it.iterator.scheduler, warn);
  if (it.iterator.scheduler.loops?.length) warn('scheduler.loops is declaration-only; 0.3 expresses this with loop/limit on back edges, so it was removed');
  if (it.optimizer) warn(`the optimizer section was removed: search strategies must be written as a graph (original strategy ${it.optimizer.strategy} recorded in meta.origin)`);
  const iter: V3Iter = {
    formatVersion: ITER_V3_VERSION,
    meta: { ...it.meta, origin: it.optimizer?.strategy },
    ...(it.lineage ? { lineage: it.lineage } : {}),
    artifact: it.artifact,
    iterator: {
      graph,
      ...(resilience ? { policies: { resilience } } : {}),
      config: { retryBudget: it.iterator.scheduler.retryBudget, backtrackBudget: it.iterator.scheduler.backtrackBudget },
    },
    fitness: it.fitness, taskSuite: it.taskSuite, budget: it.budget, evaluator: it.evaluator,
    governance: it.governance, editable: it.editable,
    ...(it.inputs ? { inputs: it.inputs } : {}),
  };
  return { iter, warnings };
}
