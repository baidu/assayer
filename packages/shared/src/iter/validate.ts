import type { ZodIssue } from 'zod';
import {
  IterSchema, ITER_FORMAT_VERSION, ITER_LEVELS, KNOWN_ARTIFACT_CLASSES,
  type Iter, type IterGraph, type IterNode, type IterRoute, type IterLevel,
} from '../schemas/iter.js';

// 跨字段校验(spec)。zod 只管单字段结构,这里管:版本、图(id/路由/子图/回环/可达)、
// 引用存在性、治理(软评测、held-out 不进回路、硬前置)、档位、策略一致性、editable 禁区。

export interface IterIssue { path: string; message: string; line?: number; column?: number }
export interface IterValidation {
  ok: boolean;
  iter?: Iter;
  errors: IterIssue[];
  warnings: IterIssue[];
  /** 研究档或 lineage 带污点:产物不得被采纳/合入(本期只标记,强制在执行侧)。 */
  ungoverned: boolean;
}
export interface IterValidateOptions {
  /** 检查 registry:// 引用是否存在;不给则只校验格式。 */
  resolver?: (ref: string) => boolean;
}

// ── JSON Pointer 工具(derive.ts 共用) ────────────────────────────────────

export function pointerSegments(p: string): string[] {
  return p === '' || p === '/' ? [] : p.replace(/^\//, '').split('/');
}

/** a 与 b 是否"一方是另一方的前缀"(逐段比,`*` 匹配任一段)——即两者覆盖的区域相交。 */
export function pointersOverlap(a: string, b: string): boolean {
  const x = pointerSegments(a);
  const y = pointerSegments(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] !== '*' && y[i] !== '*' && x[i] !== y[i]) return false;
  }
  return true;
}

/** pattern 是否覆盖 path(pattern 是 path 的前缀或相等,`*` 匹配任一段)。 */
export function pointerCovers(pattern: string, path: string): boolean {
  const x = pointerSegments(pattern);
  const y = pointerSegments(path);
  if (x.length > y.length) return false;
  return x.every((s, i) => s === '*' || s === y[i]);
}

// ── 图遍历 ──────────────────────────────────────────────────────────────

export interface NodeInfo { node: IterNode; ptr: string; graphPtr: string }
interface GraphInfo { graph: IterGraph; ptr: string; parentId: string | null }

