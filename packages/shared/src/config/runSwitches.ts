// 运行作用域开关:一次 iter 运行里的行为开关只来自 iter 文件(iterator.config.switches),不读进程环境。
// 作用域用 AsyncLocalStorage 隔离:同进程并发两个运行互不串;作用域外(原生路径、模块单测)照旧读 process.env。
import { AsyncLocalStorage } from 'node:async_hooks';

interface Scope { declared: ReadonlySet<string>; values: Readonly<Record<string, string>> }
const als = new AsyncLocalStorage<Scope>();

const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));

/** 在作用域内跑 fn。switches 的键 = 声明过的开关;值为 null / undefined 表示用模块默认值。 */
export function withRunSwitches<T>(switches: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(switches)) { const s = str(v); if (s !== undefined) values[k] = s; }
  return als.run({ declared: new Set(Object.keys(switches)), values }, fn);
}

export function inRunScope(): boolean {
  return als.getStore() !== undefined;
}

/** 读一个开关:作用域内且已声明 → iter 配置里的值(没给 = undefined);否则 → process.env。 */
export function sw(k: string): string | undefined {
  const s = als.getStore();
  if (s && s.declared.has(k)) return s.values[k];
  return process.env[k];
}

/** 给"env 对象"形参用的视图:作用域内 = 进程环境去掉全部声明开关 + iter 配置的值;作用域外 = process.env 本身。 */
export function runEnv(): NodeJS.ProcessEnv {
  const s = als.getStore();
  if (!s) return process.env;
  const out: NodeJS.ProcessEnv = {};
  for (const k of Object.keys(process.env)) if (!s.declared.has(k)) out[k] = process.env[k];
  return Object.assign(out, s.values);
}

/** 当前作用域声明的开关(审计用);作用域外为空。 */
export function declaredSwitches(): ReadonlySet<string> {
  return als.getStore()?.declared ?? new Set();
}
