// open-dir-project:字段 → 参数映射(iter 声明 inputs 的非代码管线)。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inputArgs } from './routes.js';
import { readSlot, writeSlot, iterRunRef, type IterSlotState } from './slot.js';
import type { IterInputView } from './cli.js';

const defs: IterInputView[] = [
  { id: 'trainset', label: 'Training set', kind: 'path', required: true, flag: '--trainset' },
  { id: 'valset', label: 'Validation set', kind: 'path', flag: '--valset' },
  { id: 'maxMetricCalls', label: 'Count', kind: 'number', default: 12, flag: '--max-metric-calls' },
];

describe('inputArgs (fields → task arguments)', () => {
  it('Builds --<flag> <value> in declaration order; missing required fields (no value, no default) are listed; defaults fill in', () => {
    expect(inputArgs(defs, { trainset: '/tmp/t.jsonl', valset: '/tmp/v.jsonl' })).toEqual({
      args: ['--trainset', '/tmp/t.jsonl', '--valset', '/tmp/v.jsonl', '--max-metric-calls', '12'],
      missing: [],
    });
    const miss = inputArgs(defs, {});
    expect(miss.args).toEqual(['--max-metric-calls', '12']);
    expect(miss.missing).toEqual(['trainset (Training set)']);
    expect(inputArgs(defs, { trainset: '/tmp/t.jsonl', maxMetricCalls: 6 }).args).toEqual(['--trainset', '/tmp/t.jsonl', '--max-metric-calls', '6']);
  });
});

describe('writeSlot invariant: id=null ⇒ runId=null', () => {
  it('Unloading (id=null) clears a leftover runId; runId is kept while still loaded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'slot-'));
    writeSlot(root, 'i1', { id: 'gepa', values: {}, runId: 'ir-1', updatedAt: '' });
    expect((await readSlot(root, 'i1')).runId).toBe('ir-1');
    // 卸载只传 id=null、没传 runId:不变量应把 runId 一起清掉
    const after = writeSlot(root, 'i1', { id: null, values: {}, runId: 'ir-1', updatedAt: '' });
    expect(after.runId).toBeNull();
    expect((await readSlot(root, 'i1')).runId).toBeNull();
  });

  it('Instance reference (instancePath/baseCoreHash): kept on load, cleared on unload', async () => {
    const root = mkdtempSync(join(tmpdir(), 'slot-'));
    const w = writeSlot(root, 'i2', { id: 'gepa', values: {}, runId: null, instancePath: '/x/.iter/gepa.instance.iter.json', baseCoreHash: 'abc', updatedAt: '' });
    expect(w.instancePath).toBe('/x/.iter/gepa.instance.iter.json');
    expect(w.baseCoreHash).toBe('abc');
    const after = writeSlot(root, 'i2', { id: null, values: {}, runId: null, instancePath: '/x/.iter/gepa.instance.iter.json', baseCoreHash: 'abc', updatedAt: '' });
    expect(after.instancePath).toBeNull();
    expect(after.baseCoreHash).toBeNull();
  });
});

describe('iterRunRef (instance or baseline for the run)', () => {
  const slot = (p: Partial<IterSlotState>): IterSlotState => ({ id: null, values: {}, runId: null, instancePath: null, baseCoreHash: null, updatedAt: '', ...p });
  it('The loaded iter is this one and the instance file exists → use the instance path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iref-'));
    const inst = join(dir, 'gepa.instance.iter.json');
    writeFileSync(inst, '{}');
    expect(iterRunRef(slot({ id: 'gepa', instancePath: inst }), 'gepa')).toBe(inst);
  });
  it('No instance → use the id (run the baseline)', () => {
    expect(iterRunRef(slot({ id: 'gepa', instancePath: null }), 'gepa')).toBe('gepa');
  });
  it('Instance file no longer exists (after unload / save) → use the id', () => {
    expect(iterRunRef(slot({ id: 'gepa', instancePath: '/no/such/gepa.instance.iter.json' }), 'gepa')).toBe('gepa');
  });
  it('The slot holds a different iter (id mismatch) → use the passed id and do not misuse the instance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'iref-'));
    const inst = join(dir, 'gepa.instance.iter.json');
    writeFileSync(inst, '{}');
    expect(iterRunRef(slot({ id: 'gepa', instancePath: inst }), 'dgm')).toBe('dgm');
  });
});
