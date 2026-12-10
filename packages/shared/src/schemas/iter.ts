import { z } from 'zod';

// .iter 迭代管线格式。
// 与仓内其它 schema 的 .passthrough() 惯例有意相反:格式文件一律 .strict(),未知键直接拒,
// 好让拼写错 / 版本漂移早暴露,而不是被静默剥离后再算出一个"对不上"的哈希。
// 本文件只管单文件结构;跨字段规则(路由、回环、治理、白名单)在 iter/validate.ts。

export const ITER_FORMAT_VERSION = '0.2.0';

/** 实现引用:spec 只放结构与参数,实现一律在注册表。 */
export const IterRefSchema = z.string().regex(/^registry:\/\/[a-z0-9][\w.\-/]*$/, 'must be registry://<id>');
export const IterIdSchema = z.string().regex(/^[a-zA-Z][\w.-]*$/, 'id must start with a letter and contain only alphanumerics, _ . -');
const Slug = z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be a lowercase slug');

export const ITER_LEVELS = ['M0', 'M1', 'M2', 'M3', 'M4'] as const;
export const IterLevelSchema = z.enum(ITER_LEVELS);
export type IterLevel = z.infer<typeof IterLevelSchema>;

/** 已知制品类;artifact.class 是开放 slug,未知值只告警不拒。 */
export const KNOWN_ARTIFACT_CLASSES = ['code', 'knowledge', 'doc', 'ppt', 'image', 'music', 'iterator'] as const;

// ── 迭代器层:路由、主张节点、检验节点、图 ──────────────────────────────

export const IterRouteSchema = z.union([
  z.object({ to: IterIdSchema, concern: z.boolean().optional(), loop: IterIdSchema.optional(), limit: z.number().int().positive().optional() }).strict(),   // 放行到同图内下一节点(可带关切);loop/limit:命名回流 + 上限(回边糖)
  z.object({ retry: IterIdSchema, loop: IterIdSchema.optional(), limit: z.number().int().positive().optional() }).strict(),                                  // 同图内节点重试
  z.object({ backTo: IterIdSchema, loop: IterIdSchema.optional(), limit: z.number().int().positive().optional() }).strict(),                                 // 打回同图内上游
  z.object({ rotate: z.literal(true) }).strict(),                              // 换模型重跑
  z.object({ escalate: z.enum(['human', 'abort']) }).strict(),
  z.literal('return'),                                                         // 子图完成,交回父节点
  z.literal('done'),                                                           // 本次迭代结束,交给优化器
]);
export type IterRoute = z.infer<typeof IterRouteSchema>;

// 三类节点(runner 层别名:claim=ProduceRunner、check=RouteRunner、store=StoreRunner;见 iter/runners.ts)。
// reads/writes:本节点读写哪些 store 节点(数据访问声明,不铺第二张数据边图)。
export interface IterClaimNode {
  id: string;
  kind: 'claim';
  role: string;
  /** 行为选择:指向注册的 produce runner(agent-produce / sample-minibatch / score / archive-write…);与 check/store 的 impl 对齐。不声明则由宿主按 node.id 派发(过渡)。 */
  impl?: string;
  prompt?: { template: string; slots: string[] };
  skills?: string[];
  models?: { chain: string[] };
  capabilities?: { readOnly?: boolean; network?: boolean; exec?: boolean; probe?: boolean };
  timeoutMs?: number;
  output: { contract: string; claims: string[] };
  subgraph?: IterGraph;
  next?: IterRoute;
  /** 子图以 exhausted(预算耗尽/不收敛)结束时的去向;不声明则照旧上抛终止。用于「② 卡死 → 交 resume」。 */
  onExhausted?: IterRoute;
  reads?: string[];
  writes?: string[];
}

export interface IterCheckNode {
  id: string;
  kind: 'check';
  impl: string;
  params?: Record<string, unknown>;
  /** 参数的"更严"方向:up = 只许变大,down = 只许变小;未声明方向的参数改动在派生时一律拒。 */
  monotone?: Record<string, 'up' | 'down'>;
  on: Record<string, IterRoute>;
  reads?: string[];
  writes?: string[];
}

