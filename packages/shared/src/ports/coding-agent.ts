import type { SandboxProfile } from '../adapters/sandbox/profile.js';
// P1 CodingAgent —— 推理/改码引擎端口(制品无关命名: 未来产出的是"制品上一次可回滚改动")。

/** 归一化的底座事件(coding agent 日志的信号源)。 */
export interface AgentEvent {
  /** 宿主时钟(ms)。 */
  at: number;
  kind: 'started' | 'tool' | 'tool_output' | 'message' | 'reasoning' | 'usage' | 'error' | 'done' | 'other';
  /** tool=命令原文;message/reasoning=文本;error=报错原文。 */
  text?: string;
  /** 会话 id(started 事件带)。 */
  sessionId?: string;
}

/** infra 失败分类: 这几类都不是"模型/代码问题",不应消耗返工轮数。
 *  `content-filter` = 供应商侧内容安全拦截(如 OpenAI「flagged for possible cybersecurity risk」):
 *  同一份输入时拦时不拦(实测同一 prompt 4 次里 2 次被拦),既不是我们的 prompt 写错,
 *  也不该把模型拉进 deadModels 黑名单 —— 处置是同模型再试一次、仍不行就换下一档。 */
export interface AgentInfraFailure {
  /** refusal = 有回复但只是拒答标记(如 `<<<REFUSED>>>`),不是一次正常产出;与 content-filter 同属通道失败。 */
  /** context-limit = 会话上下文用量达到上限(或底座开始自动压缩),宿主停掉进程,交给稳定性实现做交接。 */
  kind: 'spawn' | 'auth' | 'gateway' | 'no-reply' | 'content-filter' | 'refusal' | 'context-limit';
  detail: string;
}

/** 交互式调用的流式增量:start=新开一段(思考块 / 文本块),text=这一段追加的字 */
export interface AgentDelta { kind: 'thinking' | 'text'; text: string; start?: boolean }

export interface AgentRunInput {
  query: string;
  /** 底座除 cwd 外还要能读的目录(claude-code `--add-dir`):如阶段产物目录 —— 新对话按路径读历次报告时,沙箱默认只放开 cwd */
  extraDirs?: string[];
  cwd?: string;
  model?: string;
  timeoutMs?: number;
  retry?: number;
  appendSystemPrompt?: string;
  container?: string;
  /** adapter 专属透传(后端地址等);制品泛化时下沉到 adapter 内部。 */
  httpHost?: string;
  /** 续接已有会话(② 阶段机 A→F 单会话多轮的前提)。 */
  conversationId?: string;
  /** 本次调用的业务标签(阶段名),供控制台把滚动日志归到对应阶段。 */
  tag?: string;
  /** 上下文守卫:会话上下文用量(输入 + 缓存 + 输出 token)达到 maxTokens,或底座发出自动压缩事件时,停掉进程并返回 infra context-limit。目前只对 claude-code 生效 */
  contextGuard?: { maxTokens: number };
  /** 只读会话: reviewer 用(复核者不得改被复核代码)。 */
  readOnly?: boolean;
  /**
   * 网络总开关。默认关 —— codex 的 `workspace-write` 沙箱用 seccomp 拦 `connect()` 来实现"无网络",
   * 而 Docker 客户端走 unix socket 也要 `connect()`,于是被一起挡掉(实测:socket 文件可见、沙箱内就是
   * uid 0,但 `curl --unix-socket .../_ping` 直接失败;`writable_roots` 是文件系统层旋钮,抬不动 seccomp)。
   * 开启后底座才能 `docker exec` 操 base/candidate 两个容器。
   * 注意这同时放通**对外网络**(seccomp 没有更细粒度),所以只在确实需要操容器的调用上开。
   * 文件写入范围不受影响:仍限 workdir + /tmp,底座改不到 harness 自己。
   */
  networkAccess?: boolean;
  /**
   * Bash 权限:
   * `'none'` = 不给 Bash;`'all'` = 完整 Bash;字符串数组 = 只放行这些命令前缀(如 `['evo-docker']`,受控 docker)。
   */
  bash?: 'none' | 'all' | string[];
  /** 联网类工具(WebFetch / WebSearch):false 时禁掉;沙箱断网时总是禁掉。缺省 = 不额外限制。 */
  webTools?: boolean;
  /** 底座模型只文本(claude-code):Read 图片会把 image_url 块发给模型 → 网关 400。开着就用 PreToolUse 钩子按扩展名拒掉 Read,让模型改看元数据 */
  noImages?: boolean;
  /** 进程沙箱配置(宿主给);缺省按现有 harness 环境变量取(profileFromEnv)。 */
  sandbox?: SandboxProfile;
  /** 实时事件回调(看门狗据此判进展/报错风暴/工具在跑)。 */
  onEvent?: (e: AgentEvent) => void;
  /**
   * 给了就是「交互式」调用(仅 claude-code,控制台决策工位用):加 `--include-partial-messages` 把思考 / 回复的增量逐段回调,
   * 并关掉 CLI 的非必要外联(遥测、自动更新;本机外网不通,开着每次启动白等约 1.5 s)。
   * 增量不进 events / raw / eventLogPath,看门狗与事件计数不受影响;不给 = 和原来完全一样。
   */
  onDelta?: (d: AgentDelta) => void;
  /** 把底座原始事件流落盘到该路径(每轮存档 rounds/rN/agent-session.jsonl)。 */
  eventLogPath?: string;
  /** 看门狗判卡死时用它终止本次调用(连子进程一起),替代对整个容器进程树的 kill。 */
  abortSignal?: AbortSignal;
  /**
   * 到点看进展(swe-gap-new-flow 仅 claude-code):硬超时放宽到 2 × timeoutMs;到 timeoutMs 时看最近 windowMs 内
   * 对话长度有没有增加 —— 增加了就经 stdin 发一条时间提醒(text + 剩余分钟数)接着跑,没增加就当场结束。
   */
  nudge?: { text: string; windowMs: number };
  /** 按流水线剩余预算截断超时时的下限(:Resumer 临近预算也要来得及回答;多出的时间占用收尾预留) */
  minTimeoutMs?: number;
}

