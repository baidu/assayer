// P1 内置 store 实现(counter / kv):store 节点的最小可用后端,供图执行器与单测用。
// 真实的 line/tree/pareto archive(落盘、谱系、前沿)在 P3/P4 接;本文件先给内存版把契约跑通。
import type { IterStoreNode } from '../schemas/iter.js';
import { registerRunner, type StoreHandle, type StoreRunner } from './runners.js';
import { archiveStore } from './optimizer/archiveStore.js';

/** 计数器:read→当前值;write(v)→设为 v;query('inc')→自增并返回新值,其余 query 返回当前值。 */
export function counterStore(init = 0): StoreHandle {
  let n = init;
  return {
    read: async () => n,
    write: async (v) => { n = Number(v); },
    query: async (q) => { if (q === 'inc') { n += 1; } return n; },
  };
}

/** 键值袋:read(key)→值;write(value,key)→设;query()→全部快照。 */
export function kvStore(): StoreHandle {
  const m = new Map<string, unknown>();
  return {
    read: async (key) => (key === undefined ? Object.fromEntries(m) : m.get(key)),
    write: async (value, key) => { if (key !== undefined) m.set(key, value); },
    query: async () => Object.fromEntries(m),
  };
}

const counterRunner: StoreRunner = { open: async (node: IterStoreNode) => counterStore(Number((node.params as { init?: unknown } | undefined)?.init ?? 0)) };
const kvRunner: StoreRunner = { open: async () => kvStore() };

registerRunner('registry://store/counter', counterRunner);
registerRunner('registry://store/kv', kvRunner);
// 复核问题台账:跨轮未解决问题的命名持久状态。内存快照契约与 kv 同;
// 真正的落盘(review-ledger.json)由宿主运行时按 stageDir 物化(与 archive 的内存版→P3/P4 落盘同一演进路子)。
registerRunner('registry://store/review-ledger', kvRunner);
// 候选池:跨 macroRound 累积的 F 验证候选。内存契约同 kv;
// 真正的落盘(archive/candidates/<id>/cand-*.json)由宿主运行时物化(与 review-ledger 同一路子)。
registerRunner('registry://store/candidate-pool', kvRunner);
// 档案 store(unified-iteration-interpreter M1):进化外层的候选档案,存储拓扑与选择前沿解耦(见 optimizer/archiveStore.ts)。
registerRunner('registry://store/archive', { open: async () => archiveStore() });
