import { describe, expect, it } from 'vitest';
import type { EvoProgress, RunSteps } from '../api/iter';
import { activityLine, type ActivityIn } from './activity';

const base: ActivityIn = { evolve: false, running: false, restarted: false, terminal: null, interrupted: false, planned: false, progress: null, steps: null, startedAt: null, endedAt: null };
const steps: RunSteps = {
  nodes: [{ id: 'produce', kind: 'agent', state: 'done', visits: 2 }, { id: 'judge', kind: 'run', state: 'running', visits: 1 }, { id: 'gate', kind: 'check', state: 'pending', visits: 0 }],
  current: 'judge', ended: false, trace: ['produce', 'produce', 'judge'],
};

describe('activityLine', () => {
  it('Single run: current node (plain label) · step k/N · elapsed time', () => {
    const a = activityLine({ ...base, running: true, steps, startedAt: 0, now: 192_000, label: (id) => ({ judge: 'Judge scoring' }[id] ?? id) });
    expect(a).toEqual({ text: 'Running · Judge scoring · Step 2/3 · Elapsed 3m 12s', state: 'running' });
  });
  it('Re-entered node shows its visit count; a console restart is noted', () => {
    const a = activityLine({ ...base, running: true, restarted: true, steps: { ...steps, current: 'produce' } });
    expect(a.text).toBe('Running (console was restarted) · produce(visit 2) · Step 1/3');
  });
  it('Evolver: generation k/N · phase · cases evaluated', () => {
    const p = { gen: 'gen-2', maxGens: 5, phase: 'eval', cases: { done: 5, total: 12, outcomes: {} } } as unknown as EvoProgress;
    expect(activityLine({ ...base, evolve: true, running: true, progress: p }).text).toMatch(/^Running · Generation 2\/5 · .+ · Evaluating 5\/12 cases$/);
  });
  it('Completed / final pick / interrupted / planned / never run', () => {
    expect(activityLine({ ...base, terminal: 'done', startedAt: 0, endedAt: 774_000 })).toEqual({ text: 'Completed · took 12m 54s', state: 'done' });
    expect(activityLine({ ...base, evolve: true, progress: { final: 'gen-1', phase: 'done' } as unknown as EvoProgress }).text).toBe('Completed · final pick gen-1');
    expect(activityLine({ ...base, interrupted: true, steps }).text).toBe('Interrupted · stopped at judge; resume from the chat');
    expect(activityLine({ ...base, planned: true }).state).toBe('idle');
    expect(activityLine(base).text).toBe('Configure in the right panel to start');
  });
});