function walkGraphs(g: IterGraph, ptr: string, parentId: string | null, graphs: GraphInfo[], nodes: NodeInfo[]): void {
  graphs.push({ graph: g, ptr, parentId });
  g.nodes.forEach((n, i) => {
    const np = `${ptr}/nodes/${i}`;
    nodes.push({ node: n, ptr: np, graphPtr: ptr });
    if ((n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run') && n.subgraph) walkGraphs(n.subgraph, `${np}/subgraph`, n.id, graphs, nodes);
  });
}

/** 全部节点(含子图),按出现顺序;id 重复时保留第一个。 */
export function collectNodes(iter: Iter): Map<string, NodeInfo> {
  const graphs: GraphInfo[] = [];
  const nodes: NodeInfo[] = [];
  walkGraphs(iter.iterator.graph, '/iterator/graph', null, graphs, nodes);
  const m = new Map<string, NodeInfo>();
  for (const n of nodes) if (!m.has(n.node.id)) m.set(n.node.id, n);
  return m;
}

function routesOf(info: NodeInfo): Array<{ ptr: string; route: IterRoute }> {
  const n = info.node;
  if ((n.kind === 'claim' || n.kind === 'agent' || n.kind === 'run')) {
    const rs: Array<{ ptr: string; route: IterRoute }> = [];
    if (n.next !== undefined) rs.push({ ptr: `${info.ptr}/next`, route: n.next });
    if (n.onExhausted !== undefined) rs.push({ ptr: `${info.ptr}/onExhausted`, route: n.onExhausted });
    return rs;
  }
  if (n.kind === 'store') return [];   // store 节点无控制流出口(由邻接节点 reads/writes 访问)
  if (n.kind === 'map') return n.next !== undefined ? [{ ptr: `${info.ptr}/next`, route: n.next }] : [];
  return Object.entries(n.on).map(([k, route]) => ({ ptr: `${info.ptr}/on/${k}`, route }));
}

function routeTarget(r: IterRoute): { kind: 'to' | 'retry' | 'backTo'; target: string } | null {
  if (typeof r !== 'object') return null;
  if ('to' in r) return { kind: 'to', target: r.to };
  if ('retry' in r) return { kind: 'retry', target: r.retry };
  if ('backTo' in r) return { kind: 'backTo', target: r.backTo };
  return null;
}

// ── 冻结区(editable 不得覆盖;derive.ts 复用) ────────────────────────────

const FIXED_FORBIDDEN = [
  '/evaluator', '/governance', '/taskSuite/holdout', '/formatVersion', '/editable', '/optimizer/accept', '/lineage',
];

/** 冻结路径:固定禁区 + product 档 hardPrereqs 引用的检验节点整节点(impl/params/路由都不许动)。 */
export function forbiddenPaths(iter: Iter): string[] {
  const out = [...FIXED_FORBIDDEN];
  if (iter.governance.profile === 'product') {
    const nodes = collectNodes(iter);
    for (const id of iter.governance.hardPrereqs) {
      const info = nodes.get(id);
      if (info) out.push(info.ptr);
    }
  }
  return out;
}

const levelIdx = (l: IterLevel): number => ITER_LEVELS.indexOf(l);

function parseVersion(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 0.x 期 minor 即 breaking:按 major.minor 匹配;1.0 后按 major。 */
export function versionCompatible(v: string, current = ITER_FORMAT_VERSION): boolean {
  const a = parseVersion(v);
  const b = parseVersion(current);
  if (!a || !b) return false;
  // 0.x 期:新读者能读同 major 下更旧的 minor(minor 只做加法,如 0.2.0 新增可选 inputs);更新的 minor 不认
  return b[0] === 0 ? a[0] === 0 && a[1] <= b[1] : a[0] === b[0];
}

function zodPath(i: ZodIssue): string {
  return i.path.length ? '/' + i.path.join('/') : '/';
}

// ── 图检查 ──────────────────────────────────────────────────────────────

function checkGraphs(iter: Iter, err: (p: string, m: string) => void, warn: (p: string, m: string) => void): void {
  const graphs: GraphInfo[] = [];
  const all: NodeInfo[] = [];
  walkGraphs(iter.iterator.graph, '/iterator/graph', null, graphs, all);

  const ids = new Map<string, NodeInfo>();
  for (const n of all) {
    if (ids.has(n.node.id)) err(`${n.ptr}/id`, `duplicate node id "${n.node.id}" (must be unique across the whole graph including subgraphs)`);
    else ids.set(n.node.id, n);
  }

  // 每张图的边:只在同图兄弟节点间连。
  const edgesByGraph = new Map<string, Array<{ from: string; to: string; kind: 'to' | 'retry' | 'backTo' }>>();
  for (const gi of graphs) {
    const siblings = new Set(gi.graph.nodes.map((n) => n.id));
    if (!siblings.has(gi.graph.entry)) err(`${gi.ptr}/entry`, `entry "${gi.graph.entry}" is not a node of this graph`);
    const edges: Array<{ from: string; to: string; kind: 'to' | 'retry' | 'backTo' }> = [];
    const exits = new Set<string>();   // 能离开本图的节点
    for (const n of all.filter((x) => x.graphPtr === gi.ptr)) {
      if (n.node.kind === 'claim' && n.node.next === undefined) err(n.ptr, `claim node "${n.node.id}" has no next (no exit)`);
      if (n.node.kind === 'check' && Object.keys(n.node.on).length === 0) err(`${n.ptr}/on`, `check node "${n.node.id}" has no routes`);
      for (const { ptr, route } of routesOf(n)) {
        if (route === 'return') {
          if (gi.parentId === null) err(ptr, 'the top-level graph cannot return (return is only for a subgraph to hand control back to its parent node)');
          else exits.add(n.node.id);
          continue;
        }
        if (route === 'done' || (typeof route === 'object' && 'escalate' in route)) {
          if (gi.parentId === null) exits.add(n.node.id);
          continue;
        }
        const t = routeTarget(route);
        if (!t) continue;   // rotate:原地换模型
        if (!ids.has(t.target)) err(ptr, `route target "${t.target}" does not exist`);
        else if (!siblings.has(t.target)) err(ptr, `route target "${t.target}" is not in the same graph (use return to leave a subgraph; to enter a subgraph, target its parent node)`);
        else edges.push({ from: n.node.id, to: t.target, kind: t.kind });
      }
    }
    edgesByGraph.set(gi.ptr, edges);

    // 可达:从 entry 出发能到出口(顶层 done/escalate;子图 return)。
    if (siblings.has(gi.graph.entry)) {
      const seen = new Set([gi.graph.entry]);
      const q = [gi.graph.entry];
      while (q.length) {
        const cur = q.shift()!;
        for (const e of edges) if (e.from === cur && !seen.has(e.to)) { seen.add(e.to); q.push(e.to); }
      }
      if (![...seen].some((id) => exits.has(id))) {
        err(gi.ptr, gi.parentId === null ? 'done/escalate is unreachable from entry' : `subgraph (parent "${gi.parentId}") cannot reach return from entry`);
      }
      for (const id of siblings) if (!seen.has(id)) warn(gi.ptr, `node "${id}" is unreachable from entry`);
    }
  }

  // scheduler.loops:回边必须真实存在;loop id 唯一。
  const loops = iter.iterator.scheduler.loops ?? [];
  const covered = new Set<string>();
  const loopIds = new Set<string>();
  loops.forEach((l, i) => {
    const p = `/iterator/scheduler/loops/${i}`;
    if (loopIds.has(l.id)) err(`${p}/id`, `duplicate loop id "${l.id}"`);
    loopIds.add(l.id);
    const from = ids.get(l.from);
    if (!from || !ids.has(l.to)) { err(p, `a node referenced by the loop does not exist (${l.from} → ${l.to})`); return; }
    const edges = edgesByGraph.get(from.graphPtr) ?? [];
    if (!edges.some((e) => e.from === l.from && e.to === l.to)) err(p, `back edge ${l.from} → ${l.to} declared by the loop does not exist in the routes`);
    covered.add(`${l.from}\u0000${l.to}`);
  });

  // 回环有界:去掉 retry/backTo(受预算约束)与 loops 覆盖的边后,剩下的 to 边必须无环。
  for (const gi of graphs) {
    const free = (edgesByGraph.get(gi.ptr) ?? []).filter((e) => e.kind === 'to' && !covered.has(`${e.from}\u0000${e.to}`));
    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    const visit = (u: string): string[] | null => {
      color.set(u, 1); stack.push(u);
      for (const e of free) {
        if (e.from !== u) continue;
        const c = color.get(e.to) ?? 0;
        if (c === 1) return [...stack.slice(stack.indexOf(e.to)), e.to];
        if (c === 0) { const r = visit(e.to); if (r) return r; }
      }
      color.set(u, 2); stack.pop();
      return null;
    };
    for (const n of gi.graph.nodes) {
      if ((color.get(n.id) ?? 0) !== 0) continue;
      const cyc = visit(n.id);
      if (cyc) { err(gi.ptr, `unbounded loop: ${cyc.join(' → ')} (declare it in scheduler.loops or use retry/backTo)`); break; }
    }
  }
}

// ── 语义检查:治理 / 档位 / 策略一致性 / editable ─────────────────────────

function checkSemantics(iter: Iter, err: (p: string, m: string) => void, warn: (p: string, m: string) => void): void {
  const { optimizer: opt, fitness, taskSuite, evaluator, governance: gov, materialization: mat } = iter;
  const nodes = collectNodes(iter);

  if (!(KNOWN_ARTIFACT_CLASSES as readonly string[]).includes(iter.artifact.class)) {
    warn('/artifact/class', `unknown artifact class "${iter.artifact.class}" (allowed, but the execution side needs a matching adapter)`);
  }

  // 硬前置必须指向检验节点。
  if (gov.profile === 'product') {
    gov.hardPrereqs.forEach((id, i) => {
      const n = nodes.get(id);
      if (!n) err(`/governance/hardPrereqs/${i}`, `hard prerequisite "${id}" is not a node in the graph`);
      else if (n.node.kind !== 'check') err(`/governance/hardPrereqs/${i}`, `hard prerequisite "${id}" must be a check node (kind=check)`);
    });
  }

  // 软评测:接受信号来自 judge → 强制 held-out(+ product 档的人审)。
  // judge 当 objective(给分、驱动接受)才算软;judge 只当 constraint(一票否决)只会让接受更难,不开刷分口子。
  // 未标 source 的维按 judge 算(从严)。
  const gating = fitness.dims.filter((d) => d.role !== 'diagnostic');
  if (evaluator.kind === 'deterministic' && gating.some((d) => d.source !== 'deterministic')) {
    err('/fitness/dims', 'evaluator.kind=deterministic, but there are objective/constraint dims with non-deterministic sources (judge/unlabeled)');
  }
  if (!fitness.dims.some((d) => d.role === 'objective')) err('/fitness/dims', 'at least one objective dim is required');
  const soft = evaluator.kind === 'judge'
    || (evaluator.kind === 'mixed' && fitness.dims.some((d) => d.role === 'objective' && d.source !== 'deterministic'));
  if (soft) {
    const researchNoHoldout = gov.profile === 'research' && gov.disabled.includes('holdoutSealed');
    if (!taskSuite.holdout && !researchNoHoldout) {
      err('/taskSuite/holdout', 'acceptance criteria depend on the judge (soft evaluation), so a sealed held-out set is required');
    }
    if (gov.profile === 'product' && gov.humanGate === 'none') {
      err('/governance/humanGate', 'acceptance criteria depend on the judge (soft evaluation), so the product profile must enable the human review gate');
    }
  }
  if (gov.profile === 'product' && !taskSuite.holdout) {
    warn('/governance/gapGate', 'no held-out set, so gapGate cannot be measured (allowed only with deterministic evaluation)');
  }

  // 档位:每级 materialize 与 acceptMin 都须是已声明档;最后一级(决定接受)≥ acceptMin。
  const declared = new Set<IterLevel>();
  mat.levels.forEach((l, i) => {
    if (declared.has(l.level)) err(`/materialization/levels/${i}`, `materialization level ${l.level} is declared twice`);
    declared.add(l.level);
  });
  if (!declared.has(mat.acceptMin)) err('/materialization/acceptMin', `acceptMin ${mat.acceptMin} is not in levels`);
  const maxLevel = [...declared].sort((a, b) => levelIdx(b) - levelIdx(a))[0];
  const stages = opt.evalStages;
  const last = stages.length - 1;
  stages.forEach((s, i) => {
    const p = `/optimizer/evalStages/${i}`;
    if (!declared.has(s.materialize)) err(`${p}/materialize`, `materialization level ${s.materialize} is not in levels`);
    if (s.terminal && i !== last) err(`${p}/terminal`, 'terminal may only be set on the last stage');
    if (s.tasks === 'holdout') {
      if (!taskSuite.holdout) err(`${p}/tasks`, 'holdout is used but taskSuite has no holdout');
      if (i !== last || s.terminal !== true || s.promoteIf !== 'passes-gate' || s.materialize !== maxLevel) {
        err(p, 'the held-out set may only appear in the last stage: terminal=true, promoteIf=passes-gate, highest materialization level (never enters the optimization loop)');
      }
    }
  });
  if (levelIdx(stages[last]!.materialize) < levelIdx(mat.acceptMin)) {
    err(`/optimizer/evalStages/${last}/materialize`, `materialization level ${stages[last]!.materialize} of the last stage, which decides acceptance, is below acceptMin ${mat.acceptMin}`);
  }

  // held-out 不进提议器 / 可观测性。
  opt.propose.readScope?.forEach((r, i) => {
    if (r === 'held-out') err(`/optimizer/propose/readScope/${i}`, 'the proposer must not read the held-out set');
  });
  iter.iterator.observability.persist.forEach((s, i) => {
    if (/hold-?out|held-out/i.test(s)) err(`/iterator/observability/persist/${i}`, 'held-out results must not end up in an observability stream the proposer can read');
  });

  // 策略一致性。
  if (opt.selectParent === 'pareto-weighted' && opt.pool.mode !== 'pool') err('/optimizer/pool/mode', 'pareto-weighted parent selection requires pool semantics');
  if (opt.merge && opt.pool.mode !== 'pool') err('/optimizer/merge', 'merge requires pool semantics (at least two surviving candidates)');
  if (opt.propose.inputs.includes('feedback-text') && fitness.feedback === null) err('/fitness/feedback', 'propose consumes feedback-text, but fitness.feedback is empty');
  if (opt.selectParent === 'thompson-cmp' && opt.archive.cladeFitness !== true) err('/optimizer/archive/cladeFitness', 'thompson-cmp selects parents by subtree scores and requires archive.cladeFitness=true');
  if (opt.propose.inputs.includes('clade-stats') && opt.archive.shape !== 'tree') err('/optimizer/archive/shape', 'clade-stats requires a tree-shaped archive');
  if (opt.archive.frontierType && opt.selectParent !== 'pareto-weighted') warn('/optimizer/archive/frontierType', 'frontierType only takes effect with pareto-weighted');

  // editable 不得覆盖冻结区(含通配展开)。
  const forbidden = forbiddenPaths(iter);
  iter.editable.forEach((e, i) => {
    const hit = forbidden.find((f) => pointersOverlap(e, f));
    if (hit) err(`/editable/${i}`, `"${e}" covers frozen region ${hit}`);
  });
}

function checkRefs(v: unknown, path: string, resolver: (ref: string) => boolean, err: (p: string, m: string) => void): void {
  if (typeof v === 'string') {
    if (v.startsWith('registry://') && !resolver(v)) err(path, `reference does not exist: ${v}`);
  } else if (Array.isArray(v)) {
    v.forEach((x, i) => checkRefs(x, `${path}/${i}`, resolver, err));
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) checkRefs(x, `${path}/${k}`, resolver, err);
  }
}

function checkInputs(iter: Iter, err: (p: string, m: string) => void): void {
  if (!iter.inputs) return;
  const v = parseVersion(iter.formatVersion);
  if (v && v[0] === 0 && v[1] < 2) err('/inputs', `the inputs section only exists from 0.2.0 on; current declaration is ${iter.formatVersion}`);
  const seen = new Set<string>();
  iter.inputs.forEach((x, i) => {
    if (seen.has(x.id)) err(`/inputs/${i}/id`, `duplicate input id: ${x.id}`);
    seen.add(x.id);
  });
}

export function validateIter(input: unknown, opts: IterValidateOptions = {}): IterValidation {
  const errors: IterIssue[] = [];
  const warnings: IterIssue[] = [];
  const err = (path: string, message: string): void => { errors.push({ path, message }); };
  const warn = (path: string, message: string): void => { warnings.push({ path, message }); };

  // 版本先查:不兼容版本的其它字段按本版 schema 解释没有意义。
  const fv = input && typeof input === 'object' ? (input as Record<string, unknown>).formatVersion : undefined;
  if (typeof fv === 'string' && parseVersion(fv) && !versionCompatible(fv)) {
    err('/formatVersion', `format version ${fv} is incompatible with the current ${ITER_FORMAT_VERSION} (during 0.x, major.minor must match)`);
    return { ok: false, errors, warnings, ungoverned: false };
  }

  const parsed = IterSchema.safeParse(input);
  if (!parsed.success) {
    for (const i of parsed.error.issues) err(zodPath(i), i.message);
    return { ok: false, errors, warnings, ungoverned: false };
  }
  const iter = parsed.data;

  checkGraphs(iter, err, warn);
  checkSemantics(iter, err, warn);
  checkInputs(iter, err);
  if (opts.resolver) checkRefs(iter, '', opts.resolver, err);

  const ungoverned = iter.governance.profile === 'research' || iter.lineage?.ungoverned === true;
  return { ok: errors.length === 0, iter: errors.length === 0 ? iter : undefined, errors, warnings, ungoverned };
}
