import { tr } from '../../i18n';
import { useMemo } from 'react';
import type { GraphView, GraphViewEdge } from '../../api/iter';

// 手写 SVG 工作流图(不引图库):竖向排布节点,前向边实线、回边(loop/retry/backTo/rotate/return/escalate 或指向上方)
// 右侧红色虚线贝塞尔 + label。终止伪节点(∎done / ↩parent / ⚑*)作为边的靶点追加在末尾。

const ROLE_COLOR: Record<string, string> = {
  analyze: '#0ea5e9', modify: '#6366f1', test: '#10b981', review: '#f59e0b',
};
const BW = 248, BH = 54, GY = 96, X = 48, TOP = 28, RIGHT = 150;

export type TerminalKind = 'done' | 'failed' | 'blocked' | null;

interface Props { graph: GraphView; activeId?: string | null; terminal?: TerminalKind }

const isBack = (e: GraphViewEdge, from: number, to: number): boolean =>
  !!e.loop || from >= to || e.kind === 'retry' || e.kind === 'backTo' || e.kind === 'rotate' || e.kind === 'return' || e.kind === 'escalate';

export function WorkflowGraph({ graph, activeId, terminal }: Props): JSX.Element {
  const layout = useMemo(() => {
    const ids = graph.nodes.map((n) => n.id);
    const idSet = new Set(ids);
    // 边里出现、但不在节点列表的靶点 = 伪终止节点,追加到末尾
    const pseudo: string[] = [];
    for (const e of graph.edges) if (!idSet.has(e.to) && !pseudo.includes(e.to)) pseudo.push(e.to);
    const order = [...ids, ...pseudo];
    const idx: Record<string, number> = {};
    order.forEach((id, i) => { idx[id] = i; });
    return { order, pseudoStart: ids.length, idx };
  }, [graph]);

  const yTop = (i: number): number => TOP + i * GY;
  const yMid = (i: number): number => TOP + i * GY + BH / 2;
  const height = TOP * 2 + layout.order.length * GY;
  const width = X + BW + RIGHT;

  const doneGreen = terminal === 'done';
  const failRed = terminal === 'failed' || terminal === 'blocked';

  return (
    <svg className="wf-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={tr('iter workflow graph')}>
      <defs>
        <marker id="wf-arr" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
          <path d="M0,0 L8,3 L0,6 Z" fill="#94a3b8" />
        </marker>
        <marker id="wf-arb" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
          <path d="M0,0 L8,3 L0,6 Z" fill="#ef4444" />
        </marker>
      </defs>
      {graph.edges.map((e, i) => {
        const a = layout.idx[e.from]; const b = layout.idx[e.to];
        if (a == null || b == null) return null;
        if (!isBack(e, a, b)) {
          const x = X + BW / 2;
          return <path key={`e${i}`} d={`M${x},${yTop(a) + BH} L${x},${yTop(b)}`} stroke="#94a3b8" fill="none" markerEnd="url(#wf-arr)" />;
        }
        const xr = X + BW; const cx = xr + 100;
        const ya = yMid(a); const yb = yMid(b);
        return (
          <g key={`e${i}`}>
            <path d={`M${xr},${ya} C${cx},${ya} ${cx},${yb} ${xr},${yb}`} stroke="#ef4444" strokeDasharray="5 4" fill="none" markerEnd="url(#wf-arb)" />
            {e.label ? <text className="wf-edge-label" x={cx + 6} y={(ya + yb) / 2}>{e.label}{e.loop && e.loop !== e.kind ? ` · ${e.loop}` : ''}</text> : null}
          </g>
        );
      })}
      {layout.order.map((id, i) => {
        const node = graph.nodes[i];
        const pseudo = i >= layout.pseudoStart;
        const role = node?.kind === 'claim' ? node.role : '';
        const color = pseudo ? '#64748b' : (ROLE_COLOR[role] ?? '#475569');
        const active = id === activeId;
        const isDoneNode = pseudo && id.includes('done');
        const stroke = isDoneNode && doneGreen ? '#10b981' : active && failRed ? '#ef4444' : active ? '#6366f1' : color;
        const sw = (active || (isDoneNode && doneGreen)) ? 3 : 2;
        const w = pseudo ? 120 : BW;
        return (
          <g key={id}>
            <rect className={`wf-node${active ? ' wf-active' : ''}`} x={X} y={yTop(i)} width={w} height={BH} rx={10}
              fill={pseudo ? 'var(--surface-2)' : 'var(--surface)'} stroke={stroke} strokeWidth={sw} strokeDasharray={pseudo ? '4 3' : undefined} />
            {!pseudo ? <rect x={X} y={yTop(i)} width={6} height={BH} rx={3} fill={color} /> : null}
            <text className="wf-node-id" x={X + 16} y={yTop(i) + 22}>{id}</text>
            {!pseudo ? <text className="wf-node-sub" x={X + 16} y={yTop(i) + 40}>{node?.kind}{role ? ` · ${role}` : ''}</text> : null}
          </g>
        );
      })}
    </svg>
  );
}
