import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getCodingAgent } from '../ports/registry.js';
import type { AgentEvent, AgentInfraFailure } from '../ports/coding-agent.js';
import { loadEnv } from '../config/env.js';
import { moduleLogger } from '../log/logger.js';
import { extractJson } from '../util/extractJson.js';
import { buildModelChain, createModelChainRotator } from '../models/modelChain.js';
import { runEnv } from '../config/runSwitches.js';

// 统一 reviewer 调用层(「调用层统一改造」)。
// 回退链实现。
// 语义不变: 按模型链逐个跑到解析出 JSON,末档 '__default__' 由网关兜底。
// 改造点:
//   · 只读会话(复核者不得改被复核代码) + 每次新开会话(不续改码底座的会话)
//   · 结论由 TS 落盘(只读沙箱写不了文件),替代"reviewer 自己 write_file"
//   · infra 命中不消耗回退链(沿用 subReview 语义),拉不起来交上层按 infra 升级

export interface ReviewerRunInput {
  /** 子复核名: 日志与结论文件名 review-<name>.json。 */
  name: string;
  query: string;
  /** 结论落盘目录;给了就写 review-<name>.json。 */
  reviewDir?: string;
  /** 只读 cwd: 被改仓只读副本。 */
  readRoot?: string;
  timeoutMs?: number;
  /** 日志 module 名。 */
  module?: string;
  /** 自定义模型链;缺省 reviewerModelChain()。 */
  chain?: string[];
  /** 同一模型连续失败几次才换(默认 1: 一次不出 JSON 就换,与原 subReview 一致)。 */
  perModelStrikes?: number;
  /** 尝试上限(默认 = 链长 × perModelStrikes)。 */
  maxAttempts?: number;
  /** 空响应取证落盘目录(缺省用 reviewDir)。 */
  dumpDir?: string;
  tag?: string;
  /** 追加到重试轮的提示(原 subReview 的"上次未产出可解析 JSON")。 */
  retryNote?: string;
  /**
   * 本复核官结论里期望出现的字段(任一命中即可)。只用于挡住 `extractJson` 括号兜底的误命中 ——
   * 那级会从脏正文里截出"第一个闭合块",实测喂进底座原始事件流时会截出
   * `{"type":"thread.started",...}` 并因 keys 非空被当成结论,把下游 fail-closed/fail-open 保护一起绕过。
   */
  expectKeys?: string[];
}

export interface ReviewerRunResult<T = Record<string, unknown>> {
  json: T | null;
  /** 非空 = infra 问题: 上层应 escalate,不要 fail-closed 当打回。 */
  infra?: AgentInfraFailure;
  attempts: number;
  model?: string;
  raw: string;
  events?: AgentEvent[];
}

/**
 * 复核模型链: CROSS_MODEL 打头 —— 复核官优先用与主改码不同家族的模型,
 * 避免"同族模型同样的盲点"让交叉复核退化成自我确认。
 */
export function reviewerModelChain(seed?: string): string[] {
  const env = loadEnv();
  return buildModelChain([
    seed,
    env.CROSS_MODEL,
    env.MAIN_MODEL,
    ...env.MODEL_FALLBACK_CHAIN.split(',').map((s) => s.trim()).filter(Boolean),
  ]);
}

/** infra 重试上限: 命中 infra 用同一模型重试,不消耗回退链。 */
const INFRA_RETRY = 2;

/**
 * :复核调用到点看进展(EVO_REVIEW_NUDGE,默认开,=0 关)。到原时限还在推进就提醒并再给一倍时间。
 * 依据:gapN_n9 flipt 根因 / ACR 子复核 3 次跑满时限被结束(execCode=143),每次都交上层转人工。
 */
export function reviewNudge(env: NodeJS.ProcessEnv = runEnv()): { text: string; windowMs: number } | undefined {
  if (env.EVO_REVIEW_NUDGE === '0') return undefined;
  return { text: '时间快到了。停止继续读材料,按已核对的证据立即只输出要求的 json 块。', windowMs: 120_000 };
}

