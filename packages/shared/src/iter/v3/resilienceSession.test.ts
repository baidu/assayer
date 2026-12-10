//:识别器注册表 + coding-agent 会话端口统一稳定性
import { describe, it, expect, afterEach } from 'vitest';
import { resilientSession, recognizeFailure, registerFailureRecognizer, __clearFailureRecognizers, resolveResilienceImpl, type RawSession } from './resilience.js';
import { runGraph3 } from './interpret.js';
import type { V3Graph } from './schema.js';

afterEach(() => __clearFailureRecognizers());
const script = (outs: Array<Record<string, unknown> | Error>): { raw: RawSession; calls: Array<{ model: string; conversationId?: string }> } => {
  const calls: Array<{ model: string; conversationId?: string }> = []; let k = 0;
  return { calls, raw: async (req) => { calls.push({ model: req.model, conversationId: req.conversationId }); const o = outs[k++]!; if (o instanceof Error) throw o; return o; } };
};

describe('recognizers', () => {
  it('default recognition: refusal / content filter / empty reply / gateway / timeout / environment', () => {
    expect(recognizeFailure({ infraKind: 'refusal' })).toEqual({ cls: 'channel', sub: 'refusal' });
    expect(recognizeFailure({ body: '<<<REFUSED>>>' })).toEqual({ cls: 'channel', sub: 'refusal' });
    expect(recognizeFailure({ infraKind: 'content-filter' })).toEqual({ cls: 'channel', sub: 'content-filter' });
    expect(recognizeFailure({ infraKind: 'no-reply' })).toEqual({ cls: 'channel', sub: 'no-reply' });
    expect(recognizeFailure({ message: 'http 503: upstream' })).toEqual({ cls: 'channel', sub: 'gateway' });
    expect(recognizeFailure({ message: 'request timed out' })).toEqual({ cls: 'timeout', sub: 'timeout' });
    expect(recognizeFailure({ message: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' })).toEqual({ cls: 'env', sub: 'docker-daemon' });
    expect(recognizeFailure({ message: 'weird' })).toEqual({ cls: 'channel', sub: 'unknown' });
    expect(recognizeFailure({ body: 'a normal reply' })).toBeUndefined();
  });
  it('a topic can register its own recognizer (before the defaults)', () => {
    registerFailureRecognizer((s) => (/report missing/.test(s.message ?? '') ? { cls: 'env', sub: 'judge-report-missing' } : undefined));
    expect(recognizeFailure({ message: 'judge report missing' })).toEqual({ cls: 'env', sub: 'judge-report-missing' });
  });
});

describe('resilientSession', () => {
  it('default implementation: a refusal retries on the same model and session; success carries attempts (with subclasses)', async () => {
    const { raw, calls } = script([{ body: '<<<REFUSED>>>' }, { body: 'done', conversationId: 'c2' }]);
    const r = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m1', 'm2'], conversationId: 'c1' });
    expect(calls).toEqual([{ model: 'm1', conversationId: 'c1' }, { model: 'm1', conversationId: 'c1' }]);
    expect(r.body).toBe('done');
    expect((r.attempts as Array<{ ok: boolean; sub?: string }>).map((a) => [a.ok, a.sub])).toEqual([[false, 'refusal'], [true, undefined]]);
  });
  it('refusal-fresh-session: a refusal opens a new session and switches to the next model', async () => {
    const { raw, calls } = script([{ body: 'x', infra: { kind: 'refusal' } }, { body: 'ok' }]);
    const r = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m1', 'm2'], conversationId: 'c1', resilience: { impl: 'registry://resilience/refusal-fresh-session' } });
    expect(calls).toEqual([{ model: 'm1', conversationId: 'c1' }, { model: 'm2', conversationId: undefined }]);
    expect(r.body).toBe('ok');
  });
  it('quota exhausted: returns status=infra (no throw, recordable and replayable)', async () => {
    const { raw, calls } = script([{ body: '' }, new Error('http 502'), { body: '' }]);
    const r = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m1'], resilience: { quota: { perModel: 3 } } });
    expect(calls.length).toBe(3);
    expect(r.status).toBe('infra');
    expect(r.failure).toBe('channel');
    expect((r.attempts as Array<{ sub?: string }>).map((a) => a.sub)).toEqual(['no-reply', 'gateway', 'no-reply']);
  });
  it('timeout: output counts as a normal result, no output is handled as a timeout; the stop action halts immediately', async () => {
    const a = script([{ body: 'partial', timedOut: true }]);
    expect((await resilientSession(a.raw)({ driver: 'x', chain: ['m'] })).body).toBe('partial');
    const b = script([{ body: '', timedOut: true }, { body: 'late' }]);
    const r = await resilientSession(b.raw)({ driver: 'x', chain: ['m'], resilience: { actions: { timeout: 'stop' } } });
    expect(b.calls.length).toBe(1);
    expect(r.status).toBe('infra'); expect(r.failure).toBe('timeout');
  });
  // 以下用底座真实产出的形状:超时被杀时总带 infra no-reply;正文为空(bodySource none)或只有工具调用前的开场白(preamble)
  const killed = (o: { active?: boolean; preamble?: boolean } = {}): Record<string, unknown> => ({
    body: o.preamble ? 'Let me take a look at compiler.py' : '', bodySource: o.preamble ? 'preamble' : 'none', timedOut: true, execCode: 143,
    infra: { kind: 'no-reply', detail: `the base produced no final reply (body source=${o.preamble ? 'preamble' : 'none'}, 97434 events, execCode=143)` },
    ...(o.active ? { activeAtTimeout: true } : {}) });
  const subs = (r: Record<string, unknown>): Array<[boolean, string | undefined]> => (r.attempts as Array<{ ok: boolean; sub?: string }>).map((a) => [a.ok, a.sub]);
  it('timed out without converging: still working at the deadline → timeout / nonconverged, not a channel failure (empty body and preamble-only both count)', async () => {
    expect(recognizeFailure({ timedOut: true, nonConverged: true })).toEqual({ cls: 'timeout', sub: 'nonconverged' });
    const { raw, calls } = script([killed({ active: true }), killed({ active: true, preamble: true })]);
    const r = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m'] });
    expect(calls.length).toBe(2);   // 超时类缺省动作 = 同模型重试,节点内行为不变
    expect(r.status).toBe('infra'); expect(r.failure).toBe('timeout');
    expect(r.infra).toEqual({ kind: 'nonconverged', detail: expect.stringContaining('execCode=143') });
    expect(subs(r)).toEqual([[false, 'nonconverged'], [false, 'nonconverged']]);
    expect((r.attempts as Array<{ failure?: string }>)[0]!.failure).toMatch(/^timeout: .*execCode=143/);
  });
  it('timed out without converging: actions.timeout in the iter applies to it', async () => {
    const { raw, calls } = script([killed({ active: true }), { body: 'late' }]);
    const r = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m'], resilience: { actions: { timeout: 'stop' } } });
    expect(calls.length).toBe(1);
    expect(r.failure).toBe('timeout'); expect((r.infra as { kind: string }).kind).toBe('nonconverged');
  });
  it('timed out but idle at the deadline → still channel no-reply (same as before the change)', async () => {
    const { raw } = script([killed(), killed({ preamble: true })]);
    const r = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m'] });
    expect(r.failure).toBe('channel'); expect((r.infra as { kind: string }).kind).toBe('no-reply');
    expect(subs(r)).toEqual([[false, 'no-reply'], [false, 'no-reply']]);
  });
  it('the last attempt decides: nonconverged then a gateway error → channel failure; the reverse → nonconverged', async () => {
    const gw = { body: '', infra: { kind: 'gateway', detail: 'http 502' } };
    const a = script([killed({ active: true }), gw]);
    const ra = await resilientSession(a.raw)({ driver: 'coding-agent', chain: ['m'] });
    expect(ra.failure).toBe('channel'); expect((ra.infra as { kind: string }).kind).toBe('gateway');
    expect(subs(ra)).toEqual([[false, 'nonconverged'], [false, 'gateway']]);
    const b = script([gw, killed({ active: true })]);
    const rb = await resilientSession(b.raw)({ driver: 'coding-agent', chain: ['m'] });
    expect(rb.failure).toBe('timeout'); expect((rb.infra as { kind: string }).kind).toBe('nonconverged');
  });
  it('timed out but with a final reply → normal output; retry succeeds after nonconvergence → normal output', async () => {
    const a = script([{ body: '{"ok":true}', bodySource: 'done', timedOut: true, activeAtTimeout: true }]);
    const ra = await resilientSession(a.raw)({ driver: 'coding-agent', chain: ['m'] });
    expect(ra.status).toBeUndefined(); expect(ra.body).toBe('{"ok":true}');
    const b = script([killed({ active: true }), { body: 'done' }]);
    const rb = await resilientSession(b.raw)({ driver: 'coding-agent', chain: ['m'] });
    expect(rb.status).toBeUndefined(); expect(rb.body).toBe('done');
    expect(subs(rb)).toEqual([[false, 'nonconverged'], [true, undefined]]);
  });
  it('an unregistered implementation errors; the default implementation is registered', async () => {
    expect(resolveResilienceImpl(undefined)).toBeDefined();
    await expect(resilientSession(script([]).raw)({ driver: 'x', resilience: { impl: 'registry://resilience/nope' } })).rejects.toThrow('is not registered');
  });
});

describe('on the graph: resilience retries do not consume the back-edge limit; once exhausted the check routes', () => {
  const graph = { entry: 'a', nodes: [
    { id: 'c', kind: 'store', backend: 'counter' },
    { id: 'a', kind: 'agent', backend: 'coding-agent', prompt: { template: 'fix' }, policy: { resilience: { quota: { perModel: 3 } } }, next: { to: 'k' } },
    { id: 'k', kind: 'check', eval: 'rule', rules: [{ when: { op: 'eq', args: [{ var: 'a.status' }, { lit: 'infra' }] }, key: 'infra' }], default: 'ok', on: { infra: { escalate: 'abort' }, ok: { to: 'lim' } } },
    { id: 'lim', kind: 'check', eval: 'limit', counter: 'c', max: 1, increment: true, on: { under: { to: 'a', loop: 'rework' }, over: 'done' } },
  ] } as unknown as V3Graph;
  it('success after two refusals: the node counts once and the back-edge counter increments once', async () => {
    const outs = [{ body: '<<<REFUSED>>>' }, { body: '<<<REFUSED>>>' }, { body: 'v1' }, { body: 'v2' }];
    let k = 0; const calls: string[] = [];
    const session = resilientSession(async (req) => { calls.push(req.model); return outs[k++]!; });
    const r = await runGraph3({ graph, mode: 'live', live: { session: (req) => session({ ...req, chain: ['m'] } as never) } });
    expect(r.exit.kind).toBe('done');
    expect(calls.length).toBe(4);   // 3 次(含 2 次稳定性重试)+ 1 次返修
  });
  it('quota exhausted: status=infra, the check routes to escalate', async () => {
    const session = resilientSession(async () => ({ body: '' }));
    const r = await runGraph3({ graph, mode: 'live', live: { session: (req) => session({ ...req, chain: ['m'] } as never) } });
    expect(r.exit.kind).toBe('escalated');
  });
});
