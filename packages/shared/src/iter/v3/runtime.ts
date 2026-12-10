// 0.3 运行时契约:端口、runner 注册表、store / prompt / parser 注册表。
// 所有副作用都走端口(llm / session / exec / random / now);录制与回放在端口上统一做(recorder.ts)。

export interface ChatMessage { role: string; content: string }
export interface LlmRequest {
  model: string;
  /** 回退链(resilience 用);第一个等于 model。 */
  chain?: string[];
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: string[];
}
export interface AttemptInfo { model: string; ok: boolean; failure?: string; ms?: number; /** 失败子类(识别器给的标签,如 refusal / gateway);只用于统计,不改大类语义 */ sub?: string }
export interface LlmResponse { text: string; model: string; attempts?: AttemptInfo[] }

/** 端口:节点执行时唯一允许的副作用入口。每次调用按(节点路径, 端口, 序号)录制。 */
export interface Ports {
  llm(req: LlmRequest): Promise<LlmResponse>;
  /** 带工具的多轮会话(coding-agent backend);整段会话的结果算一次外部输入。 */
  session(req: { driver: string; [k: string]: unknown }): Promise<unknown>;
  /** 执行环境调用(跑测试、构建、探针、外部工具);结果算外部输入。 */
  exec(kind: string, req: unknown): Promise<unknown>;
  /** 随机抽取:dist 是抽取前的候选集 / 权重(用于分布比对),draw 真正抽;回放时注入录下的结果。 */
  random<T>(name: string, dist: unknown, draw: () => Promise<T> | T): Promise<T>;
  now(): number;
}

export interface StoreHandle {
  /** 后端相关的操作,按名调用(counter: get/add/set;kv: get/set/all;archive: append/list/get/update/size;rng: …)。 */
  op(name: string, ...args: unknown[]): unknown;
  snapshot(): unknown;
  restore(s: unknown): void;
  version(): number;
}

export interface NodeCtx {
  /** 节点完整路径(如 `T1/T3/S(C)/produce`,over 份带 `[i]`)。 */
  path: string;
  ports: Ports;
  /** 本节点 reads/writes 声明的 store。 */
  stores: Record<string, StoreHandle>;
  config: Record<string, unknown>;
  /** iter 引用文件的文本(`file:` 引用串 → 文本);载入时读入。 */
  files?: Record<string, string>;
  /** 本节点生效的策略(顶层 → subgraph → 节点逐级合并后)。 */
  policy?: import('./schema.js').V3Policy;
  /** agent 节点的驱动参数(args 按作用域取值后)。 */
  args?: Record<string, unknown>;
  /** 当前所在作用域可读的取值(供 runner 自己按路径取)。 */
  get(path: string): unknown;
  emit(ev: Record<string, unknown>): void;
}

export const RUN_CATEGORY_SET = new Set(['materialize', 'exec', 'score', 'operator']);
export interface RunRunner {
  category: 'materialize' | 'exec' | 'score' | 'operator';
  version?: string;
  /** 只做单步:输入 → 结果对象(写进 vars[节点id])。不能在内部调用别的节点。 */
  run(inputs: Record<string, unknown>, ctx: NodeCtx): Promise<Record<string, unknown>> | Record<string, unknown>;
}

const RUNNERS = new Map<string, RunRunner>();
const baseRef = (ref: string) => ref.replace(/@[^/]*$/, '');
export function registerRun(ref: string, r: RunRunner): void {
  if (!RUN_CATEGORY_SET.has(r.category)) throw new Error(`run runner ${ref} has an invalid category ${r.category}`);
  RUNNERS.set(baseRef(ref), r);
}
export function resolveRun(ref: string): RunRunner | undefined { return RUNNERS.get(baseRef(ref)); }
export function runCategoryOf(ref: string): string | undefined { return resolveRun(ref)?.category; }
export function __clearRunRunners(): void { RUNNERS.clear(); }

/** 执行档注册表:档名 → 宿主给的执行权限(Bash 全开 / 命令白名单)。宿主在启动时注册;iter 只写档名。 */
export interface ExecTier { bash: 'all' | string[]; note?: string }
const EXEC_TIERS = new Map<string, ExecTier>();
export function registerExecTier(name: string, t: ExecTier): void { EXEC_TIERS.set(name, t); }
export function resolveExecTier(name: string): ExecTier | undefined { return EXEC_TIERS.get(name); }
export function __clearExecTiers(): void { EXEC_TIERS.clear(); }

/** prompt 模板注册表:template 写 registry://prompt/… 时从这里取原文。 */
const PROMPTS = new Map<string, string>();
export function registerPrompt(ref: string, text: string): void { PROMPTS.set(ref, text); }
export function resolvePrompt(ref: string): string | undefined { return PROMPTS.get(ref); }

/** 输出解析器:确定性函数(原始文本 → 解析结果);解析失败抛错触发格式重试。 */
export type Parser = (raw: string, ctx: { inputs: Record<string, unknown> }) => unknown | Promise<unknown>;
const PARSERS = new Map<string, Parser>();
export function registerParser(ref: string, p: Parser): void { PARSERS.set(ref, p); }
export function resolveParser(ref: string): Parser | undefined { return PARSERS.get(ref); }

/** 自定义 store 后端实现(须实现同一后端接口)。 */
export type StoreFactory = (params: Record<string, unknown>) => StoreHandle;
const STORES = new Map<string, StoreFactory>();
export function registerStoreImpl(ref: string, f: StoreFactory): void { STORES.set(ref, f); }
export function resolveStoreImpl(ref: string): StoreFactory | undefined { return STORES.get(ref); }

/** legacy check(过渡):旧式判定函数,返回路由键。 */
export type LegacyCheck = (params: Record<string, unknown>, ctx: NodeCtx) => Promise<string> | string;
const LEGACY = new Map<string, LegacyCheck>();
export function registerLegacyCheck(ref: string, f: LegacyCheck): void { LEGACY.set(ref, f); }
export function resolveLegacyCheck(ref: string): LegacyCheck | undefined { return LEGACY.get(ref); }
