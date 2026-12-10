// 具名 agent 定义(iterator.agents.<名字>,doc R2.1):宿主函数深处的模型调用(kit 自测里的测试改动复核、卡死判定、
// 多轮深读 / 讨论 / 终审子复核、③④ 的复核函数)不在图的段边界上,改成在原位置调 agentCall(名字, 槽位, 驱动参数, 依赖)。
// 定义与 agent 节点同形(prompt 文件、policy、models、driver),取自当前运行的 iter(作用域内);作用域外为空,
// 渲染与会话请求走 runAgent 同一条路;调用发生在 exec 节点里,结果随该 exec 录制。
import { AsyncLocalStorage } from 'node:async_hooks';
import type { V3AgentNode, V3GateDef } from './schema.js';
import type { NodeCtx } from './runtime.js';
import { runAgent, renderTemplate, tplText } from './agent.js';
import { tsSessionWith, type TsDeps } from './drivers.js';

/** gates:具名门禁定义(doc R2b.1,gateCall 按名字取);不给时门禁取基线 iter 的。 */
export interface AgentLib { agents: Record<string, V3AgentNode>; files: Record<string, string>; config: Record<string, unknown>; gates?: Record<string, V3GateDef> }
const als = new AsyncLocalStorage<AgentLib>();
/** 观察每次具名定义被用到(发调用或只渲染模板;进化器据此统计"哪些定义在当前驱动路径下真的会用到",运行时不设)。 */
export const agentObserver: { fn?: (name: string, how: 'call' | 'render') => void } = {};
/** 在当前 iter 的具名定义作用域里跑 fn(编排器在一次运行外面包一层;差分 / 变异测试也用它换 iter)。 */
export const withIterAgents = <T>(lib: AgentLib, fn: () => Promise<T>): Promise<T> => als.run(lib, fn);

const EMPTY_LIB: AgentLib = { agents: {}, files: {}, config: {}, gates: {} };
/** 当前 iter 的具名定义;作用域外为空库(没有基线 iter 可回退)。 */
export const activeAgents = (): AgentLib => als.getStore() ?? EMPTY_LIB;
/** 一份(已校验的)iter 的作用域:定义、门禁、模板文件都取自它;gates 一律给(没有就是空表),作用域里不会回退到其它 iter。 */
export const libOf = (it: { iterator: { agents?: Record<string, unknown>; gates?: Record<string, unknown> } }, files: Record<string, string> | undefined, config: Record<string, unknown>): AgentLib =>
  ({ agents: (it.iterator.agents ?? {}) as AgentLib['agents'], files: files ?? {}, config, gates: (it.iterator.gates ?? {}) as NonNullable<AgentLib['gates']> });
/**
 * 非 seed 题材的算法(GEPA / DGM)取具名定义用这个:作用域外直接报错,不回退到 seed 题材的基线 iter。
 * (seed 题材的原生路径与模块单测在作用域外仍用基线,见 activeAgents。)
 */
export function scopedAgents(algo: string): AgentLib {
  const lib = als.getStore();
  if (!lib) throw new Error(`${algo}: named definitions must be resolved in the iter scope of this run (the driver must wrap withIterAgents(libOf(iter, files, config), …))`);
  return lib;
}
/** 当前生效的某个具名定义(调用点要读它的 policy 时用)。 */
export const agentDef = (name: string): V3AgentNode | undefined => activeAgents().agents[name];

const pathGet = (o: unknown, p: string): unknown => p.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined), o);

/** 发一次具名调用。返回驱动结果(编码 agent:底座输出;复核官:{json, raw, attempts, model?, infra?}),外加 status。 */
export async function agentCall(name: string, slots: Record<string, unknown>, args: Record<string, unknown>, deps: TsDeps): Promise<Record<string, unknown>> {
  const lib = activeAgents();
  const node = lib.agents[name];
  if (!node) throw new Error(`iter has no named agent definition ${name} (iterator.agents)`);
  agentObserver.fn?.(name, 'call');
  const ctx = {
    files: lib.files, policy: node.policy, args, config: lib.config, stores: {},
    ports: { session: tsSessionWith(() => deps) },
    get: (p: string) => (p.startsWith('iter.') ? pathGet(lib.config, p.slice(5)) : undefined),
  } as unknown as NodeCtx;
  return runAgent({ ...node, args: node.args ?? {} }, slots, ctx, lib.config.model == null ? undefined : String(lib.config.model));
}

/** 只渲染某个具名定义的模板(不发调用):宿主要先拿到 query 原文记账 / 兼容旧接口时用。 */
export function agentPrompt(name: string, slots: Record<string, unknown>): string {
  const lib = activeAgents(); const node = lib.agents[name];
  if (!node?.prompt) throw new Error(`iter has no named agent definition ${name} (iterator.agents)`);
  agentObserver.fn?.(name, 'render');
  return renderTemplate(tplText(node.prompt.template, lib.files), slots, partialTexts(node, lib.files));
}
/** 渲染某个具名定义的一个子模板(prompt.partials.<part>):拼进别的调用里的提示词片段(如 F 两路对照交给归因复核的问题)。 */
export function agentPartial(name: string, part: string, slots: Record<string, unknown>): string {
  const lib = activeAgents(); const node = lib.agents[name];
  const ref = node?.prompt?.partials?.[part];
  if (!ref) throw new Error(`named agent definition ${name} has no partial ${part}`);
  agentObserver.fn?.(name, 'render');
  return renderTemplate(tplText(ref, lib.files), slots, partialTexts(node!, lib.files));
}
const partialTexts = (node: V3AgentNode, files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(node.prompt?.partials ?? {}).map(([k, v]) => [k, tplText(v, files)]));
/** 当前 iter 的配置值(iterator.config.<key>,null / 缺省 = undefined):宿主里的轮数 / 并发上限等按它取。 */
export const iterConfigValue = (key: string): unknown => { const v = pathGet(activeAgents().config, key); return v === null ? undefined : v; };
