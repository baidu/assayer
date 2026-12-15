// 载入 iter 后对话区上方的一行活动条(console-polish 12.3):在做什么 · 第几步 / 第几代 · 已用多久。纯函数,便于单测。
import { tr, translateLabel } from '../i18n';
import type { EvoProgress, RunSteps } from '../api/iter';
import { PHASE_LABEL } from './evo';

export interface ActivityIn {
  evolve: boolean; running: boolean; restarted: boolean;
  terminal: 'done' | string | null; interrupted: boolean; planned: boolean;
  progress: EvoProgress | null; steps: RunSteps | null;
  /** 运行记录里的开始 / 结束(ms);没有就退回 steps 里的 */
  startedAt: number | null; endedAt: number | null;
  /** 节点 id → 人话标签 */
  label?: (id: string) => string;
  now?: number;
}
export interface Activity { text: string; state: 'idle' | 'running' | 'done' | 'failed' }

/** 精确到秒的用时(活动条每秒刷新):12 秒 / 3 分 12 秒 / 1 小时 5 分 */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
const used = (from: number | null, to: number): string => (from !== null && to >= from ? fmtElapsed(to - from) : '');

export function activityLine(a: ActivityIn): Activity {
  const now = a.now ?? Date.now();
  const label = a.label ?? ((id: string) => id);
  const start = a.startedAt ?? a.steps?.startedAt ?? null;
  const end = a.endedAt ?? a.steps?.endedAt ?? null;
  const p = a.progress;
  if (a.running) {
    const parts: string[] = [];
    if (a.evolve && p) {
      const k = Number(p.gen.replace('gen-', ''));
      parts.push(tr('Generation {0}{1}', k, p.maxGens != null ? `/${p.maxGens}` : ''));
      parts.push(p.phase === 'done' ? tr('Wrapping up') : translateLabel(PHASE_LABEL[p.phase as keyof typeof PHASE_LABEL] ?? p.phase));
      if (p.cases) parts.push(tr('Evaluating {0}/{1} cases', p.cases.done, p.cases.total));
    } else if (a.steps?.current) {
      const i = a.steps.nodes.findIndex((n) => n.id === a.steps!.current);
      const n = a.steps.nodes[i];
      parts.push(`${label(a.steps.current)}${n && n.visits > 1 ? tr('(visit {0})', n.visits) : ''}`);
      if (i >= 0) parts.push(tr('Step {0}/{1}', i + 1, a.steps.nodes.length));
    }
    const u = used(start, now);
    if (u) parts.push(tr('Elapsed {0}', u));
    return { text: `${a.restarted ? tr('Running (console was restarted)') : tr('Running')}${parts.length ? ` · ${parts.join(' · ')}` : ''}`, state: 'running' };
  }
  const took = end !== null ? used(start, end) : '';
  if (a.evolve && p?.final) return { text: tr('Completed · final pick {0}{1}', p.final, took ? ' ' + tr('· took {0}', took) : ''), state: 'done' };
  if (a.evolve && p && p.phase === 'done') return { text: tr('Ended · no final pick{0}', took ? ' ' + tr('· took {0}', took) : ''), state: 'failed' };
  if (a.terminal === 'done') return { text: tr('Completed{0}', took ? ' ' + tr('· took {0}', took) : ''), state: 'done' };
  if (a.interrupted) {
    const last = a.steps?.trace?.at(-1);
    return { text: tr('Interrupted{0}; resume from the chat', last ? ' ' + tr('· stopped at {0}', label(last)) : ''), state: 'failed' };
  }
  if (a.planned) return { text: tr('Planned (plan only, nothing executed)'), state: 'idle' };
  return { text: tr('Configure in the right panel to start'), state: 'idle' };
}
