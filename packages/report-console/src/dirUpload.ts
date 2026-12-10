// 目录对话上传文件(console-polish 第 2 部分):写到项目目录第一层。目录由调用方按 issue / 项目在服务端解析,客户端只给文件名。
// 不覆盖已有文件(同名自动改成「名字 (1).扩展名」,用 open(…,'wx') 保证不会写到已有文件上);超过上限或连接中断就删掉半截文件。
import { open, unlink } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { extname, join } from 'node:path';

export const UPLOAD_MAX_BYTES = (): number => Math.max(1, Number(process.env.EVO_UPLOAD_MAX_MB) || 50) * 1024 * 1024;

// 控制字符、路径分隔符与 Windows 不允许的字符
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point of this check
const BAD = /[\u0000-\u001f\u007f/\\:*?"<>|]/;

/** 只取最后一段;拒绝空名、. / ..、以 . 开头(隐藏文件 / .env)、含分隔符或控制字符、超过 200 字节 */
export function cleanName(raw: string): string | null {
  const last = raw.split(/[/\\]/).pop()!.trim();
  if (!last || last === '.' || last === '..' || last.startsWith('.')) return null;
  if (BAD.test(last) || Buffer.byteLength(last, 'utf8') > 200) return null;
  return last;
}

/** name、name (1)、name (2)… 依次试,拿到第一个不存在的(原子创建) */
async function createUnique(dir: string, name: string): Promise<{ fh: Awaited<ReturnType<typeof open>>; name: string; path: string }> {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let n = 0; n < 1000; n++) {
    const cand = n === 0 ? name : `${stem} (${n})${ext}`;
    const p = join(dir, cand);
    try { return { fh: await open(p, 'wx'), name: cand, path: p }; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error('Too many files with the same name');
}

export type UploadResult = { ok: true; name: string; size: number; renamed: boolean } | { ok: false; code: number; message: string };

export async function saveUpload(dir: string, rawName: string, body: Readable, maxBytes = UPLOAD_MAX_BYTES()): Promise<UploadResult> {
  const name = cleanName(rawName);
  if (!name) return { ok: false, code: 400, message: 'Invalid file name (must not be empty, must not start with ., must not contain characters such as / or \\, at most 200 bytes)' };
  const f = await createUnique(dir, name);
  let size = 0;
  try {
    for await (const chunk of body) {
      const b = chunk as Buffer;
      size += b.length;
      if (size > maxBytes) {
        body.destroy?.();
        await f.fh.close(); await unlink(f.path).catch(() => {});
        return { ok: false, code: 413, message: `File exceeds the limit of ${Math.round(maxBytes / 1024 / 1024)} MB` };
      }
      await f.fh.write(b);
    }
    await f.fh.close();
    return { ok: true, name: f.name, size, renamed: f.name !== name };
  } catch (e) {
    await f.fh.close().catch(() => {}); await unlink(f.path).catch(() => {});
    return { ok: false, code: 500, message: `Write failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}
