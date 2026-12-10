import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { routeLockBusy } from './routes.js';

describe('Route lock occupancy check', () => {
    const dir = (): string => mkdtempSync(join(tmpdir(), 'assayer-lock-'));
    it('A live process in the lock = occupied', () => {
        const d = dir();
        writeFileSync(join(d, '_touchstone.lock'), '12345\n');
        expect(routeLockBusy(d, () => true)).toEqual({ lock: '_touchstone.lock', pid: 12345 });
        rmSync(d, { recursive: true, force: true });
    });
    it('Holding process dead / no lock = not occupied (the CLI takes over the stale lock itself)', () => {
        const d = dir();
        writeFileSync(join(d, '_touchstone.lock'), '12345');
        expect(routeLockBusy(d, () => false)).toBeNull();
        rmSync(d, { recursive: true, force: true });
        expect(routeLockBusy(join(d, 'missing'), () => true)).toBeNull();
    });
});
