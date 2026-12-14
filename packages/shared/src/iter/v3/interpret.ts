// 0.3 解释器(;node-taxonomy 第三、十一节的 8 条约定)。
// 结果写 vars[节点id];异常转 status;trace 带完整路径;模板 / 内联子图的 store 按实例隔离;
// check 内置判定;over 并行(join / itemTimeout / order);节点边界写运行状态,可从状态续跑。
import type { V3Graph, V3Node, V3Route, V3AgentNode, V3RunNode, V3SubgraphNode, V3CheckNode, V3Over, V3Policy } from './schema.js';
import type { NodeCtx, StoreHandle } from './runtime.js';
import { resolveRun, resolveLegacyCheck } from './runtime.js';
import { getPath, resolveBinding, evalExpr, type Scope, type Env } from './expr.js';
import { Tape, makePorts, type LiveBackends, type RecEvent, type Mode } from './recorder.js';
import { openStore } from './stores.js';
import { runAgent } from './agent.js';
import { resilientLlm, type RawLlm } from './resilience.js';
import { createHash } from 'node:crypto';
import { isFileRef } from './files.js';
import { fileRunnerLang, type FileRunnerReq } from './fileRunner.js';
import { libOf, withIterAgents } from './library.js';

export interface StepTrace3 { path: string; node: string; kind: V3Node['kind']; routeKey?: string; route: string; status?: string; digest?: string }
export type ExitKind = 'return' | 'done' | 'escalated' | 'exhausted' | 'error';
export interface Exit { kind: ExitKind; terminal: string; status?: string; set?: Record<string, unknown> }

interface Frame { path: string; cursor: string; vars: Record<string, unknown>; edgeUse: Record<string, number> }
export interface RunState {
  version: 1;
  stack: Frame[];
  stores: Record<string, unknown>;
  seqs: Record<string, number>;
  over: Record<string, Record<string, unknown>>;   // over 节点路径 → 已完成份(下标 → 结果)
  steps: number;
}

export interface RunOptions3 {
  graph: V3Graph;
  templates?: Record<string, V3Graph>;
  policies?: V3Policy;
  iterConfig?: Record<string, unknown>;
  /** 当前 iter 的具名 agent / 门禁定义:给了就整次运行进作用域(宿主函数里的 agentCall / gateCall 按名字取)。 */
  agents?: Record<string, V3AgentNode>;
  gates?: Record<string, unknown>;
  task?: Record<string, unknown>;
  mode?: Mode;
  recorded?: RecEvent[];
  /** iter 引用文件(`file:` 引用串 → 文本),通常来自 validateV3Iter({ baseDir }) 的 files。 */
  files?: Record<string, string>;
  /** live 后端;llm 给 raw 时按节点生效的 resilience 包装。 */
  live?: Omit<LiveBackends, 'llm'> & { llm?: LiveBackends['llm']; rawLlm?: RawLlm };
  /** file: runner 的执行器(宿主给:隔离配置、iter 目录);经 exec 端口(kind = file-runner)调用,随端口录制,回放不重跑。 */
  fileRunner?: (req: FileRunnerReq) => Promise<Record<string, unknown>>;
  defaultModel?: string;
  maxSteps?: number;
  deadlineAt?: number;
  /** 节点开始执行前(与 onStep 成对;子图节点先进入自身,再进入其内部节点)。给运行中进度展示用,不影响执行与录制。 */
  onEnter?: (path: string, node: string, kind: string) => void;
  onStep?: (s: StepTrace3, state: () => RunState) => void;
  onEvent?: (e: RecEvent) => void;
  resumeFrom?: RunState;
}
export interface RunResult3 { exit: Exit; trace: StepTrace3[]; tape: Tape; vars: Record<string, unknown>; state: () => RunState }

interface XScope extends Scope { stores: Record<string, StoreHandle>; path: string; parent?: XScope }

const routeDesc = (r: V3Route): string =>
  typeof r === 'string' ? r : 'to' in r ? `to:${r.to}` : 'return' in r ? `return:${r.return.status ?? ''}` : `escalate:${r.escalate}`;

/** 环境故障(带 fatal = true 的异常,如 StorageExceededError):执行器不把它转成「节点出错」,而是原样抛出,整个运行以异常结束。 */
export const isFatalInfra = (e: unknown): boolean => !!e && typeof e === 'object' && (e as { fatal?: unknown }).fatal === true;

