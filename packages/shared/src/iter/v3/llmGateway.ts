// LLM 网关(file: runner 沙箱的模型能力后端,broker 模式,与 evo-docker 同构):
//   runner 沙箱内(无凭据) --HTTP--> 本地 ephemeral 网关 --HTTPS--> OneAPI(网关持有凭据)
// 网关只转发 /v1/chat/completions(以及 /chat/completions 别名),可在转发前改写请求里的模型名
// (sandbox.llm 为字符串时强制模型)。凭据永远不出现在 runner 的环境变量里。
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface LlmGateway { url: string; close(): Promise<void> }
export interface LlmGatewayOptions { baseUrl: string; apiKey: string; model?: string }

const readBody = (req: IncomingMessage): Promise<Buffer> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => { chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

const sendJson = (res: ServerResponse, status: number, obj: unknown): void => {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

/** 启动一个只监听 127.0.0.1 的 LLM 转发网关。用完必须 close()。 */
export function startLlmGateway(opts: LlmGatewayOptions): Promise<LlmGateway> {
  const upstream = opts.baseUrl.replace(/\/+$/, '');
  const server = createServer((req, res) => {
    void handle(req, res, opts, upstream).catch((e) => {
      sendJson(res, 500, { error: { message: `LLM gateway internal error: ${String(e)}` } });
    });
  });

  return new Promise<LlmGateway>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') { server.close(); reject(new Error('LLM gateway failed to listen')); return; }
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: LlmGatewayOptions, upstream: string): Promise<void> {
  const path = req.url ?? '';
  if (req.method !== 'POST' || !(path === '/v1/chat/completions' || path === '/chat/completions')) {
    sendJson(res, 404, { error: { message: `LLM gateway only supports POST /v1/chat/completions (received ${req.method} ${path})` } });
    return;
  }
  let body = await readBody(req);
  if (opts.model) {
    try {
      const parsed = JSON.parse(body.toString('utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        (parsed as Record<string, unknown>).model = opts.model;
        body = Buffer.from(JSON.stringify(parsed), 'utf8');
      }
    } catch { /* 非 JSON 请求体原样转发 */ }
  }
  const target = new URL(`${upstream}/chat/completions`);
  const upReq = httpRequest(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(body.length), authorization: `Bearer ${opts.apiKey}` },
  }, (upRes) => {
    if (res.headersSent) { upRes.resume(); return; }
    res.writeHead(upRes.statusCode ?? 502, { 'content-type': upRes.headers['content-type'] ?? 'application/json' });
    upRes.pipe(res);
  });
  upReq.on('error', (e) => sendJson(res, 502, { error: { message: `LLM gateway cannot reach upstream (${target.href}): ${e.message}` } }));
  upReq.end(body);
}
