// 图解释器:按 iter.iterator.graph 执行一条任务。放在 shared 让 orchestrator-cli 与各驱动都能用。
// S1 runners)共用。本文件只做"按图走"的纯执行器——claim/check 节点怎么真跑由注入的 runners 决定(可单测、不依赖容器/底座)。
// 路由语义对齐 schemas/iter.ts 的 IterRoute:to / retry / backTo / rotate / escalate / 'return' / 'done'。
import type { IterGraph, IterNode, IterCheckNode, IterStoreNode, IterRoute, IterProduceNode } from '../schemas/iter.js';
import { resolveRunner, type RunnerCtx, type StoreHandle, type StoreRunner } from './runners.js';

export interface StepTrace {
  node: string;
  kind: 'claim' | 'agent' | 'run' | 'check' | 'map';
  routeKey?: string;              // check 节点命中的 on 键
  route: string;                  // 规整后的路由描述
  concern?: boolean;
}
export interface GraphRunResult {
  status: 'done' | 'escalated' | 'exhausted' | 'error';
  terminal: string;               // 结束原因 / 结束节点
  trace: StepTrace[];
  concerns: string[];             // 带 concern=true 放行过的节点
}

export interface NodeRunners {
  // claim:执行该节点(底座写补丁 / 构造 / 复核等),产出其声明的产物。ctx 可选(忽略它的旧 runner 仍兼容)。
  claim(node: IterProduceNode, trace: readonly StepTrace[], ctx?: RunnerCtx): Promise<void>;
  // check:执行门禁,返回一个必须存在于 node.on 里的路由键(如 'pass' / 'fail' / 'backTo-...')。
  check(node: IterCheckNode, trace: readonly StepTrace[], ctx?: RunnerCtx): Promise<string>;
}

export interface GraphRunOpts {
  retryBudget: number;            // scheduler.retryBudget:无 limit 的 retry 回边共用的总次数上限(回退预算)
  backtrackBudget: number;        // scheduler.backtrackBudget:无 limit 的 backTo 回边共用的总次数上限
  maxSteps?: number;              // 兜底防死循环(默认 retry+backtrack+节点数的若干倍)
  /** 预置的 store 句柄(storeId→handle);未预置的 store 节点由 resolveRunner(node.impl).open 自动打开。 */
  stores?: Record<string, StoreHandle>;
  /** 运行级变量袋(轻状态);不传则内部新建空袋。 */
  vars?: Record<string, unknown>;
  /** 物化深度,随 ctx 传给 runner(默认 M0)。 */
  materialize?: RunnerCtx['materialize'];
  /** 每走完一个节点(产出 StepTrace)时回调一次;纯观测(可视化/日志),不影响控制流。 */
  onStep?: (step: StepTrace) => void;
  /** 墙钟截止点(epoch ms):到点即收尾(exhausted terminal=budget:wallClock)。iter 预算契约,adapter 传 startRunBudget()。 */
  deadlineAt?: number;
  /** 粗粒度 llm 调用上限(每跑一个非子图 claim 记一次,近似 budget.caps.llmCalls);超限→exhausted terminal=budget:llmCalls。 */
  maxClaimRuns?: number;
  /** 取当前时间(epoch ms);默认 Date.now,单测注入保持纯。 */
  now?: () => number;
}

const routeDesc = (r: IterRoute): string =>
  r === 'return' || r === 'done' ? r
    : 'to' in r ? `to:${r.to}${r.concern ? '(concern)' : ''}`
    : 'retry' in r ? `retry:${r.retry}`
    : 'backTo' in r ? `backTo:${r.backTo}`
    : 'rotate' in r ? 'rotate'
    : `escalate:${r.escalate}`;

/** 按图执行一条任务。预算分层:带 limit 的回边计数 + 无 limit 回边的 retry/backtrack 额度
 *  都按【子图每次进入】重置(每层 walk 持有自己的 scope)。于是外层 loop(resume/fast/big)重入 ② 时,
 *  ② 内部的阶段重试与 small loop 会拿到全新额度——对齐手写管线"每个 macro 轮给 ② 满额重试"。
 *  顶层回边(fast/big/resume)在顶层 scope 计数,跨 macro 轮不重置,仍被各自 limit 真限次。 */
