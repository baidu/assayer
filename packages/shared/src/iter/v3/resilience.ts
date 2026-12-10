// 稳定性:一份 resilience 策略挂在 llm 端口的真实后端上。
// 只处理基础设施失败(通道 / 超时);质量失败交给图上的门禁。用尽 → 抛 InfraError,节点以 status=infra 结束。
import type { LlmRequest, LlmResponse, AttemptInfo } from './runtime.js';
import type { V3Resilience } from './schema.js';

export class InfraError extends Error {
  constructor(readonly failure: 'channel' | 'env' | 'timeout', readonly attempts: AttemptInfo[], msg: string) { super(msg); }
}

export type RawLlm = (req: { model: string; messages: LlmRequest['messages']; temperature?: number; maxTokens?: number; timeoutMs?: number }) => Promise<string>;

// ── 失败识别器注册表:看报错文本或输出特征,归到 3 个固定大类之一并带子类标签 ─────────────
export type FailureClass = 'channel' | 'env' | 'timeout';
export interface FailureSignal { message?: string; body?: string; infraKind?: string; timedOut?: boolean; /** 超时到点时会话还在干活(底座的 activeAtTimeout) */ nonConverged?: boolean }
export interface Recognized { cls: FailureClass; sub: string }
export type FailureRecognizer = (s: FailureSignal) => Recognized | undefined;
const RECOGNIZERS: FailureRecognizer[] = [];
/** topic / 宿主可加识别器(加在默认识别器之前,先命中先用)。 */
export function registerFailureRecognizer(r: FailureRecognizer): void { RECOGNIZERS.unshift(r); }
export function __clearFailureRecognizers(): void { RECOGNIZERS.length = 0; }
const REFUSAL_MARK = /<{2,3}\s*REFUSED\s*>{2,3}/i;
const isRefusalText = (b: string): boolean => b.trim().length <= 40 && REFUSAL_MARK.test(b);
const DEFAULT_RECOGNIZERS: FailureRecognizer[] = [
  // 超时未收敛:会话被时限结束时还在干活、没给最终回复。归超时类(不是通道故障),子类单列,便于统计与停跑判定
  (s) => (s.timedOut && s.nonConverged ? { cls: 'timeout', sub: 'nonconverged' } : undefined),
  (s) => (s.infraKind === 'context-limit' ? { cls: 'channel', sub: 'context-limit' } : undefined),
  (s) => (s.timedOut || /timeout|timed out|aborted|ETIMEDOUT/i.test(s.message ?? '') ? { cls: 'timeout', sub: 'timeout' } : undefined),
  (s) => (s.infraKind === 'refusal' || (s.body !== undefined && isRefusalText(s.body)) ? { cls: 'channel', sub: 'refusal' } : undefined),
  (s) => (s.infraKind === 'content-filter' ? { cls: 'channel', sub: 'content-filter' } : undefined),
  (s) => (s.infraKind === 'no-reply' || /no-reply/.test(s.message ?? '') ? { cls: 'channel', sub: 'no-reply' } : undefined),
  (s) => (s.infraKind === 'gateway' || /\bhttp (?:429|5\d\d)\b|gateway|ECONNRESET|ECONNREFUSED|socket hang up/i.test(s.message ?? '') ? { cls: 'channel', sub: 'gateway' } : undefined),
  (s) => {
    const m = s.message ?? '';
    if (!/address pool|Cannot connect to the Docker daemon|cgroup|No space left on device/i.test(m)) return undefined;
    return { cls: 'env', sub: /cgroup/i.test(m) ? 'docker-cgroup' : /No space/i.test(m) ? 'host-disk' : /daemon/i.test(m) ? 'docker-daemon' : 'docker-ip' };
  },
  (s) => (s.infraKind === 'auth' || s.infraKind === 'spawn' ? { cls: 'env', sub: s.infraKind } : undefined),
];
/** 识别一次失败;是失败(有报错 / infra 标记)但没有识别器命中时归 channel/unknown。 */
export function recognizeFailure(s: FailureSignal): Recognized | undefined {
  for (const r of [...RECOGNIZERS, ...DEFAULT_RECOGNIZERS]) { const x = r(s); if (x) return x; }
  return s.message !== undefined || s.infraKind !== undefined ? { cls: 'channel', sub: 'unknown' } : undefined;
}

