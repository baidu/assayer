// 对话上 iter 槽位的页面内快照:切到别的对话再切回来时先用它渲染 iter 卡片 / 代条,随后后台刷新覆盖。
// 只在内存里(刷新页面即清),不进 localStorage。
import type { EvoProgress, GraphView, IterShow, RunSteps } from '../api/iter';

export interface SlotSnapshot {
  id: string | null;
  graph: GraphView | null;
  show: IterShow | null;
  values: Record<string, string>;
  runId: string | null;
  /** 进度 / 逐节点进度只对记下时的 runId 有效 */
  progress: EvoProgress | null;
  steps: RunSteps | null;
}

const snaps = new Map<string, SlotSnapshot>();
const CAP = 50;

export function getSlotSnapshot(issueId: string): SlotSnapshot | null {
  return snaps.get(issueId) ?? null;
}

export function putSlotSnapshot(issueId: string, s: SlotSnapshot): void {
  snaps.delete(issueId);
  if (s.id) snaps.set(issueId, s);   // 没载入 iter 就不留快照(卸载 / 沉淀后切回来不该再闪出旧卡片)
  while (snaps.size > CAP) snaps.delete(snaps.keys().next().value as string);
}

/** 快照里的进度 / 逐节点进度,仅当 runId 对得上 */
export function snapshotRunPart<K extends 'progress' | 'steps'>(issueId: string, runId: string | null, k: K): SlotSnapshot[K] | null {
  const s = snaps.get(issueId);
  return s && runId && s.runId === runId ? s[k] : null;
}
