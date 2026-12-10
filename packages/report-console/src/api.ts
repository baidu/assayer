// React SPA(console-web)使用的 JSON API;全部挂在 /api/ 下。
// 开源版只保留与调度层无关的端点:文件预览 / 下载与运行日志尾部。iter 运行、目录对话、项目、决策工位的接口各在自己的路由文件里。
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { json, route } from './router.js';
import { isPageDoc, pageDocResponse } from './preview.js';
import { readHead, resolveSafe, isImagePath, serveImage } from './artifacts.js';
import { ISSUE_ROOTS, type IssueRoot } from './projects.js';
import { dirProjectOf } from './dirchat.js';

// 运行/问题 id 白名单:只允许安全字符(长度≤128,无 `.` `/` `\`),从根上杜绝 `..` 路径穿越。
// 凡是把用户可控 id 拼进 archive 路径(读/写/删/当子进程参数)的端点,都必须先过这关。
// 合法 id 由 sanitize()/nextDatedId() 生成,均落在 [a-z0-9_] 子集内,白名单不会误伤。
export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
        const b = c as Buffer;
        size += b.length;
        if (size > 2 * 1024 * 1024) throw new Error('Request body too large');
        chunks.push(b);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

// ── 运行日志尾部(页面日志区用) ──
// 防穿越:file 走白名单(合法前端从不传 file,只会是这两种运行日志),id 必须过 SAFE_ID;
// 否则 join(archiveRoot, …, id, file) 会被 ../ 归一化逃出 archiveRoot 读任意文本文件。
const LOG_FILES = new Set(['console-run.log']);
/** 日志所在的 archive 子目录:① 在 analysis/,纯评测在 fitness/,其余(② ③ ④ / S1 / 整条闭环 / base 修复)都在 reports/<id>/ 下 */
const LOG_ROOTS: Record<string, string> = { analysis: 'analysis', fitness: 'fitness', modifier: 'reports', test: 'reports', review: 'reports', s1: 'reports', fullloop: 'reports', baserepair: 'reports' };

/**
 * 读运行日志尾部 N 行(file 可换成其它运行日志);文件不存在返回 null。
 * 只读文件末尾 512KB —— 底座的滚动输出能到几十 MB,整读会把控制台拖死。纯读文件,不依赖任何调度状态。
 */
export function tailRunLog(archiveRoot: string, runId: string, lines = 200, file = 'console-run.log', kind = 'analysis'): string | null {
    const p = join(archiveRoot, LOG_ROOTS[kind] ?? 'analysis', runId, file);
    if (!existsSync(p)) return null;
    const MAX = 512 * 1024;
    try {
        const size = statSync(p).size;
        let text: string;
        if (size <= MAX) {
            text = readFileSync(p, 'utf8');
        } else {
            const fd = openSync(p, 'r');
            try {
                const buf = Buffer.alloc(MAX);
                readSync(fd, buf, 0, MAX, size - MAX);
                text = buf.toString('utf8');
            } finally {
                closeSync(fd);
            }
        }
        const all = text.split('\n');
        return all.slice(Math.max(0, all.length - lines)).join('\n');
    } catch {
        return null;
    }
}