const mergePolicy = (a: V3Policy | undefined, b: V3Policy | undefined): V3Policy | undefined => {
  if (!a) return b; if (!b) return a;
  return { resilience: { ...(a.resilience ?? {}), ...(b.resilience ?? {}),
      liveness: { ...(a.resilience?.liveness ?? {}), ...(b.resilience?.liveness ?? {}) } },
    capabilities: { ...(a.capabilities ?? {}), ...(b.capabilities ?? {}) } };
};

export function runGraph3(opts: RunOptions3): Promise<RunResult3> {
  const lib = libOf({ iterator: { agents: opts.agents, gates: opts.gates } }, opts.files, opts.iterConfig ?? {});
  return withIterAgents(lib, () => runGraphInner(opts));
}

async function runGraphInner(opts: RunOptions3): Promise<RunResult3> {
  const mode = opts.mode ?? 'live';
  const tape = new Tape(mode, opts.recorded ?? [], opts.onEvent);
  const trace: StepTrace3[] = [];
  const task = opts.task ?? {}; const iterConfig = opts.iterConfig ?? {};
  const templates = opts.templates ?? {};
  const maxSteps = opts.maxSteps ?? 100_000;
  const storeCache = new Map<string, StoreHandle>();
  const stack: Frame[] = [];
  const overProgress: Record<string, Record<string, unknown>> = opts.resumeFrom ? JSON.parse(JSON.stringify(opts.resumeFrom.over)) : {};
  let steps = opts.resumeFrom?.steps ?? 0;
  let resumeStack: Frame[] | undefined = opts.resumeFrom ? JSON.parse(JSON.stringify(opts.resumeFrom.stack)) : undefined;
  const restoredStores = opts.resumeFrom?.stores ?? {};
  if (opts.resumeFrom) tape.restoreSeqs(opts.resumeFrom.seqs);

  const state = (): RunState => ({
    version: 1,
    stack: JSON.parse(JSON.stringify(stack)),
    stores: Object.fromEntries([...storeCache.entries()].map(([k, h]) => [k, h.snapshot()])),
    seqs: tape.dumpSeqs(),
    over: JSON.parse(JSON.stringify(overProgress)),
    steps,
  });

  const openGraphStores = (g: V3Graph, instPath: string): Record<string, StoreHandle> => {
    const out: Record<string, StoreHandle> = {};
    for (const n of g.nodes) if (n.kind === 'store') {
      const key = `${instPath}#${n.id}`;
      let h = storeCache.get(key);
      if (!h) {
        h = openStore(n.backend, n.impl, n.params ?? {});
        if (key in restoredStores) h.restore(restoredStores[key]);
        storeCache.set(key, h);
      }
      out[n.id] = h;
    }
    return out;
  };
  const findStore = (sc: XScope | undefined, id: string): StoreHandle | undefined => {
    for (let s = sc; s; s = s.parent) if (s.stores[id]) return s.stores[id];
    return undefined;
  };
  const envOf = (sc: XScope): Env => ({ scope: sc, task, iterConfig });
  const llmFor = (policy: V3Policy | undefined) => {
    if (opts.live?.llm) return opts.live.llm;
    if (opts.live?.rawLlm) return resilientLlm(opts.live.rawLlm, policy?.resilience ?? {});
    return undefined;
  };
  const ctxFor = (sc: XScope, path: string, node: { reads?: string[]; writes?: string[] }, config: Record<string, unknown>, policy: V3Policy | undefined): NodeCtx => {
    const ids = [...new Set([...(node.reads ?? []), ...(node.writes ?? [])])];
    const stores: Record<string, StoreHandle> = {};
    for (const id of ids) { const h = findStore(sc, id); if (h) stores[id] = h; }
    const llm = llmFor(policy);
    const hostExec = opts.live?.exec;
    const exec = opts.fileRunner || hostExec ? (kind: string, req: unknown) => {
      if (kind === 'file-runner') {
        if (!opts.fileRunner) throw new Error('file: runner requires the host to provide fileRunner (executor and isolation config)');
        return opts.fileRunner(req as FileRunnerReq);
      }
      if (!hostExec) throw new Error('no exec backend');
      return hostExec(kind, req);
    } : undefined;
    const live = opts.live || opts.fileRunner ? { ...(opts.live ?? {}), ...(exec ? { exec } : {}), llm: llm ?? (async () => { throw new Error('no llm backend'); }) } : undefined;
    return { path, ports: makePorts(path, tape, mode === 'replay' ? undefined : live, opts.fileRunner ? { fileRunner: (q) => opts.fileRunner!(q as FileRunnerReq) } : undefined), stores, config, files: opts.files,
      get: (p) => getPath(envOf(sc), p), emit: () => {} };
  };
  const bindInputs = (sc: XScope, inputs: Record<string, string | { lit?: unknown }> | undefined) =>
    Object.fromEntries(Object.entries(inputs ?? {}).map(([k, b]) => [k, resolveBinding(envOf(sc), b)]));

  // ── 单个叶子(agent / run)执行一次 ────────────────────────────────────
  const execLeaf = async (n: V3AgentNode | V3RunNode, sc: XScope, path: string, policy: V3Policy | undefined): Promise<Record<string, unknown>> => {
    const inputs = bindInputs(sc, n.inputs);
    const eff = mergePolicy(policy, n.policy);
    try {
      if (n.kind === 'agent') {
        const model = iterConfig.model ?? opts.defaultModel;
        return await runAgent(n, inputs, { ...ctxFor(sc, path, n, {}, eff), policy: eff, args: bindInputs(sc, n.args) }, model == null ? undefined : String(model));
      }
      if (isFileRef(n.impl)) {
        // 进化器新建的 runner:代码文本来自载入的引用文件,交宿主的执行器在隔离环境里跑(经 exec 端口,录制 / 回放同其他外部调用)
        const text = opts.files?.[n.impl];
        if (text === undefined) throw new Error(`file: runner ${n.impl} is not loaded (baseDir must be given when loading the iter)`);
        const req: FileRunnerReq = { ref: n.impl, hash: createHash('sha256').update(text, 'utf8').digest('hex'), lang: fileRunnerLang(n.impl),
          inputs, config: n.config ?? {}, ...(n.sandbox ? { sandbox: n.sandbox } : {}), ...(eff?.resilience?.timeoutMs ? { timeoutMs: eff.resilience.timeoutMs } : {}) };
        const out = await ctxFor(sc, path, n, n.config ?? {}, eff).ports.exec('file-runner', req);
        return { status: 'ok', ...(out && typeof out === 'object' ? out as Record<string, unknown> : { value: out }) };
      }
      const r = resolveRun(n.impl);
      if (!r) throw new Error(`run runner ${n.impl} is not registered`);
      const out = await r.run(inputs, ctxFor(sc, path, n, n.config ?? {}, eff));
      return { status: 'ok', ...out };
    } catch (e) {
      if (isFatalInfra(e)) throw e;   // 环境故障(如存储不足):不让运行带着残缺结果继续
      return { status: 'error', error: String((e as Error)?.message ?? e).slice(0, 500) };   // 约定 3
    }
  };

  // ── over:逐项执行(约定 7) ───────────────────────────────────────────
  const execOver = async (over: V3Over, sc: XScope, path: string, one: (itemScope: XScope, itemPath: string) => Promise<Record<string, unknown>>) => {
    const items = getPath(envOf(sc), over.items);
    if (!Array.isArray(items)) return { status: 'error', error: `over.items ${over.items} is not an array` };
    const done = (overProgress[path] ??= {});
    const conc = Math.max(1, over.concurrency ?? 1);
    const join = over.join ?? 'all';
    const need = join === 'first-k' ? Math.min(over.k ?? 1, items.length) : join === 'quorum' ? Math.floor(items.length / 2) + 1 : items.length;
    const results: (Record<string, unknown> | undefined)[] = items.map((_, i) => done[String(i)] as Record<string, unknown> | undefined);
    const completion: number[] = items.map((_, i) => i).filter((i) => results[i] !== undefined);
    let next = 0; let stopped = false;
    const t0 = Date.now();
    const runOne = async (i: number) => {
      const isc: XScope = { vars: {}, config: {}, parent: sc, item: items[i], index: i, hasItem: true, stores: {}, path: `${path}[${i}]` };
      let p = one(isc, `${path}[${i}]`);
      if (over.itemTimeoutMs) {
        p = Promise.race([p, new Promise<Record<string, unknown>>((res) => setTimeout(() => res({ status: 'timeout' }), over.itemTimeoutMs))]);
      }
      const r = await p;
      if (stopped) return;
      results[i] = r; completion.push(i); done[String(i)] = r;
    };
    const worker = async () => {
      while (!stopped) {
        while (next < items.length && results[next] !== undefined) next++;
        if (next >= items.length) return;
        const i = next++;
        await runOne(i);
        if (join !== 'all' && join !== 'timeout' && completion.length >= need) stopped = true;
        if (join === 'timeout' && over.timeoutMs && Date.now() - t0 > over.timeoutMs) stopped = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, items.length) }, worker));
    // 完成顺序是外部输入:live 录下,replay 用录下的
    let order = completion.slice();
    const ports = makePorts(path, tape, undefined);
    if ((over.order ?? 'index') === 'completion') {
      order = await ports.random('over-order', { n: items.length }, () => completion.slice());
    }
    delete overProgress[path];
    const finalItems = (over.order ?? 'index') === 'completion' ? order.map((i) => results[i]) : results;
    const status = finalItems.every((r) => r && r.status === 'ok') ? 'ok' : finalItems.some((r) => r && r.status === 'ok') ? 'partial' : 'failed';
    return { status, items: finalItems.map((r) => r ?? { status: 'cancelled' }), order };
  };

  // ── check 判定(确定性) ──────────────────────────────────────────────
  const evalCheck = async (n: V3CheckNode, sc: XScope, path: string): Promise<string> => {
    const env = envOf(sc);
    switch (n.eval) {
      case 'route-on': {
        const v = getPath(env, n.var);
        const key = n.map ? (n.map[String(v)] ?? n.default) : (v === undefined ? n.default : String(v));
        if (key === undefined) throw new Error(`route-on: ${n.var}=${JSON.stringify(v)} has no matching route key`);
        return key;
      }
      case 'rule': {
        for (const r of n.rules) if (evalExpr(env, r.when)) return r.key;
        return n.default;
      }
      case 'limit': {
        const h = findStore(sc, n.counter);
        if (!h) throw new Error(`limit: counter store ${n.counter} does not exist`);
        const v = (n.increment ? h.op('add', 1) : h.op('get')) as number;
        const max = typeof n.max === 'number' ? n.max : Number(getPath(env, n.max));
        return v > max ? 'over' : 'under';
      }
      case 'budget': {
        const used = Number(getPath(env, n.used) ?? findStore(sc, n.used)?.op('get') ?? 0);
        const max = typeof n.max === 'number' ? n.max : Number(getPath(env, n.max));
        return used >= max ? 'exhausted' : 'has';
      }
      case 'legacy': {
        const f = resolveLegacyCheck(n.impl);
        if (!f) throw new Error(`legacy check ${n.impl} is not registered`);
        return await f(n.params ?? {}, ctxFor(sc, path, n, n.params ?? {}, undefined));
      }
    }
  };

  // ── 进入子图(开新作用域;store 按实例隔离) ─────────────────────────────
  const enterSubgraph = async (n: V3SubgraphNode, sc: XScope, path: string, policy: V3Policy | undefined, item?: XScope): Promise<Exit> => {
    const body = n.graph ?? templates[n.template!];
    if (!body) return { kind: 'error', terminal: `${path}: template ${n.template} does not exist` };
    const base = item ?? sc;
    const inner: XScope = { vars: {}, config: { ...(n.config ?? {}) }, parent: base, stores: {}, path };
    inner.stores = openGraphStores(body, path);
    return execGraph(body, inner, path, mergePolicy(policy, n.policies));
  };

  const applyRoute = (r: V3Route, n: V3Node, sc: XScope, frame: Frame, path: string): { cursor?: string; exit?: Exit } => {
    if (r === 'done') return { exit: { kind: 'done', terminal: path } };
    if (r === 'return') return { exit: { kind: 'return', terminal: path } };
    if ('escalate' in r) return { exit: { kind: 'escalated', terminal: `${path}→${r.escalate}`, status: r.escalate } };
    if ('return' in r) {
      const set = Object.fromEntries(Object.entries(r.return.set ?? {}).map(([k, b]) => [k, resolveBinding(envOf(sc), b)]));
      return { exit: { kind: 'return', terminal: path, status: r.return.status, set } };
    }
    if (r.limit !== undefined) {
      const k = `${n.id}->${r.to}`;
      const used = frame.edgeUse[k] ?? 0;
      if (used >= r.limit) return { exit: { kind: 'exhausted', terminal: `loop ${r.loop ?? k} limit ${r.limit} exhausted @${path}` } };
      frame.edgeUse[k] = used + 1;
    }
    return { cursor: r.to };
  };

  // ── 一层图的执行循环 ────────────────────────────────────────────────
  async function execGraph(g: V3Graph, sc: XScope, gpath: string, policy: V3Policy | undefined): Promise<Exit> {
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const resumed = resumeStack && resumeStack[0]?.path === gpath ? resumeStack.shift() : undefined;
    const frame: Frame = resumed ?? { path: gpath, cursor: g.entry, vars: sc.vars, edgeUse: {} };
    if (resumed) { sc.vars = frame.vars; }
    if (resumeStack && resumeStack.length === 0) resumeStack = undefined;
    stack.push(frame);
    try {
      for (;;) {
        if (++steps > maxSteps) return { kind: 'error', terminal: `step count exceeded the limit of ${maxSteps}` };
        if (opts.deadlineAt && Date.now() >= opts.deadlineAt) return { kind: 'exhausted', terminal: 'budget:wallClock' };
        const n = byId.get(frame.cursor);
        if (!n) return { kind: 'error', terminal: `${gpath}: node ${frame.cursor} not found` };
        if (n.kind === 'store') return { kind: 'error', terminal: `${gpath}: store ${n.id} cannot be routed to` };
        const path = gpath ? `${gpath}/${n.id}` : n.id;
        opts.onEnter?.(path, n.id, n.kind);
        let route: V3Route | undefined; let routeKey: string | undefined;
        if (n.kind === 'check') {
          try {
            routeKey = await evalCheck(n, sc, path);
          } catch (e) {
            if (isFatalInfra(e)) throw e;
            return { kind: 'return', terminal: path, status: 'error', set: { error: String((e as Error).message) } };
          }
          route = n.on[routeKey];
          if (!route) return { kind: 'error', terminal: `${path}: route key "${routeKey}" returned by check is not in on` };
        } else if (n.kind === 'subgraph') {
          let res: Record<string, unknown>; let exit: Exit | undefined;
          if (n.over) {
            res = await execOver(n.over, sc, path, async (isc, ipath) => {
              const ex = await enterSubgraph(n, sc, ipath, policy, isc);
              if (ex.kind === 'return') return { status: ex.status ?? 'ok', ...(ex.set ?? {}) };
              return { status: ex.kind, terminal: ex.terminal };
            });
          } else {
            exit = await enterSubgraph(n, sc, path, policy);
            if (exit.kind === 'return') res = { status: exit.status ?? 'ok', ...(exit.set ?? {}) };
            else if (exit.kind === 'exhausted') {
              res = { status: 'exhausted', reason: exit.terminal };
              if (!n.onExhausted) { sc.vars[n.id] = res; return exit; }
            } else return exit;
          }
          sc.vars[n.id] = res;
          if (n.over?.gather) writeGather(sc, n.over.gather, res);
          route = exit?.kind === 'exhausted' ? n.onExhausted! : (n.next ?? (gpath ? 'return' : 'done'));
        } else {
          let res: Record<string, unknown>;
          if (n.over) res = await execOver(n.over, sc, path, (isc, ipath) => execLeaf(n, isc, ipath, policy));
          else res = await execLeaf(n, sc, path, policy);
          sc.vars[n.id] = res;
          if (n.over?.gather) writeGather(sc, n.over.gather, res);
          route = n.next ?? (gpath ? 'return' : 'done');
        }
        const cur = sc.vars[n.id] as { status?: string; digest?: unknown } | undefined;
        const st = cur?.status; const dg = typeof cur?.digest === 'string' ? cur.digest : undefined;
        const step: StepTrace3 = { path, node: n.id, kind: n.kind, route: routeDesc(route), ...(routeKey ? { routeKey } : {}), ...(st ? { status: st } : {}), ...(dg ? { digest: dg } : {}) };
        const r = applyRoute(route, n, sc, frame, path);
        if (r.cursor) frame.cursor = r.cursor;
        trace.push(step);
        opts.onStep?.(step, state);
        if (r.exit) return r.exit;
      }
    } finally {
      stack.pop();
    }
  }

  const writeGather = (sc: XScope, storeId: string, res: Record<string, unknown>) => {
    const h = findStore(sc, storeId);
    if (!h) return;
    const items = (res.items as unknown[]) ?? [];
    items.forEach((it, i) => { try { h.op('set', String(i), it); } catch { h.op('append', it); } });
  };

  const root: XScope = { vars: {}, config: {}, stores: {}, path: '' };
  root.stores = openGraphStores(opts.graph, '');
  const exit = await execGraph(opts.graph, root, '', opts.policies);
  return { exit, trace, tape, vars: root.vars, state };
}
