// agent 节点会话复用:会话 id 是状态,存在 store;第二次调用续接,录制的请求里带着它,回放一致。
import { describe, it, expect } from 'vitest';
import { runGraph3 } from './interpret.js';
import type { V3Graph } from './schema.js';

const g = (mode: 'reuse' | 'fresh'): V3Graph => ({ entry: 'a', nodes: [
  { id: 'st', kind: 'store', backend: 'kv' },
  { id: 'c', kind: 'store', backend: 'counter' },
  { id: 'a', kind: 'agent', backend: 'coding-agent', prompt: { template: '改一下' }, writes: ['st'], session: { mode, store: 'st' }, next: { to: 'lim' } },
  { id: 'lim', kind: 'check', eval: 'limit', counter: 'c', max: 2, increment: true, on: { under: { to: 'a', loop: 'again' }, over: 'done' } },
] } as unknown as V3Graph);

describe('agent 会话复用', () => {
  it('reuse:第一次新开,之后带上一次的会话 id;录制可回放', async () => {
    const seen: unknown[] = []; let n = 0;
    const live = { session: async (req: { conversationId?: string; [k: string]: unknown }) => { seen.push(req.conversationId ?? null); n += 1; return { body: 'ok', conversationId: `conv-${n}` }; } };
    const r = await runGraph3({ graph: g('reuse'), mode: 'live', live });
    expect(r.exit.kind).toBe('done');
    expect(seen).toEqual([null, 'conv-1', 'conv-2']);
    const rp = await runGraph3({ graph: g('reuse'), mode: 'replay', recorded: r.tape.events });
    expect(rp.exit.kind).toBe('done');
    expect(rp.tape.divergences).toEqual([]);
  });
  it('fresh:每次都不带会话 id', async () => {
    const seen: unknown[] = [];
    const live = { session: async (req: { conversationId?: string; [k: string]: unknown }) => { seen.push(req.conversationId ?? null); return { body: 'ok', conversationId: 'x' }; } };
    await runGraph3({ graph: g('fresh'), mode: 'live', live });
    expect(seen).toEqual([null, null, null]);
  });
});
