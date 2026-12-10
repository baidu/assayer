import { describe, expect, it } from 'vitest';
import { getSlotSnapshot, putSlotSnapshot, snapshotRunPart, type SlotSnapshot } from './slotSnapshot';

const snap = (over: Partial<SlotSnapshot> = {}): SlotSnapshot => ({ id: 'touchstone', graph: null, show: null, values: {}, runId: 'ir-a-1', progress: null, steps: null, ...over });

describe('slotSnapshot', () => {
  it('Stored per issue; snapshots without a loaded iter are dropped', () => {
    putSlotSnapshot('i1', snap({ values: { a: '1' } }));
    expect(getSlotSnapshot('i1')?.values).toEqual({ a: '1' });
    putSlotSnapshot('i1', snap({ id: null }));
    expect(getSlotSnapshot('i1')).toBeNull();
  });
  it('Progress is returned only when the runId matches', () => {
    const progress = { gen: 'gen-2' } as unknown as SlotSnapshot['progress'];
    putSlotSnapshot('i2', snap({ progress }));
    expect(snapshotRunPart('i2', 'ir-a-1', 'progress')).toBe(progress);
    expect(snapshotRunPart('i2', 'ir-b-1', 'progress')).toBeNull();
    expect(snapshotRunPart('i2', null, 'progress')).toBeNull();
    expect(snapshotRunPart('nope', 'ir-a-1', 'steps')).toBeNull();
  });
  it('Over the limit, the earliest written snapshot is dropped', () => {
    for (let i = 0; i < 60; i++) putSlotSnapshot(`cap-${i}`, snap());
    expect(getSlotSnapshot('cap-0')).toBeNull();
    expect(getSlotSnapshot('cap-59')).not.toBeNull();
  });
});
