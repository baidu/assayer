// 轻量路由表与 JSON 响应 helper。
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConsoleConfig } from './config.js';

export type Handler = (req: IncomingMessage, res: ServerResponse, cfg: ConsoleConfig, m: RegExpExecArray) => Promise<void> | void;

interface Entry { method: string; test: RegExp; handler: Handler }

const table: Entry[] = [];

export function route(method: string, test: RegExp, handler: Handler): void {
  table.push({ method, test, handler });
}

export function match(method: string, path: string): { handler: Handler; m: RegExpExecArray } | null {
  for (const e of table) {
    if (e.method !== method) continue;
    const m = e.test.exec(path);
    if (m) return { handler: e.handler, m };
  }
  return null;
}

export function json(res: ServerResponse, data: unknown, code = 200): void {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data, null, 2));
}
