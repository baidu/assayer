// 产物读取层:只读 + 防穿越 + 宽容解析 + 大文件截断 + mtime 缓存。
// 原则:产物可能正在被 ① 的进程写入,任何解析失败都不能抛 500,一律降级为「该分区尚未就绪」。
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

export const PREVIEW_MAX_BYTES = 256 * 1024;

/** 解析 baseDir 下的相对路径,越界(..、绝对路径)直接抛错。所有用户可控路径必须过这一关。 */
export function resolveSafe(baseDir: string, rel: string): string {
  const base = resolve(baseDir);
  const target = resolve(base, '.' + sep + rel.replace(/^[/\\]+/, ''));
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error(`Path out of bounds: ${rel}`);
  }
  return target;
}

/** 读 JSON;文件不存在或正在写入(解析失败)一律返回 null。 */
export async function readJsonSafe<T = unknown>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** offset / next:分段读(大日志先看头 256KB,「继续加载」从 next 接着读);next = null 表示读到了文件尾 */
export interface HeadRead { text: string; truncated: boolean; size: number; offset?: number; next?: number | null }

// ── 图片预览:按原始字节 + 正确 content-type 流式返回(给 <img src> 用;文本预览对图片没有意义)──
export const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
export const IMAGE_MAX_BYTES = 50 * 1024 * 1024;
export const isImagePath = (p: string): boolean => /\.(png|jpe?g|gif|webp|bmp)$/i.test(p);
export function imageMime(p: string): string | null {
  const ext = /\.([a-z]+)$/i.exec(p)?.[1];
  return ext ? IMAGE_MIME[`.${ext.toLowerCase()}`] ?? null : null;
}
/** 流式返回图片;超过 IMAGE_MAX_BYTES 回 413。返回 false 表示不是图片扩展名(调用方走原逻辑)。 */
export function serveImage(res: ServerResponse, abs: string, size: number): boolean {
  const mime = imageMime(abs);
  if (!mime) return false;
  if (size > IMAGE_MAX_BYTES) {
    res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`Image exceeds ${IMAGE_MAX_BYTES / 1024 / 1024}MB and cannot be previewed`);
    return true;
  }
  res.writeHead(200, { 'content-type': mime, 'content-length': String(size), 'cache-control': 'max-age=60' });
  createReadStream(abs).pipe(res);
  return true;
}

/** 只读文件头部,避免把 509KB 的 trace_scan_raw.json 整个塞进页面。 */
export async function readHead(path: string, maxBytes = PREVIEW_MAX_BYTES, offset = 0): Promise<HeadRead | null> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return null;
  }
  if (offset > 0) return readChunk(path, size, offset, maxBytes);
  if (size <= maxBytes) {
    try {
      return { text: await readFile(path, 'utf8'), truncated: false, size };
    } catch {
      return null;
    }
  }
  const chunks: Buffer[] = [];
  let got = 0;
  await new Promise<void>((res, rej) => {
    const s = createReadStream(path, { start: 0, end: maxBytes - 1 });
    s.on('data', (c) => { const b = c as Buffer; chunks.push(b); got += b.length; });
    s.on('end', () => res());
    s.on('error', rej);
  }).catch(() => { /* 读一半也用,下面标 truncated */ });
  const buf = cutAtLine(Buffer.concat(chunks));
  return { text: buf.toString('utf8'), truncated: true, size: Math.max(size, got), offset: 0, next: buf.length };
}

/** 截在最后一个换行之后:分段接着读时不会把一行(或一个 UTF-8 多字节字)劈成两半;一整段都没有换行就原样 */
function cutAtLine(b: Buffer): Buffer {
  const i = b.lastIndexOf(0x0a);
  return i >= 0 && i < b.length - 1 ? b.subarray(0, i + 1) : b;
}

async function readChunk(path: string, size: number, offset: number, maxBytes: number): Promise<HeadRead | null> {
  if (offset >= size) return { text: '', truncated: false, size, offset, next: null };
  const end = Math.min(size, offset + maxBytes) - 1;
  const chunks: Buffer[] = [];
  try {
    await new Promise<void>((res, rej) => {
      const s = createReadStream(path, { start: offset, end });
      s.on('data', (c) => chunks.push(c as Buffer));
      s.on('end', () => res());
      s.on('error', rej);
    });
  } catch { return null; }
  const raw = Buffer.concat(chunks);
  const buf = end + 1 >= size ? raw : cutAtLine(raw);
  const next = offset + buf.length >= size ? null : offset + buf.length;
  return { text: buf.toString('utf8'), truncated: next !== null, size, offset, next };
}

export interface RunFile {
  rel: string;                 // 相对 run 目录,如 'process/stage-a.json'
  size: number;                // 目录为其子项总和
  mtimeMs: number;
  isDir: boolean;
  entries?: number;            // 仅目录:子项个数(不递归展开,extracted/ 有 36 个子目录)
}

async function dirSummary(dir: string): Promise<{ size: number; entries: number }> {
  let size = 0;
  let entries = 0;
  const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const it of items) {
    entries += 1;
    if (it.isFile()) size += await stat(join(dir, it.name)).then((s) => s.size).catch(() => 0);
  }
  return { size, entries };
}

/** 列 run 根目录 + process/ 一层。目录项只给汇总,不递归。 */
export async function listRunFiles(runDir: string): Promise<RunFile[]> {
  const out: RunFile[] = [];
  const walk = async (prefix: string): Promise<void> => {
    const abs = prefix ? join(runDir, prefix) : runDir;
    const items = await readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const rel = prefix ? `${prefix}/${it.name}` : it.name;
      const full = join(runDir, rel);
      if (it.isDirectory()) {
        const sum = await dirSummary(full);
        const st = await stat(full).catch(() => null);
        out.push({ rel, size: sum.size, entries: sum.entries, isDir: true, mtimeMs: st?.mtimeMs ?? 0 });
        if (rel === 'process') await walk(rel);       // 只展开 process/ 一层
        continue;
      }
      const st = await stat(full).catch(() => null);
      if (st) out.push({ rel, size: st.size, mtimeMs: st.mtimeMs, isDir: false });
    }
  };
  await walk('');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** 按 mtime 失效的读缓存:同一 run 未变更时不重复读盘(列表页每 5s 轮询,不缓存会一直扫)。 */
export function mtimeCache<T>(load: (path: string) => Promise<T>): (path: string) => Promise<T> {
  const cache = new Map<string, { mtimeMs: number; value: T }>();
  return async (path: string): Promise<T> => {
    const st = await stat(path).catch(() => null);
    const key = path;
    const hit = cache.get(key);
    if (st && hit && hit.mtimeMs === st.mtimeMs) return hit.value;
    const value = await load(path);
    if (st) cache.set(key, { mtimeMs: st.mtimeMs, value });
    return value;
  };
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
