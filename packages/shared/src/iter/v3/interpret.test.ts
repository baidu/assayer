import { describe, it, expect, beforeEach } from 'vitest';
import { runGraph3, type RunState } from './interpret.js';
import { registerRun, __clearRunRunners } from './runtime.js';
import type { V3Graph } from './schema.js';
import { resilientLlm } from './resilience.js';
import { loadEnv } from '../../config/env.js';

const echoLlm = (calls: string[] = []) => async ({ messages, model }: { messages: { content: string }[]; model: string }) => {
  const last = messages[messages.length - 1]!.content; calls.push(`${model}:${last}`); return `echo(${last})`;
};

beforeEach(() => {
  __clearRunRunners();
  registerRun('registry://t/add', { category: 'operator', run: (i) => ({ value: Number(i.a ?? 0) + Number(i.b ?? 0) }) });
  registerRun('registry://t/boom', { category: 'exec', run: () => { throw new Error('boom'); } });
  registerRun('registry://t/pick', { category: 'operator', run: async (i, ctx) => ({
    value: await ctx.ports.random('pick', { xs: i.xs }, () => (i.xs as number[])[1]) }) });
  registerRun('registry://t/sleep', { category: 'exec', run: async (i) => { await new Promise((r) => setTimeout(r, Number(i.ms))); return { value: i.ms }; } });
});

describe('interpreter 0.3: results, errors, routing', () => {
  it('results are written to vars[node id]; an error becomes status=error and follows next; a rule branches on status', async () => {
    const g: V3Graph = { entry: 'a', nodes: [
      { id: 'a', kind: 'run', category: 'operator', impl: 'registry://t/add', inputs: { a: { lit: 2 }, b: { lit: 3 } }, next: { to: 'b' } },
      { id: 'b', kind: 'run', category: 'exec', impl: 'registry://t/boom', next: { to: 'c' } },
      { id: 'c', kind: 'check', eval: 'rule', rules: [{ when: { op: 'eq', args: [{ var: 'b.status' }, { lit: 'error' }] }, key: 'failed' }],
        default: 'fine', on: { failed: 'done', fine: { escalate: 'human' } } },
    ] };
    const r = await runGraph3({ graph: g });
    expect(r.exit.kind).toBe('done');
    expect(r.vars.a).toMatchObject({ status: 'ok', value: 5 });
    expect(r.vars.b).toMatchObject({ status: 'error' });
    expect(r.trace.map((s) => `${s.path}:${s.routeKey ?? s.route}`)).toEqual(['a:to:b', 'b:to:c', 'c:failed']);
  });

  it('back-edge limit exhausted → exhausted → the subgraph onExhausted; return carries status back to the parent graph', async () => {
    const g: V3Graph = { entry: 's', nodes: [
      { id: 's', kind: 'subgraph', graph: { entry: 'x', nodes: [
        { id: 'x', kind: 'run', category: 'operator', impl: 'registry://t/add', next: { to: 'x', loop: 'spin', limit: 2 } },
      ] }, onExhausted: { to: 't' }, next: 'done' },
      { id: 't', kind: 'subgraph', graph: { entry: 'y', nodes: [
        { id: 'y', kind: 'run', category: 'operator', impl: 'registry://t/add', inputs: { a: { lit: 1 } },
          next: { return: { status: 'needs_human', set: { got: 'y.value' } } } },
      ] }, next: { to: 'k' } },
      { id: 'k', kind: 'check', eval: 'route-on', var: 't.status', on: { needs_human: 'done' } },
    ] };
    const r = await runGraph3({ graph: g });
    expect(r.exit.kind).toBe('done');
    expect(r.vars.s).toMatchObject({ status: 'exhausted' });
    expect(r.vars.t).toEqual({ status: 'needs_human', got: 1 });
    expect(r.trace.filter((s) => s.path === 's/x').length).toBe(3);
    expect(r.trace.map((s) => s.path)).toContain('t/y');
  });

  it('stores of a template subgraph are isolated per instance; the limit check reads the counter', async () => {
    const tpl: V3Graph = { entry: 'c', nodes: [
      { id: 'cnt', kind: 'store', backend: 'counter' },
      { id: 'c', kind: 'check', eval: 'limit', counter: 'cnt', max: 'config.max', increment: true,
        on: { under: { to: 'c', loop: 'l', limit: 10 }, over: { return: { status: 'ok' } } } },
    ] };
    const g: V3Graph = { entry: 'A', nodes: [
      { id: 'A', kind: 'subgraph', template: 'T', config: { max: 2 }, next: { to: 'B' } },
      { id: 'B', kind: 'subgraph', template: 'T', config: { max: 4 }, next: 'done' },
    ] };
    const r = await runGraph3({ graph: g, templates: { T: tpl } });
    expect(r.exit.kind).toBe('done');
    expect(r.trace.filter((s) => s.path === 'A/c').length).toBe(3);
    expect(r.trace.filter((s) => s.path === 'B/c').length).toBe(5);
    expect(r.state().stores['A#cnt']).toBe(3);
    expect(r.state().stores['B#cnt']).toBe(5);
  });
});

