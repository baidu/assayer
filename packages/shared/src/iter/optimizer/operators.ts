// 通用算子库:select / accept / promote / sampling —— 只认 schemas/iter.ts 的枚举值,算法专属旋钮走 optimizer.params。
// 不含任何算法分支(Touchstone/GEPA/DGM 共用);新算法靠声明复用,不改本文件(unified-iteration-interpreter M3 硬判据)。
import { type ArchiveNode, type FitnessVec, sumInst, dominates } from './types.js';

export type SelectParent = 'single-line' | 'greedy-rank' | 'pareto-weighted' | 'thompson-cmp' | 'cluster-driven' | 'score-child-prop';
export type Accept = 'absolute-gate' | 'relative-to-parent' | 'gate-then-relative';
export type PromoteIf = 'beats-parent' | 'passes-gate' | 'always';
export type Sampling = 'single-mutation' | 'same-parent-n' | 'independent-n' | 'p-by-n';

const live = (ns: ArchiveNode[]): ArchiveNode[] => ns.filter((n) => n.verdict === 'accepted');

/** instance-frontier:每个实例上取得最高分的候选集合(GEPA 的 Pareto 前沿)。 */
export function instanceFrontier(ns: ArchiveNode[]): ArchiveNode[] {
  const L = live(ns);
  if (!L.length) return [];
  const m = L[0]!.fitness.perInstance.length;
  const front = new Set<ArchiveNode>();
  for (let i = 0; i < m; i++) {
    let best = -Infinity; let winners: ArchiveNode[] = [];
    for (const n of L) { const s = n.fitness.perInstance[i] ?? -Infinity; if (s > best) { best = s; winners = [n]; } else if (s === best) winners.push(n); }
    for (const w of winners) front.add(w);
  }
  return [...front];
}

/** 选亲代。rng∈[0,1) 注入保证纯/可测。无存活候选返回 null(首轮用种子)。 */
export function selectParent(ns: ArchiveNode[], strategy: SelectParent, rng: () => number = () => 0): ArchiveNode | null {
  const L = live(ns);
  if (!L.length) return null;
  switch (strategy) {
    case 'single-line': return L[L.length - 1]!;                         // 线性:最新一份
    case 'greedy-rank': return [...L].sort((a, b) => sumInst(b.fitness) - sumInst(a.fitness) || a.gen - b.gen)[0]!;
    case 'pareto-weighted': {                                            // 前沿按"领先实例数"加权抽样
      const front = instanceFrontier(L);
      if (front.length <= 1) return front[0] ?? L[L.length - 1]!;
      const counts = front.map((n) => n.fitness.perInstance.filter((s, i) => s >= Math.max(...L.map((o) => o.fitness.perInstance[i] ?? -Infinity))).length);
      const total = counts.reduce((a, b) => a + b, 0) || front.length;
      let r = rng() * total;
      for (let k = 0; k < front.length; k++) { r -= (counts[k] || 1); if (r < 0) return front[k]!; }
      return front[front.length - 1]!;
    }
    default: throw new Error(`selectParent strategy M1 is not implemented: ${strategy} (algorithms should use only implemented operators or go through params)`);
  }
}

/** 接受判定。parent=null(首个候选)时只看硬门。acceptEqual(GEPA improvement_or_equal)走 opts。 */
export function accept(child: FitnessVec, parent: FitnessVec | null, strategy: Accept, opts: { acceptEqual?: boolean } = {}): boolean {
  const gate = child.constraintsOk;
  const rel = parent ? (opts.acceptEqual ? sumInst(child) >= sumInst(parent) : sumInst(child) > sumInst(parent) || dominates(child, parent)) : true;
  switch (strategy) {
    case 'absolute-gate': return gate;
    case 'relative-to-parent': return rel;
    case 'gate-then-relative': return gate && rel;
    default: throw new Error(`unknown accept strategy: ${strategy}`);
  }
}

/** evalStage 是否晋级到下一阶段。 */
export function promote(fit: FitnessVec, parent: FitnessVec | null, promoteIf: PromoteIf): boolean {
  switch (promoteIf) {
    case 'always': return true;
    case 'passes-gate': return fit.constraintsOk;
    case 'beats-parent': return parent ? sumInst(fit) > sumInst(parent) : fit.constraintsOk;
    default: throw new Error(`unknown promoteIf: ${promoteIf}`);
  }
}

/** 本轮对选中亲代产几个子代。M1:single-mutation=1;same-parent-n/independent-n 按 params.n;p-by-n 占位=1。 */
export function childrenPerRound(sampling: Sampling | undefined, params: Record<string, unknown> = {}): number {
  const n = Number(params.n ?? params.selfimproveSize ?? 1) || 1;
  switch (sampling) {
    case undefined: case 'single-mutation': return 1;
    case 'same-parent-n': case 'independent-n': return Math.max(1, n);
    case 'p-by-n': return 1;
    default: throw new Error(`unknown sampling: ${sampling}`);
  }
}
