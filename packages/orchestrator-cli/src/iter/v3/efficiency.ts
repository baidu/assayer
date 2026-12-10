// 会话端口的效率计量(系统通用,topic 无关):墙钟、agent token(各会话按轮累加 input / cacheRead / output)、按节点与调用序列。
// 原在 seed/runSeed.ts,路线一 Touchstone 也要用,抽到这里;runSeed 原样再导出。
import type { Friction } from './touchstone/census.js';

export type Usage = { input: number; cacheRead: number; output: number; partial?: boolean };
export interface Efficiency {
  /** 起跑到出补丁(不含判分);受并发与机器负载影响,只作参考 */
  wallSec: number;
  /** 各会话合计;底座不报用量时为 null。partial = 有会话被中途停掉,output 偏低 */
  tokens: (Usage & { total: number }) | null;
  /** 按节点:会话端口调用次数(含格式重问)与 token 合计;没拿到录制时为 null */
  byNode: Record<string, { calls: number; tokens: number | null }> | null;
  /** 用量覆盖面:coding-agent-only = 只计了编码 agent 的会话(复核官经 runReviewer,不带用量),token 偏低 */
  coverage?: 'coding-agent-only';
  /** 按顺序的会话调用:continued = 这次续接了已有会话;没拿到录制时没有 */
  seq?: Array<{ node: string; continued: boolean; tokens: number | null; nonConverged?: boolean }>;
  /** 超时未收敛(会话跑满时限被停,到点时还在干活):calls = 这样的尝试次数,sec = 这些尝试的耗时合计,last = 最后一次会话调用以未收敛结束;没有就不写 */
  nonConverged?: { calls: number; sec: number; last: boolean };
  /** 环境摩擦:被宿主拒绝的工具调用;没有就不写 */
  friction?: Friction;
}
const addU = (a: Usage | undefined, b: Usage | undefined): Usage | undefined => {
  if (!b) return a;
  const s: Usage = { input: (a?.input ?? 0) + b.input, cacheRead: (a?.cacheRead ?? 0) + b.cacheRead, output: (a?.output ?? 0) + b.output };
  return a?.partial || b.partial ? { ...s, partial: true } : s;
};
const totalOf = (u: Usage): number => u.input + u.cacheRead + u.output;

/**:会话端口每次调用的 usage 合计(totals 由外层计数器给,图抛错时也有);按节点拆分与调用序列取自录制(路径末段 = 节点 id)。 */
export function efficiencyOf(o: { wallSec: number; totals: Usage | undefined; tape?: Array<{ path: string; port: string; request?: unknown; response?: unknown }> }): Efficiency {
  let byNode: Efficiency['byNode'] = null; let seq: Efficiency['seq'];
  let ncCalls = 0; let ncMs = 0; let ncLast = false;
  if (o.tape) {
    const acc = new Map<string, { calls: number; u: Usage | undefined }>();
    seq = [];
    for (const e of o.tape) {
      if (e.port !== 'session') continue;
      const node = e.path.split('/').pop()!;
      const resp = e.response as { usage?: Usage; status?: string; infra?: { kind?: string }; attempts?: Array<{ sub?: string; ms?: number }> } | null;
      const u = resp?.usage;
      // 未收敛:稳定性层把「跑满时限、到点时还在干活」的尝试记成子类 nonconverged
      // attempts 不一定是数组(T1 的录制里是次数),只认稳定性层的逐次记录
      const nc = (Array.isArray(resp?.attempts) ? resp.attempts : []).filter((a) => a?.sub === 'nonconverged');
      ncCalls += nc.length; ncMs += nc.reduce((s, a) => s + (a.ms ?? 0), 0);
      ncLast = resp?.status === 'infra' && resp?.infra?.kind === 'nonconverged';
      const cur = acc.get(node) ?? { calls: 0, u: undefined };
      acc.set(node, { calls: cur.calls + 1, u: addU(cur.u, u) });
      const cid = (e.request as { conversationId?: unknown } | null)?.conversationId;
      seq.push({ node, continued: typeof cid === 'string' && cid.length > 0, tokens: u ? totalOf(u) : null, ...(nc.length ? { nonConverged: true } : {}) });
    }
    byNode = Object.fromEntries([...acc].map(([k, v]) => [k, { calls: v.calls, tokens: v.u ? totalOf(v.u) : null }]));
  }
  return { wallSec: Math.round(o.wallSec), tokens: o.totals ? { ...o.totals, total: totalOf(o.totals) } : null, byNode, ...(seq ? { seq } : {}),
    ...(ncCalls ? { nonConverged: { calls: ncCalls, sec: Math.round(ncMs / 1000), last: ncLast } } : {}) };
}

/** 外层计数:累加每次会话端口调用返回的 usage(resilientSession 已把重试 / 交接笔记算进去)。 */
export function meterSession<R extends (req: never) => Promise<unknown>>(s: R): { session: R; totals: () => Usage | undefined } {
  let sum: Usage | undefined;
  const session = (async (req: never) => { const r = await s(req); sum = addU(sum, (r as { usage?: Usage } | null)?.usage); return r; }) as R;
  return { session, totals: () => sum };
}