describe('interpreter 0.3: port recording and replay (conditional equivalence)', () => {
  const g: V3Graph = { entry: 'p', nodes: [
    { id: 'p', kind: 'run', category: 'operator', impl: 'registry://t/pick', inputs: { xs: { lit: [10, 20, 30] } }, next: { to: 'q' } },
    { id: 'q', kind: 'agent', backend: 'llm', prompt: { system: 'sys', template: 'n={{n}}' }, inputs: { n: 'p.value' }, next: 'done' },
  ] };
  it('live records random and llm calls; replay injects without calling the backend; a different request is detected', async () => {
    const calls: string[] = [];
    const live = await runGraph3({ graph: g, live: { rawLlm: echoLlm(calls) }, defaultModel: 'M' });
    expect(live.vars.q).toMatchObject({ status: 'ok', raw: 'echo(n=20)' });
    expect(calls).toEqual(['M:n=20']);
    const rec = live.tape.events;
    const rep = await runGraph3({ graph: g, mode: 'replay', recorded: rec, defaultModel: 'M' });
    expect(rep.vars.q).toEqual(live.vars.q);
    expect(rep.tape.divergences).toEqual([]);
    expect(calls.length).toBe(1);
    // 改 prompt:回放仍注入录下的回复,但"调用前比对"报 request-mismatch
    const g2 = JSON.parse(JSON.stringify(g)) as V3Graph;
    (g2.nodes[1] as { prompt: { template: string } }).prompt.template = 'N={{n}}';
    const rep2 = await runGraph3({ graph: g2, mode: 'replay', recorded: rec, defaultModel: 'M' });
    expect(rep2.tape.divergences.map((d) => d.kind)).toEqual(['request-mismatch']);
    // 改随机候选集:报 dist-mismatch
    const g3 = JSON.parse(JSON.stringify(g)) as V3Graph;
    (g3.nodes[0] as { inputs: Record<string, unknown> }).inputs.xs = { lit: [10, 20, 31] };
    const rep3 = await runGraph3({ graph: g3, mode: 'replay', recorded: rec, defaultModel: 'M' });
    expect(rep3.tape.divergences.map((d) => d.kind)).toContain('dist-mismatch');
  });
});

describe('resilience', () => {
  it('an empty reply is a channel failure: retry on the same model then switch to the next; all exhausted → InfraError', async () => {
    const seen: string[] = [];
    const raw = async ({ model }: { model: string }) => { seen.push(model); return model === 'B' ? 'hi' : ''; };
    const llm = resilientLlm(raw, { quota: { perModel: 2 } });
    const r = await llm({ model: 'A', chain: ['A', 'B'], messages: [{ role: 'user', content: 'x' }] });
    expect(r.text).toBe('hi');
    expect(seen).toEqual(['A', 'A', 'B']);
    await expect(resilientLlm(async () => '', { quota: { perModel: 1 } })({ model: 'A', chain: ['A'], messages: [] })).rejects.toThrow(/quota exhausted/);
  });
  it('agent node quota exhausted → status=infra without throwing', async () => {
    const g: V3Graph = { entry: 'q', nodes: [{ id: 'q', kind: 'agent', backend: 'llm', prompt: { template: 'x' }, next: 'done' }] };
    const r = await runGraph3({ graph: g, live: { rawLlm: async () => '' }, policies: { resilience: { quota: { perModel: 1 } } } });
    expect(r.vars.q).toMatchObject({ status: 'infra' });
  });
});

