// P1:把 ② gate() 的判定翻成「解释器 check 节点该返回的路由键」。
// 不猜键名——按"想去哪"(pass=到下一阶段 / retry=原地 / backTo=某阶段)在节点 on 里反查匹配的键,
// 于是 pipeline 的 gate 词汇与 iter 图的路由键解耦。check runner 用它把 gate 结果接到 runGraph。
import type { IterCheckNode, IterRoute, IterGraph } from '../schemas/iter.js';
import { runGraph, type NodeRunners, type GraphRunResult } from './interpret.js';

/** ② gate 的最小判定:够解释器决定路由即可(ok / 原地重试 / 打回到某阶段字母)。
 *  routeKey:门禁直接给出它想走的 on 键名(verdict-kind,如 'still-crashing')。给了且节点 on 里有就直接用,
 *  不再靠 backTo 目标反查——这样把多节点塌成「一节点 + 多门禁、所有 backTo 都指向它」时路由仍可区分。 */
export interface GateVerdict { ok: boolean; concern?: boolean; backTo?: string; routeKey?: string }

const isTo = (r: IterRoute): r is { to: string; concern?: boolean } => typeof r === 'object' && 'to' in r;
const isRetry = (r: IterRoute): r is { retry: string } => typeof r === 'object' && 'retry' in r;
const isBackTo = (r: IterRoute): r is { backTo: string } => typeof r === 'object' && 'backTo' in r;

/** 按判定在 node.on 里反查路由键;找不到返回 null(调用方应报错,说明图与 gate 对不上)。 */
export function routeKeyForVerdict(node: IterCheckNode, v: GateVerdict): string | null {
  const entries = Object.entries(node.on);
  // 门禁直接给了键名,且节点 on 里确有这个键 → 直接用(不依赖 backTo 目标,支持「所有 backTo 指向同一节点」)。
  if (v.routeKey && Object.prototype.hasOwnProperty.call(node.on, v.routeKey)) return v.routeKey;
  if (v.ok) {
    // pass:带 concern 优先配 concern 分支(如 gate.V 的 pass-with-concerns);否则配前进路由({to} 或 return/done)
    if (v.concern) {
      const c = entries.find(([, r]) => isTo(r) && r.concern);
      if (c) return c[0];
    }
    const fwd = entries.find(([, r]) => (isTo(r) && !r.concern) || r === 'return' || r === 'done');
    return fwd ? fwd[0] : null;
  }
  if (v.backTo) {
    const target = `mod.${v.backTo}`;
    const hit = entries.find(([, r]) => isBackTo(r) && r.backTo === target);
    return hit ? hit[0] : null;
  }
  // 非 pass、非 backTo → 原地重试(gate.V 这类没有 'fail' 键的也按 retry 效果反查)
  const retry = entries.find(([, r]) => isRetry(r));
  return retry ? retry[0] : null;
}

export type ModStage = 'A' | 'B' | 'C' | 'D' | 'V' | 'E' | 'F';
const claimStage = (id: string): ModStage | null => (/^mod\.([A-FV])$/.exec(id)?.[1] as ModStage) ?? null;
const gateStage = (id: string): ModStage | null => (/^mod\.gate\.([A-FV])$/.exec(id)?.[1] as ModStage) ?? null;

/** 解释器驱动的 ② 执行器骨架:claim=产出阶段产物、check=跑门禁返最小判定,均由调用方注入
 *  (真路径注入 computeFacts+stageGate / 底座;测试注入桩)。本函数只负责"按真实 ② 子图把它们接到 runGraph"。 */
export interface ModInterpretDeps {
  subgraph: IterGraph;
  retryBudget: number;
  backtrackBudget: number;
  produceStage: (stage: ModStage) => Promise<void>;
  gateStage: (stage: ModStage) => Promise<GateVerdict>;
}
export async function runModInterpreted(d: ModInterpretDeps): Promise<GraphRunResult> {
  const runners: NodeRunners = {
    claim: async (node) => { const st = claimStage(node.id); if (st) await d.produceStage(st); },
    check: async (node) => {
      const st = gateStage(node.id);
      if (!st) throw new Error(`not a stage ② gate node: ${node.id}`);
      const key = routeKeyForVerdict(node, await d.gateStage(st));
      if (!key) throw new Error(`${node.id}: no matching route key found`);
      return key;
    },
  };
  return runGraph(d.subgraph, runners, { retryBudget: d.retryBudget, backtrackBudget: d.backtrackBudget });
}
