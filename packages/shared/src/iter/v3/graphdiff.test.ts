import { describe, expect, it } from 'vitest';
import { diffGraphs } from './graphdiff.js';
import type { V3Graph } from './schema.js';

// 图差分:改 / 加 / 删 / 模板嵌套路径;被删节点保留在列表里且位置合理。

const node = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, kind: 'run', category: 'compute', impl: `registry://x/${id}`, next: 'done', ...extra });
const chain = (ids: string[]): V3Graph => {
  const nodes = ids.map((id, i) => node(id, { next: ids[i + 1] ?? 'done' }));
  return { entry: ids[0]!, nodes } as unknown as V3Graph;
};

describe('diffGraphs', () => {
  it('改节点 = changed;加节点 = added;删节点 = removed 且保留在原位附近', () => {
    const parent = chain(['a', 'b', 'c']);
    const cand: V3Graph = { entry: 'a', nodes: [node('a', { next: 'b' }), node('b', { impl: 'registry://x/b2', next: 'c' }), node('b05', { next: 'c' }), node('c', { next: 'd' }), node('d')] } as unknown as V3Graph;
    const d = diffGraphs({ graph: cand, templates: {} }, { graph: parent, templates: {} });
    expect(d.changed).toEqual(['b', 'c']);            // b 改 impl;c 的 next 从 done 改成 d
    expect(d.added).toEqual(['b05', 'd']);
    expect(d.removed).toEqual([]);
    expect(d.nodes.map((n) => [n.id, n.state])).toEqual([['a', 'unchanged'], ['b', 'changed'], ['b05', 'added'], ['c', 'changed'], ['d', 'added']]);
    const shrink = chain(['a', 'c']);
    const d2 = diffGraphs({ graph: shrink, templates: {} }, { graph: parent, templates: {} });
    expect(d2.nodes.map((n) => [n.id, n.state])).toEqual([['a', 'changed'], ['b', 'removed'], ['c', 'unchanged']]);   // a 的 next 从 b 改成 c
    expect(d2.removed).toEqual(['b']);
    expect(d2.edges.some((e) => e.from === 'b')).toBe(true);   // 幽灵节点带着它在亲代里的边
    expect(d2.total).toBe(3);
  });
  it('模板子图按调用点路径比较:同模板改一处只标那个节点;调用点换模板按 path 比(节点 id 不同才 added / removed)', () => {
    const tpl = (prompt: string): V3Graph => ({ entry: 'p', nodes: [{ id: 'p', kind: 'agent', backend: 'llm', prompt: { template: prompt }, next: 'done' }] } as unknown as V3Graph);
    const parent = { graph: { entry: 'g', nodes: [{ id: 'g', kind: 'subgraph', template: 'solve', next: 'done' }] } as unknown as V3Graph, templates: { solve: tpl('v1'), other: tpl('x') } };
    const cand = { graph: parent.graph, templates: { ...parent.templates, solve: tpl('v2') } };
    const d = diffGraphs(cand, parent);
    expect(d.nodes.map((n) => [n.path, n.state])).toEqual([['g', 'unchanged'], ['g/p', 'changed']]);
    const cand2 = { graph: { entry: 'g', nodes: [{ id: 'g', kind: 'subgraph', template: 'other', next: 'done' }] } as unknown as V3Graph, templates: cand.templates };
    const d2 = diffGraphs(cand2, parent);
    // 调用点换了模板:同 path 的节点内容不同 = changed(模板换了节点 id 时才是 added / removed)
    expect(d2.nodes.map((n) => [n.path, n.state])).toEqual([['g', 'changed'], ['g/p', 'changed']]);
    expect(d2.added).toEqual([]); expect(d2.removed).toEqual([]);
    const tplQ = { ...cand.templates, other: { entry: 'q', nodes: [{ id: 'q', kind: 'agent', backend: 'llm', prompt: { template: 'y' }, next: 'done' }] } as unknown as V3Graph };
    const d3 = diffGraphs({ graph: cand2.graph, templates: tplQ }, parent);
    // 幽灵 g/p 插在它在亲代里的前一个节点 g 之后,所以排在新增的 g/q 前面
    expect(d3.nodes.map((n) => [n.path, n.state])).toEqual([['g', 'changed'], ['g/p', 'removed'], ['g/q', 'added']]);
  });
  it('没有亲代变化时全 unchanged', () => {
    const g = chain(['a', 'b']);
    const d = diffGraphs({ graph: g, templates: {} }, { graph: g, templates: {} });
    expect(d.nodes.every((n) => n.state === 'unchanged')).toBe(true);
    expect([d.changed, d.added, d.removed]).toEqual([[], [], []]);
  });
  it('节点 JSON 没变、但它引用的文件(file:prompts/x.md)改了 = changed;没引用的不受影响', () => {
    const g = { entry: 'a', nodes: [node('a', { next: 'b', prompt: { template: 'file:prompts/produce.md' } }), node('b')] } as unknown as V3Graph;
    const d = diffGraphs({ graph: g, templates: {} }, { graph: g, templates: {} }, ['prompts/produce.md']);
    expect(d.changed).toEqual(['a']);
    expect(d.nodes.find((n) => n.id === 'b')!.state).toBe('unchanged');
    expect(diffGraphs({ graph: g, templates: {} }, { graph: g, templates: {} }, ['prompts/produce.md.bak']).changed).toEqual([]);
  });
});
