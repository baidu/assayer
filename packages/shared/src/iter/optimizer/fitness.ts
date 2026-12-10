// fitness 打分器(统一迭代解释器 M1):逐实例评估结果 + fitness.dims → FitnessVec。无算法分支。
import type { FitnessVec } from './types.js';

export type DimRole = 'objective' | 'constraint' | 'diagnostic';
export interface FitnessDim { name: string; role: DimRole; source?: 'deterministic' | 'judge' }
export interface InstanceResult { ok: boolean; dims?: Record<string, number> }

/** perInstance[i]=实例 i 的 objective 维之和(失败记0);objectives[name]=跨实例求和;constraintsOk=每实例跑成且所有 constraint 维>0。 */
export function computeFitness(results: ReadonlyArray<InstanceResult>, dims: ReadonlyArray<FitnessDim>): FitnessVec {
  const obj = dims.filter((d) => d.role === 'objective').map((d) => d.name);
  const con = dims.filter((d) => d.role === 'constraint').map((d) => d.name);
  const val = (r: InstanceResult, n: string): number => (r.ok ? Number(r.dims?.[n] ?? 0) : 0);
  const perInstance = results.map((r) => obj.reduce((s, n) => s + val(r, n), 0));
  const objectives: Record<string, number> = {};
  for (const n of obj) objectives[n] = results.reduce((s, r) => s + val(r, n), 0);
  const constraintsOk = results.every((r) => r.ok && con.every((n) => val(r, n) > 0));
  return { perInstance, objectives, constraintsOk };
}