describe('default model of an agent node', () => {
  const g: V3Graph = { entry: 'q', nodes: [{ id: 'q', kind: 'agent', backend: 'llm', prompt: { template: 'x' }, next: 'done' }] };
  const withMainModel = async <T>(value: string, fn: () => Promise<T>): Promise<T> => {
    loadEnv();   // make sure a local .env has been read before the variable is overridden
    const saved = process.env.MAIN_MODEL; process.env.MAIN_MODEL = value;
    try { return await fn(); } finally { process.env.MAIN_MODEL = saved; }
  };
  const run = (opts: { iterConfig?: Record<string, unknown>; defaultModel?: string }, seen: string[]) =>
    runGraph3({ graph: g, ...opts, live: { rawLlm: async ({ model }: { model: string }) => { seen.push(model); return 'hi'; } } });
  it('iterator.config.model, then the caller default, then MAIN_MODEL', async () => {
    await withMainModel('from-env', async () => {
      const seen: string[] = [];
      await run({ iterConfig: { model: 'from-iter' }, defaultModel: 'from-caller' }, seen);
      await run({ defaultModel: 'from-caller' }, seen);
      await run({}, seen);
      expect(seen).toEqual(['from-iter', 'from-caller', 'from-env']);
    });
  });
  it('nothing configured → the node reports a configuration error instead of calling a built-in model', async () => {
    await withMainModel('', async () => {
      const seen: string[] = [];
      const r = await run({}, seen);
      expect(seen).toEqual([]);
      expect(r.vars.q).toMatchObject({ status: 'error' });
      expect(String((r.vars.q as { error?: string }).error)).toMatch(/No model configured/);
    });
  });
});

describe('over parallelism (convention 7)', () => {
  it('concurrency + order=completion: completion order is recorded and replay follows the recorded order', async () => {
    const g: V3Graph = { entry: 'o', nodes: [
      { id: 'o', kind: 'run', category: 'exec', impl: 'registry://t/sleep', inputs: { ms: 'item' },
        over: { items: 'task.ms', concurrency: 3, order: 'completion' }, next: 'done' },
    ] };
    const live = await runGraph3({ graph: g, task: { ms: [60, 10, 30] } });
    const v = live.vars.o as { items: { value: number }[]; order: number[] };
    expect(v.order).toEqual([1, 2, 0]);
    expect(v.items.map((x) => x.value)).toEqual([10, 30, 60]);
    const rep = await runGraph3({ graph: g, task: { ms: [60, 10, 30] }, mode: 'replay', recorded: live.tape.events });
    expect((rep.vars.o as { order: number[] }).order).toEqual([1, 2, 0]);
  });
  it('itemTimeoutMs: timed-out items are recorded as timeout, the rest proceed normally; first-k ends early', async () => {
    const g: V3Graph = { entry: 'o', nodes: [
      { id: 'o', kind: 'run', category: 'exec', impl: 'registry://t/sleep', inputs: { ms: 'item' },
        over: { items: 'task.ms', concurrency: 2, itemTimeoutMs: 40 }, next: 'done' },
    ] };
    const r = await runGraph3({ graph: g, task: { ms: [5, 200, 10] } });
    expect((r.vars.o as { items: { status: string }[] }).items.map((x) => x.status)).toEqual(['ok', 'timeout', 'ok']);
    const g2: V3Graph = { entry: 'o', nodes: [
      { id: 'o', kind: 'run', category: 'exec', impl: 'registry://t/sleep', inputs: { ms: 'item' },
        over: { items: 'task.ms', concurrency: 1, join: 'first-k', k: 2 }, next: 'done' },
    ] };
    const r2 = await runGraph3({ graph: g2, task: { ms: [1, 1, 1, 1] } });
    expect((r2.vars.o as { items: { status: string }[] }).items.map((x) => x.status)).toEqual(['ok', 'ok', 'cancelled', 'cancelled']);
  });
});

describe('run state and resume (convention 8)', () => {
  it('resuming from the saved state after an interruption inside a subgraph matches an uninterrupted run', async () => {
    const g: V3Graph = { entry: 's', nodes: [
      { id: 'cnt', kind: 'store', backend: 'counter' },
      { id: 's', kind: 'subgraph', graph: { entry: 'a', nodes: [
        { id: 'a', kind: 'run', category: 'operator', impl: 'registry://t/add', inputs: { a: { lit: 1 } }, next: { to: 'c' } },
        { id: 'c', kind: 'check', eval: 'limit', counter: 'cnt', max: 3, increment: true,
          on: { under: { to: 'a', loop: 'l', limit: 10 }, over: { return: { status: 'ok' } } } },
      ] }, next: { to: 'z' } },
      { id: 'z', kind: 'run', category: 'operator', impl: 'registry://t/add', inputs: { a: { lit: 7 } }, next: 'done' },
    ] };
    const full = await runGraph3({ graph: g });
    let saved: RunState | undefined; let n = 0;
    await expect(runGraph3({ graph: g, onStep: (_s, st) => { if (++n === 4) { saved = st(); throw new Error('process died'); } } })).rejects.toThrow('process died');
    expect(saved!.stack.map((f) => f.path)).toEqual(['', 's']);
    const resumed = await runGraph3({ graph: g, resumeFrom: saved });
    expect(resumed.exit.kind).toBe('done');
    expect(resumed.vars).toEqual(full.vars);
    expect(resumed.state().stores['#cnt']).toBe(full.state().stores['#cnt']);
    expect(resumed.trace.map((s) => s.path)).toEqual(full.trace.slice(4).map((s) => s.path));
  });
});

