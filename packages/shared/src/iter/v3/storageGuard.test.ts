import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const statfsMock = vi.hoisted(() => ({ statfs: vi.fn() }));
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  return { ...actual, statfsSync: statfsMock.statfs };
});

import { checkStorage, storageStatus, StorageExceededError } from './storageGuard.js';

afterEach(() => { statfsMock.statfs.mockReset(); });

describe('storage guard: checkStorage', () => {
  it('enough free space: returns the reading for every directory and does not throw', () => {
    statfsMock.statfs.mockReturnValue({ bavail: 1000n, bsize: 2 ** 20 } as never);   // 1000 × 1MiB ≈ 0.98G
    const d = mkdtempSync(join(tmpdir(), 'sg-'));
    try {
      const r = checkStorage([d], 0.5);
      expect(r).toHaveLength(1);
      expect(r[0]!.ok).toBe(true);
      expect(r[0]!.freeGb).toBeCloseTo(1000 / 1024, 5);
      expect(statfsMock.statfs).toHaveBeenCalledWith(d);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('the disk holding the work directory has only 22G free (below 25G) → throws StorageExceededError; the message names the directory and the reading', () => {
    statfsMock.statfs.mockReturnValue({ bavail: 22n * 1024n, bsize: 2 ** 20 } as never);
    const d = mkdtempSync(join(tmpdir(), 'sg-'));
    try {
      let caught: unknown;
      try { checkStorage([d], 25); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(StorageExceededError);
      const e = caught as StorageExceededError;
      expect(e.fatal).toBe(true);
      expect(e.path).toBe(d);
      expect(e.freeGb).toBeCloseTo(22, 5);
      expect(e.message).toContain('Out of storage');
      expect(e.message).toContain('25G');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('several directories: throws on the first one that is short and points at it', () => {
    const d = mkdtempSync(join(tmpdir(), 'sg-'));
    try {
      // 两个子目录都还不存在,取的都是上级目录 d;按调用顺序,第二个目录所在盘不足
      statfsMock.statfs.mockReturnValueOnce({ bavail: 1n << 40n, bsize: 1 } as never).mockReturnValueOnce({ bavail: 1n, bsize: 4096 } as never);
      let caught: unknown;
      try { checkStorage([join(d, 'a'), join(d, 'b')], 1); } catch (e) { caught = e; }
      expect((caught as StorageExceededError).path).toBe(join(d, 'b'));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('a directory that does not exist yet: checks its nearest existing parent', () => {
    statfsMock.statfs.mockReturnValue({ bavail: 1n << 40n, bsize: 1 } as never);
    const d = mkdtempSync(join(tmpdir(), 'sg-'));
    try {
      const r = checkStorage([join(d, 'not-yet', 'deeper')], 1);
      expect(r[0]!.ok).toBe(true);
      expect(r[0]!.at).toBe(d);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('a threshold of 0 or less: no check and no filesystem read', () => {
    const r = checkStorage(['/definitely/not/checked'], 0);
    expect(r).toEqual([]);
    expect(statfsMock.statfs).not.toHaveBeenCalled();
  });

  it('filesystem information unavailable: treated as a failure and thrown; the message states the reason', () => {
    statfsMock.statfs.mockImplementation(() => { throw new Error('EIO'); });
    const d = mkdtempSync(join(tmpdir(), 'sg-'));
    try {
      let caught: unknown;
      try { checkStorage([d], 1); } catch (e) { caught = e; }
      const e = caught as StorageExceededError;
      expect(e).toBeInstanceOf(StorageExceededError);
      expect(e.freeGb).toBeNull();
      expect(e.message).toContain('cannot be checked');
      expect(e.detail).toContain('EIO');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('storageStatus only reads and never throws', () => {
    statfsMock.statfs.mockReturnValue({ bavail: 0n, bsize: 1 } as never);
    const r = storageStatus(['/'], 5);
    expect(r[0]).toMatchObject({ path: '/', ok: false, freeGb: 0 });
  });
});
