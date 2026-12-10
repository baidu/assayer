// 模型回退链轮换:①(数据分析 phase2)与 ②(修改器 innerLoop)共用。
// 语义:具名模型抖动/后端异常/空响应/门禁反复不收敛 → 轮换到下一个【未标坏】模型;
// 末档 '__default__' 永不标坏(不传 -m 由后端 default 兜底,永久兜底)。
// 会话侧处理(如轮换后清空 conversationId / 置降级)由各调用方按各自流程负责,本工具只管模型指针。
//
// 【公平对比开关 / 单模型模式】环境变量 EVO_MODEL_FALLBACK_DISABLED=1 → 全局关闭回退链:
//   链只有 MAIN_MODEL 一档(与 seed 顺序无关,复核链以 CROSS_MODEL 打头也一样)、不追加 '__default__' 末档,
//   rotate() 永不轮换。CLI 适配器在出口处再强制一次(见 codingAgent.ts effectiveModel),
//   字面量链、'__default__'、异构讨论等绕过本模块的调用点也只会用到 MAIN_MODEL。
//   用于 A/B 实验把本系统拉到与裸底座基线(单模型)同一口径做公平对比。缺省(未设)行为完全不变。
import { loadEnv } from '../config/env.js';

export function singleModelMode(): boolean {
  return process.env.EVO_MODEL_FALLBACK_DISABLED === '1';
}

/** 单模型模式下唯一允许的模型。 */
export function pinnedModel(): string {
  return loadEnv().MAIN_MODEL;
}

/**
 * The model an agent node runs on when neither the iter (`iterator.config.model`) nor the caller names one.
 * There is no built-in model name: model names are gateway-specific, so an unset MAIN_MODEL is an error.
 */
export function requireMainModel(): string {
  const m = loadEnv().MAIN_MODEL.trim();
  if (!m) throw new Error('No model configured: set "model" under iterator.config in the iter, or MAIN_MODEL in the environment (.env)');
  return m;
}

export interface ModelChainLogger {
  warn(obj: unknown, msg: string): void;
}

/** 构造去重后的模型链,末尾自动追加永久兜底档 '__default__'。空/假值 seed 会被过滤。 */
export function buildModelChain(seeds: Array<string | undefined | null>): string[] {
  const named = seeds.filter((s): s is string => Boolean(s));
  // 单模型模式:只有 MAIN_MODEL 一档,不追加 '__default__'(它会让网关默认模型接手)→ rotate() 无处可切。
  if (singleModelMode()) return [pinnedModel()];
  return Array.from(new Set([...named, '__default__']));
}

export interface ModelChainRotator {
  /** 去重后的模型链(含末档 '__default__')。 */
  readonly chain: string[];
  /** 本场已知坏模型(被轮换掉的);末档永不入此集合。 */
  readonly bad: Set<string>;
  /** 当前模型。 */
  readonly model: string;
  /** 每阶段尝试上限 = perModelAttempts * chain.length。 */
  readonly maxAttempts: number;
  /** 阶段起点:把指针复位到第一个【未标坏】模型(全坏则退回末档),供每阶段从最优可用模型重开。 */
  pickStart(): void;
  /** 标记当前模型本场坏(末档除外),前进到下一个未标坏模型;无可用返回 false。 */
  rotate(why: string): boolean;
}

/** 创建一个有状态的模型回退链轮换器。`label` 用于日志前缀(如 '① analyst 模型回退链' / '模型回退链')。 */
export function createModelChainRotator(opts: {
  chain: string[];
  log: ModelChainLogger;
  label?: string;
  perModelAttempts?: number;
}): ModelChainRotator {
  const { chain, log } = opts;
  const label = opts.label ?? 'model fallback chain';
  const perModelAttempts = opts.perModelAttempts ?? 2;
  const bad = new Set<string>();
  let idx = 0;
  const firstUsableIdx = (): number => {
    for (let i = 0; i < chain.length; i++) if (!bad.has(chain[i]!)) return i;
    return chain.length - 1;
  };
  return {
    chain,
    bad,
    get model() { return chain[idx]!; },
    maxAttempts: perModelAttempts * chain.length,
    pickStart() { idx = firstUsableIdx(); },
    rotate(why: string): boolean {
      // 公平对比开关打开 → 单模型模式,永不轮换,直接判"无下一个可用模型"。
      if (singleModelMode()) return false;
      if (chain[idx] !== '__default__') bad.add(chain[idx]!);
      let next = idx + 1;
      while (next < chain.length && bad.has(chain[next]!) && chain[next] !== '__default__') next += 1;
      if (next >= chain.length) return false;
      const from = chain[idx];
      idx = next;
      log.warn({ from, to: chain[idx], why, bad: [...bad] }, `${label}: switching to ${chain[idx]}`);
      return true;
    },
  };
}
