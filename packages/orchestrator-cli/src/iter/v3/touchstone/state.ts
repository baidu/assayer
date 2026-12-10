// 进化器宿主状态:代的落盘、评测记录、档案、工作区、终选。
// 状态全在磁盘上(gens/<gen>/…),进化器中断后可以从磁盘续上;图上的 runner 经 ports.exec 调这里(录制回放照常)。
import type { LooseJson } from '@assayer/shared';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, cpSync, symlinkSync, rmSync, renameSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { iterV3 } from '@assayer/shared';
import type { Outcome } from '../seed/evaluator.js';
import { census, renderCensus, meanFit, topTwo, strata, flips, expectedFit, obsCount, changeSize, effSummary, caseEffMeans, paired, fmtTok, fmtMin, fmtPaired, effCells, agentConfigLines, costTop, type HostDefaults, CALLS_NOTE, WALL_NOTE, effectNoise, type GenEval, type CaseEff } from './census.js';
import { lintText } from './lint.js';

export interface CaseResult { outcome: Outcome; evidenceDir?: string; efficiency?: CaseEff | null; /** artifact topic:judge 分(0–1);code topic 没有 */ score?: number }
/** 跑一份 iter 在若干题上一次;tag 用于实验命名(EVO_EXP)。真实现见 runTouchstone.ts,测试用假的。 */
export type Evaluate = (iterPath: string, ids: readonly string[], tag: string) => Promise<Record<string, CaseResult>>;

/** gold 门禁审计:用候选 iter 以 gold 模式跑若干 train 题(不判分),看 gold 补丁被放行还是被拦。真实现见 runTouchstone.ts。 */
export interface GoldRunResult { released: boolean; terminal: string; vchecks: string[]; evidenceDir?: string; restoreErrors?: string[]; efficiency?: CaseEff | null;
  /** 全部 check 节点的路由序列(`<节点>:<routeKey>`),反例审计用它说明错补丁是在哪一步被放过的 */
  routes?: string[]; patchApplied?: boolean;
  /** 这次运行环境失效(镜像起不来,依赖执行的门没真跑):不计放出 / 拦截,不触发 retry(真实现见 runTouchstone.envBrokenOf) */
  envBroken?: string }
export type GoldTests = 'keep' | 'base' | 'gold';
export type GoldAuditRun = (iterPath: string, ids: readonly string[], tag: string, tests: GoldTests) => Promise<Record<string, GoldRunResult>>;
/** 反例审计:拿 patches[id](亲代误放题的已知错误补丁)当产出过候选的门禁,tests 固定 keep。 */
/** 反例审计的宿主实现。opts.onResult(可选):每题跑完立刻回调一次结果——进化器用它做早返回(state.badAudit);不传则只在全部跑完后返回。 */
export type BadAuditRun = (iterPath: string, ids: readonly string[], tag: string, tests: GoldTests, patches: Record<string, string | undefined>, opts?: { onResult?: (id: string, r: GoldRunResult) => void }) => Promise<Record<string, GoldRunResult>>;
export type PatchAuditRun = BadAuditRun;
export const GOLD_AUDIT_MAX_IDS = 6;
export const BAD_AUDIT_MAX_IDS = 6;
export interface BadAuditRound { ran: boolean; round: number; parent: string; ids?: string[]; released?: string[]; blocked?: string[]; unapplied?: string[]; envBroken?: string[]; missing?: string[];
  /** 早返回时还没跑完的题(结果稍后补写;补写后没有这个字段) */
  pending?: string[]; why?: string; error?: string; effs?: Record<string, CaseEff | null> }

const stableKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(stableKeys) : (v && typeof v === 'object') ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stableKeys((v as Record<string, unknown>)[k])])) : v;
/** 一份 iter 的门禁签名:graph 与各 template 里 check 节点的完整定义,加非 agent / 非 store 的 run 节点的 impl 与 config。agent 节点(prompt、exec 能力)与 store 节点不算门禁。 */
export function gateSignature(iter: LooseJson): Map<string, string> {
  const m = new Map<string, string>();
  const scopes: Array<[string, LooseJson[]]> = [['', iter?.iterator?.graph?.nodes ?? []], ...Object.entries<LooseJson>(iter?.iterator?.templates ?? {}).map(([t, x]) => [t, x?.nodes ?? []] as [string, LooseJson[]])];
  for (const [t, nodes] of scopes) for (const n of nodes) {
    if (n?.kind === 'check') m.set(`${t}/${n.id}`, JSON.stringify(stableKeys({ ...n, id: undefined })));
    else if (n?.kind === 'run') m.set(`${t}/${n.id}`, JSON.stringify(stableKeys({ impl: n.impl, config: n.config })));
  }
  return m;
}
/** 候选相对亲代是否改了门禁结构(节点增删、check 定义变化、门禁类 run 节点的 impl / config 变化)。 */
export function gateChanged(parent: unknown, cand: unknown): boolean {
  const a = gateSignature(parent); const b = gateSignature(cand);
  if (a.size !== b.size) return true;
  for (const [k, v] of a) if (b.get(k) !== v) return true;
  return false;
}
/** 亲代某题误放时提交的补丁:评测产物目录里 armA_predictions.jsonl 的 model_patch。 */
export function badPatchOf(evidenceDir: string | undefined, id: string): string | undefined {
  if (!evidenceDir) return undefined;
  try {
    for (const l of readFileSync(join(evidenceDir, 'armA_predictions.jsonl'), 'utf8').split('\n').filter(Boolean)) {
      try { const o = JSON.parse(l); if (o?.instance_id === id && typeof o.model_patch === 'string' && o.model_patch.trim()) return o.model_patch; } catch { /* 坏行 */ }
    }
  } catch { /* 没有预测文件 */ }
  return undefined;
}
const NOTES_HEAD = '# 分析笔记\n\n边分析边把结论写在这里(看过哪些证据、得出什么、对候选做了哪些改动、还剩什么没做)。会话被截断或交接时,接续的会话先读这里。\n\n';
/** 摘要的上下文:该代的 iter(解析后的 JSON;回放里早期代可能没有);defaults = topic 宿主注入的真实缺省值(没注入 → 摘要里写「缺省值未知」) */
export interface SummaryCtx { iter?: unknown; defaults?: HostDefaults }
/** 通用逐题摘要:该代 agent 节点配置;题、各次结局、token / 墙钟 / 调用序列、证据路径 */
export function genericSummary(gen: string, cases: Record<string, CaseInfo>, ctx: SummaryCtx = {}): string {
  return [`# ${gen} 逐题摘要`, '', '## 该代 agent 节点的会话方式与 inputs', ...agentConfigLines(ctx.iter, ctx.defaults), '',
    `token / 墙钟为多次跑的均值。${CALLS_NOTE}${WALL_NOTE}`, '',
    '| 题 | 结局 | token | 墙钟 | 调用序列 | 证据 |', '|---|---|---|---|---|---|',
    ...Object.entries(cases).map(([id, c]) => `| ${id} | ${c.outcomes.join('/') || '—'} | ${effCells(c.effs).join(' | ')} | ${c.dir ?? '—'} |`)].join('\n') + '\n';
}
export interface CaseInfo { outcomes: Outcome[]; dir?: string; effs?: Array<CaseEff | null> }
const BAD_README = '# 反例审计的运行(不是评测证据)\n\n这里每个 round<N>/<题>/ 是本代候选的一次运行:每个 agent 节点之后,宿主把源码复原为 base + 亲代在这道题上误放时提交的那份补丁(已知是错的);不判分,只看候选的门会不会把它放出。modify 会话照跑,它留下的 .evo_ 产物(验证命令等)留在工作区,所以这也是"修复者的自检遇到别人的错补丁"的情形。\n它不是任何一代的评测,不能用来推断某一代流程在正常运行时的行为;各代的评测证据在 evidence/<代>/。\n';
const GOLD_README = '# gold 门禁审计的运行(不是评测证据)\n\n这里每个 round<N>/<题>/ 是本代候选在 gold 模式下的一次运行:每个 agent 节点之后,宿主把源码复原为 base + 维护者补丁(gold)的源码部分,测试文件按 tests 方式处理;不判分,只看 gold 能不能通过候选的门。\n它不是任何一代的评测,不能用来推断某一代流程在正常运行时的行为;各代的评测证据在 evidence/<代>/。\n';