describe('onEnter: callback before a node starts', () => {
  it('paired with onStep, first in last out; a subgraph enters itself before its inner nodes; every back-edge entry calls back', async () => {
    const g: V3Graph = { entry: 's', nodes: [
      { id: 'cnt', kind: 'store', backend: 'counter' },
      { id: 's', kind: 'subgraph', graph: { entry: 'a', nodes: [
        { id: 'a', kind: 'run', category: 'operator', impl: 'registry://t/add', inputs: { a: { lit: 1 } }, next: { to: 'c' } },
        { id: 'c', kind: 'check', eval: 'limit', counter: 'cnt', max: 2, increment: true,
          on: { under: { to: 'a', loop: 'l', limit: 10 }, over: { return: { status: 'ok' } } } },
      ] }, next: { to: 'z' } },
      { id: 'z', kind: 'run', category: 'operator', impl: 'registry://t/add', inputs: { a: { lit: 7 } }, next: 'done' },
    ] };
    const ev: string[] = [];
    const r = await runGraph3({ graph: g, onEnter: (p, _n, k) => ev.push(`>${p}:${k}`), onStep: (s) => ev.push(`<${s.path}`) });
    expect(r.exit.kind).toBe('done');
    const pass = ['>s/a:run', '<s/a', '>s/c:check', '<s/c'];   // limit max=2:计数 1、2 走 under 回边,3 走 over → 三遍
    expect(ev).toEqual(['>s:subgraph', ...pass, ...pass, ...pass, '<s', '>z:run', '<z']);
    expect(ev.filter((e) => e.startsWith('>')).length).toBe(r.trace.length);
  });
});

describe('the visualization view reads the same run state', () => {
  it('current marks the cursor of each layer', async () => {
    const { viewV3 } = await import('./view.js');
    const g: V3Graph = { entry: 's', nodes: [
      { id: 's', kind: 'subgraph', graph: { entry: 'a', nodes: [
        { id: 'a', kind: 'run', category: 'operator', impl: 'registry://t/add', next: { to: 'b' } },
        { id: 'b', kind: 'run', category: 'operator', impl: 'registry://t/add', next: 'return' },
      ] }, next: 'done' },
    ] };
    let st: RunState | undefined;
    await runGraph3({ graph: g, onStep: (s, get) => { if (s.path === 's/a') st = get(); } });
    const v = viewV3(g, {}, st);
    expect(v.current).toEqual(['s', 's/b']);
    expect(v.edges.find((e) => e.from === 's/a')?.to).toBe('s/b');
    expect(v.nodes.map((n) => n.path)).toEqual(['s', 's/a', 's/b']);
  });
});

describe('environment failures fail the run directly (out of storage and the like)', () => {
  const fatal = (): Error => Object.assign(new Error('Out of storage: the disk holding /work has only 22G free'), { fatal: true });
  const chain = (impl: string): V3Graph => ({ entry: 'a', nodes: [
    { id: 'a', kind: 'run', category: 'operator', impl: 'registry://t/add', next: { to: 'b' } },
    { id: 'b', kind: 'run', category: 'exec', impl, next: { to: 'c' } },
    { id: 'c', kind: 'run', category: 'operator', impl: 'registry://t/add', next: 'done' },
  ] });

  it('a node throws an error marked fatal: runGraph3 ends with that error and later nodes do not run', async () => {
    registerRun('registry://t/nospace', { category: 'exec', run: () => { throw fatal(); } });
    const entered: string[] = [];
    let caught: unknown;
    try { await runGraph3({ graph: chain('registry://t/nospace'), onEnter: (p) => { entered.push(p); } }); } catch (e) { caught = e; }
    expect((caught as Error).message).toContain('Out of storage');
    expect(entered).toEqual(['a', 'b']);
  });

  it('an ordinary error still becomes status=error and the run continues', async () => {
    const entered: string[] = [];
    const r = await runGraph3({ graph: chain('registry://t/boom'), onEnter: (p) => { entered.push(p); } });
    expect(r.exit.kind).toBe('done');
    expect(r.vars.b).toMatchObject({ status: 'error' });
    expect(entered).toEqual(['a', 'b', 'c']);
  });

  it('the host callback before a node throws: the node does not run and the run ends with that error', async () => {
    const entered: string[] = [];
    let caught: unknown;
    try {
      await runGraph3({ graph: chain('registry://t/add'), onEnter: (p) => { if (p === 'b') throw fatal(); entered.push(p); } });
    } catch (e) { caught = e; }
    expect((caught as Error).message).toContain('Out of storage');
    expect(entered).toEqual(['a']);
  });
});
