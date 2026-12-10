// 等价验证框架:L1 分支覆盖、L2 逐步比对、调用前比对(请求 / 分布,由 Tape 记录)、函数等价、报告。
// 每个算法提供一份"原生事件 → 规范步骤"的映射(词汇映射),框架本身与算法无关。
import type { StepTrace3 } from '../interpret.js';
import type { Divergence, RecEvent } from '../recorder.js';

/** 规范步骤:在哪个节点(去掉实例下标的路径)、走了哪个路由键 / 路由、记下的结果摘要。 */
export interface CanonStep { node: string; key: string; digest?: string }

export const stripIdx = (p: string): string => p.replace(/\[\d+\]/g, '[]').replace(/#\d+/g, '');

export function iterCanon(trace: StepTrace3[], opts: { keep?: (s: StepTrace3) => boolean; digest?: (s: StepTrace3) => string | undefined } = {}): CanonStep[] {
  return trace.filter((s) => (opts.keep ? opts.keep(s) : true))
    .map((s) => ({ node: stripIdx(s.path), key: s.routeKey ?? s.route, ...(opts.digest?.(s) ? { digest: opts.digest(s) } : {}) }));
}

export interface L2Result { equal: boolean; len: [number, number]; at?: number; native?: CanonStep; iter?: CanonStep; matched: number }
export function compareL2(native: CanonStep[], iter: CanonStep[]): L2Result {
  const n = Math.min(native.length, iter.length);
  for (let i = 0; i < n; i++) {
    const a = native[i]!; const b = iter[i]!;
    if (a.node !== b.node || a.key !== b.key || (a.digest !== undefined && b.digest !== undefined && a.digest !== b.digest)) {
      return { equal: false, len: [native.length, iter.length], at: i, native: a, iter: b, matched: i };
    }
  }
  if (native.length !== iter.length) {
    return { equal: false, len: [native.length, iter.length], at: n, native: native[n], iter: iter[n], matched: n };
  }
  return { equal: true, len: [native.length, iter.length], matched: n };
}

/** L1:原生命中的分支 id → 图上的边;返回覆盖率与未映射分支。 */
export interface L1Result { hit: number; mapped: number; coverage: number; unmapped: string[] }
export function computeL1(nativeBranchHits: Record<string, number>, branchMap: Record<string, string>, iterEdges: Set<string>): L1Result {
  const hits = Object.keys(nativeBranchHits).filter((k) => nativeBranchHits[k]! > 0);
  const unmapped = hits.filter((b) => !branchMap[b] || !iterEdges.has(branchMap[b]!));
  return { hit: hits.length, mapped: hits.length - unmapped.length, coverage: hits.length ? (hits.length - unmapped.length) / hits.length : 1, unmapped };
}

/** 函数等价:同样的输入,两个实现输出一致。 */
export interface FnDiff { name: string; cases: number; mismatches: { input: unknown; a: unknown; b: unknown }[] }
export async function functionDiff<I>(name: string, inputs: I[], a: (x: I) => unknown, b: (x: I) => unknown): Promise<FnDiff> {
  const mismatches: FnDiff['mismatches'] = [];
  for (const x of inputs) {
    const ra = await a(x); const rb = await b(x);
    if (JSON.stringify(ra) !== JSON.stringify(rb)) mismatches.push({ input: x, a: ra, b: rb });
  }
  return { name, cases: inputs.length, mismatches };
}

export interface EquivReport {
  algorithm: string; run: string; createdAt: string;
  l1?: L1Result; l2: L2Result;
  divergences: Divergence[];          // 回放时的调用前比对 / 缺录
  unconsumed: number;                 // 录了但 iter 没用到的外部输入条数
  functionDiffs: FnDiff[];
  notes: string[];
}
export function buildReport(r: Omit<EquivReport, 'createdAt'>, createdAt: string): EquivReport { return { ...r, createdAt }; }

export function reportMarkdown(r: EquivReport): string {
  const ok = (b: boolean) => (b ? 'pass' : '**fail**');
  const fnBad = r.functionDiffs.filter((f) => f.mismatches.length);
  const lines = [
    `# Equivalence report: ${r.algorithm} · ${r.run}`, '', `Generated at: ${r.createdAt}`, '',
    '| Item | Result |', '|---|---|',
    ...(r.l1 ? [`| L1 structure (branch coverage) | ${(r.l1.coverage * 100).toFixed(1)}% (hit ${r.l1.hit}, mapped ${r.l1.mapped})${r.l1.unmapped.length ? ', unmapped: ' + r.l1.unmapped.join(', ') : ''} |`] : []),
    `| L2 trajectory (step-by-step) | ${ok(r.l2.equal)}: native ${r.l2.len[0]} steps / iter ${r.l2.len[1]} steps, matching prefix ${r.l2.matched} steps |`,
    `| Pre-call comparison (requests / distribution) | ${ok(r.divergences.filter((d) => d.kind !== 'missing').length === 0)}: ${r.divergences.length} divergence(s) |`,
    `| Missing / extra recordings | missing ${r.divergences.filter((d) => d.kind === 'missing').length} · unused ${r.unconsumed} |`,
    `| Function equivalence | ${ok(fnBad.length === 0)}: ${r.functionDiffs.length} function(s), ${fnBad.length} mismatched |`,
  ];
  if (!r.l2.equal) lines.push('', '## First trajectory divergence', '', '```json', JSON.stringify({ at: r.l2.at, native: r.l2.native, iter: r.l2.iter }, null, 1), '```');
  if (r.divergences.length) lines.push('', '## Pre-call comparison differences (first 10)', '', '```json', JSON.stringify(r.divergences.slice(0, 10), null, 1).slice(0, 6000), '```');
  if (r.notes.length) lines.push('', '## Notes', '', ...r.notes.map((n) => `- ${n}`));
  return lines.join('\n') + '\n';
}

export type { RecEvent };