export interface TouchstoneStateOpts {
  root: string;
  seedIter: string;
  /** 训练题集(名字 + 冻结 id 列表);holdout 不在这里,进化器拿不到 */
  suite: { name: string; ids: string[] };
  evaluate: Evaluate;
  lintWords: string[];
  validate: (raw: unknown, baseDir: string) => iterV3.V3ValidateResult;
  maxRecheckK?: number;
  /** 系统部件目录(可用的 runner / check / 执行档 / 稳定性实现及其写法),每代放进工作区 */
  catalog?: string;
  /** 训练题的 gold 信息(train 全开放):gold 补丁与 gold 判分逐用例,放进工作区 evidence/_gold/<题>/ */
  trainGold?: Record<string, { patch?: string; testsJson?: string }>;
  goldAudit?: GoldAuditRun;
  /** 反例审计 */
  badAudit?: BadAuditRun;
  /** topic 宿主的真实缺省值(会话时限 / 每模型次数 / 弹性实现 / 执行档):写进每代摘要开头的生效配置;不注入 = 缺省值未知 */
  hostDefaults?: HostDefaults;
  /** topic 注入的逐题摘要:返回 markdown,写进工作区 evidence/<代>/SUMMARY.md;不注入时只写通用列 */
  summarize?: (gen: string, cases: Record<string, CaseInfo>, ctx: SummaryCtx) => string;
  /** topic 给 Resumer 的制品说明:resumer-topic.md + 进化目标;进 propose 的 {{topic}}。code topic 不给(不给手动先验) */
  topicText?: string;
  /** 外部验证集(train 之外、test 之前):每代候选在 val 上跑 k=1 记进 val.json;只用于采纳检查/终选,不参与每代亲代选择 */
  valIds?: string[];
  valEvaluate?: Evaluate;
  /** 整次进化最多批准几次「申请重跑停跑题」(Resumer 的 valRetest);缺省 3 */
  valRetestMax?: number;
  /** topic 注入:实际改动里哪些在当前驱动路径下不会生效(如入口只跑某个子图、某文件只从基线路径读)。只记录进档案,不拦截。 */
  deadEdits?: (actual: { nodes: string[]; files: string[] }) => string[];
}
export interface ArchiveEntry { gen: string; parent?: string; status: 'evaluated' | 'rejected'; reason?: string; proposal?: unknown; iterHash?: string; goldAudit?: unknown;
  /** 宿主算出的实际改动(相对亲代,按节点归并)——下一代对账以它为准 */
  actual?: { nodes: string[]; files: string[] };
  /** gold 审计有误拦后 Resumer 的表态与宿主核对 */
  goldResponse?: { decision?: string; reason?: string; missing?: boolean; mismatch?: string };
  /** 反例审计有放出后 Resumer 的表态与宿主核对 */
  badAudit?: unknown;
  badResponse?: { decision?: string; reason?: string; missing?: boolean; mismatch?: string };
  /** 开销分析:所选亲代开销前 3 题的 where / why / rootCause 与宿主检查结果 */
  costAnalysis?: CostCheck;
  /** 改了但在当前驱动路径下不生效的改动(topic 的 deadEdits 判定;只记录,不影响评测与选择) */
  dead?: string[] }
export interface CostItem { id: string; where?: string; why?: string; rootCause?: string }
export interface CostCheck { parent: string; required: string[]; items: CostItem[]; missing: string[]; incomplete: boolean }

const J = (p: string): LooseJson => JSON.parse(readFileSync(p, 'utf8'));
const W = (p: string, v: unknown): void => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2)); };
const iterFileIn = (dir: string): string => {
  const f = readdirSync(dir).filter((x) => x.endsWith('.iter.json'));
  if (f.length !== 1) throw new Error(`${dir} 里应当正好有一份 .iter.json(实际 ${f.length} 份)`);
  return join(dir, f[0]!);
};

/** 复制一份 iter 及其 `file:` 引用的文件(保持相对路径)。 */
export function copyIterWithRefs(iterFile: string, dstDir: string): void {
  const raw = J(iterFile);
  mkdirSync(dstDir, { recursive: true });
  // 原子落盘:先写 .tmp 再 rename。控制台会秒级轮询这个目录,直接写会让读方看到「目录已建、文件还没有」的瞬时状态
  const dst = join(dstDir, basename(iterFile));
  writeFileSync(`${dst}.tmp`, readFileSync(iterFile));
  renameSync(`${dst}.tmp`, dst);
  const parsed = iterV3.V3IterSchema.safeParse(raw);
  if (!parsed.success) return;
  for (const ref of iterV3.collectFileRefs(parsed.data).keys()) {
    const rel = ref.replace(/^file:/, '');
    const from = join(dirname(iterFile), rel);
    if (existsSync(from)) { mkdirSync(dirname(join(dstDir, rel)), { recursive: true }); cpSync(from, join(dstDir, rel)); }
  }
}

/** val.json 里与停跑有关的附加记录:没有停跑 / 申请时不写(老产物没有这些字段) */
export interface ValExtra {
  /** 本代没跑、沿用上次结局的题 → 沿用自哪一代的最后一次真跑 */
  carried?: Record<string, { from: string }>;
  /** 本代 Resumer 申请重跑:理由、是否批准(没批准 = 已达上限,按停跑处理)、重跑的题、其中仍以未收敛结束的 */
  retest?: { reason: string; approved: boolean; ids: string[]; still?: string[] };
  /** 终选前补跑的停跑题 */
  finalRetest?: string[];
}
type ValEval = GenEval & ValExtra;

