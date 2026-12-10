// 文档按页渲染:pptx / docx / xlsx → LibreOffice 转 PDF → pdftoppm 出每页 PNG;pdf 直接 pdftoppm。
// 渲染在 docker 镜像里跑(用 EVO_OFFICE_IMAGE 指定;默认 assayer-office:latest,见 docker/office)(--network none,只挂单个文件 + 缓存目录),结果按「路径|mtime|大小」
// 哈希缓存到 <archiveRoot>/.preview/<key>/,文件改了自然重渲染;全局单队列(LibreOffice 同一 HOME 不能并发)。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import type { ConsoleConfig } from './config.js';
import { serveImage } from './artifacts.js';
import { json } from './router.js';

export const PAGE_DOC_RE = /\.(pptx|ppt|docx|xlsx|pdf)$/i;
export const isPageDoc = (p: string): boolean => PAGE_DOC_RE.test(p);
export const OFFICE_IMAGE = process.env.EVO_OFFICE_IMAGE ?? 'assayer-office:latest';
export const PAGE_MAX = 80;
const RENDER_TIMEOUT_MS = 180_000;
/** 渲染失败后多久允许重试(坏文件别每次打开都跑一遍 docker) */
const ERROR_RETRY_MS = 5 * 60_000;

export interface Rendered { dir: string; pages: string[]; truncated: boolean }
/** 渲染器:把 abs 渲染成 dir 下的 page-NN.png(测试可注入假的) */
export type Renderer = (abs: string, ext: string, dir: string) => Promise<void>;
export class PreviewError extends Error { constructor(message: string, public code = 500) { super(message); } }

const inflight = new Map<string, Promise<Rendered>>();
let tail: Promise<unknown> = Promise.resolve();

export function previewDir(cfg: Pick<ConsoleConfig, 'archiveRoot'>, abs: string): string {
  const st = existsSync(abs) ? statSync(abs) : { mtimeMs: 0, size: 0 };
  const key = createHash('sha1').update(`${abs}|${st.mtimeMs}|${st.size}`).digest('hex').slice(0, 20);
  return join(cfg.archiveRoot, '.preview', key);
}

export type PreviewState = 'ready' | 'rendering' | 'error' | 'none';

/** 看缓存目录就知道的状态,不起渲染 */
export function previewState(dir: string): { state: PreviewState; rendered?: Rendered; error?: string; retryAt?: number } {
  const done = join(dir, 'done.json');
  if (existsSync(done)) { try { return { state: 'ready', rendered: JSON.parse(readFileSync(done, 'utf8')) as Rendered }; } catch { /* 坏文件当没有 */ } }
  const err = join(dir, 'error.txt');
  if (existsSync(err)) {
    const at = statSync(err).mtimeMs;
    return { state: 'error', error: readFileSync(err, 'utf8').trim().slice(0, 500), retryAt: at + ERROR_RETRY_MS };
  }
  if (inflight.has(dir)) return { state: 'rendering' };
  return { state: 'none' };
}

let imageChecked: { at: number; ok: boolean; why?: string } | null = null;
/** 镜像在不在(60s 内不重复 inspect);不在就给 501,前端退回下载 */
export function officeImageAvailable(): { ok: boolean; why?: string } {
  if (imageChecked && Date.now() - imageChecked.at < 60_000) return imageChecked;
  const r = spawnSync('docker', ['image', 'inspect', OFFICE_IMAGE], { encoding: 'utf8', timeout: 15_000 });
  const ok = r.status === 0;
  imageChecked = { at: Date.now(), ok, ...(ok ? {} : { why: r.error ? `docker is not available: ${r.error.message}` : `Image ${OFFICE_IMAGE} not found (build it with bash docker/office/build.sh)` }) };
  return imageChecked;
}

