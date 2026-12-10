// 具名门禁(iterator.gates,doc R2b.1):宿主在原位置算事实,判据(规则顺序)、结果标记、打回文字取自 iter。
// 定义取当前运行的 iter(作用域内)或基线 iter(作用域外:原生与模块单测),原生与图同源;
// 调用发生在 exec 节点里,结果随该 exec 录制,回放不重算。
import type { V3GateDef } from './schema.js';
import { evalExpr, getPath, type Env } from './expr.js';
import { renderTemplate, tplText } from './agent.js';
import { activeAgents } from './library.js';
import { gateSections } from './gateTemplate.js';

export * from './gateTemplate.js';
export type Facts = Record<string, unknown>;
/** 懒加载的事实组:规则 / 结果的 needs 点到时才算,每组只算一次,结果并进事实。 */
export type FactLoaders = Record<string, () => Facts | Promise<Facts>>;
export interface GateItem { key: string; reason: string; result: Record<string, unknown> }
/** key:first 模式的结论键(all 模式为第一项的键);items:all 模式每条为真的规则一项(first 模式只有一项)。 */
export interface GateOut { key: string; keys: string[]; reason: string; result: Record<string, unknown>; items: GateItem[]; facts: Facts }
export interface GateEnv { files?: Record<string, string>; config?: Record<string, unknown>; loaders?: FactLoaders }

const envOf = (def: V3GateDef, facts: Facts, config: Record<string, unknown>): Env =>
  ({ scope: { vars: { ...facts, params: def.params ?? {} }, config: {} }, task: {}, iterConfig: config });
/** derive:按书写顺序求值写回事实(事实组懒加载后再求一次,派生值跟着新事实变)。 */
function derive(def: V3GateDef, facts: Facts, config: Record<string, unknown>): void {
  for (const [k, e] of Object.entries(def.derive ?? {})) facts[k] = evalExpr(envOf(def, facts, config), e);
}

function itemOf(name: string, def: V3GateDef, key: string, facts: Facts, env: GateEnv): GateItem {
  const oc = def.outcomes[key];
  if (!oc) throw new Error(`key ${key} of gate ${name} has no matching outcomes`);
  const config = env.config ?? {};
  const e = envOf(def, facts, config);
  let reason = '';
  if (def.template) {
    const s = gateSections(tplText(def.template, env.files));
    const sec = s.keys[key];
    if (sec !== undefined) reason = renderTemplate(sec, { ...facts, params: def.params ?? {}, iter: config, key }, s.parts);
  }
  const from: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(oc.from ?? {})) { const v = getPath(e, p); if (v !== undefined) from[k] = v; }
  return { key, reason, result: { ...(oc.ok !== undefined ? { ok: oc.ok } : {}), reason, ...(oc.mark ?? {}), ...from } };
}

/** 观察每次门禁求值得出的键(覆盖统计与变异测试用;运行时不设)。 */
export const gateObserver: { fn?: (name: string, keys: string[]) => void } = {};
const outOf = (name: string, keys: string[], items: GateItem[], facts: Facts): GateOut => {
  gateObserver.fn?.(name, keys);
  return { key: keys[0]!, keys, reason: items[0]!.reason, result: items[0]!.result, items, facts };
};

/** 求一次门禁。事实组按 needs 懒加载(同步 / 异步加载器都行)。 */
export async function evalGate(name: string, def: V3GateDef, facts0: Facts, env: GateEnv = {}): Promise<GateOut> {
  const facts: Facts = { ...facts0 }; const loaded = new Set<string>();
  const ensure = async (needs: string[] | undefined) => {
    for (const g of needs ?? []) {
      if (loaded.has(g)) continue;
      const ld = env.loaders?.[g];
      if (!ld) throw new Error(`gate ${name} requires fact group ${g}, which the caller did not provide`);
      Object.assign(facts, await ld()); loaded.add(g);
      derive(def, facts, config);
    }
  };
  const config = env.config ?? {};
  derive(def, facts, config);
  const keys: string[] = [];
  for (const r of def.rules) {
    await ensure(r.needs);
    if (r.guard && !evalExpr(envOf(def, facts, config), r.guard)) continue;
    await ensure(r.thenNeeds);
    if (!evalExpr(envOf(def, facts, config), r.when)) continue;
    keys.push(r.key);
    if ((def.mode ?? 'first') === 'first') break;
  }
  if (!keys.length) keys.push(def.default);
  const items: GateItem[] = [];
  for (const k of keys) { await ensure(def.outcomes[k]?.needs); items.push(itemOf(name, def, k, facts, env)); }
  return outOf(name, keys, items, facts);
}

/** 同步求值(事实都已给齐、不用懒加载组的门禁;规则写了 needs 就报错)。 */
export function evalGateSync(name: string, def: V3GateDef, facts0: Facts, env: Omit<GateEnv, 'loaders'> = {}): GateOut {
  const config = env.config ?? {};
  const facts: Facts = { ...facts0 };
  derive(def, facts, config);
  const keys: string[] = [];
  for (const r of def.rules) {
    if (r.needs?.length) throw new Error(`rule ${r.key} of gate ${name} requires lazily loaded fact groups and cannot be evaluated synchronously`);
    if (r.guard && !evalExpr(envOf(def, facts, config), r.guard)) continue;
    if (r.thenNeeds?.length) throw new Error(`rule ${r.key} of gate ${name} requires lazily loaded fact groups and cannot be evaluated synchronously`);
    if (!evalExpr(envOf(def, facts, config), r.when)) continue;
    keys.push(r.key);
    if ((def.mode ?? 'first') === 'first') break;
  }
  if (!keys.length) keys.push(def.default);
  return outOf(name, keys, keys.map((k) => itemOf(name, def, k, facts, env)), facts);
}

/** 当前生效的门禁定义:作用域里的 iter 带了 gates 就用它的(连同它载入的模板文件),没有就是空表。 */
function gateLib(): { gates: Record<string, V3GateDef>; files: Record<string, string>; config: Record<string, unknown> } {
  const lib = activeAgents();
  return { gates: lib.gates ?? {}, files: lib.files, config: lib.config };
}
export const gateDef = (name: string): V3GateDef | undefined => gateLib().gates[name];
const defOf = (name: string) => {
  const l = gateLib(); const def = l.gates[name];
  if (!def) throw new Error(`iter has no named gate definition ${name} (iterator.gates)`);
  return { def, env: { files: l.files, config: l.config } };
};

/** 宿主调用点:按名字取当前 iter 的门禁定义求值。 */
export async function gateCall(name: string, facts: Facts, loaders?: FactLoaders): Promise<GateOut> {
  const { def, env } = defOf(name);
  return evalGate(name, def, facts, { ...env, ...(loaders ? { loaders } : {}) });
}
export function gateCallSync(name: string, facts: Facts): GateOut {
  const { def, env } = defOf(name);
  return evalGateSync(name, def, facts, env);
}
