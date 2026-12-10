// 变异测试框架:同一份脚本化外部输入,分别跑原 iter 与改过一处的 iter,
// 比对两次的外部调用序列。这里只放与具体图无关的部分:按 JSON Pointer / 文件文本改 iter、算文件哈希、找第一处分歧、
// "除了该变的字段其余一字不差"的比对。跑哪张图、外部输入怎么造,由各自的测试给。
import { createHash } from 'node:crypto';
import type { Call } from './fakes.js';

/** 被测的一份 iter:JSON 本体 + 载入时读入的引用文件(引用串 → 文本)。 */
export interface IterUnderTest { iter: Record<string, unknown>; files: Record<string, string> }

export type IterEdit =
  /** 写一个值(中间缺的对象自动建);数组下标写数字。 */
  | { set: string; value: unknown }
  /** 删一个键 / 数组元素。 */
  | { del: string }
  /** 引用文件里把 from 换成 to;from 必须恰好出现一次(防止改错地方或没改到)。 */
  | { file: string; from: string; to: string }
  /** 新建一个引用文件(如 file: runner);已存在则报错。 */
  | { create: string; text: string };

const unesc = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');
const segs = (p: string) => { if (!p.startsWith('/')) throw new Error(`JSON Pointer must start with /: ${p}`); return p.split('/').slice(1).map(unesc); };

function parentOf(root: unknown, p: string, create: boolean): [Record<string, unknown> | unknown[], string] {
  const s = segs(p); let cur = root as Record<string, unknown>;
  for (const k of s.slice(0, -1)) {
    let nx = (cur as Record<string, unknown>)[k];
    if (nx === undefined || nx === null) {
      if (!create) throw new Error(`Path does not exist: ${p} (at ${k})`);
      nx = {}; (cur as Record<string, unknown>)[k] = nx;
    }
    if (typeof nx !== 'object') throw new Error(`Path ${p} goes through a non-object at ${k}`);
    cur = nx as Record<string, unknown>;
  }
  return [cur, s[s.length - 1]!];
}

/** 取 JSON Pointer 处的值(不存在返回 undefined)。 */
export function getAt(root: unknown, p: string): unknown {
  let cur = root;
  for (const k of segs(p)) { if (cur === null || typeof cur !== 'object') return undefined; cur = (cur as Record<string, unknown>)[k]; }
  return cur;
}

/** 在一份深拷贝上依次应用改动;原 iter 不变。 */
export function mutateIter(base: IterUnderTest, edits: IterEdit[]): IterUnderTest {
  const iter = JSON.parse(JSON.stringify(base.iter)) as Record<string, unknown>;
  const files = { ...base.files };
  for (const e of edits) {
    if ('create' in e) {
      if (files[e.create] !== undefined) throw new Error(`Referenced file ${e.create} already exists; to edit an existing file use {file,from,to}`);
      files[e.create] = e.text;
    } else if ('file' in e) {
      const t = files[e.file];
      if (t === undefined) throw new Error(`iter has no referenced file ${e.file}`);
      const n = t.split(e.from).length - 1;
      if (n !== 1) throw new Error(`${e.file}: ${JSON.stringify(e.from.slice(0, 40))} occurs ${n} times, expected exactly 1`);
      files[e.file] = t.replace(e.from, () => e.to);
    } else if ('set' in e) {
      const [par, k] = parentOf(iter, e.set, true);
      if (Array.isArray(par)) par[Number(k)] = e.value; else par[k] = e.value;
    } else {
      const [par, k] = parentOf(iter, e.del, false);
      if (Array.isArray(par)) par.splice(Number(k), 1); else delete par[k];
    }
  }
  return { iter, files };
}

/** 引用文件的 sha256(与载入时 loadIterFiles 算法相同),给 checkDerivationV3 用。 */
export const hashFiles = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([k, t]) => [k, createHash('sha256').update(t, 'utf8').digest('hex')]));

/** 图里(模板或主图,含内联子图)按 id 找节点的 JSON Pointer。 */
export function nodePtr(iter: Record<string, unknown>, where: string, id: string): string {
  const it = iter.iterator as { graph: { nodes: unknown[] }; templates?: Record<string, { nodes: unknown[] }> };
  const g = where === 'graph' ? it.graph : it.templates?.[where];
  if (!g) throw new Error(`No such template: ${where}`);
  const at = where === 'graph' ? '/iterator/graph' : `/iterator/templates/${where}`;
  const walk = (nodes: unknown[], p: string): string | undefined => {
    for (const [i, n] of nodes.entries()) {
      const x = n as { id: string; graph?: { nodes: unknown[] } };
      if (x.id === id) return `${p}/nodes/${i}`;
      const sub = x.graph?.nodes && walk(x.graph.nodes, `${p}/nodes/${i}/graph`);
      if (sub) return sub;
    }
    return undefined;
  };
  const p = walk(g.nodes, at);
  if (!p) throw new Error(`No node ${id} in ${where}`);
  return p;
}

const S = (x: unknown) => JSON.stringify(x);
/** 两条调用序列第一处不同的下标;完全相同返回 -1。 */
export function firstDivergence(a: Call[], b: Call[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (S(a[i]) !== S(b[i])) return i;
  return -1;
}

/** 两条序列在各自归一化之后逐条相同(用于"只有该变的字段变了":把变异侧的该字段换回原值再比)。 */
export function sameModulo(a: Call[], b: Call[], norm: (c: Call) => Call): boolean {
  return a.length === b.length && a.every((c, i) => S(norm(c)) === S(norm(b[i]!)));
}

/** 改一处 Call.req 的浅层副本。 */
export const withReq = (c: Call, f: (req: Record<string, unknown>) => Record<string, unknown>): Call =>
  ({ ...c, req: f({ ...(c.req as Record<string, unknown>) }) });