/** store 节点:命名的持久状态(archive 候选池 / 计数器 / 变量袋);impl 定义其操作。非控制流节点,由邻接节点 reads/writes 访问。 */
export interface IterStoreNode {
  id: string;
  kind: 'store';
  impl: string;
  params?: Record<string, unknown>;
}

/** map 节点(通用并行原语):对 over 指向的集合(运行级 vars 键)每元素跑一遍 body 子图,
 *  结果由 body 自行写入 gather store(逐元素,键=index);claim 式,完成后走 next。M1 concurrency=1 串行。 */
export interface IterMapNode {
  id: string;
  kind: 'map';
  /** 集合来源:运行级 vars 的键名,值须为数组(由 runner/strategy 预置)。 */
  over: string;
  body: IterGraph;
  gather: string;
  concurrency?: number;
  next?: IterRoute;
  reads?: string[];
  writes?: string[];
}

/** agent 节点:LLM 产出(含智能判断:propose/改码/LLM-eval/judge)。= claim 形 + kind'agent' + 可选 inputs(声明读哪些上下文)。 */
export type IterAgentNode = Omit<IterClaimNode, 'kind'> & { kind: 'agent'; inputs?: string[] };
/** run 节点:确定性执行(build/apply/容器/metric/采样)。= claim 形 + kind'run' + 可选 command。 */
export type IterRunNode = Omit<IterClaimNode, 'kind'> & { kind: 'run'; command?: string };
/** 产出类节点(claim 旧名 + agent/run 新切分):解释器都走 produce 分支。 */
export type IterProduceNode = IterClaimNode | IterAgentNode | IterRunNode;

export type IterNode = IterProduceNode | IterCheckNode | IterStoreNode | IterMapNode;
export interface IterGraph { entry: string; nodes: IterNode[] }

const ClaimNodeSchema = z.object({
  id: IterIdSchema,
  kind: z.literal('claim'),
  role: z.string().min(1),
  impl: IterRefSchema.optional(),
  prompt: z.object({ template: IterRefSchema, slots: z.array(z.string()) }).strict().optional(),
  skills: z.array(IterRefSchema).optional(),
  models: z.object({ chain: z.array(z.string().min(1)).min(1) }).strict().optional(),
  capabilities: z.object({
    readOnly: z.boolean(), network: z.boolean(), exec: z.boolean(), probe: z.boolean(),
  }).partial().strict().optional(),
  timeoutMs: z.number().int().positive().optional(),
  output: z.object({ contract: IterIdSchema, claims: z.array(z.string()) }).strict(),
  subgraph: z.lazy(() => IterGraphSchema).optional(),
  next: IterRouteSchema.optional(),
  onExhausted: IterRouteSchema.optional(),
  reads: z.array(IterIdSchema).optional(),
  writes: z.array(IterIdSchema).optional(),
}).strict();

const CheckNodeSchema = z.object({
  id: IterIdSchema,
  kind: z.literal('check'),
  impl: IterRefSchema,
  params: z.record(z.string(), z.unknown()).optional(),
  monotone: z.record(z.string(), z.enum(['up', 'down'])).optional(),
  on: z.record(z.string(), IterRouteSchema),
  reads: z.array(IterIdSchema).optional(),
  writes: z.array(IterIdSchema).optional(),
}).strict();

/** store 节点:持久状态(counter | kv | archive(line|tree|pool)…),impl 定义操作。无控制流出口。 */
const StoreNodeSchema = z.object({
  id: IterIdSchema,
  kind: z.literal('store'),
  impl: IterRefSchema,
  params: z.record(z.string(), z.unknown()).optional(),
}).strict();

