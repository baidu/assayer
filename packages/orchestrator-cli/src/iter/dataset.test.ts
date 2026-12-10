import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseDataset, splitIds, splitDatasetFile, validateRows, writeSplit, readManifest } from './dataset.js';
import { loadTopic } from './v3/topics/index.js';
import { loadIds } from './v3/seed/scheduler.js';

// Dataset split: ratios and remainder, same-seed reproducibility, duplicate check, small-dataset rejection, manifest and loadIds share the same sha check, CLI entry.
const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..');
const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `c-${String(i).padStart(2, '0')}`);

describe('splitIds', () => {
  it('splits by ratio, remainder goes to train; each set keeps original order; same seed reproduces, different seed differs', () => {
    const a = splitIds(ids(25), { train: 0.6, val: 0.2, test: 0.2, seed: 0 });
    expect([a.train.length, a.val.length, a.test.length]).toEqual([15, 5, 5]);
    expect([...a.train, ...a.val, ...a.test].sort()).toEqual(ids(25).sort());
    for (const part of [a.train, a.val, a.test]) expect(part).toEqual([...part].sort());
    expect(splitIds(ids(25), { train: 0.6, val: 0.2, test: 0.2, seed: 0 })).toEqual(a);
    expect(splitIds(ids(25), { train: 0.6, val: 0.2, test: 0.2, seed: 1 })).not.toEqual(a);
    const b = splitIds(ids(10), { train: 1, val: 0, test: 0, seed: 3 });
    expect([b.train.length, b.val.length, b.test.length]).toEqual([10, 0, 0]);
    expect(() => splitIds(ids(5), { train: 0, val: 0, test: 0, seed: 0 })).toThrow(/ratios must sum to > 0/);
  });
});

describe('writeSplit / validateRows', () => {
  const topic = { ...loadTopic('seed'), caseIdField: 'id', caseSchema: [{ id: 'brief', label: 'Requirements', type: 'string' as const }, { id: 'material', label: 'Material', type: 'path' as const, required: false }] };
  const rows = (n: number) => ids(n).map((id) => ({ id, input: { brief: `b-${id}` }, judge: { rubric: 'r' } }));
  it('writes ids + manifest, sha matches loadIds; missing input / duplicate id / small dataset each report their reason', () => {
    const dir = mkdtempSync(join(tmpdir(), 'split-'));
    const ds = join(dir, 'ds.jsonl'); writeFileSync(ds, rows(12).map((r) => JSON.stringify(r)).join('\n') + '\n');
    const m = writeSplit(parseDataset(readFileSync(ds, 'utf8')), topic, { train: 0.5, val: 0.25, test: 0.25, seed: 7 }, join(dir, 'out'), ds);
    expect([m.counts.total, m.counts.train, m.counts.val, m.counts.test]).toEqual([12, 6, 3, 3]);
    expect(readManifest(join(dir, 'out'))).toEqual(m);
    for (const k of ['train', 'val', 'test'] as const) {
      const f = m.files[k]!;
      expect(loadIds(join(dir, 'out', f.file), f.sha256)).toHaveLength(m.counts[k]);
    }
    expect(() => validateRows([{ id: 'x' }], topic)).toThrow(/is missing the input object/);
    expect(() => validateRows([{ id: 'x', input: {} }], topic)).toThrow(/is missing required input brief/);
    expect(() => validateRows([{ id: 'x', input: { brief: 'a' } }, { id: 'x', input: { brief: 'b' } }], topic)).toThrow(/Duplicate dataset id/);
    expect(() => writeSplit(rows(9), topic, { train: 0.6, val: 0.2, test: 0.2, seed: 0 }, join(dir, 'small'), ds)).toThrow(/has only 9 cases/);
    expect(() => parseDataset('{"id":"a"}\nnot json')).toThrow(/Dataset line 2 is not valid JSON/);
  });
  it('CLI: evo iter dataset split prints JSON, ratios are configurable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'split-cli-'));
    const ds = join(dir, 'ds.jsonl'); mkdirSync(join(dir, 't', 'seed'), { recursive: true });
    writeFileSync(ds, Array.from({ length: 10 }, (_, i) => JSON.stringify({ instance_id: `s-${i}` })).join('\n') + '\n');
    const cli = join(REPO, 'packages', 'orchestrator-cli', 'src', 'cli.ts');
    const out = JSON.parse(execFileSync('npx', ['tsx', cli, 'iter', 'dataset', 'split', '--in', ds, '--out', join(dir, 'out'), '--topic', 'seed', '--train', '0.8', '--val', '0', '--test', '0.2', '--json'], { cwd: REPO, encoding: 'utf8' }).trim().split('\n').pop()!);
    expect([out.counts.total, out.counts.train, out.counts.val, out.counts.test]).toEqual([10, 8, 0, 2]);
    expect(out.files.val).toBeNull();
    expect(splitDatasetFile(ds, 'seed', { train: 0.8, val: 0, test: 0.2, seed: 0 }, join(dir, 'out2')).counts).toEqual(out.counts);
    expect(() => splitDatasetFile('/nope.jsonl', 'seed', { train: 1, val: 0, test: 0, seed: 0 }, join(dir, 'o'))).toThrow(/Dataset not found/);
  }, 60_000);
});
