import { describe, it, expect } from 'vitest';
import { V3GraphSchema, V3IterSchema } from './schema.js';

const ok = (g: unknown) => V3GraphSchema.safeParse(g).success;

describe('iter v0.3 schema', () => {
  it('all five node kinds + the new edges pass', () => {
    expect(ok({
      entry: 'a',
      nodes: [
        { id: 'a', kind: 'agent', backend: 'llm', prompt: { template: 'Q: {{q}}' }, inputs: { q: 'task.q' }, next: { to: 'r' } },
        { id: 'r', kind: 'run', category: 'operator', impl: 'registry://op/select@1', next: { to: 'c' } },
        { id: 'c', kind: 'check', eval: 'rule', rules: [{ when: { op: 'gt', args: [{ var: 'r.score' }, { lit: 0 }] }, key: 'good' }],
          default: 'bad', on: { good: { to: 's' }, bad: { to: 'a', loop: 'retry', limit: 3 } } },
        { id: 's', kind: 'subgraph', graph: { entry: 'x', nodes: [{ id: 'x', kind: 'run', category: 'exec', impl: 'registry://x', next: { return: { status: 'ok' } } }] },
          over: { items: 'r.items', concurrency: 2, join: 'all', order: 'completion' }, next: 'done', onExhausted: { escalate: 'human' } },
        { id: 'k', kind: 'store', backend: 'counter' },
      ],
    })).toBe(true);
  });

  it('agent / check / store / subgraph must not carry impl; other constraints are enforced', () => {
    // agent 带 impl:strict 拒
    expect(ok({ entry: 'a', nodes: [{ id: 'a', kind: 'agent', backend: 'llm', impl: 'registry://x' }] })).toBe(false);
    // subgraph 带 impl:拒
    expect(ok({ entry: 's', nodes: [{ id: 's', kind: 'subgraph', impl: 'registry://x' }] })).toBe(false);
    // run 缺 category:拒
    expect(ok({ entry: 'r', nodes: [{ id: 'r', kind: 'run', impl: 'registry://x' }] })).toBe(false);
    // run 缺 impl:拒
    expect(ok({ entry: 'r', nodes: [{ id: 'r', kind: 'run', category: 'exec' }] })).toBe(false);
    // 边带 impl:拒
    expect(ok({ entry: 'r', nodes: [{ id: 'r', kind: 'run', category: 'exec', impl: 'registry://x', next: { to: 'r', impl: 'registry://y' } }] })).toBe(false);
  });

  it('the old edges retry / backTo / rotate and the old node kinds claim / map are no longer valid', () => {
    expect(ok({ entry: 'r', nodes: [{ id: 'r', kind: 'run', category: 'exec', impl: 'registry://x', next: { backTo: 'r' } }] })).toBe(false);
    expect(ok({ entry: 'r', nodes: [{ id: 'r', kind: 'run', category: 'exec', impl: 'registry://x', next: { rotate: true } }] })).toBe(false);
    expect(ok({ entry: 'c', nodes: [{ id: 'c', kind: 'claim', role: 'x', output: { contract: 'c', claims: [] } }] })).toBe(false);
    expect(ok({ entry: 'm', nodes: [{ id: 'm', kind: 'map', over: 'xs', body: { entry: 'a', nodes: [] }, gather: 'g' }] })).toBe(false);
  });

  it('a whole 0.3 file: formatVersion must be 0.3.0', () => {
    const base = {
      meta: { id: 't', name: 't', intents: [] },
      artifact: { class: 'knowledge', target: 'registry://target/x' },
      iterator: { graph: { entry: 'r', nodes: [{ id: 'r', kind: 'run', category: 'exec', impl: 'registry://x', next: 'done' }] } },
      governance: { profile: 'research', disabled: [] },
      editable: [],
    };
    expect(V3IterSchema.safeParse({ formatVersion: '0.3.0', ...base }).success).toBe(true);
    expect(V3IterSchema.safeParse({ formatVersion: '0.2.0', ...base }).success).toBe(false);
  });
});

describe('the head of a value path must be in scope (a derived iter referencing a non-existent node silently yields undefined at run time)', () => {
  it('referencing a non-existent node errors; builtin names, this-layer and outer-layer nodes, and subgraph returns are all allowed', async () => {
    const { validateV3GraphRaw } = await import('./validate.js');
    const g = (bind: string) => ({ entry: 'a', nodes: [
      { id: 'a', kind: 'run', category: 'operator', impl: 'registry://x/a@1', inputs: { n: 'task.n' }, next: { to: 'S' } },
      { id: 'S', kind: 'subgraph', graph: { entry: 'b', nodes: [
        { id: 'b', kind: 'run', category: 'operator', impl: 'registry://x/b@1', inputs: { v: bind }, next: { return: { status: 'ok', set: { out: 'b.v' } } } },
      ] }, next: { to: 'c' } },
      { id: 'c', kind: 'check', eval: 'rule', rules: [{ when: { op: 'gt', args: [{ var: 'S.out' }, { var: 'iter.k' }] }, key: 'y' }], default: 'n', on: { y: 'done', n: 'done' } },
    ] });
    for (const ok of ['a.x', 'iter.k', 'task.n', 'item', 'config.z']) expect(validateV3GraphRaw(g(ok)).errors).toEqual([]);
    expect(validateV3GraphRaw(g('active.batch')).errors.map((e) => e.message).join()).toContain('"active" is not a node in scope');
  });
});
describe('nodes must be reachable from entry (a derived iter changed a subgraph entry and the former entry became a dead node)', () => {
  it('an unreachable node errors', async () => {
    const { validateV3GraphRaw } = await import('./validate.js');
    const r = validateV3GraphRaw({ entry: 'b', nodes: [
      { id: 'a', kind: 'run', category: 'operator', impl: 'registry://x/a@1', next: { to: 'b' } },
      { id: 'b', kind: 'run', category: 'operator', impl: 'registry://x/b@1', inputs: { v: 'a.x' }, next: 'done' },
    ] });
    expect(r.errors.map((e) => e.message)).toEqual(['node "a" is unreachable from entry "b"']);
  });
});
