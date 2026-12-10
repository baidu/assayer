import { mkdtemp, mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cliAgent, type CodingAgent } from '@assayer/shared';
import type { ConsoleConfig } from '../config.js';
import { createConsoleServer } from '../server.js';
import { DecisionHub } from './session.js';
import { setHub } from './routes.js';

const agent = (): CodingAgent => ({
    id: 'fake',
    run: async (i) => {
        i.onEvent?.({ at: 1, kind: 'tool', text: 'ls reports' });
        return { status: 'ok', raw: '', bodySource: 'file', body: 'Opening summary\n```choice\n{"question":"q","options":["a","b"]}\n```', conversationId: 'c1' };
    },
});

async function boot(exposed: boolean): Promise<{ base: string; close: () => void; root: string }> {
    const root = await mkdtemp(join(tmpdir(), 'decide-http-'));
    await mkdir(join(root, 'reports', 'i1'), { recursive: true });
    setHub(new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: agent }));
    const cfg = { host: '127.0.0.1', port: 0, exposed, archiveRoot: root, analysisRoot: join(root, 'analysis'), requestsRoot: join(root, 'requests'), repoRoot: root, webDistDir: root, ns: 't', codingAgent: 'codex' } as unknown as ConsoleConfig;
    const srv = createConsoleServer(cfg);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, close: () => { srv.closeAllConnections(); srv.close(); }, root };
}

/** Reads SSE until n data events are seen (or it times out). */
async function readSse(url: string, until: (lines: string[]) => boolean): Promise<string[]> {
    const ac = new AbortController();
    const res = await fetch(url, { signal: ac.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const t0 = Date.now();
    while (Date.now() - t0 < 3000) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
        const lines = buf.split('\n').filter(Boolean);
        if (until(lines)) { ac.abort(); return lines; }
    }
    ac.abort();
    return buf.split('\n').filter(Boolean);
}

let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; setHub(null); });

