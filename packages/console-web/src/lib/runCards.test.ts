import { describe, expect, it } from 'vitest';
import type { RunSummary } from '../api/iter';
import { placeByTime, runCardEvents, runCardFacts } from './runCards';

const iso = (s: number): string => new Date(s * 1000).toISOString();
const run = (id: string, s: number, e?: number, status: RunSummary['status'] = 'done'): RunSummary => ({ runId: id, iter: 'image-seed', status, startedAt: iso(s), ...(e !== undefined ? { endedAt: iso(e) } : {}) });

describe('runCardEvents', () => {
  it('One start card per run plus an end card when it finishes; ordered by time; the run number follows run order', () => {
    const ev = runCardEvents([run('a', 10, 30), run('b', 40, undefined, 'running')]);
    expect(ev.map((x) => [x.key, x.nth])).toEqual([['a:start', 1], ['a:end', 1], ['b:start', 2]]);
  });
});

describe('placeByTime', () => {
  it('Placed before the first entry dated after it; goes to the end when later than every entry', () => {
    const entries = [{ at: 5 }, { at: 20 }, { at: 50 }];
    const { before, tail } = placeByTime(entries, [{ at: 10, k: 'x' }, { at: 15, k: 'y' }, { at: 60, k: 'z' }]);
    expect([...before.entries()].map(([i, xs]) => [i, xs.map((x) => x.k)])).toEqual([[1, ['x', 'y']]]);
    expect(tail.map((x) => x.k)).toEqual(['z']);
  });
});

describe('runCardFacts', () => {
  it('Key numbers: final pick / test / judge / wall time / tokens', () => {
    expect(runCardFacts({ ...run('a', 0, 1), score: 1, wallSec: 774, tokens: 1669946 })).toEqual(['Judge 1', '13 min', '1670K token']);
    expect(runCardFacts({ ...run('a', 0, 1), final: 'gen-1', testScore: 0.92 })).toEqual(['Final pick gen-1', 'test 0.92']);
  });
});