/**
 * 本进程内已确认"网关侧不可用"的模型(如 503 无可用渠道)。
 * 为什么要记:实测某个模型整天没渠道时,每次复核都要先在它身上烧掉 1+2 次调用(约 1 分钟)才换下一档,
 * 一轮交付前复核有 5 个子项、还会收敛多轮,纯等待能累计到十几分钟。
 * 只在本进程内生效(进程重启即忘),不写盘 —— 网关可用性是易变状态,不该固化。
 */
const deadModels = new Set<string>();

/**
 * no-reply(模型干了一通活却没给最终回复)次数:每次要白等 3–6 分钟(实测 Grok-4.7 一轮复核里出现 6 次)。
 * 不再同模型重试,直接换档;同一模型累计 NO_REPLY_DEMOTE 次后,本进程后续复核把它挪到链尾(还在链上,只是不再打头)。
 */
const noReplies = new Map<string, number>();
const NO_REPLY_DEMOTE = 2;

/** 供测试与排查:清空/查看本进程记住的不可用模型。 */
export function resetDeadModels(): void { deadModels.clear(); noReplies.clear(); }
export function listDeadModels(): string[] { return [...deadModels]; }

export async function runReviewer<T = Record<string, unknown>>(input: ReviewerRunInput): Promise<ReviewerRunResult<T>> {
  const log = moduleLogger(input.module ?? 'reviewer');
  const rawChain = input.chain ?? reviewerModelChain();
  // 跳过本进程已知网关不可用的模型;全被标坏时退回原链(总得试点什么,别把自己饿死)
  const usable = rawChain.filter((m) => m === '__default__' || !deadModels.has(m));
  const live = usable.length ? usable : rawChain;
  const slow = (m: string) => (noReplies.get(m) ?? 0) >= NO_REPLY_DEMOTE;
  // 挪到其余档之后、__default__(网关兜底)之前;仍在链上
  const dflt = live.filter((m) => m === '__default__');
  const named = live.filter((m) => m !== '__default__');
  const chain = [...named.filter((m) => !slow(m)), ...named.filter(slow), ...dflt];
  if (live.some(slow) && live.some((m) => !slow(m))) {
    log.info({ name: input.name, demoted: live.filter(slow) }, 'review: moving models that repeatedly failed to reply to the end of the chain');
  }
  if (usable.length < rawChain.length) {
    log.info({ name: input.name, skipped: rawChain.filter((m) => deadModels.has(m)) }, 'review: skipping models known to be unavailable in this process');
  }
  const perModelStrikes = input.perModelStrikes ?? 1;
  const rotator = createModelChainRotator({ chain, log, label: `${input.name} review model chain`, perModelAttempts: perModelStrikes });
  rotator.pickStart();
  // 注意 cap 是【总尝试数】上限:infra 重试用 attempt-- 抵消,不计入,故 cap 只需覆盖链长。
  const cap = input.maxAttempts ?? rotator.maxAttempts;
  const outFile = input.reviewDir ? join(input.reviewDir, `review-${input.name}.json`) : '';
  if (input.reviewDir) await mkdir(input.reviewDir, { recursive: true }).catch(() => {});

  let strikes = 0;
  let infraTries = 0;
  let lastRaw = '';
  let lastInfra: AgentInfraFailure | undefined;
  let lastEvents: AgentEvent[] | undefined;

  for (let attempt = 1; attempt <= cap; attempt++) {
    const model = rotator.model;
    const query = attempt > 1 && input.retryNote ? `${input.query}\n${input.retryNote}` : input.query;
    let out: Awaited<ReturnType<ReturnType<typeof getCodingAgent>['run']>> | null = null;
    const t0 = Date.now();
    try {
      out = await getCodingAgent().run({
        query,
        readOnly: true,                                  // 复核者只读
        ...(input.readRoot ? { cwd: input.readRoot } : {}),
        timeoutMs: input.timeoutMs ?? 600_000,
        ...(model === '__default__' ? {} : { model }),
        tag: input.tag ?? `review ${input.name}`,
        ...(reviewNudge() ? { nudge: reviewNudge()! } : {}),
        // 不传 conversationId: 每次新开会话,复核者 ≠ 被改对象
      });
    } catch (e) {
      log.warn({ name: input.name, attempt, model, err: String(e).slice(-200) }, 'review call threw an error / timed out');
    }
    lastRaw = out?.raw ?? out?.body ?? '';
    lastEvents = out?.events;

    // infra: 不是模型问题也不是代码问题。先同一模型重试(瞬时抖动);
    // 重试还不行就【换模型继续】—— 实测网关最常见的形态是"某个模型无可用渠道"(503),
    // 那是 per-model 状况而不是整体故障,直接返回 infra 会让整条链一个都没试过就放弃。
    // 只有全链跑完仍全是 infra 才认输,交上层 escalate。
    if (out?.infra) {
      lastInfra = out.infra;
      // no-reply:同模型再等一轮大概率还是白等 → 记一次、直接换档(换不了才落到下面的同模型重试)
      if (out.infra.kind === 'no-reply' && model !== '__default__') {
        noReplies.set(model, (noReplies.get(model) ?? 0) + 1);
        if (rotator.rotate('model gave no final reply (no-reply)')) {
          infraTries = 0; strikes = 0;
          log.warn({ name: input.name, model, next: rotator.model, noReplies: noReplies.get(model) }, 'review model did not reply → switching to the next tier directly (retry with a different model)');
          attempt--;
          continue;
        }
      }
      if (++infraTries <= INFRA_RETRY) {
        log.warn({ name: input.name, attempt, model, infra: out.infra }, 'review hit an infra failure → retrying with the same model (does not consume the fallback chain)');
        attempt--;                                       // 抵消本轮,不算模型的错
        continue;
      }
      infraTries = 0;
      strikes = 0;
      // 该模型连着 infra 失败:记进本进程黑名单,后续复核直接跳过它
      // 限流(429 / rate limit)是一时的,尤其子复核并行时更容易撞上:不记黑名单
      if (model !== '__default__' && out.infra.kind === 'gateway' && !/\b429\b|rate.?limit|too many requests/i.test(String(out.infra.detail ?? ''))) deadModels.add(model);
      if (rotator.rotate(`this model keeps failing with infra errors (${out.infra.kind})`)) {
        log.warn({ name: input.name, model, next: rotator.model, infra: out.infra }, 'review infra retries exhausted → switching to the next model tier');
        continue;
      }
      log.warn({ name: input.name, infra: out.infra }, 'all models in the review chain failed with infra errors → escalating to the caller');
      return { json: null, infra: out.infra, attempts: attempt, model, raw: lastRaw, ...(lastEvents ? { events: lastEvents } : {}) };
    }

    const j = out?.body ? extractJson<T>(out.body, input.expectKeys) : null;
    if (j && Object.keys(j as object).length > 0) {
      noReplies.delete(model);   // 这次正常回复了:之前的不回复不再算数
      if (outFile) await writeFile(outFile, JSON.stringify(j, null, 2), 'utf8').catch(() => {});
      log.info({ name: input.name, attempt, model, elapsedS: Math.round((Date.now() - t0) / 1000) }, 'review returned a verdict');
      return { json: j, attempts: attempt, model, raw: lastRaw, ...(lastEvents ? { events: lastEvents } : {}) };
    }

    const dumpDir = input.dumpDir ?? input.reviewDir;
    if (dumpDir) {
      await rm(join(dumpDir, `${input.name}-empty-a${attempt}.txt`), { force: true }).catch(() => {});
      await writeFile(join(dumpDir, `${input.name}-empty-a${attempt}.txt`), `# query\n${input.query}\n\n# out\n${lastRaw}`, 'utf8').catch(() => {});
    }
    log.warn({
      name: input.name, attempt, model, status: out?.status, execCode: out?.execCode,
      tail: String(out?.body ?? '').replace(/\s+/g, ' ').trim().slice(-300),
    }, 'review produced no parseable JSON');
    if (++strikes >= perModelStrikes) { rotator.rotate('no parseable JSON produced'); strikes = 0; }
  }
  return { json: null, attempts: cap, raw: lastRaw, ...(lastInfra ? { infra: lastInfra } : {}), ...(lastEvents ? { events: lastEvents } : {}) };
}