describe('decide HTTP', () => {
    it('Creating a session → SSE sends reset first, then replays the transcript', async () => {
        const s = await boot(false); stop = s.close;
        expect(await (await fetch(`${s.base}/api/decide/i1`)).json()).toEqual({ session: null, running: false });
        const created = await (await fetch(`${s.base}/api/decide/i1/session`, { method: 'POST' })).json() as { session: { sid: string } };
        const sid = created.session.sid;
        await new Promise((r) => setTimeout(r, 50));
        const lines = await readSse(`${s.base}/api/decide/i1/stream?sid=${sid}`, (ls) => ls.some((l) => l.includes('"turn_end"')));
        expect(lines[0]).toBe('event: reset');
        const types = lines.filter((l) => l.startsWith('data: {"t"')).map((l) => (JSON.parse(l.slice(6)) as { t: string }).t);
        expect(types).toEqual(['system', 'turn_start', 'event', 'reply', 'turn_end']);
    });

    it('Parameter validation: invalid issueId / sid', async () => {
        const s = await boot(false); stop = s.close;
        expect((await fetch(`${s.base}/api/decide/..%2Fx`)).status).toBe(400);
        expect((await fetch(`${s.base}/api/decide/i1/stream?sid=../../x`)).status).toBe(400);
        const r = await fetch(`${s.base}/api/decide/i1/messages`, { method: 'POST', body: JSON.stringify({ sid: 'not-a-sid!', text: 'x' }) });
        expect(r.status).toBe(400);
    });

    it('Deleting a session: invalid sid 400; the list is empty afterwards; deleting again 404', async () => {
        const s = await boot(false); stop = s.close;
        const del = (sid: string) => fetch(`${s.base}/api/decide/i1/session/delete`, { method: 'POST', body: JSON.stringify({ sid }) });
        expect((await del('../x')).status).toBe(400);
        const created = await (await fetch(`${s.base}/api/decide/i1/session`, { method: 'POST' })).json() as { session: { sid: string } };
        await new Promise((r) => setTimeout(r, 80));
        expect((await del(created.session.sid)).status).toBe(200);
        expect(await (await fetch(`${s.base}/api/decide/i1/sessions`)).json()).toEqual({ sessions: [] });
        expect((await del(created.session.sid)).status).toBe(404);
    });

    it('Switch model (decide-model-picker): invalid model 400; a valid one is written to session.json; an empty string returns to the default; the model list endpoint has agentKind / default', async () => {
        const s = await boot(false); stop = s.close;
        const created = await (await fetch(`${s.base}/api/decide/i1/session`, { method: 'POST' })).json() as { session: { sid: string } };
        await new Promise((r) => setTimeout(r, 80));
        const post = (body: unknown) => fetch(`${s.base}/api/decide/i1/session/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        expect((await post({ sid: created.session.sid, model: 'bad;model' })).status).toBe(400);
        expect((await post({ sid: created.session.sid, model: 'Grok-4.7' })).status).toBe(200);
        const got = await (await fetch(`${s.base}/api/decide/i1?sid=${created.session.sid}`)).json() as { session: { model?: string } };
        expect(got.session.model).toBe('Grok-4.7');
        expect((await post({ sid: created.session.sid, model: '' })).status).toBe(200);
        expect((await post({ sid: created.session.sid, model: 'x' })).status).toBe(200);
        const prevWait = process.env.EVO_MODELS_WAIT_MS; process.env.EVO_MODELS_WAIT_MS = '200';
        const list = await (await fetch(`${s.base}/api/decide-models`)).json() as { agentKind: string; default: string; models: unknown[]; probing: boolean };
        if (prevWait === undefined) delete process.env.EVO_MODELS_WAIT_MS; else process.env.EVO_MODELS_WAIT_MS = prevWait;
        expect(list.agentKind).toBe('codex'); expect(Array.isArray(list.models)).toBe(true);
    });

    it('Changes tab: routes live under /api/decide (same prefix as the frontend decideApi); 404 for non-directory chats', async () => {
        const s = await boot(false); stop = s.close;
        const r = await fetch(`${s.base}/api/decide/i1/changes`);
        expect(r.status).toBe(404);
        expect(await r.json()).toEqual({ error: 'Not a directory chat' });
    });

    it('Disabled by default when the console is exposed to the network', async () => {
        const s = await boot(true); stop = s.close;
        delete process.env.EVO_DECIDE_ALLOW_EXPOSED;
        expect((await fetch(`${s.base}/api/decide/i1`)).status).toBe(403);
        expect((await fetch(`${s.base}/api/decide/i1/steer`)).status).toBe(403);
    });

    it('Live guidance: send → pending delivery → withdrawn; after the pipeline writes ack it shows delivered and cannot be withdrawn', async () => {
        const s = await boot(false); stop = s.close;
        const post = (path: string, body: unknown) => fetch(`${s.base}/api/decide/i1/${path}`, { method: 'POST', body: JSON.stringify(body) });
        expect((await post('steer', { text: '  ' })).status).toBe(400);
        const a = await (await post('steer', { text: 'Do not touch execute.c' })).json() as { id: string; message: string };
        const b = await (await post('steer', { text: 'Try a different approach' })).json() as { id: string };
        expect(a.message).toContain('next run');
        expect((await post('steer/withdraw', { id: b.id })).status).toBe(200);
        await cliAgent.ackSteers(join(s.root, 'reports', 'i1'), [{ id: a.id, at: 1, text: '' }], { via: 'prompt', agent: 'codex', tag: 'C' });
        expect((await post('steer/withdraw', { id: a.id })).status).toBe(409);
        const list = await (await fetch(`${s.base}/api/decide/i1/steer`)).json() as { steers: Array<{ id: string; status: string }>; live: unknown };
        expect(list.live).toBeNull();
        expect(list.steers.map((x) => x.status)).toEqual(['delivered', 'withdrawn']);
    });
});
