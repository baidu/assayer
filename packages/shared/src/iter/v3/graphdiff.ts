// 两份 0.3 图的节点级差分:进化每一代的候选 iter 相对亲代改了哪些节点。
// 节点身份 = viewV3 的 path(含模板调用点);同 path 的原始节点 JSON 规范形不同 = changed,只在候选 = added,只在亲代 = removed。
// 删掉的节点保留在列表里(取它在亲代里前一个仍在候选里的节点之后),前端画成虚线幽灵;边用候选的 + 亲代里碰到被删节点的。
import { viewV3, type V3ViewEdge, type V3ViewNode } from './view.js';
import type { V3Graph } from './schema.js';

export type NodeState = 'changed' | 'added' | 'removed' | 'unchanged';
export interface GraphDiffNode extends V3ViewNode { state: NodeState }
export interface GraphDiff { nodes: GraphDiffNode[]; edges: V3ViewEdge[]; changed: string[]; added: string[]; removed: string[]; total: number }

const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;

/** 扁平化时顺带记每个 path 的原始节点(与 viewV3 同样的遍历顺序与路径规则)。 */
function rawByPath(g: V3Graph, templates: Record<string, V3Graph>): Map<string, unknown> {
  const m = new Map<string, unknown>();
  const walk = (gr: V3Graph, base: string): void => {
    const P = (id: string): string => (base ? `${base}/${id}` : id);
    for (const n of gr.nodes) {
      m.set(P(n.id), canon(n));
      if (n.kind === 'subgraph') { const body = n.graph ?? (n.template ? templates[n.template] : undefined); if (body) walk(body, P(n.id)); }
    }
  };
  walk(g, '');
  return m;
}

/** changedFiles:iter 目录里改过的引用文件(相对 iter 目录,如 prompts/produce.md);节点 JSON 本身没变、但引用了其中某个文件(file:<路径>)的也算 changed */
export function diffGraphs(cand: { graph: V3Graph; templates: Record<string, V3Graph> }, parent: { graph: V3Graph; templates: Record<string, V3Graph> }, changedFiles: readonly string[] = []): GraphDiff {
  const cv = viewV3(cand.graph, cand.templates);
  const pv = viewV3(parent.graph, parent.templates);
  const cr = rawByPath(cand.graph, cand.templates);
  const pr = rawByPath(parent.graph, parent.templates);
  const changed: string[] = []; const added: string[] = []; const removed: string[] = [];
  const stateOf = new Map<string, NodeState>();
  for (const n of cv.nodes) {
    const p = pr.get(n.path);
    const raw = JSON.stringify(cr.get(n.path));
    const st: NodeState = p === undefined ? 'added' : JSON.stringify(p) !== raw || changedFiles.some((f) => raw.includes(`"file:${f}"`)) ? 'changed' : 'unchanged';
    stateOf.set(n.path, st);
    if (st === 'added') added.push(n.path); else if (st === 'changed') changed.push(n.path);
  }
  const parentNodes = pv.nodes.filter((n) => !stateOf.has(n.path));
  for (const n of parentNodes) { stateOf.set(n.path, 'removed'); removed.push(n.path); }
  // 候选顺序;被删节点插到亲代顺序里它前面最近的、仍在候选里的节点之后(没有就放最前)
  const nodes: GraphDiffNode[] = [];
  const parentOrder = pv.nodes.map((n) => n.path);
  const insertAfter = new Map<string, V3ViewNode[]>();   // 候选 path → 它后面要补的幽灵节点
  const lead: V3ViewNode[] = [];
  for (const n of parentNodes) {
    let i = parentOrder.indexOf(n.path) - 1;
    while (i >= 0 && !stateOf.has(parentOrder[i]!)) i--;
    if (i < 0) lead.push(n);
    else { const k = parentOrder[i]!; insertAfter.set(k, [...(insertAfter.get(k) ?? []), n]); }
  }
  for (const n of cv.nodes) {
    nodes.push({ ...n, state: stateOf.get(n.path)! });
    for (const g of insertAfter.get(n.path) ?? []) nodes.push({ ...g, state: 'removed' });
  }
  if (lead.length) nodes.unshift(...lead.map((g) => ({ ...g, state: 'removed' as const })));
  const edges = [...cv.edges, ...pv.edges.filter((e) => stateOf.get(e.from) === 'removed' || stateOf.get(e.to) === 'removed')];
  return { nodes, edges, changed, added, removed, total: nodes.length };
}
