// 统一迭代解释器:外层进化循环的核心类型(领域无关)。候选内容(prompt/diff/config)引擎不解释,
// 只按 fitness 向量 + verdict + lineage 做 select/accept/archive。对齐 schemas/iter.ts 的 optimizer/fitness 枚举。

/** 一个候选的适应度:逐实例分数(Pareto 定义域)+ 每 objective 维标量 + constraint 是否全过(一票否决)。 */
export interface FitnessVec {
  /** 逐实例分数(fitness.perInstance 必须给);Pareto/instance-frontier 用它 */
  perInstance: number[];
  /** objective 维聚合标量(greedy-rank / relative 比较用) */
  objectives: Record<string, number>;
  /** constraint 维全过才 true;false = 硬门未过 */
  constraintsOk: boolean;
}

/** 档案里的一个节点(line 退化为一条链;tree 带父子分叉)。candidate 对引擎不透明。 */
export interface ArchiveNode {
  id: string;
  parentId: string | null;
  gen: number;
  candidate: unknown;
  fitness: FitnessVec;
  verdict: 'accepted' | 'refuted';
}

/** sumInst:逐实例分数之和,作标量总分(instance 维聚合)。 */
export const sumInst = (f: FitnessVec): number => f.perInstance.reduce((a, b) => a + b, 0);

/** 严格支配:a 在所有实例 >= b 且至少一处 > b(constraint 未过者永不支配)。 */
export function dominates(a: FitnessVec, b: FitnessVec): boolean {
  if (!a.constraintsOk) return false;
  if (a.perInstance.length !== b.perInstance.length) return sumInst(a) > sumInst(b);
  let strictly = false;
  for (let i = 0; i < a.perInstance.length; i++) {
    if (a.perInstance[i]! < b.perInstance[i]!) return false;
    if (a.perInstance[i]! > b.perInstance[i]!) strictly = true;
  }
  return strictly;
}
