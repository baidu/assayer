// 稳定性层(轮换/看门狗):引用式机制。iter 的 scheduler.stability.impl 指到这里注册的实现,
// bindRunners/驱动器在载入时按 ref 取出,把 claim 节点的底座调用包一层。
// 机制代码留在注册表(系统库默认一套,gepa/dgm/Touchstone 共用;要特殊的可自带注册),iter 只描述"载入哪套 + 参数"。
import { derivePerModelAttempts } from './modelRetry.js';

export interface StabilityParams {
  chain: string[];                 // 模型回退链(chain[0] 首选);空则退化成单次 '__default__'
  perModel: number;                // 单模型上限
  total: number;                   // 整链合计上限
  timeoutMs?: number;              // 单次调用软超时(由 call 的实现真正执行;这里只透传)
  watchdog?: { silenceMs?: number; convergenceProbe?: boolean; killOn?: string[] };
}
export interface StabilityAttempt {
  model: string;                   // 本次用哪个模型
  attempt: number;                 // 全局第几次(1-based)
  perModelAttempt: number;         // 该模型第几次(1-based)
  timeoutMs?: number;
}
export interface StabilityRunner {
  /** 用模型链跑 call;call 抛错或 isInfraFail 判"基础设施失败"(空回/网关错/超时)就轮换重试,
   *  次数按 derivePerModelAttempts(perModel,total,链长) 分配。返回首个非 infra 结果。
   *  质量门禁不在这里——那是图上 gate.X fail→retry 的职责(本层只兜不可用/卡死)。 */
  run<T>(
    call: (a: StabilityAttempt) => Promise<T>,
    isInfraFail: (r: T) => boolean,
    params: StabilityParams,
  ): Promise<T>;
}

const REGISTRY = new Map<string, StabilityRunner>();
export function registerStability(ref: string, r: StabilityRunner): void { REGISTRY.set(ref, r); }
export function resolveStability(ref: string): StabilityRunner | undefined { return REGISTRY.get(ref); }

// 系统库默认实现:模型链轮换 + 单次软超时(由 call 透传执行)。
// 看门狗的"主动探活/收敛探测→kill"需要进程句柄,留作本 ref 的更丰富实现扩展点(格式/绑定不变)。
const watchdogRotate: StabilityRunner = {
  async run(call, isInfraFail, params) {
    const chain = params.chain.length ? params.chain : ['__default__'];
    const plan = derivePerModelAttempts(params.perModel, params.total, chain.length);
    let last: unknown; let haveLast = false; let lastErr: unknown; let n = 0;
    for (let i = 0; i < plan.length; i++) {
      const model = chain[i]!;
      for (let k = 1; k <= plan[i]!; k++) {
        n++;
        try {
          const r = await call({ model, attempt: n, perModelAttempt: k, timeoutMs: params.timeoutMs });
          if (!isInfraFail(r)) return r;        // 非 infra(含质量失败)→ 交回,gate 去判
          last = r; haveLast = true;            // infra 失败 → 记下,换下一次/下一个模型
        } catch (e) { lastErr = e; }
      }
    }
    if (haveLast) return last as never;
    throw lastErr ?? new Error('stability: all model chain attempts failed with infra errors and produced no result');
  },
};
registerStability('registry://stability/watchdog-rotate', watchdogRotate);