export async function runGraph(graph: IterGraph, runners: NodeRunners, opts: GraphRunOpts): Promise<GraphRunResult> {
  const trace: StepTrace[] = [];
  const concerns: string[] = [];
  const maxSteps = opts.maxSteps ?? (opts.retryBudget + opts.backtrackBudget + 1) * 50 + 50;
  const now = opts.now ?? Date.now;
  let claimRuns = 0;   // 已跑的非子图 claim 次数(近似 llm 调用数);对 maxClaimRuns 软上限
  // scope = 一次 walk 调用(= 一次子图进入)的预算账本:无 limit 回边的 retry/backtrack 额度 + 带 limit 回边的计数。
  type Scope = { budget: { retry: number; backtrack: number }; edgeUse: Map<string, number> };
  const newScope = (): Scope => ({ budget: { retry: opts.retryBudget, backtrack: opts.backtrackBudget }, edgeUse: new Map() });

  // store 节点(含子图):opts.stores 优先;缺的用 resolveRunner(impl).open 打开。vars=运行级变量袋,emit=事件(P1 暂收集不外抛)。
  const vars = opts.vars ?? {};
  const materialize = opts.materialize ?? 'M0';
  const emit: RunnerCtx['emit'] = () => {};
  const stores: Record<string, StoreHandle> = { ...(opts.stores ?? {}) };
  const storeNodes: IterStoreNode[] = [];
  const gatherStores = (g: IterGraph): void => {
    for (const n of g.nodes) {
      if (n.kind === 'store') storeNodes.push(n);
      else if ((n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run') && n.subgraph) gatherStores(n.subgraph);
      else if (n.kind === 'map') gatherStores(n.body);
    }
  };
  gatherStores(graph);
  for (const sn of storeNodes) {
    if (sn.id in stores) continue;
    const r = resolveRunner(sn.impl);
    if (r && 'open' in r) stores[sn.id] = await (r as StoreRunner).open(sn, { vars, materialize, emit });
  }
  const ctxFor = (node: { reads?: string[]; writes?: string[] }, scopeVars: Record<string, unknown>): RunnerCtx => {
    const ids = [...new Set([...(node.reads ?? []), ...(node.writes ?? [])])];
    const sub: Record<string, StoreHandle> = {};
    for (const id of ids) if (stores[id]) sub[id] = stores[id]!;
    return { stores: sub, vars: scopeVars, materialize, emit };
  };

  type Exit = { kind: 'done' | 'return' | 'escalated' | 'exhausted' | 'error'; terminal: string };
  async function walk(g: IterGraph, scope: Scope, scopeVars: Record<string, unknown> = vars): Promise<Exit> {
    const { budget, edgeUse } = scope;
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    let cursor: string | undefined = g.entry;
    while (cursor) {
      if (trace.length > maxSteps) return { kind: 'error', terminal: `step count exceeded the limit of ${maxSteps} (possible infinite loop)` };
      if (opts.deadlineAt && now() >= opts.deadlineAt) return { kind: 'exhausted', terminal: 'budget:wallClock' };
      const node: IterNode | undefined = byId.get(cursor);
      if (!node) return { kind: 'error', terminal: `node "${cursor}" not found` };
      if (node.kind === 'store') return { kind: 'error', terminal: `store node "${node.id}" must not be routed to as control flow (adjacent nodes access it through reads/writes)` };

      let route: IterRoute; let routeKey: string | undefined;
      if (node.kind === 'claim' || node.kind === 'agent' || node.kind === 'run') {
        if (node.subgraph) {
          const sub = await walk(node.subgraph, newScope(), scopeVars);   // 子图每次进入都拿全新预算账本 → 重入即重授内层额度
          if (sub.kind === 'return') route = node.next ?? 'done';
          else if (sub.kind === 'exhausted' && node.onExhausted) route = node.onExhausted;   // 子图卡死 → 走 onExhausted(如回 resume),而非终止整条
          else return sub;    // done/escalated/error,或未声明 onExhausted 的 exhausted:直接上抛
        } else {
          if (opts.maxClaimRuns !== undefined && ++claimRuns > opts.maxClaimRuns) return { kind: 'exhausted', terminal: 'budget:llmCalls' };
          await runners.claim(node, trace, ctxFor(node, scopeVars));
          route = node.next ?? 'done';
        }
      } else if (node.kind === 'map') {
        // 通用并行原语(M1 串行 concurrency=1):对 vars[over] 每元素跑 body 子图,逐元素结果由 body 写入 gather store(键=index);
        // 失败元素记 fail 分而非整体炸(喂 fitness 逐实例向量);预算耗尽冒泡。
        const items = Array.isArray(scopeVars[node.over]) ? (scopeVars[node.over] as unknown[]) : [];
        const gh = stores[node.gather];
        for (let i = 0; i < items.length; i++) {
          const childVars = { ...scopeVars, __item: items[i], __index: i };
          const ex = await walk(node.body, newScope(), childVars);
          if (ex.kind === 'exhausted') return ex;
          if (ex.kind === 'error' || ex.kind === 'escalated') { if (gh) await gh.write({ ok: false, index: i, reason: ex.terminal }, String(i)); }
        }
        route = node.next ?? 'done';
      } else {
        routeKey = await runners.check(node, trace, ctxFor(node, scopeVars));
        const r = node.on[routeKey];
        if (!r) return { kind: 'error', terminal: `check "${node.id}" returned unknown route key "${routeKey}" (not in on)` };
        route = r;
      }

      const step: StepTrace = { node: node.id, kind: node.kind, route: routeDesc(route), ...(routeKey ? { routeKey } : {}) };
      if (typeof route === 'object' && 'to' in route && route.concern) { step.concern = true; concerns.push(node.id); }
      trace.push(step);
      opts.onStep?.(step);

      if (route === 'done') return { kind: 'done', terminal: node.id };
      if (route === 'return') return { kind: 'return', terminal: node.id };
      if ('escalate' in route) return { kind: 'escalated', terminal: `${node.id}→${route.escalate}` };
      if ('to' in route) { cursor = route.to; continue; }
      if ('rotate' in route) { cursor = node.id; continue; }   // 换模型重跑本节点(最简:原地重入,不计预算)
      if ('retry' in route) {
        if (typeof route.limit === 'number') {
          const k = `${node.id}\u0000retry\u0000${route.retry}`;
          const used = edgeUse.get(k) ?? 0;
          if (used >= route.limit) return { kind: 'exhausted', terminal: `loop ${route.loop ?? 'retry'} limit ${route.limit} exhausted @${node.id}` };
          edgeUse.set(k, used + 1);
        } else if (budget.retry-- <= 0) return { kind: 'exhausted', terminal: `retry budget exhausted @${node.id}` };
        cursor = route.retry; continue;
      }
      if ('backTo' in route) {
        if (typeof route.limit === 'number') {
          const k = `${node.id}\u0000backTo\u0000${route.backTo}`;
          const used = edgeUse.get(k) ?? 0;
          if (used >= route.limit) return { kind: 'exhausted', terminal: `loop ${route.loop ?? 'backTo'} limit ${route.limit} exhausted @${node.id}` };
          edgeUse.set(k, used + 1);
        } else if (budget.backtrack-- <= 0) return { kind: 'exhausted', terminal: `backtrack budget exhausted @${node.id}` };
        cursor = route.backTo; continue;
      }
      return { kind: 'error', terminal: `unrecognized route @${node.id}` };
    }
    return { kind: 'error', terminal: 'cursor is empty but the run has not terminated' };
  }

  const exit = await walk(graph, newScope());
  const status = exit.kind === 'return' ? 'done' : exit.kind;   // 顶层 'return' 视作完成
  return { status, terminal: exit.terminal, trace, concerns };
}
