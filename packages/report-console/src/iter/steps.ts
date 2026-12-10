// 单次运行的逐节点进度:把产物目录里的 steps.jsonl(graph-interp 写,graph / enter / exit / end 四类行)
// 折成顶层节点的状态条。子图内部节点归到其顶层节点(另记 subs / subTrace,给前端按执行顺序开窗口);回边重进同一节点累计 visits。
// 时间(ms 时间戳):每个节点最近一次进入 / 退出、累计用时;整次运行的开始(graph 行)与结束(end 行)。

export type StepNodeState = 'pending' | 'running' | 'done' | 'failed';
export interface RunStepSub { id: string; state: StepNodeState; visits: number }
export interface RunStepNode {
  id: string; kind: string; state: StepNodeState; visits: number; lastRoute?: string;
  enteredAt?: number; exitedAt?: number; ms?: number;
  /** 子图内部节点(首次出现顺序)与执行顺序(最近 50 次进入) */
  subs?: RunStepSub[]; subTrace?: string[];
}
export interface RunSteps {
  nodes: RunStepNode[];
  /** 正在执行的顶层节点(最近一次进入、还没退出);结束后为 null */
  current: string | null;
  ended: boolean; released?: boolean; terminal?: string;
  /** 顶层节点的执行顺序(最近 50 次进入) */
  trace?: string[];
  startedAt?: number; endedAt?: number;
}

interface Row { t?: string; path?: string; node?: string; kind?: string; route?: string; at?: string; nodes?: Array<{ id?: unknown; kind?: unknown }>; released?: unknown; terminal?: unknown }

const topOf = (path: string | undefined, node: string | undefined): string | undefined => (path ? path.split('/')[0] : node);
const ms = (at: string | undefined): number | undefined => { const t = at ? Date.parse(at) : NaN; return Number.isFinite(t) ? t : undefined; };
const push = (xs: string[], x: string): void => { xs.push(x); if (xs.length > 50) xs.shift(); };

export function foldSteps(text: string): RunSteps | null {
  const rows: Row[] = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { rows.push(JSON.parse(l) as Row); } catch { /* 正在写的半行 */ }
  }
  const head = rows.find((r) => r.t === 'graph');
  if (!head?.nodes) return null;
  const nodes: RunStepNode[] = head.nodes.filter((n) => typeof n.id === 'string')
    .map((n) => ({ id: n.id as string, kind: typeof n.kind === 'string' ? n.kind : '', state: 'pending' as StepNodeState, visits: 0 }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let current: string | null = null; let last: string | null = null;
  const trace: string[] = [];
  const out: RunSteps = { nodes, current: null, ended: false, trace };
  const started = ms(head.at);
  if (started !== undefined) out.startedAt = started;
  for (const r of rows) {
    const top = topOf(r.path, r.node);
    const n = top ? byId.get(top) : undefined;
    const at = ms(r.at);
    const sub = n && r.path && r.path !== n.id ? r.path.split('/').slice(1).join('/') : null;
    if (r.t === 'enter' && n) {
      if (sub) {
        // 子图内部节点:只说明顶层还在跑;另记它自己的状态与执行顺序
        n.subs ??= []; n.subTrace ??= [];
        let s = n.subs.find((x) => x.id === sub);
        if (!s) { s = { id: sub, state: 'pending', visits: 0 }; n.subs.push(s); }
        s.visits += 1; s.state = 'running';
        push(n.subTrace, sub);
      } else {
        n.visits += 1;
        if (at !== undefined) n.enteredAt = at;
        delete n.exitedAt;
        push(trace, n.id);
      }
      n.state = 'running'; current = n.id; last = n.id;
    } else if (r.t === 'exit' && n) {
      if (sub) {
        const s = n.subs?.find((x) => x.id === sub);
        if (s) s.state = 'done';
      } else {
        n.state = 'done'; if (r.route) n.lastRoute = r.route;
        if (at !== undefined) { n.exitedAt = at; if (n.enteredAt !== undefined) n.ms = (n.ms ?? 0) + Math.max(0, at - n.enteredAt); }
        if (current === n.id) current = null;
      }
    } else if (r.t === 'end') {
      out.ended = true;
      if (at !== undefined) out.endedAt = at;
      if (typeof r.released === 'boolean') out.released = r.released;
      if (typeof r.terminal === 'string') out.terminal = r.terminal;
    }
  }
  if (out.ended) {
    current = null;
    // 没放行:停在最后进入的那个节点上
    if (out.released === false && last) byId.get(last)!.state = 'failed';
    for (const n of nodes) {
      if (n.state === 'running') n.state = 'done';
      for (const s of n.subs ?? []) if (s.state === 'running') s.state = 'done';
    }
  }
  out.current = current;
  return out;
}
