import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readHead } from './artifacts.js';
import { listDirLevel } from './iter/routes.js';

// Directory chat "Files" page: level-by-level browsing (confined to the project directory) and segmented reading of large text
describe('listDirLevel', () => {
  const root = mkdtempSync(join(tmpdir(), 'dirlevel-'));
  mkdirSync(join(root, 'imgs', 'deep'), { recursive: true });
  mkdirSync(join(root, 'node_modules'));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'a.txt'), 'a');
  writeFileSync(join(root, 'imgs', 'x.png'), 'p');
  writeFileSync(join(root, '.env'), 'secret');
  const outside = mkdtempSync(join(tmpdir(), 'dirlevel-out-'));
  symlinkSync(outside, join(root, 'escape'));

  it('First level: subdirectories (excluding dependencies / dot-prefixed / symlinks) and files, rel relative to the project directory', () => {
    const r = listDirLevel(root, '');
    if ('error' in r) throw new Error(r.error);
    expect(r.dirs.map((d) => d.rel)).toEqual(['imgs']);   // symlinked directories are not listed (the Dirent is not a directory)
    expect(r.files.map((f) => f.rel)).toEqual(['a.txt']);
  });
  it('Subdirectory: rel carries the prefix, images are flagged', () => {
    const r = listDirLevel(root, 'imgs');
    if ('error' in r) throw new Error(r.error);
    expect([r.sub, r.dirs.map((d) => d.rel), r.files.map((f) => [f.rel, f.image])]).toEqual(['imgs', ['imgs/deep'], [['imgs/x.png', true]]]);
  });
  it('.. / dot-prefixed / symlinks pointing outside the project directory are all rejected', () => {
    expect(listDirLevel(root, '../..')).toHaveProperty('error');
    expect(listDirLevel(root, '.git')).toHaveProperty('error');
    expect(listDirLevel(root, 'escape')).toEqual({ error: 'Out of bounds' });
  });
});

describe('readHead segments', () => {
  it('The first segment is cut at a line end; offset continues to the end of the file, next = null', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'head-')), 'big.log');
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`);
    writeFileSync(f, lines.join('\n') + '\n');
    const h = await readHead(f, 4096);
    expect(h?.truncated).toBe(true);
    expect(h?.text.endsWith('\n')).toBe(true);
    let text = h!.text; let next = h!.next ?? null;
    while (next != null) { const c = await readHead(f, 4096, next); text += c!.text; next = c!.next ?? null; }
    expect(text).toBe(lines.join('\n') + '\n');
  });
});
