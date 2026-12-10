import { z } from 'zod';
import {
  IterGovernanceSchema, IterEditableSchema, IterInputSchema, IterFitnessSchema,
  IterTaskSuiteSchema, IterBudgetSchema, IterEvaluatorSchema,
} from '../../schemas/iter.js';

// iter 格式 v0.3 的图层。
// 与 0.2 的区别:节点 = agent / run / check / store / subgraph(claim / map 删除);边 = to / return / done / escalate;
// 只有 run 有 impl;check 的判定方式内置(route-on / rule / limit / budget,过渡期 legacy);稳定性合并成 policies.resilience。
// 0.2 文件不受影响(旧 schema 与旧解释器保留);0.2 → 0.3 由 convert.ts 转换。

export const ITER_V3_VERSION = '0.3.0';

const Id = z.string().regex(/^[a-zA-Z][\w.-]*$/, 'id must start with a letter and contain only letters, digits, _ . -');
const Ref = z.string().regex(/^registry:\/\/[a-z0-9][\w.\-/@]*$/, 'must be registry://<id>[@version]');
/** 进化器新建的 runner:iter 目录下的代码文件(TS / Python),载入时读入并记哈希,在隔离环境里执行(fileRunner.ts)。 */
export const FILE_RUNNER_RE = /^file:[\w./-]+\.(ts|mts|py)$/;
const FileRunnerRef = z.string().regex(FILE_RUNNER_RE, 'file: runner must be file:<relative path>.ts|.mts|.py');
/** file: runner 只能是纯计算(要碰外部世界的 exec / materialize 仍走注册的 runner)。 */
export const FILE_RUNNER_CATEGORIES = ['operator', 'score'] as const;
/** 取值路径:`节点id.字段…`(读本层或外层 vars)、`config.x`(subgraph 的 config)、`item` / `index`(over 当前元素)、`task.x`(任务输入)。 */
const Path = z.string().min(1);

// ── 边 ────────────────────────────────────────────────────────────────
/** return 可附带写回父图的结果(status 等);它不是路由键,父图由 check 读 vars[subgraph节点id] 分支。 */
export const V3ReturnSchema = z.object({
  return: z.object({
    status: z.string().optional(),
    /** 额外写回的字段:值为路径(读当前作用域)或字面量({ lit: … })。 */
    set: z.record(z.string(), z.union([Path, z.object({ lit: z.unknown() }).strict()])).optional(),
  }).strict(),
}).strict();

export const V3RouteSchema = z.union([
  z.object({ to: Id, loop: Id.optional(), limit: z.number().int().positive().optional(), concern: z.boolean().optional() }).strict(),
  z.literal('return'),
  V3ReturnSchema,
  z.literal('done'),
  z.object({ escalate: z.enum(['human', 'abort']) }).strict(),
]);
export type V3Route = z.infer<typeof V3RouteSchema>;

// ── 策略(policy):包住节点执行,顶层 → subgraph → 节点逐级覆盖 ─────────────
export const FAILURE_CLASSES = ['channel', 'env', 'timeout'] as const;
export const RESILIENCE_ACTIONS = ['same-model-retry', 'next-model', 'retry-then-stop', 'stop'] as const;
export const V3ResilienceSchema = z.object({
  impl: Ref.optional(),                                        // 默认 registry://resilience/watchdog-rotate
  actions: z.record(z.enum(FAILURE_CLASSES), z.enum(RESILIENCE_ACTIONS)).optional(),
  quota: z.object({ perModel: z.number().int().positive().optional(), total: z.number().int().positive().optional() }).strict().optional(),
  liveness: z.object({
    silenceMs: z.number().int().positive().optional(),         // 无进展多久拉复核官探活
    convergeMs: z.number().int().nonnegative().optional(),     // 跑多久仍没结论拉复核官判收敛(0 = 不探)
    stormPolls: z.number().int().positive().optional(),        // 连续几次报错上涨判限流风暴
    pollMs: z.number().int().positive().optional(),            // 看门狗轮询间隔
    convergenceProbe: z.boolean().optional(),
    killOn: z.array(z.string()).optional(),
    judge: z.boolean().optional(),                             // LLM 判活;开了要随所属 agent 调用一起录
  }).strict().optional(),
  timeoutMs: z.number().int().positive().optional(),
}).strict();
export type V3Resilience = z.infer<typeof V3ResilienceSchema>;