/** llm 端口沿用 channel / timeout 两类(env 子类也按通道处理)。 */
function classify(e: unknown): Recognized {
  const r = recognizeFailure({ message: String((e as Error)?.message ?? e) }) ?? { cls: 'channel' as const, sub: 'unknown' };
  return r.cls === 'env' ? { cls: 'channel', sub: r.sub } : r;
}

/** 把裸 llm 调用包成带回退链 / 重试 / 超时的后端。空回复算通道失败(no-reply)。 */
export function resilientLlm(raw: RawLlm, policy: V3Resilience = {}): (req: LlmRequest) => Promise<LlmResponse> {
  const perModel = policy.quota?.perModel ?? 2;
  const actions = { channel: 'same-model-retry', env: 'retry-then-stop', timeout: 'same-model-retry', ...(policy.actions ?? {}) };
  return async (req) => {
    const chain = req.chain?.length ? req.chain : [req.model];
    const total = policy.quota?.total ?? perModel * chain.length;
    const attempts: AttemptInfo[] = [];
    let mi = 0; let onModel = 0;
    while (attempts.length < total && mi < chain.length) {
      const model = chain[mi]!; const t0 = Date.now();
      try {
        const text = await raw({ model, messages: req.messages, temperature: req.temperature, maxTokens: req.maxTokens, timeoutMs: policy.timeoutMs });
        if (!text || !text.trim()) throw new Error('no-reply: empty response');
        attempts.push({ model, ok: true, ms: Date.now() - t0 });
        return { text, model, attempts };
      } catch (e) {
        const { cls, sub } = classify(e);
        attempts.push({ model, ok: false, failure: `${cls}: ${String((e as Error).message).slice(0, 160)}`, ms: Date.now() - t0, sub });
        const act = actions[cls as 'channel' | 'timeout'];
        onModel++;
        if (act === 'stop') break;
        if (act === 'next-model' || onModel >= perModel) { mi++; onModel = 0; }
        if (act === 'retry-then-stop' && onModel === 0) break;
      }
    }
    const last = attempts[attempts.length - 1];
    throw new InfraError(last?.failure?.startsWith('timeout') ? 'timeout' : 'channel', attempts, `llm resilience quota exhausted (${attempts.length} attempt(s))`);
  };
}

