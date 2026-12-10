import { describe, expect, it } from 'vitest';
import type { RunSteps } from '../api/iter';
import { runStepsToLoop } from './runSteps';

const S: RunSteps = {
  nodes: [
    { id: 'produce', kind: 'agent', state: 'done', visits: 2 },
    { id: 'selfCheck', kind: 'run', state: 'running', visits: 2 },
    { id: 'judge', kind: 'run', state: 'pending', visits: 0 },
  ],
  current: 'selfCheck', ended: false,
};

describe('runStepsToLoop', () => {
  it('One cell per graph node, state copied as is, back-edge visit count goes into the note', () => {
    const l = runStepsToLoop(S);
    expect(l.map((x) => [x.label, x.state])).toEqual([['produce', 'done'], ['selfCheck', 'running'], ['judge', 'pending']]);
    expect(l[0]!.note).toBe('agent · ×2');
    expect(l[2]!.note).toBe('Run');
  });
});