/** 起渲染(不等待):已在跑 / 已有结果就直接回。 */
export function startRender(cfg: Pick<ConsoleConfig, 'archiveRoot'>, abs: string, render: Renderer = dockerRender): Promise<Rendered> {
  const dir = previewDir(cfg, abs);
  const ready = previewState(dir);
  if (ready.state === 'ready' && ready.rendered) return Promise.resolve(ready.rendered);
  const running = inflight.get(dir);
  if (running) return running;
  rmSync(join(dir, 'error.txt'), { force: true });
  const ext = (/\.([a-z]+)$/i.exec(abs)?.[1] ?? '').toLowerCase();
  // 全局单队列:LibreOffice 共用 HOME 不能并发,排队而不是并行
  const p = tail.then(async () => {
    try {
      mkdirSync(dir, { recursive: true });
      for (const f of readdirSync(dir)) if (/^page-\d+\.png$/.test(f)) rmSync(join(dir, f));
      await render(abs, ext, dir);
      let pages = readdirSync(dir).filter((f) => /^page-\d+\.png$/.test(f)).sort((a, b) => parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10));
      let truncated = false;
      if (pages.length > PAGE_MAX) { for (const f of pages.slice(PAGE_MAX)) rmSync(join(dir, f)); pages = pages.slice(0, PAGE_MAX); truncated = true; }
      if (!pages.length) throw new Error('No pages were rendered');
      rmSync(join(dir, 'done.json'), { force: true });
      const rendered: Rendered = { dir, pages, truncated };
      writeFileSync(join(dir, 'done.json'), JSON.stringify(rendered));
      return rendered;
    } catch (e) {
      writeFileSync(join(dir, 'error.txt'), e instanceof Error ? e.message : String(e));
      throw e;
    }
  }).finally(() => inflight.delete(dir));
  tail = p.catch(() => undefined);
  inflight.set(dir, p);
  return p;
}

function dockerRender(abs: string, ext: string, dir: string): Promise<void> {
  const name = `evo_assayer_preview_${createHash('sha1').update(dir).digest('hex').slice(0, 12)}`;
  const script = ext === 'pdf'
    ? 'pdftoppm -png -r 72 /in/doc.pdf /out/page'
    : `libreoffice --headless --norestore --convert-to pdf --outdir /out /in/doc.${ext} >/dev/null 2>&1; [ -f /out/doc.pdf ] || { echo 'LibreOffice conversion failed (file corrupt or encrypted?)' >&2; exit 2; }; pdftoppm -png -r 72 /out/doc.pdf /out/page; rm -f /out/doc.pdf`;
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['run', '--rm', '--name', name, '--network', 'none', '-e', 'HOME=/tmp/lo', '-v', `${abs}:/in/doc.${ext}:ro`, '-v', `${dir}:/out`, OFFICE_IMAGE, 'bash', '-lc', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += String(d); });
    const timer = setTimeout(() => { spawnSync('docker', ['rm', '-f', name], { timeout: 30_000 }); child.kill(); }, RENDER_TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error((err.trim().split('\n').filter((l) => !/javaldx|Warning/.test(l)).pop() || `Render process exited with code ${code}`) + (code === null ? ' (timed out after 180 s)' : '')));
    });
  });
}

// ── HTTP:两条文件路由(/api/file 与 /api/iter/run/:id/file)共用 ──
export interface PageDocReq { res: ServerResponse; cfg: Pick<ConsoleConfig, 'archiveRoot'>; abs: string; page: string | null; pages: boolean; srcBase: (n: number) => string }

/** `pages=1` 回页列表(渲染中回 `{ rendering: true }` 让前端轮询);`page=N` 回第 N 页 PNG。非文档调用方不会进来。 */
export async function pageDocResponse(r: PageDocReq): Promise<void> {
  const dir = previewDir(r.cfg, r.abs);
  const st = previewState(dir);
  if (r.pages) {
    if (st.state === 'ready' && st.rendered) {
      json(r.res, res_pages(r, st.rendered)); return;
    }
    if (st.state === 'error') {
      if (st.retryAt! > Date.now()) { json(r.res, { error: st.error, retryAt: st.retryAt }, 422); return; }
    } else if (st.state !== 'rendering') {
      const img = officeImageAvailable();
      if (!img.ok) { json(r.res, { error: `No document rendering environment: ${img.why}` }, 501); return; }
    }
    // 起渲染但不等:结果 / 错误下次轮询再看
    startRender(r.cfg, r.abs).catch(() => undefined);
    json(r.res, { rendering: true, ...(st.state === 'error' ? { retrying: true } : {}) });
    return;
  }
  const n = parseInt(r.page ?? '', 10);
  if (st.state === 'ready' && st.rendered) {
    const f = st.rendered.pages[n - 1];
    if (!f) { json(r.res, { error: `Page ${n} does not exist (${st.rendered.pages.length} pages in total)` }, 404); return; }
    serveImage(r.res, join(dir, f), statSync(join(dir, f)).size);
    return;
  }
  if (st.state === 'none') startRender(r.cfg, r.abs).catch(() => undefined);
  json(r.res, { error: st.state === 'error' ? `Render failed: ${st.error}` : 'Page is not rendered yet', rendering: st.state !== 'error' }, st.state === 'error' ? 422 : 409);
}

function res_pages(r: PageDocReq, rendered: Rendered): Record<string, unknown> {
  return { pages: rendered.pages.map((_, i) => ({ n: i + 1, src: r.srcBase(i + 1) })), truncated: rendered.truncated, total: rendered.pages.length };
}