/** map 节点:通用并行原语。over=运行级 vars 的数组键;body 对每元素跑一遍;结果 body 写 gather。 */
const MapNodeSchema = z.object({
  id: IterIdSchema,
  kind: z.literal('map'),
  over: z.string().min(1),
  body: z.lazy(() => IterGraphSchema),
  gather: IterIdSchema,
  concurrency: z.number().int().positive().optional(),
  next: IterRouteSchema.optional(),
  reads: z.array(IterIdSchema).optional(),
  writes: z.array(IterIdSchema).optional(),
}).strict();

// agent / run:claim 的执行类型切分(解释器同走 produce)。复用 claim 全字段 + 各自 kind 与可选专属字段。
const AgentNodeSchema = ClaimNodeSchema.extend({ kind: z.literal('agent'), inputs: z.array(z.string()).optional() });
const RunNodeSchema = ClaimNodeSchema.extend({ kind: z.literal('run'), command: z.string().optional() });

export const IterGraphSchema: z.ZodType<IterGraph> = z.object({
  entry: IterIdSchema,
  nodes: z.array(z.discriminatedUnion('kind', [ClaimNodeSchema, AgentNodeSchema, RunNodeSchema, CheckNodeSchema, StoreNodeSchema, MapNodeSchema])).min(1),
}).strict();

/** scheduler.loops:有界回环的显式声明(可视化回流箭头的数据来源之一)。过渡期可选 —— loop 正迁移成「回边带 loop 名/limit」。 */
export const IterSchedulerSchema = z.object({
  loops: z.array(z.object({
    id: IterIdSchema, label: z.string(), from: IterIdSchema, to: IterIdSchema,
    maxIter: z.number().int().positive(),
  }).strict()).optional(),
  retryBudget: z.number().int().nonnegative(),
  backtrackBudget: z.number().int().nonnegative(),
  /** 模型回退链的尝试额度(与阶段/节点重试正交):perModel = 单个模型最多试几次,total = 整条链合计上限。
   *  系统(非 iter)按两者都满足推算每个模型实际试几次(derivePerModelAttempts)。不声明则由运行时旋钮兜底。 */
  modelRetry: z.object({ perModel: z.number().int().positive(), total: z.number().int().positive() }).strict().optional(),
  /** 稳定性层(轮换/看门狗):引用式——iter 只声明"载入哪套实现 + 参数",机制实现在注册表(系统库或自带)。
   *  不声明则不包稳定性(裸调一次,可做消融)。appliesTo 缺省= 包所有 claim 节点的底座调用。 */
  stability: z.object({
    impl: IterRefSchema,
    watchdog: z.object({
      silenceMs: z.number().int().positive().optional(),
      convergenceProbe: z.boolean().optional(),
      killOn: z.array(Slug).optional(),
    }).strict().optional(),
    appliesTo: z.array(z.enum(['claim'])).optional(),
  }).strict().optional(),
  /** 通道/基础设施失败 ≠ 能力失败;键为失败类 slug(no-reply / docker-daemon …),值为处理策略实现。 */
  infra: z.record(Slug, IterRefSchema),
}).strict();

export const IterIteratorSchema = z.object({
  graph: IterGraphSchema,
  scheduler: IterSchedulerSchema,
  contracts: z.record(IterIdSchema, IterRefSchema),
  observability: z.object({ persist: z.array(z.string()) }).strict(),
  environment: z.record(z.string(), IterRefSchema),
}).strict();

// ── 优化器层(元层):在候选之间搜索 ──────────────────────────────────────

