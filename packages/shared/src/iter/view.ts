import type { Iter, IterGraph, IterNode, IterRoute } from '../schemas/iter.js';
import type { V3Graph, V3Route } from './v3/schema.js';

// 可视化数据契约:把 .iter 的图摊成节点 + 边,回边标 loop,供控制台画回流箭头。

export interface GraphViewNode { id: string; kind: 'claim' | 'agent' | 'run' | 'check' | 'store' | 'map'; role: string; parent: string | null }
export interface GraphViewEdge {
  from: string; to: string;
  kind: 'to' | 'retry' | 'backTo' | 'rotate' | 'return' | 'done' | 'escalate';
  label: string; loop?: string;
}
export interface GraphView { nodes: GraphViewNode[]; edges: GraphViewEdge[] }

function routeEdges(nodeId: string, label: string, route: IterRoute): GraphViewEdge[] {
  const ln = typeof route === 'object' && 'loop' in route ? (route as { loop?: string }).loop : undefined;
  const loop = ln ? { loop: ln } : {};
  if (route === 'done') return [{ from: nodeId, to: '∎done', kind: 'done', label }];
  if (route === 'return') return [{ from: nodeId, to: '↩parent', kind: 'return', label }];
  if ('to' in route) return [{ from: nodeId, to: route.to, kind: 'to', label, ...loop }];
  if ('retry' in route) return [{ from: nodeId, to: route.retry, kind: 'retry', label, ...loop }];
  if ('backTo' in route) return [{ from: nodeId, to: route.backTo, kind: 'backTo', label, ...loop }];
  if ('rotate' in route) return [{ from: nodeId, to: nodeId, kind: 'rotate', label }];
  if ('escalate' in route) return [{ from: nodeId, to: `⚑${route.escalate}`, kind: 'escalate', label }];
  return [];
}

