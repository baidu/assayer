import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { cleanName, saveUpload } from './dirUpload.js';

const body = (...parts: string[]): Readable => Readable.from(parts.map((p) => Buffer.from(p)));

describe('cleanName', () => {
  it('Takes only the last path segment; rejects traversal, hidden files, control characters, overlong names', () => {
    expect(cleanName('a.png')).toBe('a.png');
    expect(cleanName('C:\\Users\\x\\Report v2.pdf')).toBe('Report v2.pdf');
    expect(cleanName('../../etc/passwd')).toBe('passwd');
    for (const bad of ['', '.', '..', '../', '.env', 'a\u0000b', 'a:b', 'x'.repeat(201), '  ']) expect(cleanName(bad)).toBeNull();
  });
});

describe('saveUpload', () => {
  it('Writes to the top level of the directory; same-named files are renamed automatically, never overwritten', async () => {
    const d = await mkdtemp(join(tmpdir(), 'upl-'));
    await writeFile(join(d, 'a.txt'), 'old');
    const r1 = await saveUpload(d, 'a.txt', body('he', 'llo'));
    expect(r1).toEqual({ ok: true, name: 'a (1).txt', size: 5, renamed: true });
    const r2 = await saveUpload(d, 'a.txt', body('x'));
    expect(r2).toMatchObject({ ok: true, name: 'a (2).txt' });
    expect(await readFile(join(d, 'a.txt'), 'utf8')).toBe('old');
    expect(await readFile(join(d, 'a (1).txt'), 'utf8')).toBe('hello');
    expect(await saveUpload(d, 'b', body('1'))).toMatchObject({ ok: true, name: 'b', renamed: false });
  });

  it('Aborts over the limit and deletes the partial file', async () => {
    const d = await mkdtemp(join(tmpdir(), 'upl-'));
    const r = await saveUpload(d, 'big.bin', body('12345', '67890'), 6);
    expect(r).toMatchObject({ ok: false, code: 413 });
    expect(await readdir(d)).toEqual([]);
  });

  it('Invalid file name 400, no file is created', async () => {
    const d = await mkdtemp(join(tmpdir(), 'upl-'));
    expect(await saveUpload(d, '.env', body('k=v'))).toMatchObject({ ok: false, code: 400 });
    expect(await readdir(d)).toEqual([]);
  });

  it('A dropped connection (stream error) deletes the partial file', async () => {
    const d = await mkdtemp(join(tmpdir(), 'upl-'));
    const broken = new Readable({ read() { this.push(Buffer.from('abc')); this.destroy(new Error('aborted')); } });
    expect(await saveUpload(d, 'c.txt', broken)).toMatchObject({ ok: false, code: 500 });
    expect(await readdir(d)).toEqual([]);
  });
});
