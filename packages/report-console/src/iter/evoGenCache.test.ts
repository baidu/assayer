import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEvoGenCache } from './evoGenCache.js';

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

function run(gens: Array<[string, boolean]>): string {
  const out = mkdtempSync(join(tmpdir(), 'evogen-cache-'));
  dirs.push(out);
  for (const [g, settled] of gens) {
    mkdirSync(join(out, 'gens', g), { recursive: true });
    if (settled) writeFileSync(join(out, 'gens', g, 'entry.json'), '{}');
  }
  return out;
}

function counter(): { load: (o: string, g: string) => Promise<unknown>; calls: string[] } {
  const calls: string[] = [];
  return { calls, load: async (_o, g) => { calls.push(g); await new Promise((r) => setTimeout(r, 5)); return { gen: g, n: calls.length }; } };
}

describe('evoGenCache', () => {
  it('An archived generation is not fetched from the CLI a second time; concurrent requests are merged into one', async () => {
    const out = run([['gen-1', true]]);
    const c = counter();
    const cache = createEvoGenCache(c.load);
    const [a, b] = await Promise.all([cache.get(out, 'gen-1'), cache.get(out, 'gen-1')]);
    expect(a).toBe(b);
    await cache.get(out, 'gen-1');
    expect(c.calls).toEqual(['gen-1']);
  });

  it('Refetched after entry.json is rewritten (mtime changes)', async () => {
    const out = run([['gen-1', true]]);
    const c = counter();
    const cache = createEvoGenCache(c.load);
    await cache.get(out, 'gen-1');
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(out, 'gens', 'gen-1', 'entry.json'), later, later);
    await cache.get(out, 'gen-1');
    expect(c.calls).toEqual(['gen-1', 'gen-1']);
  });

  it('Refetched when final_test.json (the test result of the final-pick generation), written after archiving, appears', async () => {
    const out = run([['gen-1', true]]);
    const c = counter();
    const cache = createEvoGenCache(c.load);
    await cache.get(out, 'gen-1');
    writeFileSync(join(out, 'final_test.json'), '{}');
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(out, 'final_test.json'), later, later);
    await cache.get(out, 'gen-1');
    expect(c.calls).toEqual(['gen-1', 'gen-1']);
  });

  it('Short cache for a running generation; refetched after expiry', async () => {
    const out = run([['gen-2', false]]);
    const c = counter();
    const cache = createEvoGenCache(c.load, { runningMs: 20 });
    await cache.get(out, 'gen-2');
    await cache.get(out, 'gen-2');
    expect(c.calls).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 30));
    await cache.get(out, 'gen-2');
    expect(c.calls).toHaveLength(2);
  });

  it('Drops the oldest when over the limit', async () => {
    const out = run([['gen-0', true], ['gen-1', true], ['gen-2', true]]);
    const c = counter();
    const cache = createEvoGenCache(c.load, { cap: 2 });
    for (const g of ['gen-0', 'gen-1', 'gen-2']) await cache.get(out, g);
    await cache.get(out, 'gen-2');
    await cache.get(out, 'gen-0');
    expect(c.calls).toEqual(['gen-0', 'gen-1', 'gen-2', 'gen-0']);
  });

  it('Warm-up computes archived generations serially in generation order, skipping running ones; later requests no longer call the CLI; repeated warm-ups do not queue twice', async () => {
    const out = run([['gen-10', true], ['gen-2', true], ['gen-3', false]]);
    const c = counter();
    let active = 0; let peak = 0;
    const cache = createEvoGenCache(async (o, g) => { active++; peak = Math.max(peak, active); try { return await c.load(o, g); } finally { active--; } });
    await Promise.all([cache.prewarm(out), cache.prewarm(out)]);
    expect(c.calls).toEqual(['gen-2', 'gen-10']);
    expect(peak).toBe(1);
    await cache.get(out, 'gen-2');
    await cache.get(out, 'gen-10');
    expect(c.calls).toHaveLength(2);
  });

  it('A generation failing during warm-up is only logged; warm-up continues with the next', async () => {
    const out = run([['gen-1', true], ['gen-2', true]]);
    const logs: string[] = [];
    const calls: string[] = [];
    const cache = createEvoGenCache(async (_o, g) => { calls.push(g); if (g === 'gen-1') throw new Error('boom'); return {}; }, { log: (m) => logs.push(m) });
    await cache.prewarm(out);
    expect(calls).toEqual(['gen-1', 'gen-2']);
    expect(logs[0]).toContain('gen-1');
  });
});