/** claude-code 本轮被权限拒绝的工具调用(result 事件的 permission_denials):控制台决策工位据此给人出审批卡 */
export interface PermissionDenial { tool: string; command?: string; description?: string; input?: Record<string, unknown> }

/** 一次底座调用的计费 token()。input 含缓存写入;partial = 没拿到会话末尾的汇总(进程被停),output 偏低。 */
export interface AgentUsage { input: number; cacheRead: number; output: number; partial?: boolean }

export interface AgentRunOutput {
  status: string;
  /** 本次调用的 token 用量;底座不报用量时没有此字段。 */
  usage?: AgentUsage;
  body: string;
  raw: string;
  /**
   * body 取自哪个通道 —— 调用方据此区分「没拿到回复」和「拿到了但不合格」,这两种该走完全不同的处置。
   * 原先四级短路(file || done || message || 原始事件流)把三种情况压平成一个裸字符串:
   * 复核层看到的 `status:'ok'` + 非空 body 与正常回复完全同形,于是 harness 取值失败被算成
   * "模型能力不行"去轮换回退链(实测两轮 18 次、横跨 5 个模型,把链走穿后真 infra 一来就直接 escalate)。
   * - `file`/`done`:正道(codex 的 -o 文件 / claude-code 的 result 事件)
   * - `message`:事件流里的最终回复
   * - `preamble`:只拿到工具调用前的开场白(其后还有工具活动)—— 会话在产出最终回复前就结束了
   * - `none`:三个通道全空,这轮连一条 assistant 消息都没有。**不再兜底到原始事件流**:
   *   原始流由 `raw` 单独承载供取证,塞进 body 不增加信息,只会把会话记录冒充成模型回答
   *   (还会被 extractJson 的括号兜底截出 `{"type":"thread.started",...}` 当成复核结论)。
   */
  bodySource: 'file' | 'done' | 'message' | 'preamble' | 'none';
  conversationId?: string;
  /** 底座自己的会话记录路径(codex rollout / claude-code projects)。 */
  sessionStorePath?: string;
  /** 保留语义: 0=正常退出; -1=超时/spawn 失败。用于区分"底座没跑完"与"跑完但空结果"。 */
  execCode?: number;
  /** 归一化事件(供看门狗/审计/复核取证)。 */
  events?: AgentEvent[];
  /** 非空 = infra 问题,调用方应 escalate 而非 fail-closed。 */
  infra?: AgentInfraFailure;
  /** 进程因超时被结束(execa 硬超时,或 nudge 检查点上没有进展)。 */
  timedOut?: boolean;
  /** 硬超时到点时会话还在干活:最近 2 分钟底座有输出行(含思考计数行),或有工具调用还没返回。nudge 检查点提前结束的不带此字段。 */
  activeAtTimeout?: boolean;
  /** 本次调用中途发过时间提醒(nudge)。 */
  nudged?: boolean;
  /** 本轮被权限拒绝的工具调用(仅 claude-code);没有被拒的不带此字段。 */
  permissionDenials?: PermissionDenial[];
}

export interface CodingAgent {
  readonly id: string;
  run(input: AgentRunInput): Promise<AgentRunOutput>;
}
