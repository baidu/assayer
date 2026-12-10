// P0 等价判据(iter 解释器真闭环):把 pipeline 的 rounds/index.json 与 runGraph 的 StepTrace
// 都规整成 {node, next} 控制流序列 —— 只看"每个阶段过闸后走到哪",绕开两边路由词汇差异,
// 用来验证"解释器驱动 ≡ 现有 pipeline"。词汇映射放这里,是 P0→P2 的验收尺子。
import type { StepTrace } from './interpret.js';

export interface CanonStep { node: string; next: string }

// 修改阶段子图顺序过闸的 pass 目标(A→B→…→F→return)
const PASS_NEXT: Record<string, string> = {
  'mod.A': 'mod.B', 'mod.B': 'mod.C', 'mod.C': 'mod.D', 'mod.D': 'mod.V',
  'mod.V': 'mod.E', 'mod.E': 'mod.F', 'mod.F': 'return',
};

/** pipeline 落盘的一轮(logs/<id>/rounds/index.json 的元素;字段可选,兼容历史) */
export interface PipelineRound {
  stage: string; result?: string; attempt?: number;
  verdict?: string; backTo?: string; reviewRoute?: string; codeRoute?: string;
}

/** pipeline rounds → 规整控制流:backTo 优先;pass 走顺序目标;其余按 gate fail 原地重试 */
export function pipelineToCanon(rounds: readonly PipelineRound[]): CanonStep[] {
  return rounds.map((r) => {
    const node = `mod.${r.stage}`;
    const next = r.backTo ? `backTo:mod.${r.backTo}`
      : r.result === 'pass' ? (PASS_NEXT[node] ?? `?:${r.stage}`)
      : `retry:${node}`;
    return { node, next };
  });
}

// runGraph StepTrace.route 形如 'to:mod.B' / 'backTo:mod.E' / 'retry:mod.A' / 'return' / 'to:mod.E(concern)'。
// 一节点形(② 塌成 modify + mod.gate.X):pass 目标是 'to:mod.gate.Y'(归一成 mod.Y);返工都是 'backTo:modify',
// 逻辑目标靠 routeKey 还原 —— 跨阶段打回查 CROSS_BACK,其余(fail/premise-mismatch/unrouted-denial)=同阶段重做。
const CROSS_BACK: Record<string, string> = {
  'motive-refuted': 'D', 'root-cause-wrong': 'A', 'patch-wrong': 'D',
  'criteria-failed': 'C', 'still-crashing': 'A', 'repro-wrong': 'E',
};
// mod.gate.X → mod.X(门禁节点归一到逻辑阶段);非 gate 节点原样
const normNode = (n: string): string => n.replace(/^mod\.gate\./, 'mod.');

function routeToNext(route: string, gateStage: string, routeKey?: string): string {
  const r = route.replace(/\(concern\)$/, '');
  if (r === 'return' || r === 'done') return 'return';
  if (r.startsWith('to:')) return normNode(r.slice(3));
  if (r.startsWith('retry:')) return `retry:${normNode(r.slice(6))}`;
  if (r.startsWith('backTo:')) {
    const target = r.slice(7);
    if (target === 'modify') {
      const cross = routeKey ? CROSS_BACK[routeKey] : undefined;
      return cross ? `backTo:mod.${cross}` : `retry:mod.${gateStage}`;
    }
    return `backTo:${normNode(target)}`;
  }
  return r;
}

/** runGraph 轨迹 → 规整控制流:每个 check 节点(mod.gate.X)按其路由产出 {mod.X, next};一节点形的 modify 回边靠 routeKey 还原。
 *  mod.gate.F 的 adjudicate(转交裁决)是纯转发,跳过;真正的 F 去向由 mod.disc.F 节点产出,归一成 mod.F 的路由。 */
export function graphTraceToCanon(trace: readonly StepTrace[]): CanonStep[] {
  const out: CanonStep[] = [];
  for (const s of trace) {
    if (s.kind !== 'check') continue;
    if (s.node === 'mod.gate.F' && s.routeKey === 'adjudicate') continue;   // 转交 mod.disc.F,非 F 终局判定
    if (s.node === 'mod.disc.F') { out.push({ node: 'mod.F', next: routeToNext(s.route, 'F', s.routeKey) }); continue; }
    const m = /^mod\.gate\.([A-FV])$/.exec(s.node);
    if (m) out.push({ node: `mod.${m[1]}`, next: routeToNext(s.route, m[1]!, s.routeKey) });
  }
  return out;
}

export interface CanonDiff { equal: boolean; at?: number; a?: CanonStep; b?: CanonStep; len?: [number, number] }

/** 控制流逐步比对:第一处不同即返回;长度不同也算不等 */
export function compareCanon(a: readonly CanonStep[], b: readonly CanonStep[]): CanonDiff {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i]!.node !== b[i]!.node || a[i]!.next !== b[i]!.next) return { equal: false, at: i, a: a[i], b: b[i] };
  }
  if (a.length !== b.length) return { equal: false, at: n, len: [a.length, b.length] };
  return { equal: true };
}