/** OneAPI(OpenAI 兼容)裸调用。key / 地址由宿主传入(约定 4:不在 runner 里读环境变量)。 */
export function oneApiRaw(opts: { baseUrl: string; apiKey: string }): RawLlm {
  const base = opts.baseUrl.replace(/\/+$/, '');
  return async ({ model, messages, temperature, maxTokens, timeoutMs }) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs ?? 300_000);
    try {
      const r = await fetch(`${base}/chat/completions`, {
        method: 'POST', signal: ac.signal,
        headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, temperature: temperature ?? 0, max_tokens: maxTokens ?? 4000 }),
      });
      if (!r.ok) throw new Error(`http ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const d = await r.json() as { choices?: { message?: { content?: string } }[] };
      return d.choices?.[0]?.message?.content ?? '';
    } finally { clearTimeout(timer); }
  };
}

// ── coding-agent 会话端口的稳定性────────────────────────────────────────────────
// 与 resilientLlm 同一套语义:回退链、每模型次数(quota.perModel)、总额度(quota.total)、超时(timeoutMs)、按大类取动作。
// 策略按节点取(请求里带的 policy.resilience,逐级继承后的结果);实现按 policy.resilience.impl 从注册表取。
// 额度用尽不抛错,返回 { status: 'infra', failure, attempts, infra }:这是一次正常的端口结果,录制回放一致,
// 节点以 status=infra 结束,由图上的 check 决定去向。稳定性重试在端口内部,不占回边 limit、不算返修轮数。

export interface SessionReq { driver: string; chain?: string[]; model?: string; conversationId?: string; resilience?: V3Resilience; [k: string]: unknown }
export interface SessionResult { body?: string; infra?: { kind: string; detail?: string }; timedOut?: boolean; activeAtTimeout?: boolean; conversationId?: string; [k: string]: unknown }
export type RawSession = (req: SessionReq & { model: string; timeoutMs?: number }) => Promise<SessionResult>;

export interface ResilienceStep { cls: FailureClass; sub: string; act: string; mi: number; onModel: number; perModel: number; chainLen: number }
/** 稳定性实现:一次失败之后下一次用哪个模型、是否开新会话;返回 undefined = 停。 */
export interface ResilienceImpl {
  next(st: ResilienceStep): { mi: number; fresh: boolean } | undefined;
  /** 上下文交接:收到 context-limit 时先在原会话里写交接笔记,再开新会话接续;max = 每次节点调用最多交接几次 */
  handoff?: { max: number };
}
/** 交接时的两段话:原会话里写笔记;新会话开头说明接续。笔记放在工作目录的 .evo_notes/(SWE 的补丁清理会去掉 .evo_* 文件)。 */
export const HANDOFF_NOTE_PROMPT = 'The context is almost full, and this session is about to end. Write what whoever takes over needs into `.evo_notes/handoff.md` under the current working directory (create it if missing; if it already exists, append a new section at the end): task background, verified conclusions, key evidence reviewed (with paths), changes already made (files and key points), unfinished work and the next-step plan. When done, reply with OK only.';
export const HANDOFF_CONTINUE_PREFIX = '[Handoff] This is a new session continuing previous work: the previous session was stopped because its context grew too long. The handoff notes are in `.evo_notes/handoff.md` under the current working directory, and the changes already made in the working directory are preserved. Read the handoff notes first and continue the original task below from where they left off; do not start over.\n\n';

const watchdogRotate: ResilienceImpl = {
  next({ act, mi, onModel, perModel, sub }) {
    if (act === 'stop' || sub === 'context-limit') return undefined;   // 没有交接能力时,上下文满了重试也会立刻再满
    if (act === 'retry-then-stop' && onModel >= 2) return undefined;
    if (act === 'next-model' || onModel >= perModel) return { mi: mi + 1, fresh: false };
    return { mi, fresh: false };
  },
};
/** 拒答 / 供应商拦截时开新会话并换下一个模型(同会话重问往往仍被拒,r2 gen-9 复核实测);其余同缺省。 */
const refusalFreshSession: ResilienceImpl = {
  next(st) { return st.sub === 'refusal' || st.sub === 'content-filter' ? { mi: st.mi + 1, fresh: true } : watchdogRotate.next(st); },
};
/** 上下文快满时交接到新会话;其余失败同缺省。 */
const contextHandoff: ResilienceImpl = { next: (st) => watchdogRotate.next(st), handoff: { max: 2 } };
const IMPLS = new Map<string, ResilienceImpl>([['watchdog-rotate', watchdogRotate], ['refusal-fresh-session', refusalFreshSession], ['context-handoff', contextHandoff]]);
const implName = (ref: string | undefined): string => (ref ?? 'watchdog-rotate').replace(/^registry:\/\/resilience\//, '').replace(/@[^/]*$/, '');
export function registerResilienceImpl(ref: string, impl: ResilienceImpl): void { IMPLS.set(implName(ref), impl); }
export function resolveResilienceImpl(ref: string | undefined): ResilienceImpl | undefined { return IMPLS.get(implName(ref)); }

export interface SessionUsage { input: number; cacheRead: number; output: number; partial?: boolean }
/** 一次端口调用内各次底座调用(重试、交接笔记)的 token 合计;都没报用量时返回 undefined。 */
function usageAcc(): { add(r: unknown): void; get(): SessionUsage | undefined } {
  let sum: SessionUsage | undefined;
  return {
    add(r) {
      const u = (r as { usage?: SessionUsage } | undefined)?.usage;
      if (!u) return;
      sum ??= { input: 0, cacheRead: 0, output: 0 };
      sum.input += u.input; sum.cacheRead += u.cacheRead; sum.output += u.output;
      if (u.partial) sum.partial = true;
    },
    get: () => sum,
  };
}

/** 把裸会话后端包成带稳定性的会话端口。defaults:宿主给的缺省策略(节点没写时用)。返回值的 usage 是本次端口调用内所有底座调用的合计。 */
export function resilientSession(raw: RawSession, defaults: V3Resilience = {}): (req: SessionReq) => Promise<SessionResult> {
  return async (req) => {
    const policy: V3Resilience = { ...defaults, ...(req.resilience ?? {}), quota: { ...(defaults.quota ?? {}), ...(req.resilience?.quota ?? {}) } };
    const impl = resolveResilienceImpl(policy.impl);
    if (!impl) throw new Error(`resilience implementation ${policy.impl} is not registered`);
    const actions: Record<FailureClass, string> = { channel: 'same-model-retry', env: 'retry-then-stop', timeout: 'same-model-retry', ...(policy.actions ?? {}) };
    const chain = req.chain?.length ? req.chain : [String(req.model ?? '')];
    const perModel = policy.quota?.perModel ?? 2;
    const total = policy.quota?.total ?? perModel * chain.length;
    const attempts: AttemptInfo[] = [];
    let mi = 0; let onModel = 0; let conv = req.conversationId; let last: SessionResult | undefined; let lastCls: FailureClass = 'channel'; let lastSub = '';
    let prompt = req.prompt; let handoffs = 0;
    const acc = usageAcc();
    const withUsage = (): { usage?: SessionUsage } => { const u = acc.get(); return u ? { usage: u } : {}; };
    while (attempts.length < total && mi < chain.length) {
      const model = chain[mi]!; const t0 = Date.now();
      // 失败信号:适配器标的 infra(含按输出特征识别的拒答 / 拦截)、空回复、拒答标记、抛错。
      // 超时但有产出 = 正常产出(timedOut 标记交给图);超时且无产出 = 超时失败。
      // 超时未收敛:底座报「没有最终回复」(正文可能是工具调用前的开场白)且到点时还在干活 → 超时类,不是通道故障。
      // 要先于 res.infra 判:这种情况底座总会带 no-reply。
      let res: SessionResult | undefined; let sig: FailureSignal | undefined;
      try {
        res = await raw({ ...req, prompt, model, conversationId: conv, ...(policy.timeoutMs ? { timeoutMs: policy.timeoutMs } : {}) });
        acc.add(res);
        const body = String(res.body ?? '');
        if (res.infra?.kind === 'no-reply' && res.timedOut === true && res.activeAtTimeout === true) sig = { timedOut: true, nonConverged: true, message: res.infra.detail ?? 'nonconverged' };
        else if (res.infra) sig = { infraKind: res.infra.kind, message: res.infra.detail ?? res.infra.kind, body };
        else if (!body.trim()) sig = res.timedOut ? { timedOut: true } : { infraKind: 'no-reply' };
        else if (isRefusalText(body)) sig = { infraKind: 'refusal', body };
      } catch (e) { sig = { message: String((e as Error)?.message ?? e) }; }
      if (!sig && res) {
        attempts.push({ model, ok: true, ms: Date.now() - t0 });
        return { ...res, model, attempts, ...(handoffs ? { handoffs } : {}), ...withUsage() };
      }
      const r = recognizeFailure(sig!) ?? { cls: 'channel' as const, sub: 'unknown' };
      // 上下文交接:原会话里写笔记(不带守卫,否则一开口就又满了)→ 新会话带接续说明重发原任务;不占稳定性额度
      if (r.sub === 'context-limit' && impl.handoff && handoffs < impl.handoff.max) {
        handoffs++;
        const from = res?.conversationId ?? conv;
        if (from) {
          const { resilience: _drop, ...plain } = req;
          acc.add(await raw({ ...plain, prompt: HANDOFF_NOTE_PROMPT, model, conversationId: from, ...(policy.timeoutMs ? { timeoutMs: Math.min(policy.timeoutMs, 600_000) } : {}) }).catch(() => undefined));
        }
        prompt = HANDOFF_CONTINUE_PREFIX + String(req.prompt ?? '');
        conv = undefined;
        continue;
      }
      attempts.push({ model, ok: false, failure: `${r.cls}: ${(sig!.message ?? sig!.infraKind ?? 'timeout').slice(0, 160)}`, ms: Date.now() - t0, sub: r.sub });
      last = res; lastCls = r.cls; lastSub = r.sub; onModel++;
      const nx = impl.next({ cls: r.cls, sub: r.sub, act: actions[r.cls], mi, onModel, perModel, chainLen: chain.length });
      if (!nx) break;
      if (nx.mi !== mi) { mi = nx.mi; onModel = 0; }
      if (nx.fresh) conv = undefined;
    }
    // 以最后一次尝试为准。最后一次是超时未收敛时显式标成 nonconverged:底座带出来的是 no-reply,原样带出会被当成通道故障
    const infra = lastSub === 'nonconverged' ? { kind: 'nonconverged', ...(last?.infra?.detail ? { detail: last.infra.detail } : {}) }
      : last?.infra ?? { kind: attempts[attempts.length - 1]?.sub ?? 'unknown' };
    return { ...(last ?? {}), status: 'infra', failure: lastCls, attempts, ...(handoffs ? { handoffs } : {}), ...withUsage(), infra };
  };
}
