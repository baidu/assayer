import { translateLabel } from '../i18n';
// 单次运行逐节点进度 → 对话区上方步骤条(LoopStrip)。纯函数,便于单测。
import type { RunSteps } from '../api/iter';
import type { LoopStep } from './loop';

const KIND_TEXT: Record<string, string> = { agent: 'agent', run: 'Run', check: 'Check', subgraph: 'Subgraph' };

/** 真实图节点逐个成格;回边重进的节点在说明里标 ×N;没走到的节点保持未开始。 */
export function runStepsToLoop(s: RunSteps): LoopStep[] {
  return s.nodes.map((n) => ({
    id: n.id as LoopStep['id'],
    label: n.id,
    state: n.state,
    note: [translateLabel(KIND_TEXT[n.kind] ?? n.kind), n.visits > 1 ? `×${n.visits}` : ''].filter(Boolean).join(' · '),
  }));
}
