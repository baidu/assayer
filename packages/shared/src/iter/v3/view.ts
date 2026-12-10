// 0.3 图的可视化视图:节点 / 边扁平化,子图节点展开;配合运行状态标出"现在跑到哪"。
import type { V3Graph, V3Route } from './schema.js';
import type { RunState } from './interpret.js';

export interface V3ViewNode { id: string; path: string; kind: string; detail: string; parent: string | null }
export interface V3ViewEdge { from: string; to: string; field: string; prim: 'to' | 'to↺' | 'return' | 'done' | 'escalate'; label: string }
export interface V3View { nodes: V3ViewNode[]; edges: V3ViewEdge[]; current?: string[] }

const prim = (r: V3Route): V3ViewEdge['prim'] =>
  r === 'done' ? 'done' : r === 'return' || (typeof r === 'object' && 'return' in r) ? 'return'
    : typeof r === 'object' && 'escalate' in r ? 'escalate' : (r as { loop?: string; limit?: number }).loop || (r as { limit?: number }).limit ? 'to↺' : 'to';

export function viewV3(g: V3Graph, templates: Record<string, V3Graph> = {}, state?: RunState): V3View {
  const nodes: V3ViewNode[] = []; const edges: V3ViewEdge[] = [];
  const walk = (gr: V3Graph, base: string, parent: string | null) => {
    const P = (id: string) => (base ? `${base}/${id}` : id);
    const edge = (from: string, field: string, r: V3Route | undefined) => {
      if (!r) return;
      const to = typeof r === 'object' && 'to' in r ? P(r.to) : prim(r) === 'return' ? `${base || '∎'}↩` : prim(r) === 'done' ? '∎done' : '⚑human';
      const label = typeof r === 'object' && 'to' in r && (r.loop || r.limit) ? `${field} · to ↺${r.loop ? ' ' + r.loop : ''}${r.limit ? ' ≤' + r.limit : ''}` : `${field} · ${prim(r)}`;
      edges.push({ from: P(from), to, field, prim: prim(r), label });
    };
    for (const n of gr.nodes) {
      const detail = n.kind === 'agent' ? `backend=${n.backend}` : n.kind === 'run' ? `${n.category} · ${n.impl}`
        : n.kind === 'check' ? `eval=${n.eval}` : n.kind === 'store' ? `backend=${n.backend}` : n.template ? `template=${n.template}` : 'inline';
      nodes.push({ id: n.id, path: P(n.id), kind: n.kind, detail, parent });
      if (n.kind === 'check') for (const [k, r] of Object.entries(n.on)) edge(n.id, `on[${k}]`, r);
      else if (n.kind !== 'store') {
        edge(n.id, 'next', n.next);
        if (n.kind === 'subgraph') {
          edge(n.id, 'onExhausted', n.onExhausted);
          const body = n.graph ?? (n.template ? templates[n.template] : undefined);
          if (body) walk(body, P(n.id), P(n.id));
        }
      }
    }
  };
  walk(g, '', null);
  const current = state?.stack.map((f) => (f.path ? `${f.path}/${f.cursor}` : f.cursor));
  return { nodes, edges, ...(current ? { current } : {}) };
}
