import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPipeline, loadIds, sha256OfIds, acquireRouteLock } from './scheduler.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('evaluation scheduler', () => {
  it('frozen id-list check: sha mismatch refuses to run', async () => {
    const d = await mkdtemp(join(tmpdir(), 'sch-'));
    try {
      await writeFile(join(d, 'ids.txt'), 'a\nb\n');
      expect(loadIds(join(d, 'ids.txt'), sha256OfIds('a\nb\n'))).toEqual(['a', 'b']);
      expect(() => loadIds(join(d, 'ids.txt'), 'deadbeef')).toThrow('does not match the frozen value; refusing to run');
    } finally { await rm(d, { recursive: true, force: true }); }
  });
  it('holdout id lists only run in the final evaluation', async () => {
    await expect(runPipeline([{ exp: 'e', ids: ['x'], holdout: true }], { conc: 1, tail: 0, runCase: async () => {} })).rejects.toThrow('holdout');
    await expect(runPipeline([{ exp: 'e', ids: ['x'], holdout: true }], { conc: 1, tail: 0, final: true, runCase: async () => {} })).resolves.toBeUndefined();
  });
  it('concurrency cap + pipelining: the next run starts when ≤ tail cases remain in the previous one; total in flight ≤ conc + tail', async () => {
    const live = new Map<string, number>(); let peak = 0; const starts: string[] = []; let a1Done = false; let b1WhileA1 = false;
    const dur: Record<string, number> = { 'A:a1': 60, 'A:a2': 10, 'A:a3': 10, 'B:b1': 10, 'B:b2': 10 };
    await runPipeline([{ exp: 'A', ids: ['a1', 'a2', 'a3'] }, { exp: 'B', ids: ['b1', 'b2'] }], {
      conc: 2, tail: 1,
      runCase: async (exp, id) => {
        starts.push(`${exp}:${id}`); live.set(exp, (live.get(exp) ?? 0) + 1);
        if (exp === 'B' && id === 'b1') b1WhileA1 = !a1Done;
        peak = Math.max(peak, [...live.values()].reduce((a, b) => a + b, 0));
        await sleep(dur[`${exp}:${id}`]!); live.set(exp, live.get(exp)! - 1);
        if (exp === 'A' && id === 'a1') a1Done = true;
      },
    });
    expect(starts.slice(0, 2)).toEqual(['A:a1', 'A:a2']);
    // B 在 A 只剩 a1(长尾)在跑时就起了,不等 a1 跑完
    expect(b1WhileA1).toBe(true);
    expect(peak).toBeLessThanOrEqual(3);
  });
  it('route lock: a live holder refuses to run, a released lock can be taken again', async () => {
    const d = await mkdtemp(join(tmpdir(), 'lock-'));
    try {
      const p = join(d, 'r2.lock');
      await writeFile(p, '999999');
      expect(() => acquireRouteLock(p, () => true)).toThrow('only one experiment may run at a time');
      const rel = acquireRouteLock(p, () => false);   // holder is dead → take over
      rel();
      const rel2 = acquireRouteLock(p); rel2();
    } finally { await rm(d, { recursive: true, force: true }); }
  });
});
