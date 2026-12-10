// Assayer 控制台入口:根路由只托管 React SPA,/api/* 提供后端 JSON 接口。
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import net from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';
import { loadConsoleConfig, type ConsoleConfig } from './config.js';
import { registerApiRoutes } from './api.js';
import { registerDecideRoutes } from './decide/routes.js';
import { registerProjectRoutes } from './project-routes.js';
import { registerIterRoutes, registerFsRoutes, visionModels } from './iter/routes.js';
import { prewarmIters } from './iter/cli.js';
import { slotIterIds } from './iter/slot.js';
import { json, match } from './router.js';

let registered = false;

const WEB_MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
};

async function serveSpa(res: ServerResponse, cfg: ConsoleConfig, sub: string): Promise<void> {
    const dist = cfg.webDistDir;
    const rel = sub.replace(/^[/\\]+/, '');
    // 先按具体文件找;无扩展名的前端路由回退到 index.html。
    let target = resolve(dist, rel || 'index.html');
    if (!(target === dist || target.startsWith(dist + sep))) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('400 Bad Request');
        return;
    }
    let st = await stat(target).catch(() => null);
    if (!st?.isFile()) {
        if (extname(rel)) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('404 Not Found');
            return;
        }
        target = join(dist, 'index.html');
        st = await stat(target).catch(() => null);
    }
    if (!st?.isFile()) {
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<h1>Front end not built yet</h1><p>Run <code>pnpm build:web</code> at the repository root, then restart the console.</p>');
        return;
    }
    // index.html 不缓存:否则转发层 / 浏览器拿旧 index 指向旧 bundle,部署后页面永远是旧版(今天实测)
    res.writeHead(200, { 'content-type': WEB_MIME[extname(target)] ?? 'application/octet-stream', 'content-length': String(st.size), ...(target.endsWith('index.html') ? { 'cache-control': 'no-store' } : {}) });
    createReadStream(target).pipe(res);
}

export function createConsoleServer(cfg: ConsoleConfig) {
    if (!registered) {
        registerApiRoutes(); registerDecideRoutes(); registerProjectRoutes(); registerIterRoutes(); registerFsRoutes(); registered = true;
        // 启动即预热读图探测(结果落盘):否则控制台重启后第一轮对话可能拿不到 vision,图片被误拦
        void visionModels(cfg).catch(() => undefined);
    }
    return createServer(async (req, res) => {
        const url = req.url ?? '/';
        const path = url.split('?')[0] ?? '/';
        const method = (req.method ?? 'GET').toUpperCase();
        try {
            const hit = match(method, path);
            if (hit) { await hit.handler(req, res, cfg, hit.m); return; }
            if (method === 'GET' && (path === '/app' || path.startsWith('/app/'))) {
                const next = path.slice('/app'.length) || '/';
                const suffix = url.slice(path.length);
                res.writeHead(308, { location: `${next}${suffix}` });
                res.end();
                return;
            }
            if (method === 'GET' && !path.startsWith('/api/')) { await serveSpa(res, cfg, path); return; }
            json(res, { error: `No such path: ${path}` }, 404);
        } catch (e) {
            const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
            console.error('[console] 500', msg);
            json(res, { error: msg }, 500);
        }
    });
}

// 探测空闲端口:从 start 起逐个试绑,返回第一个能绑上的,避免与其它实例的端口相撞。
async function findFreePort(host: string, start: number, tries = 100): Promise<number> {
    for (let p = start; p < start + tries; p++) {
        const free = await new Promise<boolean>((res) => {
            const t = net.createServer();
            t.once('error', () => res(false));
            t.once('listening', () => t.close(() => res(true)));
            t.listen(p, host);
        });
        if (free) return p;
    }
    throw new Error(`[console] ${tries} consecutive ports from ${start} are all in use; set EVO_CONSOLE_PORT explicitly`);
}

export async function startConsole(): Promise<void> {
    const cfg = loadConsoleConfig();
    // 显式设了 EVO_CONSOLE_PORT 就严格用它;否则从默认端口(8610)起【自动探测空闲端口】,不与已占用端口相撞。
    const explicit = Number.isInteger(Number.parseInt(process.env.EVO_CONSOLE_PORT ?? '', 10));
    if (!explicit) cfg.port = await findFreePort(cfg.host, cfg.port);
    createConsoleServer(cfg).listen(cfg.port, cfg.host, () => {
        console.log(`[console] http://${cfg.host}:${cfg.port}  archive=${cfg.archiveRoot}${explicit ? '' : '  (free port auto-detected)'}`);
        // 后台预热槽位里载入过的 iter(show + graph 冷请求各要起一次 CLI),不阻塞请求
        const t0 = Date.now();
        void prewarmIters(cfg, slotIterIds(cfg.archiveRoot), (m) => console.warn(`[console] ${m}`))
            .then((ids) => console.log(`[console] Warmed up ${ids.length} iter(s) (${ids.join(', ') || 'none'}), ${((Date.now() - t0) / 1000).toFixed(1)} s`));
        if (cfg.exposed) {
            console.warn('[console] ⚠️  Listening on a non-loopback address with [NO AUTHENTICATION]: anyone who can reach this port can view all reports and launch analyses. Trusted intranet only; never expose to the public Internet.');
        }
    });
}

if (import.meta.url === `file://${process.argv[1]}`) startConsole().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