function walk(g: IterGraph, parent: string | null, nodes: GraphViewNode[], edges: GraphViewEdge[]): void {
  for (const n of g.nodes as IterNode[]) {
    nodes.push({ id: n.id, kind: n.kind, role: (n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run') ? n.role : '', parent });
    if ((n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run')) {
      if (n.next) edges.push(...routeEdges(n.id, 'next', n.next));
      if (n.onExhausted) edges.push(...routeEdges(n.id, 'exhausted', n.onExhausted));
      if (n.subgraph) walk(n.subgraph, n.id, nodes, edges);
    } else if (n.kind === 'check') {
      for (const [verdict, route] of Object.entries(n.on)) edges.push(...routeEdges(n.id, verdict, route));
    } else if (n.kind === 'map') {
      if (n.next) edges.push(...routeEdges(n.id, 'next', n.next));
      walk(n.body, n.id, nodes, edges);
    }
    // store:数据节点,无控制流边
  }
}

export function toGraphView(iter: Iter): GraphView {
  const nodes: GraphViewNode[] = [];
  const edges: GraphViewEdge[] = [];
  walk(iter.iterator.graph, null, nodes, edges);

  // 标 loop:回边自带 loop 名优先(回边糖);否则回落 scheduler.loops 的 (from,to)→id;再否则用 kind。
  const loopByEdge = new Map<string, string>();
  for (const l of iter.iterator.scheduler.loops ?? []) loopByEdge.set(`${l.from}\u0000${l.to}`, l.id);
  for (const e of edges) {
    if (e.loop) continue;
    if (e.kind === 'retry' || e.kind === 'backTo' || e.kind === 'rotate') { e.loop = loopByEdge.get(`${e.from}\u0000${e.to}`) ?? e.kind; }
    else if (e.kind === 'to') { const id = loopByEdge.get(`${e.from}\u0000${e.to}`); if (id) e.loop = id; }
  }
  return { nodes, edges };
}

// ── 步骤条视图:给控制台沿用 default 那套横排步骤条用 ──
// archive=line(单线/返工,如默认代码管线)用内环图;archive=tree(种群/档案进化)摊成外环进化循环。
// 否则(知识/机制层算法,内环图只有"跑一次候选",迭代发生在 optimizer)就把【外环进化循环】摊成步骤。

export interface IterStep { id: string; label: string; note?: string; segs?: string[] }

const refTail = (r: string): string => r.split('/').pop() ?? r;
const SELECT_PARENT: Record<string, string> = {
  'single-line': 'single line', 'greedy-rank': 'greedy rank', 'pareto-weighted': 'Pareto frontier',
  'thompson-cmp': 'Thompson/CMP', 'cluster-driven': 'cluster-driven', 'score-child-prop': 'score × child penalty',
};
const ACCEPT: Record<string, string> = { 'absolute-gate': 'absolute gate', 'relative-to-parent': 'better than parent', 'gate-then-relative': 'gate + relative' };

function topClaims(iter: Iter): IterNode[] {
  return (iter.iterator.graph.nodes as IterNode[]).filter((n) => (n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run'));
}

/** 一个步骤(带子图的 claim)下的分段:优先用门禁链(check 节点 `…gate.X` → X,代表各阶段),
 *  否则回落子图里的 claim 子节点 id。前者让 ② 塌成「modify 单 claim + gate 链」后仍展开 A–F 分段(不退化)。 */
function subgraphSegs(sub: IterGraph): string[] {
  const gates = (sub.nodes as IterNode[])
    .filter((n) => n.kind === 'check' && /gate\.[A-Za-z0-9]+$/.test(n.id))
    .map((n) => /gate\.([A-Za-z0-9]+)$/.exec(n.id)![1]!);
  if (gates.length) return gates;
  return (sub.nodes as IterNode[]).filter((n) => (n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run')).map((n) => n.id);
}

/** 把 iter 摊成横排步骤。archive=line(单线/返工,如默认代码管线、ppt)→ 用内环图;
 *  archive=tree(种群/档案进化,如 gepa/dgm/hgm)→ 摊成外环进化循环(迭代真正发生的地方,内环图作小格)。 */
export function iterLoopSteps(iter: Iter): IterStep[] {
  const top = topClaims(iter);
  if (iter.optimizer.archive.shape !== 'tree') {
    const steps: IterStep[] = top.map((n) => {
      const kids = (n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run') && n.subgraph ? subgraphSegs(n.subgraph) : [];
      return { id: n.id, label: n.id, ...((n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run') && n.role ? { note: n.role } : {}), ...(kids.length ? { segs: kids } : {}) };
    });
    steps.push({ id: '∎result', label: 'verdict' });
    return steps;
  }
  // 外环进化循环(gepa/dgm/hgm 这类):迭代发生在 optimizer;内环图(产一个候选)作「运行候选」小格
  const o = iter.optimizer;
  const runSegs = top.map((n) => n.id);
  const evalSegs = (o.evalStages ?? []).map((s) => `${s.name}${typeof s.size === 'number' ? `·${s.size}` : ''}`);
  const steps: IterStep[] = [
    { id: 'select', label: 'select parent', note: SELECT_PARENT[o.selectParent] ?? o.selectParent },
    { id: 'propose', label: 'mutate / propose', note: refTail(o.propose.impl) },
    { id: 'run', label: 'run candidate', note: iter.artifact.class, ...(runSegs.length ? { segs: runSegs } : {}) },
    { id: 'eval', label: 'evaluate', note: refTail(iter.fitness.score), ...(evalSegs.length ? { segs: evalSegs } : {}) },
    { id: 'accept', label: 'accept', note: ACCEPT[o.accept] ?? o.accept },
    { id: 'archive', label: 'archive / select', note: `${o.archive.shape}${o.selection ? ' · ' + o.selection : ''}` },
    { id: '∎result', label: 'emit best', note: 'loop within budget' },
  ];
  return steps;
}

// ── 0.3 图(运行时真正执行的图)的步骤条与流程图 ──
// 包装文件里的 iterator.graph 是手写的概要,节点数与执行的图不同。控制台的步骤条在运行前读包装、运行中读
// steps.jsonl,两边不一致会让步骤条在启动时跳变。由 graph-interp 执行的 iter 用下面两个函数,与运行时的节点清单保持一致。

const V3_STEP_KIND: Record<string, string> = { agent: 'agent', run: 'Run', check: 'Check', subgraph: 'Subgraph' };

/** 顶层步骤,顺序与 steps.jsonl 的 graph 行一致(store 是数据节点,不算步骤;子图算一步)。 */
export function v3LoopSteps(g: V3Graph): IterStep[] {
  return g.nodes.filter((n) => n.kind !== 'store').map((n) => ({ id: n.id, label: n.id, note: V3_STEP_KIND[n.kind] ?? n.kind }));
}

/** 顶层节点与它们之间的控制流边;store 节点照列(没有出边),子图不展开。 */
export function v3GraphView(g: V3Graph): GraphView {
  const nodes: GraphViewNode[] = g.nodes.map((n) => ({ id: n.id, kind: n.kind === 'subgraph' ? 'run' : n.kind, role: n.kind === 'subgraph' ? 'subgraph' : '', parent: null }));
  const edges: GraphViewEdge[] = [];
  const edge = (from: string, label: string, r: V3Route | undefined): void => {
    if (!r) return;
    if (r === 'done') edges.push({ from, to: '∎done', kind: 'done', label });
    else if (r === 'return' || (typeof r === 'object' && 'return' in r)) edges.push({ from, to: '↩parent', kind: 'return', label });
    else if (typeof r === 'object' && 'escalate' in r) edges.push({ from, to: `⚑${r.escalate}`, kind: 'escalate', label });
    else if (typeof r === 'object' && 'to' in r) edges.push({ from, to: r.to, kind: 'to', label, ...(r.loop ? { loop: r.loop } : {}) });
  };
  for (const n of g.nodes) {
    if (n.kind === 'check') for (const [verdict, r] of Object.entries(n.on)) edge(n.id, verdict, r);
    else if (n.kind !== 'store') { edge(n.id, 'next', n.next); if (n.kind === 'subgraph') edge(n.id, 'onExhausted', n.onExhausted); }
  }
  return { nodes, edges };
}

// ── 控制台右栏面板:iter 声明想展示哪些面板,不声明按 artifact.class 兜底 ──
export type ConsolePanel = 'run' | 'progress' | 'files' | 'diff' | 'iter';

/** iter 想在控制台右栏展示的面板。code 类默认复用 S1 那套(运行/进度/文件/Diff);其余默认 iter-run 面板。 */
export function consolePanels(iter: Iter): ConsolePanel[] {
  if (iter.console?.panels) return iter.console.panels;
  return iter.artifact.class === 'code' ? ['run', 'progress', 'files', 'diff'] : ['iter'];
}
