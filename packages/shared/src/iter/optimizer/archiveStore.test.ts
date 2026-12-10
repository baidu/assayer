import { describe, it, expect } from 'vitest';
import { archiveStore } from './archiveStore.js';
import { instanceFrontier } from './operators.js';
import type { ArchiveNode } from './types.js';

const node = (id: string, parentId: string | null, perInstance: number[], verdict: 'accepted' | 'refuted' = 'accepted', gen = 0): ArchiveNode =>
  ({ id, parentId, gen, candidate: id, fitness: { perInstance, objectives: {}, constraintsOk: true }, verdict });

describe('archive store(M1 line 形态)', () => {
  it('admit/read/count/best/children 血缘查询', async () => {
    const a = archiveStore();
    await a.write(node('a', null, [1, 0]));
    await a.write(node('b', 'a', [0, 3]));
    await a.write(node('c', 'a', [2, 2]));
    expect(await a.query('count')).toBe(3);
    expect(((await a.read()) as ArchiveNode[]).map((n) => n.id)).toEqual(['a', 'b', 'c']);
    expect(((await a.read('b')) as ArchiveNode).id).toBe('b');
    expect((await a.query('best') as ArchiveNode).id).toBe('c');   // sum c=4 最高
    expect(((await a.query({ op: 'children', id: 'a' })) as ArchiveNode[]).map((n) => n.id)).toEqual(['b', 'c']);
  });

  it('admit≠frontier:全入档,前沿由 operators 对 read() 节点算(instance 非被支配)', async () => {
    const a = archiveStore();
    await a.write(node('a', null, [5, 0]));
    await a.write(node('b', null, [0, 5]));
    await a.write(node('c', null, [1, 1]));   // 入档但任一实例都非最优 → 不在前沿
    const nodes = await a.read() as ArchiveNode[];
    expect(nodes).toHaveLength(3);                                          // admit:全在
    expect(instanceFrontier(nodes).map((n) => n.id).sort()).toEqual(['a', 'b']);  // frontier:c 不在
  });

  it('缺 id 自动补;refuted 也入档(keep-all 开放式探索)', async () => {
    const a = archiveStore();
    await a.write({ parentId: null, gen: 0, candidate: 'x', fitness: { perInstance: [1], objectives: {}, constraintsOk: false }, verdict: 'refuted' } as ArchiveNode);
    const nodes = await a.read() as ArchiveNode[];
    expect(nodes[0]!.id).toBe('n1');
    expect(nodes[0]!.verdict).toBe('refuted');
  });
});
