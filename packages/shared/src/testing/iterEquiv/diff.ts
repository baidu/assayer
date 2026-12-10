// 差分跑子与可复现 PRNG。
// runDiff:给原生实现与图实现、一份 scenario,各跑一遍(用同一份 scripts 造的替身、同一个临时 reportDir),
// 比对两边的 call log、落盘产物(指定文件去时间戳后)、返回值;不一致给出第一处分歧。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Call } from './fakes.js';

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = <T>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)]!;

/** 去掉落盘 JSON 里与行为无关的易变字段(时间戳 / 随机 id / 绝对路径前缀)。 */
export function stripVolatile(x: unknown, root?: string): unknown {
  const VOL = new Set(['at', 'ts', 'createdAt', 'timestamp', 'durationMs', 'elapsedMs', 'wall_s', 'id']);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string' && root) return v.split(root).join('<ROOT>');
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as object).filter(([k]) => !VOL.has(k)).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(x);
}

export async function readArtifacts(reportDir: string, names: string[], root: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const n of names) {
    try { out[n] = stripVolatile(JSON.parse(await readFile(join(reportDir, n), 'utf8')), root); } catch { /* 缺省不记 */ }
  }
  return out;
}

export interface SideResult { calls: Call[]; ret: unknown; files: Record<string, unknown>; threw?: string }
export interface DiffResult {
  equal: boolean;
  at?: number;               // 第一处 call 分歧下标
  nativeCall?: Call; iterCall?: Call;
  retEqual: boolean; filesEqual: boolean; callsEqual: boolean;
  native: SideResult; iter: SideResult;
}

const S = (x: unknown) => JSON.stringify(x);
export function compareSides(native: SideResult, iter: SideResult): DiffResult {
  const callsEqual = S(native.calls) === S(iter.calls);
  let at: number | undefined; let nc: Call | undefined; let ic: Call | undefined;
  if (!callsEqual) {
    const n = Math.max(native.calls.length, iter.calls.length);
    for (let i = 0; i < n; i++) if (S(native.calls[i]) !== S(iter.calls[i])) { at = i; nc = native.calls[i]; ic = iter.calls[i]; break; }
  }
  const retEqual = S(native.ret) === S(iter.ret) && native.threw === iter.threw;
  const filesEqual = S(native.files) === S(iter.files);
  return { equal: callsEqual && retEqual && filesEqual, at, nativeCall: nc, iterCall: ic, retEqual, filesEqual, callsEqual, native, iter };
}

/** check 路由键覆盖:从图 trace 收集命中的 node:routeKey,和图里声明的全集比。 */
export function coverage(graphNodes: { id: string; kind: string; on?: Record<string, unknown>; graph?: { nodes: unknown[] }; nodes?: unknown[] }[], hit: Set<string>): { all: string[]; covered: number; unhit: string[] } {
  const all = new Set<string>();
  const walk = (nodes: { id: string; kind: string; on?: Record<string, unknown> }[]) => {
    for (const n of nodes) {
      if (n.kind === 'check' && n.on && !n.id.endsWith('Crash')) for (const k of Object.keys(n.on)) all.add(`${n.id}:${k}`);
      const sub = (n as { graph?: { nodes: typeof nodes }; nodes?: typeof nodes });
      if (sub.graph?.nodes) walk(sub.graph.nodes);
    }
  };
  walk(graphNodes);
  const unhit = [...all].filter((x) => !hit.has(x));
  return { all: [...all], covered: all.size - unhit.length, unhit };
}