/** 执行档:`true` = topic 默认档,`false` = 不给执行,`{allow}` = 只给这些系统注册的执行档(档名由宿主解析,iter 里不出现命令)。 */
export const V3ExecSchema = z.union([z.boolean(), z.object({ allow: z.array(z.string().min(1)).min(1) }).strict()]);
export type V3Exec = z.infer<typeof V3ExecSchema>;
export const V3CapabilitiesSchema = z.object({
  readOnly: z.boolean(), network: z.boolean(), exec: V3ExecSchema, probe: z.boolean(),
}).partial().strict();

export const V3PolicySchema = z.object({
  resilience: V3ResilienceSchema.optional(),
  capabilities: V3CapabilitiesSchema.optional(),
}).strict();
export type V3Policy = z.infer<typeof V3PolicySchema>;

// ── over:逐项执行(叶子节点或 subgraph 节点都可带) ─────────────────────────
export const V3OverSchema = z.object({
  items: Path,                                                 // 取集合的路径,值须为数组
  concurrency: z.number().int().positive().optional(),         // 默认 1(串行)
  join: z.enum(['all', 'first-k', 'quorum', 'timeout']).optional(),   // 默认 all
  k: z.number().int().positive().optional(),                   // first-k 的 k
  timeoutMs: z.number().int().positive().optional(),           // join=timeout 的总时长
  itemTimeoutMs: z.number().int().positive().optional(),       // 单份超时 → 该份 status=timeout
  order: z.enum(['index', 'completion']).optional(),           // 默认 index;completion 时完成顺序作为外部输入录下
  gather: Id.optional(),                                       // 结果另写进这个 store(键 = 下标)
}).strict();
export type V3Over = z.infer<typeof V3OverSchema>;

