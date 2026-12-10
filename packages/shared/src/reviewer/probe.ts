import type { LooseJson } from '../util/json.js';
import { stat } from 'node:fs/promises';
import { moduleLogger } from '../log/logger.js';
import { runReviewer } from './run.js';
import { getCodingAgent } from '../ports/registry.js';
import { agentCall, iterConfigValue } from '../iter/v3/library.js';
import type { TsDeps } from '../iter/v3/drivers.js';

// 提示词在 iter 的具名定义里(coherence-review:prompts/reviews/probe.md;evidence-probe:probe-one.md),时限写在定义的 policy;
// 依赖由调用方给(模块自己导入的 runReviewer,单测 mock 照常生效),缺省用 shared 自己的。
const DEFAULT_DEPS = (): TsDeps => ({ getCodingAgent: () => getCodingAgent(), runReviewer: (o) => runReviewer(o) as never });
type RvOut = { json: LooseJson; raw: string; attempts: number; model?: string };

// 证据驱动的复核:不把大日志内联进 query,只给【证据清单】(路径 + 描述 + 大小),
// 让 reviewer 自己去读;读不动/判不准时它可以提 needMore,框架另起【局部 reviewer】只回答那几个问题,
// 答案回灌后再判。这样既用上 agent 的分析能力,又不让一次 query 被大日志压垮(R1 的实测教训)。

export interface EvidenceItem {
  path: string;
  /** 这份证据是什么、为什么相关(一句话)。 */
  desc: string;
}

export interface ProbeVerdict {
  /** misclassified:框架的确定性初判与两侧实际输出不符(判法本身错了),且不属于另外四类 → 交人工修判法。 */
  verdict: 'script-bug' | 'fix-ineffective' | 'build-not-applied' | 'env' | 'misclassified' | 'unknown';
  /** 建议返工到哪个阶段(② 的 A–F);unknown 时可省。 */
  backTo?: string;
  reason: string;
  /** 依据的证据路径 —— 不许无出处的结论。 */
  evidence?: string[];
  /** 框架记录:实际追问了几轮。 */
  probeRounds?: number;
}

interface NeedMore { path?: string; range?: string; question?: string }

const VERDICTS = new Set(['script-bug', 'fix-ineffective', 'build-not-applied', 'env', 'misclassified', 'unknown']);

async function sizeOf(p: string): Promise<string> {
  const s = await stat(p).then((x) => x.size).catch(() => -1);
  return s < 0 ? '(unreadable)' : s > 1024 * 1024 ? `${(s / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(s / 1024))}KB`;
}

/** 局部 reviewer:只读一个文件的指定区间,只回答一个问题。新会话,材料极小,不容易抖。 */
async function probeOne(q: NeedMore, module: string, readRoot: string | undefined, deps: TsDeps): Promise<string> {
  const path = String(q.path ?? '').trim();
  const question = String(q.question ?? '').trim();
  if (!path || !question) return '';
  const range = String(q.range ?? '').trim();
  const r = await agentCall('evidence-probe', { path, range, question }, { name: `probe-${path.split('/').pop()}`, module, ...(readRoot ? { readRoot } : {}) }, deps) as unknown as RvOut;
  if (!r.json) return '';
  return `【${path}${range ? ` ${range}` : ''}】Q: ${question}\nA: ${String(r.json.answer ?? '').slice(0, 2000)}`
    + (r.json.quote ? `\nSource: ${String(r.json.quote).slice(0, 600)}` : '');
}

export interface ReviewWithProbeInput {
  name: string;
  /** 待判定的问题与已知确定性事实(简短,不含大日志正文)。 */
  question: string;
  evidence: EvidenceItem[];
  module: string;
  reviewDir?: string;
  readRoot?: string;
  timeoutMs?: number;
  /** 追问轮数上限;默认取 EVO_REVIEW_PROBE_ROUNDS 或 2。 */
  maxRounds?: number;
}

/** 证据清单 + 追问循环。返回五类 verdict;超预算或拿不到结论 → unknown(交上层 fail-closed)。 */
export async function reviewWithProbe(i: ReviewWithProbeInput, deps: TsDeps = DEFAULT_DEPS()): Promise<ProbeVerdict> {
  const log = moduleLogger(i.module);
  // 追问轮数:调用方给的 > iter 配置 iterator.config.probeRounds > EVO_REVIEW_PROBE_ROUNDS > 2。
  // 非数字(误配)不能让 maxRounds 变 NaN —— 那会让循环一轮不问直接 unknown。
  const cfgRounds = Number(iterConfigValue('probeRounds'));
  const envRounds = Number(process.env.EVO_REVIEW_PROBE_ROUNDS);
  const maxRounds = i.maxRounds ?? (iterConfigValue('probeRounds') !== undefined && Number.isFinite(cfgRounds) ? cfgRounds : Number.isFinite(envRounds) ? envRounds : 2);
  const listed = await Promise.all(i.evidence.map(async (e) => `- ${e.path}  (${await sizeOf(e.path)}) — ${e.desc}`));
  const answers: string[] = [];
  for (let round = 1; round <= maxRounds + 1; round++) {
    const r = await agentCall('coherence-review', { question: i.question, listed: listed.join('\n'), answers: answers.join('\n\n'), roundsLeft: String(Math.max(0, maxRounds - (round - 1))) },
      { name: `${i.name}-r${round}`, module: i.module, ...(i.timeoutMs ? { timeoutMs: i.timeoutMs } : {}), ...(i.reviewDir ? { reviewDir: i.reviewDir } : {}), ...(i.readRoot ? { readRoot: i.readRoot } : {}) },
      deps) as unknown as RvOut;
    const j = r.json as { verdict?: string; backTo?: string; reason?: string; evidence?: string[]; needMore?: NeedMore[] } | null;
    if (!j) { log.warn({ name: i.name, round }, 'attribution review produced no parseable JSON'); break; }
    const need = Array.isArray(j.needMore) ? j.needMore.slice(0, 3) : [];
    if (need.length && round <= maxRounds) {
      log.info({ name: i.name, round, asks: need.map((q) => q.path) }, 'attribution review requests a deeper read → starting a local sub-agent');
      const got = (await Promise.all(need.map((q) => probeOne(q, i.module, i.readRoot, deps)))).filter(Boolean);
      if (!got.length) { log.warn({ name: i.name, round }, 'sub-agent returned no usable answer; converging on the existing evidence'); }
      answers.push(...got);
      continue;
    }
    const v = String(j.verdict ?? '').trim();
    if (VERDICTS.has(v)) {
      return {
        verdict: v as ProbeVerdict['verdict'],
        ...(j.backTo ? { backTo: String(j.backTo).toUpperCase() } : {}),
        reason: String(j.reason ?? '').slice(0, 2000),
        ...(Array.isArray(j.evidence) ? { evidence: j.evidence.map(String) } : {}),
        probeRounds: round - 1,
      };
    }
    log.warn({ name: i.name, round, verdict: v }, 'attribution review returned an invalid verdict; treating as unknown');
    break;
  }
  return { verdict: 'unknown', reason: `attribution review gave no usable verdict within ${maxRounds} follow-up round(s)`, probeRounds: maxRounds };
}
