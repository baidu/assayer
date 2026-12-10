// 内置 route runner:确定性的控制决策(算法逻辑),LLM/底座那部分(如 Resumer 的全局诊断)作为后续 live 增强另接。
// resumer:读本节点的计数 store,重入未到上限(node.params.maxReenter)就 reenter,否则 human。
// 真实 Resumer 还会用底座诊断给出"从哪个阶段重入/带什么提示"——那是 live 增强;这里先把"重入 vs 交人工 + 封顶"的确定性决策落地。
import { registerRunner, type RouteRunner, type StoreHandle } from './runners.js';

const resumerRouter: RouteRunner = {
  route: async (node, ctx) => {
    const cap = Number((node.params as { maxReenter?: unknown } | undefined)?.maxReenter ?? 4);
    const h: StoreHandle | undefined = Object.values(ctx.stores)[0];   // 约定:resume 节点 reads/writes 单一计数 store
    const used = h ? Number(await h.query('inc')) : 1;
    return { routeKey: used <= cap ? 'reenter' : 'human', evidence: { used, cap } };
  },
};

registerRunner('registry://route/resumer', resumerRouter);