// ── check 的判定方式 ─────────────────────────────────────────────────────
/** 声明式条件表达式:只读 vars / config / item / task,确定性求值。 */
export type V3Expr =
  | { var: string }
  | { lit: unknown }
  | { op: 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le' | 'in' | 'and' | 'or' | 'not' | 'exists' | 'len' | 'sum' | 'add' | 'sub' | 'mul' | 'max' | 'min'; args: V3Expr[] };
export const V3ExprSchema: z.ZodType<V3Expr> = z.lazy(() => z.union([
  z.object({ var: Path }).strict(),
  z.object({ lit: z.unknown() }).strict(),
  z.object({
    op: z.enum(['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'in', 'and', 'or', 'not', 'exists', 'len', 'sum', 'add', 'sub', 'mul', 'max', 'min']),
    args: z.array(V3ExprSchema),
  }).strict(),
])) as z.ZodType<V3Expr>;

const CheckBase = {
  id: Id,
  kind: z.literal('check'),
  on: z.record(z.string(), V3RouteSchema),
  reads: z.array(Id).optional(),
  writes: z.array(Id).optional(),
};
const CheckRouteOn = z.object({ ...CheckBase, eval: z.literal('route-on'), var: Path,
  map: z.record(z.string(), z.string()).optional(), default: z.string().optional() }).strict();
const CheckRule = z.object({ ...CheckBase, eval: z.literal('rule'),
  rules: z.array(z.object({ when: V3ExprSchema, key: z.string() }).strict()), default: z.string() }).strict();
/** limit:读计数 store,未超 → 'under',超了 → 'over';可选 increment=每次求值先 +1。 */
const CheckLimit = z.object({ ...CheckBase, eval: z.literal('limit'), counter: Id, max: z.union([z.number().int().nonnegative(), Path]),
  increment: z.boolean().optional() }).strict();
/** budget:读一个数值(路径或 store),与 max 比;未用尽 → 'has',用尽 → 'exhausted'。 */
const CheckBudget = z.object({ ...CheckBase, eval: z.literal('budget'), used: Path, max: z.union([z.number().nonnegative(), Path]) }).strict();
/** 过渡:引用旧 RouteRunner;进化器不能新增(validate 警告)。 */
const CheckLegacy = z.object({ ...CheckBase, eval: z.literal('legacy'), impl: Ref, params: z.record(z.string(), z.unknown()).optional() }).strict();
// TS 侧的 check 节点类型(逐种写出,便于解释器收窄)
export type V3CheckNode = { id: string; kind: 'check'; on: Record<string, V3Route>; reads?: string[]; writes?: string[] } & (
  | { eval: 'route-on'; var: string; map?: Record<string, string>; default?: string }
  | { eval: 'rule'; rules: { when: V3Expr; key: string }[]; default: string }
  | { eval: 'limit'; counter: string; max: number | string; increment?: boolean }
  | { eval: 'budget'; used: string; max: number | string }
  | { eval: 'legacy'; impl: string; params?: Record<string, unknown> });
export const V3CheckNodeSchema = z.discriminatedUnion('eval', [CheckRouteOn, CheckRule, CheckLimit, CheckBudget, CheckLegacy]);

// ── agent / run / store / subgraph ─────────────────────────────────────────
const Inputs = z.record(z.string(), z.union([Path, z.object({ lit: z.unknown() }).strict()]));
const Common = {
  id: Id,
  reads: z.array(Id).optional(),
  writes: z.array(Id).optional(),
  policy: V3PolicySchema.optional(),
};

/** agent:调 LLM;行为全在 config,不选 runner。backend 决定执行方式。 */
export const V3AgentNodeSchema = z.object({
  ...Common,
  kind: z.literal('agent'),
  backend: z.enum(['llm', 'coding-agent', 'candidate']),
  role: z.string().optional(),
  /** 请求模板:registry:// 引用,或内联文本({{slot}} 占位);messages 形式见 render.ts。 */
  /** 请求模板:内联文本({{slot}} 占位)、registry:// 引用,或 `file:<相对路径>`(相对 iter 文件所在目录,载入时读入并记哈希)。
   *  skills:技能文本文件,按顺序拼进系统提示(llm)或追加系统提示(coding-agent)。
   *  partials:模板里 `{{>名字}}` 引入的子模板文件(在当前上下文里渲染),如多段共用的阶段正文、写在 skill 文件里的规则。 */
  prompt: z.object({
    template: z.string().min(1),
    system: z.string().optional(),
    skills: z.array(z.string().regex(/^file:/, 'skill must be a file: reference')).optional(),
    partials: z.record(z.string().regex(/^[\w-]+$/), z.string().regex(/^file:/, 'partial must be a file: reference')).optional(),
  }).strict().optional(),
  /** 槽位取值:slot → 路径 / 字面量。 */
  inputs: Inputs.optional(),
  output: z.object({
    /** text(原样)/ json / registry:// 解析器引用。 */
    parser: z.string().optional(),
    retries: z.number().int().nonnegative().optional(),
  }).strict().optional(),
  models: z.object({ chain: z.array(z.string().min(1)).min(1) }).strict().optional(),
  sampling: z.object({ temperature: z.number().optional(), maxTokens: z.number().int().positive().optional() }).strict().optional(),
  tools: z.array(z.string()).optional(),
  /** coding-agent 会话:fresh(默认,每次新开,不带 conversationId)/ reuse(续接上一次的会话;会话 id 存在 store 里,键 `<节点id>.conversationId`,store 必填且须列在 writes)。 */
  session: z.object({ mode: z.enum(['fresh', 'reuse']), store: Id.optional() }).strict().optional(),
  /** coding-agent 后端用哪个会话驱动(宿主注册;缺省 'coding-agent')。如 Touchstone 的 'ts.agent'(编码 agent)、'ts.reviewer'(复核官)。 */
  driver: z.string().regex(/^[a-z][\w.-]*$/).optional(),
  /** 交给驱动的参数(不进模板):路径或字面量,按作用域取值。如复核名、产物目录、工作目录。 */
  args: Inputs.optional(),
  over: V3OverSchema.optional(),
  next: V3RouteSchema.optional(),
}).strict();

/** run:确定性执行;只有它引用注册的 runner,且必须声明类别。 */
export const RUN_CATEGORIES = ['materialize', 'exec', 'score', 'operator'] as const;
/** run 节点的 runner 沙箱能力声明(仅 file: runner 由宿主执行时生效)。默认拒绝一切:不给网络、不给凭据。 */
export const V3RunnerSandboxSchema = z.object({
  /** 允许调用模型:经宿主 LLM 网关转发,凭据不进沙箱;字符串 = 强制使用的模型名 */
  llm: z.union([z.boolean(), z.string()]).optional(),
  /** 允许出网(关闭网络命名空间隔离) */
  net: z.boolean().optional(),
  /** 声明需要工具(注入 SANDBOX_TOOLS=1;工具能力由宿主定义) */
  tools: z.boolean().optional(),
  /** 注入额外环境变量(值会进入沙箱,只放可信内容) */
  env: z.record(z.string(), z.string()).optional(),
}).strict();
export type V3RunnerSandbox = z.infer<typeof V3RunnerSandboxSchema>;

export const V3RunNodeSchema = z.object({
  ...Common,
  kind: z.literal('run'),
  category: z.enum(RUN_CATEGORIES),
  impl: z.union([Ref, FileRunnerRef]),
  role: z.string().optional(),
  inputs: Inputs.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  sandbox: V3RunnerSandboxSchema.optional(),
  over: V3OverSchema.optional(),
  next: V3RouteSchema.optional(),
}).strict();

export const STORE_BACKENDS = ['counter', 'kv', 'archive', 'rng'] as const;
export const V3StoreNodeSchema = z.object({
  id: Id,
  kind: z.literal('store'),
  backend: z.enum(STORE_BACKENDS),
  /** 自定义实现(须实现同一后端接口);不写用内置。 */
  impl: Ref.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
}).strict();

/** subgraph:结构节点,进入即跑子图(开新作用域);不挂 runner。 */
export const V3SubgraphNodeSchema = z.object({
  id: Id,
  kind: z.literal('subgraph'),
  role: z.string().optional(),
  graph: z.lazy(() => V3GraphSchema).optional(),
  template: Id.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  over: V3OverSchema.optional(),
  policies: V3PolicySchema.optional(),
  next: V3RouteSchema.optional(),
  onExhausted: V3RouteSchema.optional(),
  reads: z.array(Id).optional(),
  writes: z.array(Id).optional(),
}).strict();

export type V3AgentNode = z.infer<typeof V3AgentNodeSchema>;
export type V3RunNode = z.infer<typeof V3RunNodeSchema>;
export type V3StoreNode = z.infer<typeof V3StoreNodeSchema>;

// ── 具名门禁定义(iterator.gates,doc R2b.1):宿主算事实,判据 / 结果标记 / 打回文字在这里 ──────────
/** 一条规则:`when` 与 rule check 同一套表达式;事实名直接写(`{var:"diffNonEmpty"}`),阈值写 `params.x` / `iter.x`。
 *  needs:求值前要先算出的事实组(宿主给的懒加载组,保证代价高的事实只在用到时算)。 */
/**
 * 门禁规则。求值顺序:加载 needs → guard(为假则跳过本条,thenNeeds 不加载)→ 加载 thenNeeds → when。
 * guard / thenNeeds 让"只在原代码会算的时候才算"的事实组(如按条件才抽的随机数)保持原来的抽取次序。
 */
export const V3GateRuleSchema = z.object({ when: V3ExprSchema, key: z.string().min(1), needs: z.array(z.string().min(1)).optional(),
  guard: V3ExprSchema.optional(), thenNeeds: z.array(z.string().min(1)).optional() }).strict();
export const V3GateOutcomeSchema = z.object({
  ok: z.boolean().optional(),
  /** 字面结果标记(hardFact / soft / backTo …),原样并进结果。 */
  mark: z.record(z.string(), z.unknown()).optional(),
  /** 从事实取值的结果字段:字段 → 路径(值为 undefined 时不写)。 */
  from: z.record(z.string(), Path).optional(),
  needs: z.array(z.string().min(1)).optional(),
}).strict();
export const V3GateDefSchema = z.object({
  /** first(默认):取第一条为真的规则;all:每条为真的规则各出一项。 */
  mode: z.enum(['first', 'all']).optional(),
  /** 派生值:按书写顺序求值并入事实(后面的可引用前面的),规则、结果、模板都能用;复合判断(如"验收标准全过时用例降为参考")写这里,模板据它出文字。 */
  derive: z.record(z.string(), V3ExprSchema).optional(),
  rules: z.array(V3GateRuleSchema),
  default: z.string().min(1),
  outcomes: z.record(z.string(), V3GateOutcomeSchema),
  /** 打回文字:`file:` 模板,按 `<!-- key: 键 -->` 分段,`<!-- part: 名 -->` 是共用子模板。 */
  template: z.string().regex(/^file:/, 'gate template must be a file: reference').optional(),
  /** 本门禁的阈值(规则与模板里写 params.x)。 */
  params: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type V3GateDef = z.infer<typeof V3GateDefSchema>;
export interface V3SubgraphNode {
  id: string; kind: 'subgraph'; role?: string; graph?: V3Graph; template?: string;
  config?: Record<string, unknown>; over?: V3Over; policies?: V3Policy;
  next?: V3Route; onExhausted?: V3Route; reads?: string[]; writes?: string[];
}
export type V3Node = V3AgentNode | V3RunNode | V3CheckNode | V3StoreNode | V3SubgraphNode;
export interface V3Graph { entry: string; nodes: V3Node[] }

export const V3NodeSchema: z.ZodType<V3Node> = z.lazy(() => z.union([
  V3AgentNodeSchema, V3RunNodeSchema, V3CheckNodeSchema, V3StoreNodeSchema, V3SubgraphNodeSchema,
])) as z.ZodType<V3Node>;

export const V3GraphSchema: z.ZodType<V3Graph> = z.lazy(() => z.object({
  entry: Id,
  nodes: z.array(V3NodeSchema).min(1),
}).strict()) as z.ZodType<V3Graph>;

// ── 整份 0.3 文件 ────────────────────────────────────────────────────────

export const V3IterSchema = z.object({
  formatVersion: z.literal(ITER_V3_VERSION),
  meta: z.object({
    id: Id, name: z.string().min(1), description: z.string().optional(), author: z.string().optional(),
    intents: z.array(z.string().min(1)),
    /** 界面语言的英文版本(可选):缺了回落到中文,再回落到 id。只影响展示,不参与路由 */
    nameEn: z.string().min(1).optional(), descriptionEn: z.string().optional(), intentsEn: z.array(z.string().min(1)).optional(),
    /** 这份 iter 原本出自哪套算法(说明用,运行时不分派)。 */
    origin: z.string().optional(),
    /** 用途:`use` = 载入后跑一遍(缺省);`evolve` = 进化器,载入后多代提议 + 评测 + 择优,产出可固化的派生 iter。 */
    role: z.enum(['use', 'evolve']).optional(),
  }).strict(),
  lineage: z.object({
    parentId: Id, parentVersion: z.string(), parentHash: z.string().regex(/^[0-9a-f]{64}$/),
    ungoverned: z.boolean().optional(),
  }).strict().optional(),
  artifact: z.object({ class: z.string().regex(/^[a-z][a-z0-9-]*$/), target: Ref, materializer: Ref.optional() }).strict(),
  iterator: z.object({
    graph: V3GraphSchema,
    /** 可复用的子图模板(subgraph 节点用 template 引用;每个引用处各实例化一份)。 */
    templates: z.record(Id, V3GraphSchema).optional(),
    /** 具名 agent 定义(doc R2.1):宿主函数深处的模型调用按名字取这里的配置(prompt 文件、policy、models、driver),
     *  经 iterV3.agentCall 发出;与 agent 节点同形(id 写成与键相同,不写 next)。 */
    agents: z.record(Id, V3AgentNodeSchema).optional(),
    /** 具名门禁定义(doc R2b.1):宿主在原位置调 iterV3.gateCall(名字, 事实),判据、结果标记、打回文字取自这里。 */
    gates: z.record(Id, V3GateDefSchema).optional(),
    policies: V3PolicySchema.optional(),
    /** 顶层行为开关(约定 4:runner 不读环境变量,开关一律写这里或节点 config)。 */
    config: z.record(z.string(), z.unknown()).optional(),
  }).strict(),
  fitness: IterFitnessSchema.optional(),
  taskSuite: IterTaskSuiteSchema.optional(),
  budget: IterBudgetSchema.optional(),
  evaluator: IterEvaluatorSchema.optional(),
  governance: IterGovernanceSchema,
  /** 允许改的部分:JSON Pointer(* 只匹配单段;覆盖其下所有子路径),或 `file:<glob>`(iter 引用的文本文件,* 段内、** 跨段)。 */
  editable: z.array(z.union([IterEditableSchema.element, z.string().regex(/^file:[\w./*-]+$/, 'file: glob')])),
  inputs: z.array(IterInputSchema).optional(),
}).strict();
export type V3Iter = z.infer<typeof V3IterSchema>;
