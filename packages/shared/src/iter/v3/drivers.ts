// seed 题材的会话驱动:agent 节点(backend: coding-agent)经 ports.session 发来的请求、宿主经 agentCall 发起的具名调用,
// 都按节点配置落到 getCodingAgent().run / runReviewer 上。节点上写的模型链、重试额度、超时、只读 / 联网、会话续接、
// 技能文本、判活参数都在这里生效 —— 改 iter 里的这些字段,真实调用就跟着变。
// 依赖(编码 agent / 复核官 / 看门狗)由调用方给:编排器给它导入的那一份,模块里的调用点给模块自己导入的那一份(单测的 mock 照常生效)。
import type { LooseJson } from '../../util/json.js';
import type { AgentRunInput, AgentRunOutput } from '../../ports/coding-agent.js';
import { moduleLogger } from '../../log/logger.js';

export interface TsSessionReq {
  driver: string; role?: string; inputs?: Record<string, unknown>; args?: Record<string, unknown>;
  prompt?: string; system?: string; appendSystemPrompt?: string;
  chain?: string[]; explicitChain?: boolean;
  capabilities?: { readOnly?: boolean; network?: boolean; exec?: boolean; probe?: boolean };
  resilience?: { timeoutMs?: number; quota?: { perModel?: number; total?: number }; liveness?: TsLiveness };
  output?: { parser?: string; retries?: number };
  session?: 'fresh' | 'reuse'; conversationId?: string;
}
export interface TsLiveness { silenceMs?: number; convergeMs?: number; stormPolls?: number; pollMs?: number; convergenceProbe?: boolean }
export interface TsWatchResult { out: Record<string, unknown>; killKind: string; evChars: number; msgTexts: string[]; hasToolOrMsg: boolean; error?: string }
/** 看门狗:包住一次底座调用(② 阶段产出用;实现在宿主的 watch 钩子)。 */
export type TsWatch = (runInput: Record<string, unknown>, meta: { stage: string; attempt: number; multi: boolean; liveness: TsLiveness; log: { info(o: unknown, m?: string): void; warn(o: unknown, m?: string): void } }) => Promise<TsWatchResult>;
export interface TsDeps {
  getCodingAgent: () => { run(i: AgentRunInput): Promise<AgentRunOutput> };
  runReviewer: (o: LooseJson) => Promise<{ json: unknown; raw: string; attempts: number; model?: string; infra?: unknown }>;
  watch?: TsWatch;
}
export type TsDriver = (req: TsSessionReq, deps: TsDeps) => Promise<Record<string, unknown>>;

type Usage = { input: number; cacheRead: number; output: number; partial?: boolean };
const addUsage = (a: Usage | undefined, b: Usage | undefined): Usage | undefined => {
  if (!b) return a;
  const s: Usage = { input: (a?.input ?? 0) + b.input, cacheRead: (a?.cacheRead ?? 0) + b.cacheRead, output: (a?.output ?? 0) + b.output };
  return a?.partial || b.partial ? { ...s, partial: true } : s;
};
const DRIVERS = new Map<string, TsDriver>();
export function registerTsDriver(name: string, d: TsDriver): void { DRIVERS.set(name, d); }
/** 会话端口:按请求里的 driver 名分派(依赖在调用时取,便于替换)。 */
export function tsSessionWith(deps: () => TsDeps): (req: unknown) => Promise<Record<string, unknown>> {
  return async (req) => {
    const r = req as TsSessionReq;
    const d = DRIVERS.get(r.driver);
    if (!d) throw new Error(`session driver ${r.driver} is not registered`);
    return d(r, deps());
  };
}

/** 只放有值的键(录制与比对按 JSON,undefined 与缺省等价,但显式写出更清楚)。 */
const def = <T extends Record<string, unknown>>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
const a = (r: TsSessionReq) => r.args ?? {};

const hasJson = (body: unknown): boolean => {
  const m = String(body ?? '').match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!m) return false;
  try { JSON.parse(m[0]); return true; } catch { return false; }
};

/** 编码 agent 一次会话。model:节点写了 models 就由节点链决定(链首;quota 写了时遇 infra 按额度逐档换);
 *  没写就用 args.model(宿主 / 图上轮换算出的),都没有交底座默认。session: fresh = 不续接(不带 conversationId)。
 *  quota / output.retries(parser=json 时)只在节点写了才由驱动重试;没写时只发一次(宿主自己的重试照旧)。
 *  节点带 policy.resilience.liveness 时,会话包在看门狗里(报错风暴 / 收敛 / 静默探活,判活调用随本节点录制)。 */
