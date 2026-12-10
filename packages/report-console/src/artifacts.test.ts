import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { fmtSize, imageMime, isImagePath, listRunFiles, readHead, readJsonSafe, resolveSafe, serveImage, IMAGE_MAX_BYTES } from './artifacts.js';

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'evo-console-'));
  await writeFile(join(dir, '01-phase1-statistics.json'), JSON.stringify({ scannedCaseCount: 33 }));
  await writeFile(join(dir, 'broken.json'), '{ "problems": [  // still being written, truncated');
  await mkdir(join(dir, 'process', 'extracted', 'instance_a_result'), { recursive: true });
  await writeFile(join(dir, 'process', 'stage-a.json'), JSON.stringify({ stage: 'A' }));
  return dir;
}

describe('resolveSafe', () => {
  it('Allows relative paths inside base', () => {
    expect(resolveSafe('/tmp/run', 'process/stage-a.json')).toBe('/tmp/run/process/stage-a.json');
  });
  it('Blocks .. escaping the base', () => {
    expect(() => resolveSafe('/tmp/run', '../../etc/passwd')).toThrow(/Path out of bounds/);
  });
  it('Blocks absolute-path escapes', () => {
    expect(() => resolveSafe('/tmp/run', '/etc/passwd')).not.toThrow(); // 前导 / 被剥离,落回 base 内
    expect(resolveSafe('/tmp/run', '/etc/passwd')).toBe('/tmp/run/etc/passwd');
  });
});

describe('readJsonSafe', () => {
  it('Malformed JSON returns null instead of throwing', async () => {
    const dir = await fixture();
    expect(await readJsonSafe(join(dir, 'broken.json'))).toBeNull();
  });
  it('Returns null when the file does not exist', async () => {
    expect(await readJsonSafe('/definitely/not/here.json')).toBeNull();
  });
  it('Valid JSON is read back', async () => {
    const dir = await fixture();
    expect(await readJsonSafe<{ scannedCaseCount: number }>(join(dir, '01-phase1-statistics.json')))
      .toEqual({ scannedCaseCount: 33 });
  });
});

describe('readHead', () => {
  it('Small files are not marked truncated', async () => {
    const dir = await fixture();
    const r = await readHead(join(dir, '01-phase1-statistics.json'));
    expect(r?.truncated).toBe(false);
  });
  it('Truncates and flags when over the limit', async () => {
    const dir = await fixture();
    const big = join(dir, 'big.txt');
    await writeFile(big, 'x'.repeat(5000));
    const r = await readHead(big, 1000);
    expect(r?.truncated).toBe(true);
    expect(r?.text.length).toBe(1000);
    expect(r?.size).toBe(5000);
  });
});

describe('listRunFiles', () => {
  it('Expands process/ one level; directories only get a summary', async () => {
    const dir = await fixture();
    const files = await listRunFiles(dir);
    const rels = files.map((f) => f.rel);
    expect(rels).toContain('01-phase1-statistics.json');
    expect(rels).toContain('process/stage-a.json');
    const extracted = files.find((f) => f.rel === 'process/extracted');
    expect(extracted?.isDir).toBe(true);
    expect(extracted?.entries).toBe(1);
    expect(rels).not.toContain('process/extracted/instance_a_result');  // 不递归展开
  });
});

describe('fmtSize', () => {
  it('Picks the unit by magnitude', () => {
    expect(fmtSize(512)).toBe('512 B');
    expect(fmtSize(2048)).toBe('2.0 KB');
    expect(fmtSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(fmtSize(5.2 * 1024 * 1024 * 1024)).toBe('5.20 GB');
  });
});

describe('Image preview (image-preview-console)', () => {
  it('isImagePath / imageMime: case-insensitive, only common bitmap extensions', () => {
    expect(isImagePath('a/b/compare.PNG')).toBe(true);
    expect(isImagePath('x.jpeg')).toBe(true);
    expect(isImagePath('x.txt')).toBe(false);
    expect(isImagePath('x.svg')).toBe(false);
    expect(imageMime('a.jpg')).toBe('image/jpeg');
    expect(imageMime('A.WebP'.toLowerCase())).toBe('image/webp');
    expect(imageMime('a.txt')).toBeNull();
  });
  it('serveImage: streams with the content-type; returns false for non-images; 413 over the limit', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'fake.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const mk = () => {
      const o = { head: null as unknown, body: [] as Buffer[], ended: '' };
      const res = { writeHead: (...a: unknown[]) => { o.head = a; }, end: (b?: unknown) => { o.ended = String(b ?? ''); }, write: (b: Buffer) => { o.body.push(b); return true; }, emit: () => true, on: () => undefined, once: () => undefined } as unknown as ServerResponse;
      return { res, o };
    };
    const a = mk();
    expect(serveImage(a.res, join(dir, '01-phase1-statistics.json'), 10)).toBe(false);
    expect(serveImage(a.res, join(dir, 'fake.png'), 8)).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(a.o.head).toEqual([200, expect.objectContaining({ 'content-type': 'image/png', 'content-length': '8', 'cache-control': 'max-age=60' })]);
    expect(Buffer.concat(a.o.body)).toHaveLength(8);
    const b = mk();
    expect(serveImage(b.res, join(dir, 'fake.png'), IMAGE_MAX_BYTES + 1)).toBe(true);
    expect((b.o.head as unknown[])[0]).toBe(413);
    expect(b.o.ended).toContain('cannot be previewed');
  });
});