export const IterOptimizerSchema = z.object({
  strategy: IterRefSchema,
  // 策略标签(治理据它做一致性判断);算法本身走 strategy 引用。
  selectParent: z.enum(['single-line', 'greedy-rank', 'pareto-weighted', 'thompson-cmp', 'cluster-driven', 'score-child-prop']),
  propose: z.object({
    impl: IterRefSchema,
    inputs: z.array(z.enum(['trajectory', 'feedback-text', 'verdicts', 'archive', 'experience-library', 'clade-stats'])).min(1),
    target: z.enum(['whole', 'round-robin-module', 'attributed-component']),
    clustering: IterRefSchema.optional(),
    /** 提议器能读到的材料;held-out 永远不许出现(validate 检查)。 */
    readScope: z.array(z.enum(['visible', 'parent-diff', 'gold', 'held-out'])).optional(),
  }).strict(),
  accept: z.enum(['absolute-gate', 'relative-to-parent', 'gate-then-relative']),
  sampling: z.enum(['single-mutation', 'same-parent-n', 'independent-n', 'p-by-n']).optional(),
  selection: z.enum(['all-improvements', 'best-improvement', 'top-k']).optional(),
  pool: z.object({ mode: z.enum(['queue', 'pool']) }).strict(),
  archive: z.object({
    shape: z.enum(['line', 'tree']),
    keepRefuted: z.boolean(),
    lineage: z.literal(true),
    frontierByLevel: z.literal(true),
    frontierType: z.enum(['instance', 'objective', 'hybrid', 'cartesian']).optional(),
    cladeFitness: z.boolean().optional(),
  }).strict(),
  merge: z.object({ impl: IterRefSchema, maxTimes: z.number().int().nonnegative() }).strict().optional(),
  phases: z.array(z.object({ id: IterIdSchema, surface: z.array(z.string()).min(1) }).strict()).optional(),
  searchSpace: z.record(z.string(), z.object({
    values: z.array(z.unknown()).min(1), minBlock: IterRefSchema,
  }).strict()).optional(),
  evalStages: z.array(z.object({
    name: IterIdSchema,
    tasks: z.enum(['minibatch', 'train', 'pareto', 'holdout']),
    size: z.number().int().positive().optional(),
    materialize: IterLevelSchema,
    promoteIf: z.enum(['beats-parent', 'passes-gate', 'always']),
    terminal: z.boolean().optional(),
  }).strict()).min(1),
  /** 策略专属旋钮(非门控,可进 editable):DGM 的 selfimproveSize、GEPA 的 acceptEqual 等。 */
  params: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional(),
}).strict();

// ── 横切段 ──────────────────────────────────────────────────────────────

export const IterFitnessSchema = z.object({
  score: IterRefSchema,
  perInstance: z.literal(true),                  // 必须给逐实例向量(Pareto 的定义域),不允许只给均值
  feedback: IterRefSchema.nullable(),            // μ_f 文本反馈
  cost: z.object({ term: IterRefSchema, weight: z.number().nonnegative() }).strict().optional(),
  dims: z.array(z.object({
    name: z.string().min(1),
    role: z.enum(['objective', 'constraint', 'diagnostic']),
    /** 该维由确定性判据还是 judge 给出;未标视同 judge(软评测判定从严,validate 检查)。 */
    source: z.enum(['deterministic', 'judge']).optional(),
  }).strict()).min(1),
}).strict();

export const IterTaskSuiteSchema = z.object({
  train: IterRefSchema,
  pareto: IterRefSchema.optional(),
  holdout: z.object({ ref: IterRefSchema, sealed: z.literal(true) }).strict().optional(),
  seed: z.number().int(),
}).strict();

export const IterBudgetSchema = z.object({
  primaryUnit: z.enum(['rollouts', 'llmCalls', 'tokens', 'usd', 'wallClockSec', 'buildCount']),
  caps: z.record(z.string(), z.number().positive()),
}).strict();

export const IterMaterializationSchema = z.object({
  levels: z.array(z.object({ level: IterLevelSchema, meaning: z.string().min(1) }).strict()).min(1),
  route: IterRefSchema,                          // 选档必须是确定性函数,不许模型下结论
  acceptMin: IterLevelSchema,
}).strict();

export const IterEvaluatorSchema = z.object({
  ref: IterRefSchema,
  kind: z.enum(['deterministic', 'judge', 'mixed']),
  frozen: z.literal(true),
}).strict();

const GOV_SWITCHES = ['reviewerIsolation', 'holdoutSealed', 'gapGate', 'hardPrereqs', 'humanGate'] as const;

