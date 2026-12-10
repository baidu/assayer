import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPageDoc, previewDir, previewState, startRender, type Renderer } from './preview.js';

describe('Rendering documents page by page', () => {
  it('isPageDoc: only pptx / ppt / docx / xlsx / pdf', () => {
    expect(isPageDoc('a/deck.PPTX')).toBe(true);
    expect(isPageDoc('x.docx')).toBe(true);
    expect(isPageDoc('x.pdf')).toBe(true);
    expect(isPageDoc('x.png')).toBe(false);
    expect(isPageDoc('x.txt')).toBe(false);
  });
  it('The first render writes done.json and builds the index; a cache hit skips render; a changed file (mtime / size) switches directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'preview-'));
    const doc = join(root, 'deck.pptx'); await writeFile(doc, 'v1');
    let calls = 0;
    const fake: Renderer = async (_abs, _ext, dir) => { calls++; await writeFile(join(dir, 'page-01.png'), 'x'); await writeFile(join(dir, 'page-02.png'), 'x'); };
    expect(previewState(previewDir({ archiveRoot: root }, doc)).state).toBe('none');
    const r1 = await startRender({ archiveRoot: root }, doc, fake);
    expect(calls).toBe(1); expect(r1.pages).toEqual(['page-01.png', 'page-02.png']);
    expect(previewState(r1.dir).state).toBe('ready');
    const r2 = await startRender({ archiveRoot: root }, doc, fake);
    expect(calls).toBe(1); expect(r2.dir).toBe(r1.dir);
    await writeFile(doc, 'v2-longer'); // 大小变 → 新目录
    const d2 = previewDir({ archiveRoot: root }, doc);
    expect(d2).not.toBe(r1.dir);
    expect(previewState(d2).state).toBe('none');
  });
  it('Render failure: writes error.txt, state is error with a retry time; once the time passes startRender retries and clears the error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'preview-'));
    const doc = join(root, 'bad.pptx'); await writeFile(doc, 'bad');
    let n = 0;
    const fake: Renderer = async (_abs, _ext, dir) => { n++; if (n === 1) throw new Error('LibreOffice conversion failed'); await writeFile(join(dir, 'page-01.png'), 'x'); };
    await expect(startRender({ archiveRoot: root }, doc, fake)).rejects.toThrow('LibreOffice');
    const st = previewState(previewDir({ archiveRoot: root }, doc));
    expect(st.state).toBe('error'); expect(st.error).toContain('LibreOffice'); expect(st.retryAt).toBeGreaterThan(Date.now());
    expect((await startRender({ archiveRoot: root }, doc, fake)).pages).toEqual(['page-01.png']);
    expect(previewState(previewDir({ archiveRoot: root }, doc)).state).toBe('ready');
  });
  it('Global single queue: two concurrent renders never run render at the same time; concurrent requests for the same file share one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'preview-'));
    const a = join(root, 'a.pdf'); const b = join(root, 'b.pdf'); await writeFile(a, 'a'); await writeFile(b, 'b');
    let active = 0; let maxActive = 0; const order: string[] = [];
    const fake: Renderer = async (abs, _ext, dir) => {
      active++; maxActive = Math.max(maxActive, active); order.push(abs.split('/').pop()!);
      await new Promise((r) => setTimeout(r, 40));
      await writeFile(join(dir, 'page-01.png'), 'x'); active--;
    };
    const [pa, pb] = [startRender({ archiveRoot: root }, a, fake), startRender({ archiveRoot: root }, b, fake)];
    const pa2 = startRender({ archiveRoot: root }, a, fake); // 同文件:共用 pa
    const [ra, rb, ra2] = await Promise.all([pa, pb, pa2]);
    expect(maxActive).toBe(1); expect(order).toEqual(['a.pdf', 'b.pdf']); expect(ra2.dir).toBe(ra.dir); expect(rb.pages).toHaveLength(1);
    expect(await readFile(join(ra.dir, 'done.json'), 'utf8')).toContain('"pages"');
  });
});
