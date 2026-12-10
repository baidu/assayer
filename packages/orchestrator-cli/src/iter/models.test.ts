//:Model probe —— classifies gateway responses (vision / text only / unavailable / unknown), max_tokens param retry, timeout retry, cache.
import { describe, it, expect } from 'vitest';
import { probeModels, probeVisionOne, renderModels } from './models.js';

// Fake gateway: answers differently per model name
const fakeFetch = (calls: { n: number; bodies: Array<Record<string, unknown>> }, slow: Set<string> = new Set()): typeof fetch => {
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }, { id: 'c' }, { id: 'd' }, { id: 'e' }] }), { status: 200 });
    const body = JSON.parse(String(init?.body)) as { model: string; max_tokens?: number; max_completion_tokens?: number };
    calls.n++; calls.bodies.push(body);
    const m = body.model;
    const json = (status: number, o: unknown): Response => new Response(JSON.stringify(o), { status });
    if (slow.has(m) && calls.bodies.filter((b) => b.model === m).length === 1) { const e = new Error('The operation was aborted due to timeout'); throw e; }
    if (m === 'a') return json(200, { choices: [{ message: { content: 'red' } }] });
    if (m === 'b') return json(400, { error: { message: 'Model only supports text input. (request id: x1)' } });
    if (m === 'c') return json(503, { error: { message: 'Model c has no channel available under group 203005 (distributor)' } });
    if (m === 'd' && body.max_tokens) return json(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } });
    if (m === 'd') return json(200, { choices: [] });
    return json(400, { error: { message: 'Invalid content type. image_url is only supported by certain models' } });
  }) as unknown as typeof fetch;
  return f;
};

describe('probeModels', () => {
  it('no vision probe: list only, sorted, vision=unknown; rendering splits into four groups', async () => {
    const models = await probeModels({ vision: false }, { fetch: fakeFetch({ n: 0, bodies: [] }), now: () => 1 });
    expect(models.map((m) => [m.id, m.vision])).toEqual([['a', 'unknown'], ['b', 'unknown'], ['c', 'unknown'], ['d', 'unknown'], ['e', 'unknown']]);
    const t = renderModels(models);
    expect(t).toContain('5 models in total'); expect(t).toContain('Not probed: a / b / c / d / e');
  });
  it('vision probe: 200 → vision; unsupported modality / image_url only → text; 5xx no channel → unavailable; max_tokens rejected → retry with max_completion_tokens; timeout retried once', async () => {
    const calls = { n: 0, bodies: [] as Array<Record<string, unknown>> };
    const models = await probeModels({ vision: true }, { fetch: fakeFetch(calls, new Set(['a'])), now: () => 1, timeoutMs: 1000 });
    const by = Object.fromEntries(models.map((m) => [m.id, m]));
    expect(by.a!.vision).toBe('vision');                                 // first attempt times out, retry succeeds
    expect(by.b!.vision).toBe('text'); expect(by.b!.detail).not.toContain('request id');
    expect(by.c!.vision).toBe('unavailable');
    expect(by.d!.vision).toBe('vision');                                 // first max_tokens 400, then max_completion_tokens 200
    expect(by.e!.vision).toBe('text');
    expect(calls.bodies.filter((b) => b.model === 'a').length).toBe(2);
    expect(calls.bodies.filter((b) => b.model === 'd').map((b) => [b.max_tokens, b.max_completion_tokens])).toEqual([[1, undefined], [undefined, 1]]);
    const t = renderModels(models);
    expect(t).toContain('Vision: a / d'); expect(t).toContain('Text only: b / e'); expect(t).toContain('Unavailable (no channel / error): c'); expect(t).not.toContain('Not probed');
  });
  it('caches for 10 minutes: a second call in the same process does not hit the gateway again; refresh re-probes; persistent timeout → unknown with detail', async () => {
    const calls = { n: 0, bodies: [] as Array<Record<string, unknown>> };
    let now = 1;
    const deps = { fetch: fakeFetch(calls), now: () => now, timeoutMs: 1000 };
    await probeModels({ vision: true, refresh: true }, deps);              // module-level cache was filled by earlier tests: force a re-probe first
    const n1 = calls.n;
    expect(n1).toBe(6);                                                     // 5 models + 1 timeout retry for a
    await probeModels({ vision: true }, deps);
    expect(calls.n).toBe(n1);                                               // no gateway calls within 10 minutes
    now += 11 * 60_000;
    await probeModels({ vision: true }, deps);
    expect(calls.n).toBeGreaterThan(n1);                                     // hits the gateway again after expiry
    expect(calls.n - n1).toBeLessThanOrEqual(6);                             // /models is not counted; 5 models (at most +1 timeout retry)
    // persistent timeout → unknown
    const slowFetch = (async () => { throw new Error('The operation was aborted due to timeout'); }) as unknown as typeof fetch;
    const one = await probeVisionOne('zz', { fetch: slowFetch, timeoutMs: 100 });
    expect(one).toMatchObject({ id: 'zz', vision: 'unknown' });
  });
});
