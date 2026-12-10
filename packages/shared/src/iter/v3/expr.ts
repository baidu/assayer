// 取值路径与声明式条件表达式(check rule / 输入绑定)。确定性、无副作用。
import type { V3Expr } from './schema.js';

export interface Scope {
  vars: Record<string, unknown>;
  config: Record<string, unknown>;
  parent?: Scope;
  item?: unknown;
  index?: number;
  hasItem?: boolean;
}
export interface Env { scope: Scope; task: Record<string, unknown>; iterConfig: Record<string, unknown> }

const MISSING = Symbol('missing');
function dig(v: unknown, segs: string[]): unknown {
  let cur: unknown = v;
  for (const s of segs) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[s];
  }
  return cur;
}

/** 解析路径:config.x / item.x / index / task.x / iter.x / 节点id.字段。作用域链由内向外找。 */
export function getPath(env: Env, path: string): unknown {
  const segs = path.split('.');
  const head = segs[0]!; const rest = segs.slice(1);
  if (head === 'task') return dig(env.task, rest);
  if (head === 'iter') return dig(env.iterConfig, rest);
  if (head === 'config') {
    for (let s: Scope | undefined = env.scope; s; s = s.parent) {
      const v = rest.length ? dig(s.config, rest) : s.config;
      if (v !== undefined) return v;
    }
    return undefined;
  }
  if (head === 'item' || head === 'index') {
    for (let s: Scope | undefined = env.scope; s; s = s.parent) {
      if (s.hasItem) return head === 'index' ? s.index : dig(s.item, rest);
    }
    return undefined;
  }
  for (let s: Scope | undefined = env.scope; s; s = s.parent) {
    if (Object.prototype.hasOwnProperty.call(s.vars, head)) return dig(s.vars[head], rest);
  }
  return undefined;
}

export function resolveBinding(env: Env, b: string | { lit?: unknown }): unknown {
  return typeof b === 'string' ? getPath(env, b) : b.lit;
}

const num = (x: unknown): number => (typeof x === 'number' ? x : Number(x));
export function evalExpr(env: Env, e: V3Expr): unknown {
  if ('var' in e) return getPath(env, e.var);
  if ('lit' in e) return e.lit;
  const a = e.args.map((x) => evalExpr(env, x));
  switch (e.op) {
    case 'eq': return JSON.stringify(a[0]) === JSON.stringify(a[1]);
    case 'ne': return JSON.stringify(a[0]) !== JSON.stringify(a[1]);
    case 'gt': return num(a[0]) > num(a[1]);
    case 'ge': return num(a[0]) >= num(a[1]);
    case 'lt': return num(a[0]) < num(a[1]);
    case 'le': return num(a[0]) <= num(a[1]);
    case 'in': return Array.isArray(a[1]) && (a[1] as unknown[]).some((x) => JSON.stringify(x) === JSON.stringify(a[0]));
    case 'and': return a.every(Boolean);
    case 'or': return a.some(Boolean);
    case 'not': return !a[0];
    case 'exists': return a[0] !== undefined && a[0] !== null;
    case 'len': return Array.isArray(a[0]) ? a[0].length : typeof a[0] === 'string' ? a[0].length : 0;
    case 'sum': return (Array.isArray(a[0]) ? (a[0] as unknown[]) : a).reduce((s: number, x) => s + num(x), 0);
    case 'add': return a.reduce((s: number, x) => s + num(x), 0);
    case 'sub': return num(a[0]) - num(a[1]);
    case 'mul': return a.reduce((s: number, x) => s * num(x), 1);
    // max / min:同 sum,参数是一个数组或多个值;空数组分别为 -Infinity / Infinity(与 Python 的 all([]) 判满分一致)
    case 'max': return Math.max(...(Array.isArray(a[0]) ? (a[0] as unknown[]) : a).map(num));
    case 'min': return Math.min(...(Array.isArray(a[0]) ? (a[0] as unknown[]) : a).map(num));
    default: return MISSING;
  }
}
