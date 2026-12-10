import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarizeRun } from './runSummary.js';
import { readSlot, writeSlot } from './slot.js';

describe('summarizeRun', () => {
  it('Single run: judge score, tokens, wall clock; compare.png is preferred as the thumbnail', () => {
    const out = mkdtempSync(join(tmpdir(), 'rsum-'));
    mkdirSync(join(out, 'artifact'));
    for (const f of ['a.png', 'compare.png', 'notes.txt']) writeFileSync(join(out, 'artifact', f), 'x');
    writeFileSync(join(out, 'result.json'), JSON.stringify({ released: true, selfScore: 0.9, efficiency: { wallSec: 774, tokens: { total: 1669946 } } }));
    expect(summarizeRun({ runId: 'ir-1', iter: 'image-seed', status: 'done', startedAt: 's', endedAt: 'e', outDir: out }))
      .toEqual({ runId: 'ir-1', iter: 'image-seed', status: 'done', startedAt: 's', endedAt: 'e', score: 0.9, wallSec: 774, tokens: 1669946, image: 'artifact/compare.png' });
  });
  it('Blocked: carries a one-line reason; evolver runs carry the final pick and test score', () => {
    const out = mkdtempSync(join(tmpdir(), 'rsum-'));
    writeFileSync(join(out, 'result.json'), JSON.stringify({ released: false, blockedReason: 'Self-test failed\nDetails…' }));
    writeFileSync(join(out, 'progress.json'), JSON.stringify({ final: 'gen-2', test: { meanScore: 0.92 } }));
    const s = summarizeRun({ runId: 'ir-2', iter: 'x', status: 'blocked', startedAt: 's', outDir: out, result: { detail: 'Run blocked' } });
    expect([s.reason, s.final, s.testScore]).toEqual(['Self-test failed\nDetails…', 'gen-2', 0.92]);
  });
  it('No artifact directory: only the fields from the record', () => {
    expect(summarizeRun({ runId: 'ir-3', iter: 'x', status: 'interrupted', startedAt: 's', result: { detail: 'Console restarted\n…' } })).toMatchObject({ status: 'interrupted', reason: 'Console restarted' });
  });
});

describe('Slot run history', () => {
  it('Each write appends the new runId to runs (deduplicated, at most 20); kept after unloading; pipeline-style runIds (runId=issueId) are excluded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'slot-runs-'));
    const w = (runId: string | null, id: string | null = 'image-seed'): void => { writeSlot(root, 'c1', { id, values: {}, runId, updatedAt: '' }); };
    w('ir-a'); w('ir-a'); w('ir-b'); w('c1'); w(null, null);
    expect((await readSlot(root, 'c1')).runs).toEqual(['ir-a', 'ir-b']);
    for (let i = 0; i < 25; i++) w(`ir-${i}`);
    const runs = (await readSlot(root, 'c1')).runs!;
    expect([runs.length, runs.at(-1)]).toEqual([20, 'ir-24']);
  });
});
