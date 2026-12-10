// 进化器 spec 与 topic 注入点:启动流程在 runTouchstone.ts;
// topic 相关的(怎么跑一题、怎么读结局、gold / 反例审计、逐题摘要、runner 注册、哪些改动不生效)由 TopicHost 注入:
// seed / artifact 在 runTouchstone.ts 内。
//   spec = { runId, root(进化器状态目录), harness(实验目录,含 scripts/ 与 out/), seedIter, touchstoneIter,
//            suite: { name, idsFile, sha256 }, dataset(SWE-bench jsonl,取训练题元数据做 lint 词表),
//            conc, tail, lock(路线锁), maxGens?, env(评测 worker 共用的环境变量), resumerModel?, mustHide?[] }

import type { Evaluate, GoldAuditRun, BadAuditRun, TouchstoneState, TouchstoneStateOpts } from './state.js';
import type { HostDefaults } from './census.js';

export interface TouchstoneSpec {
  runId: string; root: string; harness: string; seedIter: string; touchstoneIter: string;
  suite: { name: string; idsFile: string; sha256: string }; dataset: string;
  conc: number; tail?: number; lock: string; goldDir?: string; maxGens?: number; env?: Record<string, string>; resumerModel?: string; mustHide?: string[];
  /** 系统部件目录(放进每代工作区的 CATALOG.md);缺省取进化器 iter 旁边的 CATALOG.md */
  catalog?: string;
  /** 复核(precheck / recheck)的观测上限,缺省 3。注意:终选 final(k=3)的补跑走 topUpTo,逐次 evaluate(k=1),不受此限 */
  maxRecheckK?: number;
  /** 外部验证集(train 之外、test 之前):每代候选 k=1 记 val.json;只用于采纳检查/终选,不参与每代亲代选择。评测走 topic 同一个 evaluate */
  val?: { idsFile: string; sha256: string };
}
export interface TopicHost {
  /** 注册该 topic 的 runner 与执行档(在进化器 iter 校验之前调) */
  register: () => void;
  evaluate: (spec: TouchstoneSpec) => Evaluate;
  /** gold 门禁审计;不提供 = 本 topic 不开放该能力 */
  goldAudit?: (spec: TouchstoneSpec, gold: Record<string, { patch?: string }>) => GoldAuditRun;
  /** 反例审计;不提供 = 本 topic 不开放该能力 */
  badAudit?: (spec: TouchstoneSpec) => BadAuditRun;
  summarize: NonNullable<TouchstoneStateOpts['summarize']>;
  /** 宿主真实缺省值(写进每代摘要开头的生效配置);不注入 = 缺省值未知 */
  hostDefaults?: HostDefaults;
  /** 实际改动里哪些在当前驱动路径下不会生效(只记录进档案) */
  deadEdits?: (spec: TouchstoneSpec, st: TouchstoneState) => NonNullable<TouchstoneStateOpts['deadEdits']>;
}