export function registerApiRoutes(): void {
    // ── 日志 tail ──
    route('GET', /^\/api\/logs$/, (req, res, cfg) => {
        const q = new URL(req.url ?? '', 'http://x').searchParams;
        const id = q.get('id') ?? '';
        const kind = q.get('kind') ?? 'analysis';
        const tail = Number.parseInt(q.get('tail') ?? '400', 10) || 400;
        const file = q.get('file') ?? 'console-run.log';
        if (!LOG_FILES.has(file) || !SAFE_ID.test(id)) { json(res, { error: 'Invalid parameter' }, 400); return; }
        json(res, { text: tailRunLog(cfg.archiveRoot, id, tail, file, kind) ?? '' });
    });

    // ── 文件预览 / 下载(SPA 自包含,不依赖旧 HTML 页面) ──
    /** 去掉 page / pages 的查询串:页图 src 以它为底(同一文件、同一安全链) */
    const baseQuery = (q: URLSearchParams): string => [...q.entries()].filter(([k]) => k !== 'page' && k !== 'pages').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

    route('GET', /^\/api\/file$/, async (req, res, cfg) => {
        const q = new URL(req.url ?? '', 'http://x').searchParams;
        const kind = q.get('kind') ?? 'analysis';
        const id = q.get('id') ?? '';
        const rel = q.get('path') ?? '';
        if (!SAFE_ID.test(id)) { json(res, { error: `Invalid id` }, 400); return; }
        if (kind !== 'analysis' && kind !== 'issue') { json(res, { error: `Invalid file type: ${kind}` }, 400); return; }
        // 阶段产物在 logs/<id>,报告在 reports/<id>;两处都要覆盖。
        // 给了 root(reports|logs|diffs|tests)就只在那一处找(右栏文件树按根列出,路径可能重名)。
        // browse:开跑前对话用的只读代码检出(不进文件树,只供对话里的源码引用打开)
        const root = q.get('root');
        if (root !== null && root !== 'browse' && root !== 'dir' && !(ISSUE_ROOTS as readonly string[]).includes(root)) { json(res, { error: `Invalid root: ${root}` }, 400); return; }
        // dir:目录对话的工作目录(open-dir-project),按 issue 找项目目录,realpath 限定在内
        if (root === 'dir') {
            const p = await dirProjectOf(cfg, id);
            if (!p?.dir) { json(res, { error: 'Not a directory chat' }, 404); return; }
            // 相对路径按项目目录解析;绝对路径(智能体引用 iter 层文件时常这么写)只认对话 agent 本来就能读的几处:
            // 项目目录、仓库 iters/、运行产物 archive/iter-runs/(与决策工位的 extraDirs 一致)
            const bases = [p.dir, join(cfg.repoRoot, 'iters'), join(cfg.archiveRoot, 'iter-runs')];
            let target: string;
            try { target = isAbsolute(rel) ? resolve(rel) : resolveSafe(p.dir, rel); } catch { json(res, { error: `Invalid path: ${rel}` }, 400); return; }
            const real = await realpath(target).catch(() => '');
            const realBases = (await Promise.all((isAbsolute(rel) ? bases : [p.dir]).map((d) => realpath(d).catch(() => '')))).filter(Boolean);
            if (!real || !realBases.some((b) => real.startsWith(b + sep)) || !(await stat(real).catch(() => null))?.isFile()) {
                json(res, { error: `File not found: ${rel}` }, 404); return;
            }
            const st2 = await stat(real);
            if (q.get('download') === '1') {
                res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(st2.size), 'content-disposition': `attachment; filename="${rel.replace(/[^\w.-]/g, '_')}"` });
                createReadStream(real).pipe(res);
                return;
            }
            // raw=1:图片按原始字节返回(网页缩略图 / 大图),安全链与下载完全一致
            if (q.get('raw') === '1' && isImagePath(real) && serveImage(res, real, st2.size)) return;
            // 文档按页预览(pptx / docx / xlsx / pdf):pages=1 页列表,page=N 第 N 页;渲染在 docker 里跑,结果缓存
            if ((q.has('page') || q.has('pages')) && isPageDoc(real)) {
                await pageDocResponse({ res, cfg, abs: real, page: q.get('page'), pages: q.has('pages'), srcBase: (n) => `/api/file?${baseQuery(q)}&page=${n}` });
                return;
            }
            const head2 = await readHead(real, undefined, Math.max(0, Number(q.get('offset')) || 0));
            if (!head2) { json(res, { error: `Cannot read: ${rel}` }, 500); return; }
            json(res, head2);
            return;
        }
        const roots = kind === 'analysis'
            ? [join(cfg.analysisRoot, id)]
            : root ? [join(cfg.archiveRoot, root as IssueRoot | 'browse', id)]
                : [join(cfg.archiveRoot, 'logs', id), join(cfg.archiveRoot, 'reports', id)];
        let target: string | null = null;
        let st: Awaited<ReturnType<typeof stat>> | null = null;
        for (const root of roots) {
            let candidate: string;
            try { candidate = resolveSafe(root, rel); } catch { json(res, { error: `Invalid path: ${rel}` }, 400); return; }
            const candidateStat = await stat(candidate).catch(() => null);
            if (!candidateStat?.isFile()) continue;
            // browse 是第三方仓库的检出,仓里的符号链接(如 x -> /root/.env)会被 stat 跟过去:按真实路径核一次没出检出目录
            if (root.startsWith(join(cfg.archiveRoot, 'browse'))) {
                const [real, base] = await Promise.all([realpath(candidate).catch(() => ''), realpath(root).catch(() => '')]);
                if (!real || !base || !real.startsWith(base + sep)) { json(res, { error: `Invalid path: ${rel}` }, 400); return; }
            }
            target = candidate; st = candidateStat; break;
        }
        if (!target || !st) { json(res, { error: `File not found: ${rel}` }, 404); return; }
        if (q.get('download') === '1') {
            res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': String(st.size),
                'content-disposition': `attachment; filename="${rel.replace(/[^\w.-]/g, '_')}"`,
            });
            createReadStream(target).pipe(res);
            return;
        }
        if (q.get('raw') === '1' && isImagePath(target) && serveImage(res, target, st.size)) return;
        if ((q.has('page') || q.has('pages')) && isPageDoc(target)) {
            await pageDocResponse({ res, cfg, abs: target, page: q.get('page'), pages: q.has('pages'), srcBase: (n) => `/api/file?${baseQuery(q)}&page=${n}` });
            return;
        }
        const head = await readHead(target, undefined, Math.max(0, Number(q.get('offset')) || 0));
        if (!head) { json(res, { error: `Cannot read: ${rel}` }, 500); return; }
        json(res, { rel, ...head });
    });
}