registerTsDriver('ts.agent', async (r, deps) => {
  const x = a(r);
  const inputFor = (model: string | undefined) => def({
    query: r.prompt ?? '',
    ...(r.appendSystemPrompt ? { appendSystemPrompt: r.appendSystemPrompt } : {}),
    cwd: x.cwd as string | undefined,
    extraDirs: x.extraDirs as string[] | undefined,
    container: x.container as string | undefined,
    httpHost: x.httpHost as string | undefined,
    model,
    // 时限:节点 policy 是默认;args.timeoutMs 只在宿主按运行时状态算出(预算余量 / 显式环境变量)时给
    timeoutMs: (x.timeoutMs as number | undefined) ?? r.resilience?.timeoutMs,
    minTimeoutMs: x.minTimeoutMs as number | undefined,
    nudge: x.nudge as AgentRunInput['nudge'],
    retry: x.retry as number | undefined,
    readOnly: r.capabilities?.readOnly,
    networkAccess: r.capabilities?.network,
    conversationId: r.session === 'fresh' ? undefined : r.conversationId ?? (x.conversationId as string | undefined),
    tag: (x.tag as string | undefined) ?? r.role,
    eventLogPath: x.eventLogPath as string | undefined,
  }) as unknown as AgentRunInput;
  const lv = r.resilience?.liveness;
  const once = async (model: string | undefined): Promise<Record<string, unknown>> => {
    const input = inputFor(model);
    if (lv && deps.watch) {
      const w = await deps.watch(input as unknown as Record<string, unknown>, { stage: String(x.stage ?? ''), attempt: Number(x.attempt ?? 1), multi: !!x.multi, liveness: lv, log: moduleLogger('watch') });
      return { ...w.out, watch: { killKind: w.killKind, evChars: w.evChars, msgTexts: w.msgTexts, hasToolOrMsg: w.hasToolOrMsg, ...(w.error ? { error: w.error } : {}) } };
    }
    return { ...(await deps.getCodingAgent().run(input) as unknown as Record<string, unknown>) };
  };
  const models = r.explicitChain && r.chain?.length ? r.chain : [x.model as string | undefined];
  const quota = r.resilience?.quota;
  const fmtRetries = r.output?.parser === 'json' ? r.output.retries ?? 0 : 0;
  if (!quota && !fmtRetries) return once(models[0]);
  const perModel = quota?.perModel ?? 2;
  const total = quota?.total ?? perModel * models.length;   // infra 重试的总额度;格式重问另计(fmtRetries)
  let mi = 0; let strikes = 0; let fmtLeft = fmtRetries; let attempts = 0;
  let used: Usage | undefined;   // 效率计量:换模型 / 格式重问的每次都是真花掉的 token,累加后随结果带出(只带最后一次会低估)
  const spend = (o: Record<string, unknown>): Record<string, unknown> => { used = addUsage(used, o.usage as Usage | undefined); return used ? { ...o, usage: used } : o; };
  for (;;) {
    const out = spend(await once(models[mi])); attempts++;
    const killed = !!(out.watch as { killKind?: string } | undefined)?.killKind;
    if (quota && !killed && (out.status === 'infra' || out.infra)) {
      if (attempts >= total) return { ...out, attempts };
      if (++strikes >= perModel) { mi++; strikes = 0; }
      if (mi >= models.length) return { ...out, attempts };
      continue;
    }
    if (fmtLeft > 0 && !killed && out.status !== 'infra' && !out.infra && !hasJson(out.body)) { fmtLeft--; continue; }
    return { ...out, attempts };
  }
});

/** 复核官一次(只读、与被复核者隔离):名字、产物目录等由 args 给;模型链:节点写了 models 就用节点链,否则用 args.chain(宿主给的,如交叉复核的席位模型),
 *  都没有沿用复核默认链。quota → runReviewer 的每模型额度 / 总次数;output.retries(节点写了才生效)= 解析不出 JSON(非 infra)时再问几次。 */
registerTsDriver('ts.reviewer', async (r, deps) => {
  const x = a(r);
  const req = def({
    name: String(x.name),
    query: r.prompt ?? '',
    module: x.module as string | undefined,
    readRoot: x.readRoot as string | undefined,
    reviewDir: x.reviewDir as string | undefined,
    dumpDir: x.dumpDir as string | undefined,
    timeoutMs: (x.timeoutMs as number | undefined) ?? r.resilience?.timeoutMs,
    chain: r.explicitChain && r.chain?.length ? r.chain : (x.chain as string[] | undefined),
    perModelStrikes: r.resilience?.quota?.perModel,
    maxAttempts: r.resilience?.quota?.total,
    tag: x.tag as string | undefined,
    retryNote: x.retryNote as string | undefined,
    expectKeys: x.expectKeys as string[] | undefined,
  });
  let rv = await deps.runReviewer(req); let attempts = rv.attempts;
  for (let k = 0; k < (r.output?.retries ?? 0) && (rv.json === null || rv.json === undefined) && !rv.infra; k++) {
    rv = await deps.runReviewer(req); attempts += rv.attempts;
  }
  return { json: rv.json, raw: rv.raw, attempts, ...(rv.model ? { model: rv.model } : {}), ...(rv.infra ? { infra: rv.infra } : {}) };
});
