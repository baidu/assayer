// 模型回退链额度推算(iter 只写"单模型上限 perModel + 整条链合计上限 total",系统据此算出每个模型实际试几次)。
// 与阶段/节点重试(图上回边 limit)正交:节点回边 limit 管"这个 stage 质量重试几轮",modelRetry 管"一次调用内
// 底座卡死/抖动时沿模型链轮换几次"。稳定性机制(看门狗 kill→轮换)是系统透明层,这里只做纯额度分配。

/** 给定链长,按 perModel(单模型上限)与 total(合计上限)都满足,算出每个模型分到几次尝试。
 *  规则:按链顺序每个模型最多 perModel 次,累计到 total 为止;chainLen 不够摊 total 时就摊到链尾。
 *  返回长度 = 实际参与的模型数(<= chainLen);各项之和 = min(total, perModel*chainLen)。 */
export function derivePerModelAttempts(perModel: number, total: number, chainLen: number): number[] {
  const out: number[] = [];
  let left = Math.max(0, Math.min(total, perModel * Math.max(0, chainLen)));
  for (let i = 0; i < chainLen && left > 0; i++) {
    const take = Math.min(perModel, left);
    out.push(take);
    left -= take;
  }
  return out;
}

/** 合计尝试次数 = min(total, perModel*chainLen)。供旋钮/可视化显示"这条链最多试几次"。 */
export function totalModelAttempts(perModel: number, total: number, chainLen: number): number {
  return Math.min(total, perModel * Math.max(0, chainLen));
}
