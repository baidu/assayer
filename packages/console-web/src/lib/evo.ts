// 进化器展示的纯函数:进度快照 → 代条步骤;Δ 的噪声带标注;图差分的未改段折叠。便于单测。
import { tr, translateLabel } from '../i18n';
import type { LoopStep, LoopSeg } from './loop';
import type { EvoProgress, EvoProgressGen, EvoGraphNode, EvoPhase } from '../api/iter';

export const PHASE_LABEL: Record<EvoPhase, string> = {
  read: 'Read evidence', propose: 'Propose', precheck: 'Pre-check', respond: 'Follow-up', derive: 'Derive', lint: 'Rule check', badAudit: 'Counterexample audit', goldAudit: 'Gold answer audit', evaluate: 'Evaluate', admit: 'Admit', final: 'Final pick',
};
export const GEN_LABEL = (g: string): string => g.replace(/^gen-/, 'g');

/** |Δ| ≤ noise 视为带内(与进化器采纳判据同口径)。 */
export const withinNoise = (d: number, noise?: number | null): boolean => noise != null && Math.abs(d) <= noise;
export const fmtDelta = (d: number, noise?: number | null): string => `${d >= 0 ? '+' : ''}${d.toFixed(2)}${withinNoise(d, noise) ? ' ' + tr('(within noise)') : ' ' + tr('(outside noise)')}`;
export const bandOf = (d: number, noise?: number | null): 'in' | 'out' | null => (withinNoise(d, noise) ? 'in' : 'out');

const stateOf = (g: EvoProgressGen | undefined, cur: boolean): LoopStep['state'] => {
  if (!g) return cur ? 'running' : 'pending';
  if (g.status === 'rejected') return 'failed';
  if (g.status === 'running') return cur ? 'running' : 'pending';
  return 'done';
};

/** 代条:gen-0 … gen-<N> + 终选。没有快照 = 空条(调用方退回按运行态整条着色)。 */
export function evoSteps(p: EvoProgress | null, running: boolean): LoopStep[] {
  if (!p) return [];
  const total = p.maxGens ?? Math.max(1, p.gens.length - 1);   // gens 含 gen-0(种子)
  const byGen = new Map(p.gens.map((g) => [g.gen, g]));
  const steps: LoopStep[] = [];
  for (let k = 0; k <= total; k++) {
    const gid = `gen-${k}`;
    const g = byGen.get(gid);
    const cur = running && p.gen === gid;
    const note = g?.fit != null ? tr('Fitness {0}{1}', g.fit, g.delta != null ? ' ' + tr('· vs parent {0}', fmtDelta(g.delta, p.noise)) : '') : cur ? translateLabel(PHASE_LABEL[p.phase as EvoPhase] ?? p.phase) : g?.status === 'running' ? tr('Unfinished') : '';
    const pi = p.phases.indexOf(p.phase as EvoPhase);
    const segs: LoopSeg[] | undefined = cur && pi >= 0 ? p.phases.map((ph, j) => ({ label: translateLabel(PHASE_LABEL[ph]), state: j < pi ? 'done' : j === pi ? 'running' : '' }) as LoopSeg) : undefined;
    steps.push({ id: gid as LoopStep['id'], label: GEN_LABEL(gid), state: stateOf(g, cur), note, ...(segs ? { segs, segTitle: tr('Phases this generation') } : {}) });
  }
  const finState: LoopStep['state'] = p.final ? 'done' : running ? (p.phase === 'final' ? 'running' : 'pending') : p.phase === 'done' ? 'failed' : 'pending';
  steps.push({ id: 'final' as LoopStep['id'], label: tr('Final pick'), state: finState, note: p.final ? GEN_LABEL(p.final) : p.phase === 'done' ? tr('No final pick') : '' });
  return steps;
}

export type GraphRow = { kind: 'node'; node: EvoGraphNode } | { kind: 'fold'; key: string; nodes: EvoGraphNode[]; first: string; last: string; parent: string | null };

/**
 * 连续未改节点(同一父节点下)折成一行;展开集合里的节点照常单列。
 * 改 / 加 / 删的节点永远单列,折叠只在它们之间发生。
 */
export function foldGraph(nodes: EvoGraphNode[], expanded: ReadonlySet<string>): GraphRow[] {
  const rows: GraphRow[] = [];
  let run: EvoGraphNode[] = [];
  const flush = (): void => {
    if (!run.length) return;
    const allUnchanged = run.every((n) => n.state === 'unchanged');
    const anyExpanded = run.some((n) => expanded.has(n.path));
    if (allUnchanged && !anyExpanded && run.length >= 2) {
      const key = `fold:${run[0]!.path}..${run[run.length - 1]!.path}`;
      rows.push({ kind: 'fold', key, nodes: run, first: run[0]!.id, last: run[run.length - 1]!.id, parent: run[0]!.parent });
    } else for (const n of run) rows.push({ kind: 'node', node: n });
    run = [];
  };
  let lastParent: string | null | undefined = undefined;
  for (const n of nodes) {
    const joinable = n.state === 'unchanged' && !expanded.has(n.path) && lastParent === n.parent && run.length > 0 && run.every((r) => r.state === 'unchanged');
    if (joinable) run.push(n);
    else { flush(); run = [n]; }
    lastParent = n.parent;
    // 改 / 加 / 删的节点自成一行:先把它推出缓冲
    if (n.state !== 'unchanged' || expanded.has(n.path)) flush();
  }
  flush();
  return rows;
}
