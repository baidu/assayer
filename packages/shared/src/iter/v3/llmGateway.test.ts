// LLM 网关单测:broker 模式(凭据只在网关侧)、模型名改写、未知路径拒绝。
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startLlmGateway } from './llmGateway.js';

interface Seen { method: string; url: string; auth?: string; body: Record<string, unknown> }
const startFakeUpstream = (): Promise<{ url: string; seen: Seen[]; close(): Promise<void> }> =>
  new Promise((resolve) => {
    const seen: Seen[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, model: body.model }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, close: () => new Promise((r) => server.close(() => r())) });
    });
  });

describe('LLM gateway', () => {
  it('forwards /v1/chat/completions, credentials exist only on the gateway side, the response is returned as-is', async () => {
    const up = await startFakeUpstream();
    const gw = await startLlmGateway({ baseUrl: up.url, apiKey: 'host-secret' });
    try {
      const res = await fetch(`${gw.url}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'GLM-5.2', messages: [] }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, model: 'GLM-5.2' });
      expect(up.seen[0]).toMatchObject({ method: 'POST', url: '/v1/chat/completions', auth: 'Bearer host-secret' });
    } finally { await gw.close(); await up.close(); }
  }, 30_000);

  it('when llm is a string the requested model name is rewritten; unknown paths return 404', async () => {
    const up = await startFakeUpstream();
    const gw = await startLlmGateway({ baseUrl: up.url, apiKey: 'k', model: 'Claude Sonnet 5' });
    try {
      const res = await fetch(`${gw.url}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'GLM-5.2', messages: [] }),
      });
      expect(res.status).toBe(200);
      expect(up.seen[0]!.body.model).toBe('Claude Sonnet 5');
      const bad = await fetch(`${gw.url}/v1/models`);
      expect(bad.status).toBe(404);
    } finally { await gw.close(); await up.close(); }
  }, 30_000);

  it('an unreachable upstream returns a 502 JSON error without exposing credentials', async () => {
    const gw = await startLlmGateway({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' });
    try {
      const res = await fetch(`${gw.url}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [] }),
      });
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain('k');
      expect(JSON.parse(text).error.message).toContain('cannot reach upstream');
    } finally { await gw.close(); }
  }, 30_000);
});
