// 档案 store(统一迭代解释器 M1,内存 line 形态)。设计评审修正:存储拓扑(line/tree 血缘)与选择前沿(instance/clade)解耦——
// store 只负责「存 + 取 + 血缘查询 + admit」,前沿/选亲代由 operators 对 read() 出的节点算。admit(write)≠可当亲代(frontier)。
import type { StoreHandle } from '../runners.js';
import { sumInst, type ArchiveNode } from './types.js';

export function archiveStore(): StoreHandle {
  const nodes: ArchiveNode[] = [];
  return {
    // write(node):admit 一个节点(append;line 形态)。缺 id 按序号补。DGM 的 keep-all 开放式探索也走这里(宽)。
    write: async (value) => {
      const n = value as ArchiveNode;
      if (!n || typeof n !== 'object') return;
      nodes.push({ ...n, id: n.id || `n${nodes.length + 1}` });
    },
    // read():全部节点快照;read(id):按 id 取。
    read: async (key) => (key === undefined ? nodes.map((n) => ({ ...n })) : nodes.find((n) => n.id === key)),
    // query:'nodes'(默认)| 'count' | 'best'(总分最高的 accepted)| {op:'children',id}
    query: async (q) => {
      if (q === 'count') return nodes.length;
      if (q === 'best') {
        const acc = nodes.filter((n) => n.verdict === 'accepted');
        return acc.length ? acc.reduce((a, b) => (sumInst(b.fitness) > sumInst(a.fitness) ? b : a)) : null;
      }
      if (q && typeof q === 'object' && (q as { op?: string }).op === 'children') {
        const id = (q as { id?: string }).id;
        return nodes.filter((n) => n.parentId === id).map((n) => ({ ...n }));
      }
      return nodes.map((n) => ({ ...n }));
    },
  };
}