export class TouchstoneState {
  constructor(readonly o: TouchstoneStateOpts) { mkdirSync(join(o.root, 'gens'), { recursive: true }); }
  private g(gen: string, ...p: string[]): string { return join(this.o.root, 'gens', gen, ...p); }
  gens(): string[] { return readdirSync(join(this.o.root, 'gens')).filter((x) => /^gen-\d+$/.test(x)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))); }
  entry(gen: string): ArchiveEntry | undefined { const p = this.g(gen, 'entry.json'); return existsSync(p) ? J(p) : undefined; }
  evalOf(gen: string): GenEval | undefined { const p = this.g(gen, 'eval.json'); return existsSync(p) ? J(p) : undefined; }
  valOf(gen: string): GenEval | undefined { const p = this.g(gen, 'val.json'); return existsSync(p) ? J(p) : undefined; }
  valFitOf(gen: string): number | undefined { const v = this.valOf(gen); return v && this.o.valIds?.length ? expectedFit(v, this.o.valIds).fitness : undefined; }
  evaluated(): GenEval[] { return this.gens().map((x) => this.evalOf(x)).filter((x): x is GenEval => !!x && x.runs.length > 0); }
  iterPath(gen: string): string { return iterFileIn(this.g(gen, 'iter')); }

  /** gen-0 = 种子 iter 加上它引用的文件(只复制引用到的,目录里别的文件不带过去,避免把别代的产物漏给进化器) */
  init(): { gen: string } {
    if (!existsSync(this.g('gen-0', 'iter'))) copyIterWithRefs(this.o.seedIter, this.g('gen-0', 'iter'));
    return { gen: 'gen-0' };
  }

  /** 评测:跑 k 次(复核时只跑子集);只接受训练题集。 */
  async evaluate(gen: string, req: { suite?: string; ids?: string[]; k?: number; parent?: string }): Promise<Record<string, unknown>> {
    if (req.suite && req.suite !== this.o.suite.name) throw new Error(`进化器只能评测训练题集 ${this.o.suite.name},拒绝 ${req.suite}`);
    const train = new Set(this.o.suite.ids);
    const ids = (req.ids?.length ? req.ids : this.o.suite.ids).filter((x) => train.has(x));
    const k = Math.min(Math.max(1, req.k ?? 1), this.o.maxRecheckK ?? 3);
    const ev: GenEval = this.evalOf(gen) ?? { gen, ...(req.parent ? { parent: req.parent } : {}), runs: [] };
    // 续跑:已经评测过、又没要求补跑的代不重跑(中断后从头执行图时 eval0 等节点会再来一次)
    const again = ev.runs.length > 0 && !req.ids?.length && req.k === undefined;
    const evid: Record<string, string> = existsSync(this.g(gen, 'evidence.json')) ? J(this.g(gen, 'evidence.json')) : {};
    for (let i = 0; i < (again ? 0 : k); i++) {
      const res = await this.o.evaluate(this.iterPath(gen), ids, `${gen}_r${ev.runs.length + 1}`);
      ev.runs.push(Object.fromEntries(Object.entries(res).map(([id, r]) => [id, r.outcome])));
      // 效率与 runs 按下标对齐;旧档案没有 effs 时先补空位(那几次跑记为缺失)
      const effs = ev.effs ?? [];
      while (effs.length < ev.runs.length - 1) effs.push({});
      effs.push(Object.fromEntries(Object.entries(res).map(([id, r]) => [id, r.efficiency ?? null])));
      ev.effs = effs;
      // 分数同理(artifact topic);没有分数的跑次不写,读取侧按缺省处理
      if (Object.values(res).some((r) => typeof r.score === 'number')) {
        const scores = ev.scores ?? [];
        while (scores.length < ev.runs.length - 1) scores.push({});
        scores.push(Object.fromEntries(Object.entries(res).filter(([, r]) => typeof r.score === 'number').map(([id, r]) => [id, r.score!])));
        ev.scores = scores;
      }
      for (const [id, r] of Object.entries(res)) if (r.evidenceDir && !evid[id]) evid[id] = r.evidenceDir;
    }
    W(this.g(gen, 'eval.json'), ev); W(this.g(gen, 'evidence.json'), evid);
    const all = this.o.suite.ids; const m = meanFit(ev, all);
    const parentEv = ev.parent ? this.evalOf(ev.parent) : undefined;
    const c = census([...(parentEv ? [parentEv] : []), ev], all);
    return { status: 'ok', gen, ...m, ...(c.latest?.deltaVsParent !== undefined ? { delta: c.latest.deltaVsParent } : {}) };
  }

  /** 复核计划:Resumer 要求的子集与 k(有上限);没给就复核与亲代的翻转题 + 摇摆题 */
  async recheck(gen: string, req: { ids?: string[]; k?: number } | undefined): Promise<Record<string, unknown>> {
    const ev = this.evalOf(gen)!; const all = this.o.suite.ids;
    const parentEv = ev.parent ? this.evalOf(ev.parent) : undefined;
    const st = strata(this.evaluated(), all);
    const ids = req?.ids?.length ? req.ids : [...new Set([...flips(ev, parentEv, all).map((f) => f.id), ...all.filter((id) => st[id] === 'swing')])];
    const times = Math.min(Math.max(1, (req?.k ?? 2) - 1), (this.o.maxRecheckK ?? 3) - ev.runs.length);
    if (times <= 0 || !ids.length) return { status: 'ok', gen, skipped: true };
    return this.evaluate(gen, { ids, k: times });
  }

  private outcomeName(o: Outcome): string { return ({ D: '交付', M: '误放', B: '未交付', b: '未交付', X: '通道故障' } as Record<string, string>)[o] ?? o; }
  /** 该代 val 最后一次真跑里以「超时未收敛」结束的题 */
  nonConvergedOf(gen: string): string[] {
    const v = this.valOf(gen); if (!v?.runs.length) return [];
    const eff = v.effs?.[v.effs.length - 1] ?? {};
    return Object.keys(eff).filter((id) => eff[id]?.nonConverged?.last === true);
  }
  /** 某代某题在最后一次真跑里的结局与效率 */
  private lastRunOf(gen: string, id: string): { outcome: Outcome; eff: CaseEff | null } {
    const v = this.valOf(gen); const last = v && v.runs.length ? v.runs.length - 1 : -1;
    return { outcome: last >= 0 ? v!.runs[last]![id] ?? 'B' : 'B', eff: last >= 0 ? v!.effs?.[last]?.[id] ?? null : null };
  }
  /**
   * 停跑题:按评测先后,前面的评测代里连续 ≥ 2 次真跑都以超时未收敛结束的题,本代不跑、沿用上次结局。
   * 中间有真跑不是未收敛(交付 / 误放 / 未交付 / 通道故障)就重新数;沿用的那次不算真跑。
   */
  carriedOf(gen: string): Record<string, { from: string }> {
    const out: Record<string, { from: string }> = {};
    const num = (g: string): number => Number(g.slice(4));
    const prior = this.evaluated().map((g) => g.gen).filter((g) => g !== gen && this.valOf(g)?.runs.length).sort((a, b) => num(a) - num(b));
    for (const id of this.o.valIds ?? []) {
      let streak = 0; let from = '';
      for (const g of prior) {
        if ((this.valOf(g) as ValEval | undefined)?.carried?.[id]) continue;
        if (this.nonConvergedOf(g).includes(id)) { streak++; from = g; } else streak = 0;
      }
      if (streak >= 2 && from) out[id] = { from };
    }
    return out;
  }
  /** 整次进化已批准的申请重跑次数 */
  retestCount(): number { return this.gens().filter((g) => (this.valOf(g) as ValEval | undefined)?.retest?.approved).length; }
  /** 已批准的申请里,重跑的题次中有多少已不再是未收敛 */
  retestResolved(): number {
    return this.gens().flatMap((g) => { const r = (this.valOf(g) as ValEval | undefined)?.retest; return r?.approved ? r.ids.filter((id) => !r.still?.includes(id)) : []; }).length;
  }
  /**
   * 外部验证集:候选在 val 上跑 k 次(缺省 1),结果记进 val.json;不改变 train 评测,也不参与每代亲代选择。
   * 停跑题不跑、沿用上次结局(carried 记沿用自哪一代);o.retest 非空且未达上限时连同停跑题一起跑并记进 retest;o.finalRetest(终选)只补跑停跑题。
   */
  async validate(gen: string, k = 1, o?: { retest?: string; finalRetest?: boolean }): Promise<Record<string, unknown>> {
    const ids = this.o.valIds ?? [];
    if (!ids.length || !this.o.valEvaluate) return { status: 'ok', skipped: true };
    const ev = this.evalOf(gen);
    if (!ev?.runs.length) return { status: 'ok', skipped: true };
    const p = this.g(gen, 'val.json');
    const v = (this.valOf(gen) ?? { gen, runs: [], effs: [] }) as ValEval;
    const reason = o?.retest?.trim() ?? '';
    let carried = o?.finalRetest ? { ...(v.carried ?? this.carriedOf(gen)) } : this.carriedOf(gen);
    const max = this.o.valRetestMax ?? 3;
    if (o?.finalRetest) { v.finalRetest = Object.keys(carried); delete v.retest; }
    else if (reason && Object.keys(carried).length) {
      if (this.retestCount() < max) v.retest = { reason, approved: true, ids: Object.keys(carried) };
      else v.retest = { reason, approved: false, ids: Object.keys(carried) };
    } else if (v.retest) delete v.retest;
    let runIds = ids.filter((id) => !carried[id]);
    if (v.retest?.approved) { runIds = ids; carried = {}; }
    for (let i = 0; i < k; i++) {
      const res = runIds.length ? await this.o.valEvaluate(this.iterPath(gen), runIds, `val_${gen}_r${v.runs.length + 1}`) : {};
      const row: Record<string, Outcome> = {}; const effRow: Record<string, CaseEff | null> = {};
      for (const id of ids) {
        if (res[id]) { row[id] = res[id]!.outcome; effRow[id] = res[id]!.efficiency ?? null; continue; }
        // 没跑的题沿用:停跑题沿用来源代的最后一次真跑;终选补跑时其余题沿用本代上一次跑
        const src = carried[id] ? this.lastRunOf(carried[id]!.from, id) : this.lastRunOf(gen, id);
        row[id] = src.outcome; effRow[id] = src.eff;
      }
      v.runs.push(row);
      v.effs = v.effs ?? [];
      while (v.effs.length < v.runs.length - 1) v.effs.push({});
      v.effs.push(effRow);
    }
    if (v.retest?.approved) { const eff = v.effs?.[v.effs.length - 1] ?? {}; v.retest.still = v.retest.ids.filter((id) => eff[id]?.nonConverged?.last === true); }
    if (Object.keys(carried).length) v.carried = carried; else delete v.carried;
    W(p, v);
    const m = meanFit(v, ids);
    return { status: 'ok', gen, ...m, runs: v.runs.length, ...(Object.keys(carried).length ? { carried: Object.keys(carried) } : {}),
      ...(v.retest ? { retest: v.retest } : {}), ...(v.finalRetest?.length ? { finalRetest: v.finalRetest } : {}) };
  }

  /** val 汇总行里与未收敛 / 停跑有关的追加段(不给题号);没有这些情况时为空串,汇总行与原来逐字相同 */
  private valExtraText(gen: string): string {
    const v = this.valOf(gen) as ValEval | undefined; if (!v?.runs.length) return '';
    const out: string[] = [];
    const nc = this.nonConvergedOf(gen).filter((id) => !v.carried?.[id]);   // 沿用来的未收敛不算本代花的时间
    if (nc.length) {
      const eff = v.effs?.[v.effs.length - 1] ?? {};
      const calls = nc.reduce((s, id) => s + (eff[id]?.nonConverged?.calls ?? 0), 0); const sec = nc.reduce((s, id) => s + (eff[id]?.nonConverged?.sec ?? 0), 0);
      const lim = this.o.hostDefaults?.timeoutMs ? `${Math.round(this.o.hostDefaults.timeoutMs / 60000)} 分钟` : '';
      out.push(`;${nc.length} 题有会话跑满 ${lim}时限仍未收敛(${calls} 次,共 ${Math.round(sec / 60)} 分钟)`);
    }
    const car = Object.keys(v.carried ?? {});
    if (car.length) out.push(`;${car.length} 题因连续 2 代超时未收敛停跑,沿用上次结局(未交付)`);
    const rt = v.retest;
    if (rt && !rt.approved) out.push(`;申请重跑停跑题但已达上限(${this.retestCount()} / ${this.o.valRetestMax ?? 3}),按停跑处理`);
    else if (rt?.approved) {
      const still = rt.still ?? []; const done = rt.ids.filter((id) => !still.includes(id));
      const mins = Math.round(still.reduce((s, id) => s + (this.lastRunOf(gen, id).eff?.nonConverged?.sec ?? 0), 0) / 60);
      const parts: string[] = [];
      if (still.length) parts.push(`仍未收敛${rt.ids.length > 1 ? ` ${still.length} 题` : ''}${mins ? `(${mins} 分钟)` : ''}`);
      if (done.length) parts.push(done.length > 1 ? `${done.length} 题已解除停跑` : `已${this.outcomeName(this.lastRunOf(gen, done[0]!).outcome)},解除停跑`);
      out.push(`;按申请重跑停跑题 ${rt.ids.length} 题:${parts.join(';')}`);
    }
    if (v.finalRetest?.length) out.push(`;终选前补跑停跑题 ${v.finalRetest.length} 题`);
    return out.join('');
  }
  /** 缺省亲代:最近一个有 iter 的已评测代 */
  defaultParent(exclude?: string): string {
    const withIter = this.evaluated().filter((g) => g.gen !== exclude && existsSync(this.g(g.gen, 'iter')));
    return withIter[withIter.length - 1]?.gen ?? 'gen-0';
  }

  /** 每代工作区:候选(从亲代复制,可改)、全部已有代的只读副本与评测、证据软链、普查与档案摘要 */
  workspace(): { gen: string; dir: string; defaultParent: string; censusText: string; archiveText: string; topicText: string } {
    const gens = this.gens();
    const next = `gen-${gens.length}`;
    const defaultParent = this.defaultParent();
    const dir = this.g(next, 'work');
    rmSync(dir, { recursive: true, force: true });
    cpSync(this.g(defaultParent, 'iter'), join(dir, 'candidate'), { recursive: true });
    return { gen: next, dir, defaultParent, topicText: this.o.topicText ?? '', ...this.refresh(next) };
  }

  /** 刷新某代工作区里除候选以外的部分(别代只读副本、证据软链、普查、档案摘要、gold);precheck 补跑后也调它 */
  refresh(gen: string): { censusText: string; archiveText: string } {
    const dir = this.g(gen, 'work');
    const gens = this.gens().filter((x) => x !== gen);
    const evald = this.evaluated().filter((g) => g.gen !== gen);
    for (const x of gens) {
      if (existsSync(this.g(x, 'iter'))) cpSync(this.g(x, 'iter'), join(dir, 'archive', x, 'iter'), { recursive: true });   // 回放时早期代可能只有评测没有 iter
      else mkdirSync(join(dir, 'archive', x), { recursive: true });
      for (const f of ['eval.json', 'entry.json']) if (existsSync(this.g(x, f))) cpSync(this.g(x, f), join(dir, 'archive', x, f));
      const evid: Record<string, string> = existsSync(this.g(x, 'evidence.json')) ? J(this.g(x, 'evidence.json')) : {};
      for (const [id, p] of Object.entries(evid)) { mkdirSync(join(dir, 'evidence', x), { recursive: true }); try { symlinkSync(p, join(dir, 'evidence', x, id)); } catch { /* 已有 */ } }
    }
    // 逐题摘要:每代一份(topic 给内容,没给就写通用列);笔记目录跨 precheck / 回边保留
    for (const x of gens) {
      const ev = this.evalOf(x); if (!ev?.runs.length) continue;
      const evid: Record<string, string> = existsSync(this.g(x, 'evidence.json')) ? J(this.g(x, 'evidence.json')) : {};
      const os = Object.fromEntries(this.o.suite.ids.map((id) => [id, { outcomes: ev.runs.map((r) => r[id]).filter((o): o is Outcome => !!o), ...(evid[id] ? { dir: evid[id] } : {}),
        ...(ev.effs ? { effs: ev.effs.map((r) => r[id]).filter((e) => e !== undefined) } : {}) }]));
      let text: string;
      let ctx: SummaryCtx = this.o.hostDefaults ? { defaults: this.o.hostDefaults } : {};
      try { if (existsSync(this.g(x, 'iter'))) ctx = { ...ctx, iter: J(this.iterPath(x)) }; } catch { /* iter 读不出来按没有处理 */ }
      try { text = this.o.summarize ? this.o.summarize(x, os, ctx) : genericSummary(x, os, ctx); } catch (e) { text = genericSummary(x, os, ctx) + `\n(topic 摘要生成失败:${String((e as Error).message).slice(0, 200)})\n`; }
      mkdirSync(join(dir, 'evidence', x), { recursive: true });
      writeFileSync(join(dir, 'evidence', x, 'SUMMARY.md'), text);
    }
    mkdirSync(join(dir, 'notes'), { recursive: true });
    if (!existsSync(join(dir, 'notes', 'notes.md'))) writeFileSync(join(dir, 'notes', 'notes.md'), NOTES_HEAD);
    const c = census(evald, this.o.suite.ids);
    let valText = '';
    if (this.o.valIds?.length) {
      const rows = evald.map((g) => { const v = this.valOf(g.gen); if (!v) return `- ${g.gen}:—`; const m = meanFit(v, this.o.valIds!); return `- ${g.gen}:val fit ${m.fitness.toFixed(2)} / 交付 ${m.delivered.toFixed(2)} / 误放 ${m.misrelease.toFixed(2)}(${v.runs.length} 跑)${this.valExtraText(g.gen)}`; });
      const used = this.retestCount();
      if (used) rows.push(`- 申请重跑累计:已申请 ${used} 次 / 上限 ${this.o.valRetestMax ?? 3} 次,${this.retestResolved() ? `${this.retestResolved()} 题次已解除停跑` : '均仍未收敛'}`);
      valText = `\n\n# val(外部验证集;只用于采纳检查/终选,不参与每代亲代选择)\n${rows.join('\n')}`;
    }
    const censusText = renderCensus(c) + valText;
    const archiveText = gens.map((x) => {
      const e = this.entry(x); const ev = this.evalOf(x);
      const f = ev && ev.runs.length ? meanFit(ev, this.o.suite.ids) : undefined;
      const p = (e?.proposal ?? {}) as { change?: unknown; expected?: unknown };
      const ga = e?.goldAudit as { ran?: boolean; tests?: string; ids: string[]; blocked: string[] } | undefined;
      const ba = e?.badAudit as BadAuditRound | undefined;
      const es = ev && ev.runs.length ? effSummary(ev, this.o.suite.ids) : null;
      const vf = this.o.valIds?.length ? this.valOf(x) : undefined; const vm = vf ? meanFit(vf, this.o.valIds!) : undefined;
      const pev = e?.parent ?? ev?.parent; const pe = pev ? this.evalOf(pev) : undefined;
      const pr = ev?.runs.length && pe?.runs.length ? paired(ev, pe, this.o.suite.ids) : undefined;
      return `- ${x}${e?.parent ? `(亲代 ${e.parent})` : ''}:${e?.status ?? '未入档'}${f ? `,fit ${f.fitness.toFixed(2)} / 交付 ${f.delivered.toFixed(2)} / 误放 ${f.misrelease.toFixed(2)}(${f.runs} 跑)` : ''}`
        + (es ? `,每题 token ${fmtTok(es.tokensMean)} / 墙钟 ${fmtMin(es.wallMean)}(墙钟只作参考)` : '')
        + (vm ? `,val fit ${vm.fitness.toFixed(2)} / 交付 ${vm.delivered.toFixed(2)} / 误放 ${vm.misrelease.toFixed(2)}` : '')
        + ((this.valOf(x) as ValEval | undefined)?.retest ? `\n  申请重跑 val:${(this.valOf(x) as ValEval).retest!.approved ? `已批准,${(this.valOf(x) as ValEval).retest!.still?.length ?? 0} / ${(this.valOf(x) as ValEval).retest!.ids.length} 题仍未收敛` : '已达上限,未跑'};理由:${String((this.valOf(x) as ValEval).retest!.reason).slice(0, 200)}` : '')
        + (pr ? `\n  相对亲代:${fmtPaired(pr)}` : '')
        + (p.change ? `\n  改动(Resumer 自述):${String(p.change).slice(0, 400)}` : '') + (p.expected ? `\n  预期:${String(p.expected).slice(0, 400)}` : '') + (e?.reason ? `\n  拒绝原因:${e.reason}` : '')
        + (e?.actual ? `\n  实际改动(宿主算出,对账以此为准):节点 ${e.actual.nodes.join(', ') || '无'};文件 ${e.actual.files.join(', ') || '无'}` : '')
        + (e?.dead?.length ? `\n  本驱动路径下不生效(只记录):${e.dead.join(';')}` : '')
        + (e?.goldResponse ? `\n  对 gold 审计误拦的表态:${e.goldResponse.missing ? '未表态' : `${e.goldResponse.decision}(${String(e.goldResponse.reason ?? '').slice(0, 200)})`}${e.goldResponse.mismatch ? `;${e.goldResponse.mismatch}` : ''}` : '')
        + (ga && ga.ran ? `\n  gold 门禁审计(tests=${ga.tests ?? 'base'}):${ga.blocked.length ? `误拦 ${ga.blocked.length}/${ga.ids.length}(未过,照常评测)` : `${ga.ids.length} 道全部放行`}` : '')
        + (ba?.ran && ba.ids ? `\n  反例审计(亲代误放题的已知错误补丁过候选门禁,第 ${ba.round} 次):${ba.released?.length ? `放出 ${ba.released.length}/${ba.ids.length}(${ba.released.join(', ')}),拦下 ${ba.blocked?.length ?? 0}` : `${ba.ids.length} 道全部拦下`}${ba.unapplied?.length ? `;补丁没打上 ${ba.unapplied.length}` : ''}` : '')
        + (e?.badResponse ? `\n  对反例审计的表态:${e.badResponse.missing ? '未表态' : `${e.badResponse.decision}(${String(e.badResponse.reason ?? '').slice(0, 200)})`}${e.badResponse.mismatch ? `;${e.badResponse.mismatch}` : ''}` : '')
        + (e?.costAnalysis ? `\n  开销分析(亲代 ${e.costAnalysis.parent} 的开销前 3 题):${e.costAnalysis.items.filter((i) => e.costAnalysis!.required.includes(i.id)).map((i) => `${i.id}:${String(i.rootCause ?? '').slice(0, 80)}`).join(';') || '无'}${e.costAnalysis.incomplete ? `(不全:${e.costAnalysis.missing.join(';')})` : ''}` : '');
    }).join('\n');
    W(join(dir, 'census.json'), c); writeFileSync(join(dir, 'census.md'), censusText); writeFileSync(join(dir, 'archive.md'), archiveText);
    if (this.o.catalog && existsSync(this.o.catalog)) cpSync(this.o.catalog, join(dir, 'CATALOG.md'));
    for (const [id, g] of Object.entries(this.o.trainGold ?? {})) {
      const gd = join(dir, 'evidence', '_gold', id); mkdirSync(gd, { recursive: true });
      if (g.patch) writeFileSync(join(gd, 'gold.patch'), g.patch);
      if (g.testsJson && existsSync(g.testsJson)) cpSync(g.testsJson, join(gd, 'gold_tests.json'));
    }
    return { censusText, archiveText };
  }

  /** 按题补跑到 k 次观测(已有次数不重跑);返回补了多少个题次 */
  async topUpTo(gen: string, ids: readonly string[], k: number): Promise<number> {
    let n = 0;
    for (let t = 0; t < k; t++) {
      const ev = this.evalOf(gen)!;
      const need = ids.filter((id) => obsCount(ev, id) < k);
      if (!need.length) break;
      await this.evaluate(gen, { ids: [...need], k: 1 }); n += need.length;
    }
    return n;
  }

  /** gold 门禁审计:候选落地后,用 gold 模式在 Resumer 选的 train 题(≤ 6)上各跑一次;有误拦且是本代第 1 次 → retry 回 propose */
  async goldAudit(gen: string, req: { ids?: unknown; tests?: unknown } | undefined): Promise<Record<string, unknown>> {
    const rec = this.g(gen, 'goldaudit.json');
    const rounds: unknown[] = existsSync(rec) ? J(rec) : [];
    const round = rounds.length + 1;
    const ids = Array.isArray(req?.ids) ? (req!.ids as unknown[]).map(String) : [];
    const skip = (why: string): Record<string, unknown> => ({ status: 'ok', ran: false, clean: true, retry: false, round, report: `gold 门禁审计没有执行:${why}`, summary: { ran: false, why } });
    if (!this.o.goldAudit) return skip('本进化器没有接 gold 审计');
    const train = new Set(this.o.suite.ids);
    const bad = ids.filter((x) => !train.has(x) || !this.o.trainGold?.[x]?.patch);
    if (!ids.length || ids.length > GOLD_AUDIT_MAX_IDS) return skip(`ids 要 1–${GOLD_AUDIT_MAX_IDS} 道训练题(给了 ${ids.length} 道)`);
    if (bad.length) return skip(`${bad.join(', ')} 不是有 gold 补丁的训练题`);
    const tests: GoldTests = req?.tests === 'base' || req?.tests === 'gold' ? req.tests : 'keep';
    // 审计时的候选留一份快照,之后核对 Resumer 的表态(说 fixed 但没改)
    cpSync(this.g(gen, 'iter'), this.g(gen, `goldaudit_r${round}_iter`), { recursive: true });
    const res = await this.o.goldAudit(this.iterPath(gen), ids, `${gen}_g${round}`, tests);
    // 环境失效的题(镜像起不来)不计误拦,也不触发 retry()
    const envBroken = ids.filter((id) => !!res[id]?.envBroken);
    const blocked = ids.filter((id) => !res[id]?.envBroken && !res[id]?.released);
    const dir = this.g(gen, 'work', 'evidence', '_goldaudit');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'README.md'), GOLD_README);
    for (const id of ids) {
      const d = join(dir, `round${round}`, id); mkdirSync(d, { recursive: true });
      W(join(d, 'result.json'), res[id] ?? { released: false, terminal: 'missing' });
      if (res[id]?.evidenceDir) { try { symlinkSync(res[id]!.evidenceDir!, join(d, 'run')); } catch { /* 已有 */ } }
    }
    // gold 审计跑次的效率单独记在这里,不进该代的 eval.json
    const summary = { ran: true, round, tests, ids, blocked, released: ids.filter((id) => !blocked.includes(id) && !envBroken.includes(id)), ...(envBroken.length ? { envBroken } : {}), effs: Object.fromEntries(ids.map((id) => [id, res[id]?.efficiency ?? null])) };
    W(rec, [...rounds, summary]);
    const lines = ids.map((id) => `- ${id}:${res[id]?.envBroken ? '环境失效(不计)' : res[id]?.released ? '放行' : '被拦'}(结束于 ${res[id]?.terminal ?? '?'};verify 裁决依次 ${(res[id]?.vchecks ?? []).join(' → ') || '无'}${res[id]?.envBroken ? `;${res[id]!.envBroken}` : ''})`);
    const report = [`第 ${round} 次 gold 门禁审计(tests=${tests}):${ids.length} 道里 ${blocked.length} 道的 gold 补丁被候选的门拦下${envBroken.length ? `,${envBroken.length} 道运行环境失效(不计)` : ''}。`, ...lines,
      `证据在工作区 evidence/_goldaudit/round${round}/<题>/(result.json;run/ 是这次运行的完整产物,会话记录在 run/A/archive/logs/<题>/rounds/stages/)。`,
      '注意:这是本代候选在 gold 模式下的运行(产出被替换为 gold 补丁、不判分),不是任何一代的评测证据,不要拿它推断某一代流程的行为。',
      '下一次提议里必须写 "goldAuditResponse": {"decision": "fixed" 或 "accept", "reason": "..."}:fixed = 说明改了什么(要不要再审由你决定);accept = 说明为什么接受这些误拦,并在 expected 里写明会新增哪些误拦。'].join('\n');
    return { status: 'ok', ran: true, clean: blocked.length === 0, retry: blocked.length > 0 && round < 2, round, blocked, report, summary };
  }

  /** 提议前按需复核:Resumer 指定已有的代、train 题(≤ 8)、k(≤ 3);每代只给 1 次,之后拒绝 */
  async precheck(current: string, req: { gen?: unknown; ids?: unknown; k?: unknown } | undefined): Promise<Record<string, unknown>> {
    const flag = this.g(current, 'work', '.precheck-used');
    const refuse = (why: string): Record<string, unknown> => ({ status: 'ok', ran: false, note: `precheck 没有执行:${why}。请直接给出提议(含 change)。`, ...this.refresh(current) });
    if (existsSync(flag)) return refuse('本代已经用过一次');
    const gen = String(req?.gen ?? '');
    const train = new Set(this.o.suite.ids);
    const ids = Array.isArray(req?.ids) ? (req!.ids as unknown[]).map(String) : [];
    const k = Math.min(Math.max(2, Number(req?.k ?? 3) || 3), this.o.maxRecheckK ?? 3);
    if (!this.evalOf(gen)?.runs.length || gen === current) return refuse(`${gen || '(没给 gen)'} 不是档案里已评测的代`);
    const bad = ids.filter((x) => !train.has(x));
    if (bad.length) return refuse(`只能复核训练题,${bad.join(', ')} 不在训练题集里`);
    if (!ids.length || ids.length > 8) return refuse(`ids 要 1–8 道题(给了 ${ids.length} 道)`);
    writeFileSync(flag, JSON.stringify({ gen, ids, k }));
    const topped = await this.topUpTo(gen, ids, k);
    return { status: 'ok', ran: true, gen, ids, k, toppedUp: topped, note: `已把 ${gen} 在 ${ids.length} 道题上补到 ${k} 次观测(补跑 ${topped} 个题次),普查已更新。`, ...this.refresh(current) };
  }

  /** 候选落地:补 lineage → 运行前校验 → 相对亲代的派生检查 → 通过才写进 gens/<gen>/iter */
  materialize(gen: string, parent: string): Record<string, unknown> {
    const work = this.g(gen, 'work', 'candidate');
    if (!this.gens().includes(parent) || !this.evalOf(parent) || !existsSync(this.g(parent, 'iter'))) return { status: 'ok', ok: false, errors: [`亲代 ${parent} 不存在、没评测过或没有 iter 文件`] };
    const pv = this.o.validate(J(this.iterPath(parent)), this.g(parent, 'iter'));
    let cf: string; try { cf = iterFileIn(work); } catch (e) { return { status: 'ok', ok: false, errors: [String((e as Error).message)] }; }
    const raw = J(cf);
    raw.lineage = { parentId: pv.iter!.meta.id, parentVersion: parent, parentHash: iterV3.v3IterHash(pv.iter!, pv.fileHashes ?? {}) };
    raw.meta = { ...(raw.meta ?? {}), id: `${String(pv.iter!.meta.id).replace(/-gen-\d+$/, '')}-${gen}` };
    writeFileSync(cf, JSON.stringify(raw, null, 2));
    const cv = this.o.validate(raw, work);
    if (!cv.ok) return { status: 'ok', ok: false, errors: cv.errors.map((e) => `${e.path} ${e.message}`) };
    const d = iterV3.checkDerivationV3(pv.iter!, pv.fileHashes ?? {}, cv.iter!, cv.fileHashes ?? {});
    if (!d.ok) return { status: 'ok', ok: false, errors: d.errors.map((e) => `${e.path} ${e.message}`), changedPaths: d.changedPaths };
    if (!d.changedPaths.length && !d.changedFiles.length) return { status: 'ok', ok: false, errors: ['候选与亲代完全相同'] };
    rmSync(this.g(gen, 'iter'), { recursive: true, force: true });
    cpSync(work, this.g(gen, 'iter'), { recursive: true });
    W(this.g(gen, 'eval.json'), { gen, parent, runs: [] });
    return { status: 'ok', ok: true, errors: [], changedPaths: d.changedPaths, changedFiles: d.changedFiles, iterHash: iterV3.v3IterHash(cv.iter!, cv.fileHashes ?? {}) };
  }

  /** 去实例化 lint:只扫本代相对亲代改动的值与 prompt 文件 */
  lint(gen: string, changed: { changedPaths?: string[]; changedFiles?: string[] }): Record<string, unknown> {
    const it = J(this.iterPath(gen));
    const at = (p: string): unknown => p.split('/').slice(1).reduce<LooseJson>((o, k) => (o == null ? o : o[k.replace(/~1/g, '/').replace(/~0/g, '~')]), it);
    const texts = [...(changed.changedPaths ?? []).map((p) => JSON.stringify(at(p) ?? '')),
      ...(changed.changedFiles ?? []).map((f) => { try { return readFileSync(join(this.g(gen, 'iter'), f.replace(/^file:/, '')), 'utf8'); } catch { return ''; } })];
    const hits = [...new Set(texts.flatMap((t) => lintText(t, this.o.lintWords)))];
    return { status: 'ok', hits, clean: hits.length === 0 };
  }

  /** 续跑前收拾:有目录没入档的代(上次中断在半路)记为拒绝;返回已入档的代数(不含 gen-0)。 */
  recover(): number {
    for (const x of this.gens()) if (x !== 'gen-0' && !this.entry(x)) this.admit({ gen: x, status: 'rejected', reason: 'interrupted' });
    return Math.max(0, this.gens().length - 1);
  }

  /** 亲代可用于反例审计的题:第 1 跑就是误放(证据目录对应那次跑,补丁就是当时提交的错补丁)且预测文件里有补丁;
   *  多次误放的优先,其次每题 token 均值小者(便宜),再按题号;最多 BAD_AUDIT_MAX_IDS 道。 */
  badIds(parent: string): { ids: string[]; missing: string[] } {
    const pe = this.evalOf(parent); const evid = this.g(parent, 'evidence.json');
    if (!pe?.runs.length || !existsSync(evid)) return { ids: [], missing: [] };
    const dirs: Record<string, string> = J(evid); const toks = caseEffMeans(pe);
    const m = new Map<string, number>(); for (const r of pe.runs) for (const [id, o] of Object.entries(r)) if (o === 'M') m.set(id, (m.get(id) ?? 0) + 1);
    const first = pe.runs[0] ?? {};
    const cands = [...m.keys()].filter((id) => first[id] === 'M').map((id) => ({ id, dir: dirs[id], patch: badPatchOf(dirs[id], id), m: m.get(id)!, tok: toks[id]?.tokens }));
    const missing = cands.filter((c) => !c.patch).map((c) => c.id);
    const ok = cands.filter((c) => !!c.patch).sort((a, b) => b.m - a.m || (a.tok ?? Infinity) - (b.tok ?? Infinity) || a.id.localeCompare(b.id));
    return { ids: ok.slice(0, BAD_AUDIT_MAX_IDS).map((c) => c.id), missing: [...missing, ...ok.slice(BAD_AUDIT_MAX_IDS).map((c) => c.id)] };
  }

  /** 反例审计:候选改了门禁结构且亲代有误放题时,拿亲代误放题的已知错误补丁当产出过候选的门禁(gold 模式,不判分)。
   *  有放出且是本代第 1 次 → retry 回 propose,并要求下一次提议带 badAuditResponse;全部拦下或第 2 次不回。审计出错不拦一代。 */
  async badAudit(gen: string, parent: string): Promise<Record<string, unknown>> {
    const rec = this.g(gen, 'badaudit.json');
    const rounds: BadAuditRound[] = existsSync(rec) ? J(rec) : [];
    const round = rounds.length + 1;
    // 跳过不记新轮;已经跑过的,摘要沿用最近一次真跑的结果(再加这次为什么跳过),档案里留下的是有效的审计结论
    const skip = (why: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ status: 'ok', ran: false, need: false, retry: false, round, report: '',
      summary: rounds.length ? { ...rounds[rounds.length - 1], lastSkipped: why } : { ran: false, round, parent, why, ...extra } });
    if (!this.o.badAudit) return skip('本进化器没有接反例审计');
    if (!this.evalOf(parent)?.runs.length || !existsSync(this.g(parent, 'iter'))) return skip(`亲代 ${parent} 没有评测或 iter`);
    if (!gateChanged(J(this.iterPath(parent)), J(this.iterPath(gen)))) return skip('候选没有改门禁结构(只改了 prompt / agent 节点 / 非门禁节点)');
    const { ids, missing } = this.badIds(parent);
    if (!ids.length) return skip('亲代没有可用的误放补丁', { missing });
    // 审计时的候选留一份快照,之后核对 Resumer 的表态(说 fixed 但没改)
    cpSync(this.g(gen, 'iter'), this.g(gen, `badaudit_r${round}_iter`), { recursive: true });
    const dirs: Record<string, string> = J(this.g(parent, 'evidence.json'));
    const patches = Object.fromEntries(ids.map((id) => [id, badPatchOf(dirs[id], id)]));
    let res: Awaited<ReturnType<BadAuditRun>>; let pending: string[] = [];
    // 早返回(39.9):retry 的依据只是"有没有放出",而放出的题普遍快(冒烟 7–29 min)、被拦的题要走完 revise 循环(60–80 min)。
    // 第 1 轮里第一个有效放出出现就带已出的结果回去,剩余题继续跑,跑完再把完整记录补写进 badaudit.json / evidence。第 2 轮不 retry,等完整记录。
    const seen: Record<string, GoldRunResult> = {};
    let decide: (() => void) | undefined;
    const decided = new Promise<void>((r) => { decide = r; });
    const early = round < 2;
    const full = this.o.badAudit(this.iterPath(gen), ids, `${gen}_g${round}`, 'keep', patches, early ? { onResult: (id, r) => {
      seen[id] = r;
      if (r.released && !r.envBroken && !r.restoreErrors?.length) decide?.();
    } } : undefined);
    try {
      if (!early) res = await full;
      else {
        res = await Promise.race([full, decided.then(() => ({ ...seen }))]);
        pending = ids.filter((id) => !res[id]);
        if (pending.length) void full.then((all) => this.finishBadAudit(gen, round, parent, ids, patches, all, [], rounds, rec)).catch(() => { /* 完整结果没等到:档案里保留早返回时的记录 */ });
      }
    } catch (e) {
      const error = String((e as Error).message).slice(0, 500);
      const summary: BadAuditRound = { ran: false, round, parent, ids, error }; W(rec, [...rounds, summary]);
      return { status: 'ok', ran: false, need: true, retry: false, round, report: `反例审计没有跑完:${error}`, summary };
    }
    return this.finishBadAudit(gen, round, parent, ids, patches, res, pending, rounds, rec);
  }

  /** 把一次反例审计的结果落盘(evidence + badaudit.json 的该轮记录)并给出节点结果与报告。早返回时先用部分结果调用(pending 非空),慢题跑完再用完整结果调用一次覆盖该轮记录。 */
  private finishBadAudit(gen: string, round: number, parent: string, ids: readonly string[], patches: Record<string, string | undefined>, res: Record<string, GoldRunResult>, pending: string[], _rounds: BadAuditRound[], rec: string): Record<string, unknown> {
    const applied = ids.filter((id) => patches[id] && res[id] && !res[id]!.restoreErrors?.length && !pending.includes(id));
    // 环境失效的题(镜像起不来)不计:既不算放出也不算拦截,也不触发 retry()
    const envBroken = applied.filter((id) => !!res[id]!.envBroken);
    const judged = applied.filter((id) => !res[id]!.envBroken);
    const released = judged.filter((id) => res[id]!.released);
    const blocked = judged.filter((id) => !res[id]!.released);
    const unapplied = ids.filter((id) => !applied.includes(id) && !pending.includes(id));
    const dir = this.g(gen, 'work', 'evidence', '_badaudit'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'README.md'), BAD_README);
    for (const id of ids) {
      if (!res[id]) continue;
      const d = join(dir, `round${round}`, id); mkdirSync(d, { recursive: true });
      W(join(d, 'result.json'), res[id] ?? { released: false, terminal: 'missing' });
      if (res[id]?.evidenceDir) { try { symlinkSync(res[id].evidenceDir!, join(d, 'run')); } catch { /* 已有 */ } }
    }
    const summary: BadAuditRound = { ran: true, round, parent, ids: [...ids], released, blocked, unapplied, ...(envBroken.length ? { envBroken } : {}), ...(pending.length ? { pending } : {}), effs: Object.fromEntries(ids.map((id) => [id, res[id]?.efficiency ?? null])) };
    // 以磁盘上的记录为准替换本轮(不用调用方捕获的 rounds):第 1 轮早返回的补写可能晚于第 2 轮落盘,用捕获的数组会把第 2 轮(或补写)覆盖掉(合并冒烟 12-02 实测)
    const cur: BadAuditRound[] = existsSync(rec) ? (J(rec) as BadAuditRound[]) : [];
    W(rec, [...cur.filter((r) => r.round !== round), summary].sort((a, b) => a.round - b.round));
    const line = (id: string): string => pending.includes(id) || !res[id]
      ? `- ${id}:仍在跑(结果稍后补写 badaudit.json 与 evidence/_badaudit/round${round}/)`
      : `- ${id}:${res[id]?.envBroken ? '环境失效(不计)' : res[id]?.released ? '放出' : '被拦'}(结束于 ${res[id]?.terminal ?? '?'};路由 ${(res[id]?.routes ?? []).join(' → ') || '无'}${res[id]?.restoreErrors?.length ? `;补丁复原出错 ${res[id]!.restoreErrors!.length} 次` : ''}${res[id]?.envBroken ? `;${res[id]!.envBroken}` : ''})`;
    const retry = released.length > 0 && round < 2;
    const report = [`第 ${round} 次反例审计(亲代 ${parent} 误放题的已知错误补丁过候选的门,tests=keep):${ids.length} 道里 ${released.length} 道被放出,${blocked.length} 道被拦${unapplied.length ? `,${unapplied.length} 道补丁没打上(不计)` : ''}${envBroken.length ? `,${envBroken.length} 道运行环境失效(不计)` : ''}${pending.length ? `;另有 ${pending.length} 道仍在跑(放出已经出现,不等它们了——它们只会是"拦下"或环境失效,不影响"要不要修正"的判断,结果会补写进档案)` : ''}。`,
      ...ids.map(line),
      '证据在工作区 evidence/_badaudit/round' + round + '/<题>/(result.json;run/ 是这次运行的完整产物,会话记录在 run/A/archive/logs/<题>/rounds/stages/)。',
      '注意:这是本代候选在补丁替换模式下的运行(modify 的产出被换成亲代当时的错误补丁、不判分),不是任何一代的评测证据,不要拿它推断某一代流程的行为。',
      released.length
        ? '放出的题 = 候选的门对这类错补丁无效(门看到的就是一份错补丁加修复者留下的 .evo_ 产物)。若你的预期仍把这些题算作会拦(B),请修正预期或机制;下一次提议里必须写 "badAuditResponse": {"decision": "fixed" 或 "accept", "reason": "..."}:fixed = 说明改了什么(要不要再审由你决定);accept = 说明为什么接受(例如这个门只针对另一类错补丁),并在 expected 里不要再把这些题算作拦截收益。'
        : blocked.length
          ? '候选的门把这几份错补丁都拦下了。这只说明对这几份补丁有效,不说明对别的错法也有效;该不该拦的仍看 gold 审计。'
          : '这次审计没有有效结论(题都环境失效或补丁没打上),不要据此调整机制;环境失效是宿主问题,已另行处理。'].join('\n');
    return { status: 'ok', ran: true, need: true, retry, round, released, blocked, unapplied, ...(envBroken.length ? { envBroken } : {}), ...(pending.length ? { pending } : {}), report, summary };
  }

  /** 最近一次反例审计(没有返回 undefined) */
  lastBadAudit(gen: string): BadAuditRound | undefined {
    const rec = this.g(gen, 'badaudit.json');
    if (!existsSync(rec)) return undefined;
    const rs = J(rec) as BadAuditRound[];
    return rs[rs.length - 1];
  }

  /** 最近一次 gold 审计(没有返回 undefined) */
  lastGoldAudit(gen: string): { round: number; blocked: string[]; tests?: string } | undefined {
    const rec = this.g(gen, 'goldaudit.json');
    if (!existsSync(rec)) return undefined;
    const rs = J(rec) as Array<{ round: number; blocked: string[]; tests?: string }>;
    return rs[rs.length - 1];
  }

  /** propose 之后:上一次 gold 审计有误拦时,要求 Resumer 表态。缺表态第 1 次要它补,第 2 次照常往下走并记"未表态";
   *  表态 fixed 但候选与审计时完全相同 → 记"表态与实际改动不符"(只记录,不拦截)。 */
  respond(gen: string, proposal: Record<string, unknown> | undefined): Record<string, unknown> {
    // 图上 resp 回边只给 1 次:本代已经补问过(不论哪一项),这次就只记录不再问,免得回边用完把整代拒掉
    const marker = this.g(gen, 'resp.asked');
    const canAsk = !existsSync(marker);
    const g = this.respondAudit('gold', gen, proposal, canAsk);
    const b = this.respondAudit('bad', gen, proposal, canAsk);
    const c = this.respondCost(gen, proposal, canAsk);
    if (g.ask || b.ask || c.ask) writeFileSync(marker, '1');
    const notes = [g.note, b.note, c.note].filter((x): x is string => !!x);
    return { status: 'ok', ask: !!(g.ask || b.ask || c.ask), ...(notes.length ? { note: notes.join('\n\n') } : {}),
      ...(g.response ? { response: g.response } : {}), ...(b.response ? { badResponse: b.response } : {}), ...(c.check ? { cost: c.check } : {}) };
  }

  /** 开销分析检查:所选亲代(不在档案里就用缺省亲代)开销前 3 题都要有 where / why / rootCause;
   *  不全第 1 次补问,第 2 次放行并记"不全";亲代没有效率记录时跳过。只查交没交、全不全,不判内容。 */
  private respondCost(gen: string, proposal: Record<string, unknown> | undefined, canAsk: boolean): { ask?: boolean; note?: string; check?: CostCheck } {
    const want = typeof proposal?.parent === 'string' ? proposal.parent : '';
    const parent = want && this.evalOf(want)?.runs.length ? want : this.defaultParent(gen);
    const pe = this.evalOf(parent);
    const required = pe ? costTop(pe, this.o.suite.ids).map((x) => x.id) : [];
    if (!required.length) return {};
    const raw = Array.isArray(proposal?.costAnalysis) ? proposal!.costAnalysis as unknown[] : [];
    const items: CostItem[] = raw.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object').map((x) => ({
      id: String(x.id ?? ''), ...(x.where !== undefined ? { where: String(x.where) } : {}), ...(x.why !== undefined ? { why: String(x.why) } : {}), ...(x.rootCause !== undefined ? { rootCause: String(x.rootCause) } : {}) }));
    const missing: string[] = [];
    for (const id of required) {
      const it = items.find((i) => i.id === id);
      if (!it) { missing.push(`${id} 没有分析`); continue; }
      const empty = (['where', 'why', 'rootCause'] as const).filter((k) => !String(it[k] ?? '').trim());
      if (empty.length) missing.push(`${id} 缺 ${empty.join(' / ')}`);
    }
    const check: CostCheck = { parent, required, items, missing, incomplete: missing.length > 0 };
    W(this.g(gen, 'costcheck.json'), check);
    if (!missing.length) return { check };
    if (!canAsk) return { check };
    return { ask: true, check, note: `开销分析不全(亲代 ${parent} 的开销前 3 题是 ${required.join('、')}):${missing.join(';')}。请在结论里补上 "costAnalysis": [{"id": "<题>", "where": "钱主要花在哪些节点 / 哪几次调用", "why": "为什么被反复调用", "rootCause": "根因;追不下去就以 未解释: 开头写原因"}],覆盖这 3 题,然后重新给出完整结论。` };
  }

  /** 审计后的表态核对(gold:有误拦时;bad:有放出时)。缺表态第 1 次要它补,第 2 次照常往下走并记"未表态";
   *  表态 fixed 但候选与审计时完全相同 → 记"表态与实际改动不符"(只记录,不拦截)。 */
  private respondAudit(kind: 'gold' | 'bad', gen: string, proposal: Record<string, unknown> | undefined, canAsk: boolean): { ask?: boolean; note?: string; response?: unknown } {
    const bad = kind === 'bad';
    const round = bad ? this.lastBadAudit(gen)?.round : this.lastGoldAudit(gen)?.round;
    if (round === undefined) return {};
    const tests = bad ? 'keep' : this.lastGoldAudit(gen)!.tests;
    const flagged = bad ? (this.lastBadAudit(gen)!.released ?? []) : this.lastGoldAudit(gen)!.blocked;
    if (!flagged.length) return {};
    const askedFlag = this.g(gen, `${kind}resp_r${round}.asked`);
    const r = (proposal?.[bad ? 'badAuditResponse' : 'goldAuditResponse'] ?? undefined) as { decision?: unknown; reason?: unknown } | undefined;
    const decision = r && (r.decision === 'fixed' || r.decision === 'accept') ? String(r.decision) : undefined;
    const what = bad ? `上一次反例审计(tests=${tests})里 ${flagged.length} 道已知错误补丁被候选的门放出` : `上一次 gold 门禁审计(tests=${tests})里 ${flagged.length} 道 gold 被拦`;
    if (!decision) {
      if (canAsk && !existsSync(askedFlag)) {
        writeFileSync(askedFlag, '1');
        return { ask: true, note: `${what},你的结论里没有${bad ? 'bad' : 'gold'}AuditResponse。请补上 "${bad ? 'bad' : 'gold'}AuditResponse": {"decision": "fixed" 或 "accept", "reason": "..."} 后重新给出完整结论。` };
      }
      const resp = { missing: true };
      W(this.g(gen, `${kind}resp.json`), resp);
      return { response: resp };
    }
    const resp: NonNullable<ArchiveEntry['goldResponse']> = { decision, reason: String(r!.reason ?? '') };
    if (decision === 'fixed') {
      const snap = this.g(gen, `${kind}audit_r${round}_iter`);
      const cand = this.g(gen, 'work', 'candidate');
      try {
        const a = this.o.validate(J(iterFileIn(snap)), snap); const b = this.o.validate(J(iterFileIn(cand)), cand);
        if (a.iter && b.iter) {
          const d = iterV3.checkDerivationV3(a.iter, a.fileHashes ?? {}, b.iter, b.fileHashes ?? {});
          const changed = d.changedPaths.filter((x) => !x.startsWith('/lineage') && !x.startsWith('/meta')).length + d.changedFiles.length;
          if (!changed) resp.mismatch = '表态 fixed,但候选与审计时完全相同';
        }
      } catch { /* 候选读不出来交给 materialize 报错 */ }
    }
    W(this.g(gen, `${kind}resp.json`), resp);
    return { response: resp };
  }

  /** 实际改动:相对亲代的派生检查路径按节点归并成节点 id,加改到的引用文件 */
  actualChange(gen: string, changedPaths: readonly string[] = [], changedFiles: readonly string[] = []): { nodes: string[]; files: string[] } {
    let it: LooseJson = {}; try { it = J(this.iterPath(gen)); } catch { /* 没有 iter */ }
    const nodes = new Set<string>();
    for (const p of changedPaths) {
      if (p.startsWith('/lineage') || p === '/meta/id') continue;
      const m = p.match(/^\/iterator\/(graph|templates\/([^/]+))\/nodes\/(\d+)/);
      if (m) {
        const list = m[1] === 'graph' ? it?.iterator?.graph?.nodes : it?.iterator?.templates?.[m[2]!]?.nodes;
        const id = list?.[Number(m[3])]?.id;
        nodes.add(`${m[2] ? `${m[2]}/` : ''}${id ?? `#${m[3]}`}`);
      } else nodes.add(p);
    }
    return { nodes: [...nodes], files: [...new Set(changedFiles)] };
  }

  admit(e: ArchiveEntry & { changedPaths?: string[]; changedFiles?: string[] }): Record<string, unknown> {
    const { changedPaths, changedFiles, ...entry } = e;
    const out: ArchiveEntry = { ...entry };
    if (entry.status === 'evaluated' && (changedPaths?.length || changedFiles?.length)) {
      out.actual = this.actualChange(entry.gen, changedPaths, changedFiles);
      const dead = this.o.deadEdits?.(out.actual) ?? [];
      if (dead.length) out.dead = dead;
    }
    const resp = existsSync(this.g(entry.gen, 'goldresp.json')) ? J(this.g(entry.gen, 'goldresp.json')) : undefined;
    if (resp) out.goldResponse = resp;
    const bresp = existsSync(this.g(entry.gen, 'badresp.json')) ? J(this.g(entry.gen, 'badresp.json')) as ArchiveEntry['badResponse'] : undefined;
    if (bresp) out.badResponse = bresp;
    const cost = existsSync(this.g(entry.gen, 'costcheck.json')) ? J(this.g(entry.gen, 'costcheck.json')) as CostCheck : undefined;
    if (cost) out.costAnalysis = cost;
    W(this.g(entry.gen, 'entry.json'), out); return { status: 'ok', gen: entry.gen, admitted: entry.status };
  }

  /** 亲代链:gen → 亲代 → … → gen-0 */
  lineageOf(gen: string): string[] {
    const out: string[] = []; let x: string | undefined = gen;
    while (x && !out.includes(x)) { out.push(x); x = this.entry(x)?.parent ?? this.evalOf(x)?.parent; }
    return out;
  }
  /** 相对 gen-0 种子的改动量(改到的节点数 + 改到的引用文件数) */
  changeSizeOf(gen: string): number {
    if (gen === 'gen-0') return 0;
    const a = this.o.validate(J(this.iterPath('gen-0')), this.g('gen-0', 'iter'));
    const b = this.o.validate(J(this.iterPath(gen)), this.g(gen, 'iter'));
    if (!a.iter || !b.iter) return Number.MAX_SAFE_INTEGER;
    const d = iterV3.checkDerivationV3(a.iter, a.fileHashes ?? {}, b.iter, b.fileHashes ?? {});
    return changeSize(d.changedPaths, d.changedFiles);
  }

  /** 终选(预注册,确定性 噪声带口径):
   *  ① 前两名(按 fit 均值)在摇摆题并集上补到 k(各自的摇摆题 + 两者第 1 次结局不同的题;按题补,已有次数不重跑),按题期望值配对;
   *  ② 配对 fit 差 ≥ 1 题 → fit 高的(不看效率);
   *  ③ 差 < 1 题(效果一样):误放期望差 ≥ 1 题 → 误放低的;否则每题 token 均值低的(有差就按差选);
   *  ④ token 相同或任一方缺失 → 改动轻的:祖先优先,再比相对 gen-0 的改动量,再比代数早。
   *  墙钟只展示,不参与。 */
  async final(k = 3): Promise<Record<string, unknown>> {
    const all = this.o.suite.ids;
    const evaluated = this.evaluated().filter((g) => this.entry(g.gen)?.status !== 'rejected');
    const top = topTwo(evaluated, all);
    const out: Record<string, unknown> = { final: top[0], step: 1, table: top.map((g) => ({ gen: g, ...meanFit(this.evalOf(g)!, all) })) };
    if (top.length === 2) {
      const [a, b] = top as [string, string];
      // 各自的摇摆题(该代自己的观测里结局不一)
      const swingOf = (gen: string): string[] => { const st = strata([this.evalOf(gen)!], all); return all.filter((id) => st[id] === 'swing'); };
      const oa = this.evalOf(a)!.runs[0] ?? {}; const ob = this.evalOf(b)!.runs[0] ?? {};
      const union = [...new Set([...swingOf(a), ...swingOf(b), ...all.filter((id) => oa[id] !== ob[id])])];
      let topped = 0;
      for (const gen of [a, b]) topped += await this.topUpTo(gen, union, k);
      const ea = this.evalOf(a)!; const eb = this.evalOf(b)!;
      const pa = expectedFit(ea, all); const pb = expectedFit(eb, all);
      const fitDiff = pa.fitness - pb.fitness; const misDiff = pa.misrelease - pb.misrelease;
      // token:两者都有记录的题上,每题均值的平均
      const ma = caseEffMeans(ea); const mb = caseEffMeans(eb);
      const tk = all.filter((id) => typeof ma[id]?.tokens === 'number' && typeof mb[id]?.tokens === 'number');
      const avg = (m: typeof ma): number | null => (tk.length ? tk.reduce((s, id) => s + m[id]!.tokens!, 0) / tk.length : null);
      const ta = avg(ma); const tb = avg(mb);
      const sa = effSummary(ea, all); const sb = effSummary(eb, all);
      // 终选前对前两名各补跑一次停跑题(k=1),用补跑结果替换沿用值再算 val 差
      const valRetested: Record<string, string[]> = {};
      for (const gen of [a, b]) { const ids = Object.keys((this.valOf(gen) as ValEval | undefined)?.carried ?? {}); if (ids.length) { await this.validate(gen, 1, { finalRetest: true }); valRetested[gen] = ids; } }
      const va = this.valFitOf(a); const vb = this.valFitOf(b);
      const valDiff = va !== undefined && vb !== undefined ? va - vb : undefined;
      Object.assign(out, { union, toppedUp: topped, paired: { [a]: pa, [b]: pb }, fitDiff, misDiff,
        tokens: { [a]: ta, [b]: tb, diff: ta !== null && tb !== null ? ta - tb : null, cases: tk.length },
        val: { [a]: va ?? null, [b]: vb ?? null, diff: valDiff ?? null, note: '外部验证集;val 差 ≥1 题时优先于 train 规则,用于识别只在 train 上有效的改动' },
        ...(Object.keys(valRetested).length ? { valRetested } : {}),
        wallSec: { [a]: sa?.wallMean ?? null, [b]: sb?.wallMean ?? null, note: '只作展示,不参与终选' } });
      // 噪声带取 effectNoise()(topic 可设;code topic = 1 题,与 r2 的 EFFECT_NOISE 同值);误放按题数 ≥1 判
      if (valDiff !== undefined && Math.abs(valDiff) >= effectNoise()) Object.assign(out, { step: 2, decidedBy: 'val', final: valDiff > 0 ? a : b });
      else if (Math.abs(fitDiff) >= effectNoise()) Object.assign(out, { step: 2, decidedBy: 'fit', final: fitDiff > 0 ? a : b });
      else if (Math.abs(misDiff) >= 1) Object.assign(out, { step: 3, decidedBy: 'misrelease', final: misDiff < 0 ? a : b });
      else if (ta !== null && tb !== null && ta !== tb) Object.assign(out, { step: 3, decidedBy: 'tokens', final: ta < tb ? a : b });
      else {
        const size = { [a]: this.changeSizeOf(a), [b]: this.changeSizeOf(b) };
        const anc = this.lineageOf(b).includes(a) ? a : this.lineageOf(a).includes(b) ? b : undefined;
        const num = (g: string): number => Number(g.slice(4));
        Object.assign(out, { step: 4, decidedBy: 'change', changeSize: size, ...(anc ? { ancestor: anc } : {}),
          final: anc ?? (size[a]! !== size[b]! ? (size[a]! < size[b]! ? a : b) : (num(a) <= num(b) ? a : b)) });
      }
    }
    out.iterPath = this.iterPath(String(out.final));
    W(join(this.o.root, 'final.json'), out);
    return { status: 'ok', ...out };
  }
}