export const IterGovernanceSchema = z.discriminatedUnion('profile', [
  z.object({
    profile: z.literal('product'),
    reviewerIsolation: z.literal(true),
    holdoutSealed: z.literal(true),
    gapGate: z.object({ max: z.number().min(0) }).strict(),
    /** 确定性硬前置门:引用 iterator 图里检验节点的 id。 */
    hardPrereqs: z.array(IterIdSchema),
    humanGate: z.enum(['none', 'on-accept', 'on-merge']),
  }).strict(),
  z.object({
    profile: z.literal('research'),              // 研究档:可关治理做消融,产物带 ungoverned
    disabled: z.array(z.enum(GOV_SWITCHES)),
  }).strict(),
]);

/** JSON Pointer 白名单;`*` 精确匹配一个路径段,不支持递归通配。 */
export const IterEditableSchema = z.array(z.string().regex(/^(\/([\w-]+|\*))+$/, 'must be a JSON Pointer; * matches a single segment only'));

/** 运行这个 iter 需要人或 agent 提供的字段(0.2.0 起)。载入后在控制台显示成表单,agent 可问人或探测后回填。
 *  flag:非代码管线的策略按 `--<flag> <值>` 拼进任务参数;代码管线由控制台映射成 S1 请求字段。 */
export const ITER_INPUT_KINDS = ['text', 'string', 'command', 'path', 'number'] as const;
export const IterInputSchema = z.object({
  id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/, 'input id must start with a letter and contain only alphanumerics and underscores'),
  label: z.string().min(1),
  kind: z.enum(ITER_INPUT_KINDS),
  required: z.boolean().optional(),
  default: z.union([z.string(), z.number()]).optional(),
  detect: z.string().optional(),              // 给 agent 的探测提示(从哪能找到这个值)
  flag: z.string().regex(/^--[a-z][a-z0-9-]*$/).optional(),
}).strict();
export type IterInput = z.infer<typeof IterInputSchema>;

export const IterSchema = z.object({
  formatVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  meta: z.object({
    id: IterIdSchema,
    name: z.string().min(1),
    description: z.string().optional(),
    author: z.string().optional(),
    intents: z.array(z.string().min(1)),         // 意图路由用的触发描述
    /** 界面语言的英文版本(可选):缺了回落到中文,再回落到 id。只影响展示,不参与路由 */
    nameEn: z.string().min(1).optional(),
    descriptionEn: z.string().optional(),
    intentsEn: z.array(z.string().min(1)).optional(),
    /** 用途:`use` = 载入后跑一遍(缺省);`evolve` = 进化器,载入后多代提议 + 评测 + 择优,产出可固化的派生 iter。 */
    role: z.enum(['use', 'evolve']).optional(),
  }).strict(),
  lineage: z.object({
    parentId: IterIdSchema,
    parentVersion: z.string(),
    parentHash: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 hex'),
    ungoverned: z.boolean().optional(),          // 污点:链上有研究档即为 true,派生必须继承
  }).strict().optional(),
  artifact: z.object({ class: Slug, target: IterRefSchema, materializer: IterRefSchema }).strict(),
  iterator: IterIteratorSchema,
  // 过渡期:optimizer 将逐步迁成外环图节点(见 iter-runner-abstraction doc);为避免现阶段跨包 TS 大面积改动,暂保持必填。
  optimizer: IterOptimizerSchema,
  fitness: IterFitnessSchema,
  taskSuite: IterTaskSuiteSchema,
  budget: IterBudgetSchema,
  materialization: IterMaterializationSchema,
  evaluator: IterEvaluatorSchema,
  governance: IterGovernanceSchema,
  editable: IterEditableSchema,
  inputs: z.array(IterInputSchema).optional(),
  // 控制台右栏想展示哪些面板(从固定词表里选);不声明则按 artifact.class 兜底(见 consolePanels)。
  console: z.object({
    panels: z.array(z.enum(['run', 'progress', 'files', 'diff', 'iter'])).min(1),
  }).strict().optional(),
}).strict();

export type Iter = z.infer<typeof IterSchema>;
