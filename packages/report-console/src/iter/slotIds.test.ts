import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { slotIterIds } from './slot.js';

let root = '';
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

function slot(issue: string, body: string, ageSec: number): void {
  const d = join(root, 'reports', issue);
  mkdirSync(d, { recursive: true });
  const f = join(d, 'iter-slot.json');
  writeFileSync(f, body);
  const t = new Date(Date.now() - ageSec * 1000);
  utimesSync(f, t, t);
}

describe('slotIterIds', () => {
  it('Deduplicated, most recently updated first, skipping unloaded and broken files', () => {
    root = mkdtempSync(join(tmpdir(), 'slot-ids-'));
    slot('a', JSON.stringify({ id: 'touchstone' }), 300);
    slot('b', JSON.stringify({ id: 'image-seed' }), 10);
    slot('c', JSON.stringify({ id: 'touchstone' }), 5);
    slot('d', JSON.stringify({ id: null }), 1);
    slot('e', '{坏', 1);
    mkdirSync(join(root, 'reports', 'f'), { recursive: true });
    expect(slotIterIds(root)).toEqual(['touchstone', 'image-seed']);
  });
  it('Returns empty when there is no reports directory', () => {
    root = mkdtempSync(join(tmpdir(), 'slot-ids-'));
    expect(slotIterIds(root)).toEqual([]);
  });
});
