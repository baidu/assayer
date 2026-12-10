import type { LooseJson } from '../../util/json.js';
import { execa } from 'execa';
import { budgetLeftMs } from '../../util/runBudget.js';
import { createInterface } from 'node:readline';
import { mkdir, readFile, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadEnv } from '../../config/env.js';
import { singleModelMode } from '../../models/modelChain.js';
import type { CodingAgent, AgentRunInput, AgentRunOutput, AgentEvent, AgentInfraFailure, AgentUsage, PermissionDenial } from '../../ports/coding-agent.js';
import { parseEventLine, parseClaudeDelta, classifyInfra, parsePermissionDenials } from './events.js';
import { ensureAgentInstalled, BIN } from './install.js';
import { ackSteers, formatSteer, releaseSteers, steerInboxDir, takePendingSteers } from './steer.js';
import { profileFromEnv, wrapSpawn, sandboxHome, NET_TOOLS, type SandboxProfile } from '../sandbox/profile.js';

function isResultLine(line: string): boolean {
  try { return (JSON.parse(line) as { type?: unknown }).type === 'result'; } catch { return false; }
}

/**
 * 对话长度计:除 claude-code 的 `thinking_tokens` 计数行以外,事件流每多一行就算对话变长。
 * 实测(③ 构造)卡住的会话会持续刷 thinking 计数(10 分钟 2600+ 行、估算 token 只涨到 3900),这不算进展。
 */
export class ProgressMeter {
  private lastGrowAt = -Infinity;
  private len = 0;
  add(line: string, at: number): void {
    if (!line.trim() || line.includes('"subtype":"thinking_tokens"')) return;
    this.len += line.length;
    this.lastGrowAt = at;
  }
  get chars(): number { return this.len; }
  /** 最近 windowMs 内对话长度是否增加 */
  grewWithin(windowMs: number, now: number): boolean { return this.lastGrowAt > now - windowMs; }
}

/** 判「超时时还在干活」的窗口:硬超时到点前这么久之内有输出就算。 */
export const ACTIVE_WINDOW_MS = 120_000;
/**
 * 硬超时到点时会话是否还在干活。满足任一条即是:
 * - 到点前 windowMs 内底座有任何输出行(含 thinking 计数行 —— 和 ProgressMeter 不同,后者是给时间提醒用的);
 * - 最后一个工具类事件是调用、还没有返回(与 livenessSignals 的 toolRunning 同一个意思)。
 * 纯函数,便于单测。
 */
export function activeAtTimeout(o: { lastLineAt: number; deadlineAt: number; events: readonly AgentEvent[]; windowMs?: number }): boolean {
  if (o.lastLineAt > o.deadlineAt - (o.windowMs ?? ACTIVE_WINDOW_MS)) return true;
  for (let k = o.events.length - 1; k >= 0; k--) {
    const kind = o.events[k]!.kind;
    if (kind === 'tool') return true;
    if (kind === 'tool_output') return false;
  }
  return false;
}

export function nudgeMessage(text: string, leftMs: number): string {
  return `[time check] ${text.trim()} (about ${Math.max(1, Math.round(leftMs / 60_000))} minute(s) left in this call; it will be force-terminated when time is up)`;
}

/** claude-code 在有插话收件箱或要发时间提醒时走 stream-json 输入(进程活着时还能往 stdin 写用户消息) */
export function wantsStreamInput(kind: CliAgentKind, hasInbox: boolean, hasNudge: boolean): boolean {
  return kind === 'claude-code' && (hasInbox || hasNudge);
}

/**
 * 本次调用的硬超时与 nudge 检查点(/ )。
 * - 不截断时:硬超时 = nudge ? 2×timeoutMs : timeoutMs,检查点在 timeoutMs;
 * - 按流水线剩余预算截断(至少 30 秒);给了 minTimeoutMs 时不低于它(也不超过不截断时的值)—— Resumer 临近预算也要来得及回答;
 * - 截断后硬超时不超过 timeoutMs 时,检查点挪到硬超时的一半(还来得及提醒它收尾)。
 */
export function effectiveTimeouts(timeoutMs: number, o: { nudge: boolean; minTimeoutMs?: number; leftMs: number }): { hard: number; check: number | null } {
  const full = o.nudge ? 2 * timeoutMs : timeoutMs;
  const capped = Number.isFinite(o.leftMs) ? Math.max(30_000, Math.min(full, o.leftMs)) : full;
  const hard = o.minTimeoutMs ? Math.max(capped, Math.min(o.minTimeoutMs, full)) : capped;
  if (!o.nudge) return { hard, check: null };
  return { hard, check: hard > timeoutMs ? timeoutMs : Math.floor(hard / 2) };
}

export type CliAgentKind = 'codex' | 'claude-code';

// 单模型模式下被改写过的请求模型(只告警一次,避免刷屏)
const overrideWarned = new Set<string>();

/**
 * 本次调用实际用的模型(undefined = 不传 -m,由网关默认策略自选)。
 * 缺省兜到 MAIN_MODEL;`__default__` 显式不传 -m。
 * 单模型模式(EVO_MODEL_FALLBACK_DISABLED=1):不管请求的是具名模型、`__default__` 还是没传,一律 MAIN_MODEL ——
 * 这里是所有底座调用的唯一出口,字面量模型链、`__default__` 兜底、异构讨论都绕不过去。
 */
export function effectiveModel(requested?: string): string | undefined {
  const main = loadEnv().MAIN_MODEL;
  if (singleModelMode()) {
    if (requested && requested !== main && !overrideWarned.has(requested)) {
      overrideWarned.add(requested);
      console.warn(`[single-model] requested model ${requested} was replaced with MAIN_MODEL=${main} (EVO_MODEL_FALLBACK_DISABLED=1)`);
    }
    return main;
  }
  return requested === '__default__' ? undefined : (requested || main);
}

// 把 OneAPI 网关注入 agent 进程 env。
// codex = OpenAI Responses 格式,走 OneAPI /v1;claude-code = Anthropic 格式,OneAPI 在 /v1/messages 提供。
export function agentEnv(kind: CliAgentKind, model?: string): Record<string, string> {
  const env = loadEnv();
  if (kind === 'codex') {
    return { ONEAPI_API_KEY: env.ONEAPI_API_KEY };
  }
  const base: Record<string, string> = {
    ANTHROPIC_API_KEY: env.ONEAPI_API_KEY,
    ANTHROPIC_AUTH_TOKEN: env.ONEAPI_API_KEY,
    // claude-code 自己拼 /v1/messages,带 /v1 的网关地址会变成 /v1/v1/messages(404)
    ANTHROPIC_BASE_URL: env.ONEAPI_BASE_URL.replace(/\/v1\/?$/, ''),
    // OneAPI 的模型名与官方 id 不同;用官方默认 id 请求会一直挂到超时。
    // 单模型模式下 claude-code 的默认模型与后台小模型(标题生成等)也锁到 MAIN_MODEL,不让别的模型出现在调用里。
    ANTHROPIC_MODEL: singleModelMode() ? env.MAIN_MODEL : (process.env.ANTHROPIC_MODEL ?? 'Claude Sonnet 5'),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: singleModelMode() ? env.MAIN_MODEL : (process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? 'Claude Haiku 4.5'),
  };
  // OP-2③: 放开子代理(ASSAYER_ALLOW_SUBAGENTS=1)时,把子代理模型锁到【当前这次调用的模型】(= i.model,
  // 每轮可能已被回退链轮换过),否则 CC 子代理会回落到内置默认 claude-opus-5-5(自建网关无通道→503;
  // 官方端点则静默跑贵档且绕过回退链)。FORCE=1 连内置子代理(Explore/Plan 等)一并掰到该模型。
  // 默认(未放开)不设这两个 env —— 反正子代理已被 --disallowedTools 关掉,设了也无意义。
  if (process.env.ASSAYER_ALLOW_SUBAGENTS === '1' && model) {
    base.CLAUDE_CODE_SUBAGENT_MODEL = model;
    base.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = '1';
  }
  return base;
}

/**
 * 按通道显式择一取最终回复,并把来源带出去(不再兜底到原始事件流)。
 * 抽成纯函数是为了可单测 —— 原逻辑埋在 run() 的进程收尾里,只能靠真起底座才跑得到。
 * `preamble` 的判据:最后一条 message 之后还有工具活动 → 那是工具调用前的开场白,不是最终回复。
 */
export function pickBody(
  events: readonly AgentEvent[], fromFile: string, doneText: string,
): { body: string; source: AgentRunOutput['bodySource'] } {
  if (fromFile.trim()) return { body: fromFile.trim(), source: 'file' };
  if (doneText.trim()) return { body: doneText.trim(), source: 'done' };
  const msgIdx = events.map((e) => e.kind).lastIndexOf('message');
  if (msgIdx < 0) return { body: '', source: 'none' };
  const text = (events[msgIdx]!.text ?? '').trim();
  // 有 message 事件但正文为空 == 没给最终回复:两者在"有没有可评产物"上是一回事。
  // 实测 GPT-5.6-sol 会发一个 text='' 的 agent_message 就收工(out_tok=1) —— 若这里仍按
  // 'message'/'preamble' 返回,下游会把它当"给了回复、只是不合格"计 0 分进分母,
  // 而连 message 都没有的那种反而被正确判成 no-reply。统一:空正文一律归 'none'。
  if (!text) return { body: '', source: 'none' };
  const afterTool = events.slice(msgIdx + 1).some((e) => e.kind === 'tool' || e.kind === 'tool_output');
  return { body: text, source: afterTool ? 'preamble' : 'message' };
}

export interface BuiltArgs { args: string[]; lastMsgFile?: string; sessionId?: string; stdinPrompt?: string }

// codex 把 PROMPT 当 argv 传;~90KB 的 ② combine 融合 query 会让 codex 直接非零退出(execCode≠0、无回复)。
// codex exec 支持省略位置参数、从 stdin 读 PROMPT —— 超此阈值就改走 stdin,绕开 argv 长度限制(单阶段 ~20KB 不受影响)。
const CODEX_STDIN_PROMPT_THRESHOLD = 60_000;

// 事件流是看门狗的信号源:codex `--json`、claude-code `stream-json`。
// 只读会话给 reviewer 用:codex `-s read-only`;claude-code 限定只读工具集。
// streamInput(仅 claude-code):prompt 改走 stdin 的 stream-json,进程活着期间还能继续往 stdin 写用户消息 ——
// 这是 claude-code 自己的运行中插话(steer)机制,决策工位的实时指导靠它在当前调用内送达。
/** 只文本底座用的 PreToolUse 钩子:拒掉对图片文件的 Read(钩子从 stdin 收 {tool_name, tool_input},exit 2 = 阻断并回 stderr 给模型)。 */
export const NO_IMAGE_READ_SETTINGS = JSON.stringify({
  hooks: {
    PreToolUse: [{
      matcher: 'Read',
      hooks: [{
        type: 'command',
        command: `python3 -c "import sys,json,os; d=json.load(sys.stdin); p=str(d.get('tool_input',{}).get('file_path','')); ext=os.path.splitext(p)[1].lower(); sys.stderr.write('当前模型不能看图,不要 Read 图片文件(会 400)。看尺寸/模式用 python3 + PIL 读元数据,看内容交给 iter 里配的能读图模型。') if ext in {'.png','.jpg','.jpeg','.gif','.webp','.bmp','.tiff'} else sys.exit(0); sys.exit(2)"`,
      }],
    }],
  },
});

/** 与任务无关、且不该出现在沙箱 agent 工具表里的 claude-code 工具(任何档位都禁;名字按 claude-code 2.1.281 的工具表,未知名字被它忽略) */
export const NON_CORE_TOOLS = ['CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'Skill', 'DesignSync', 'SendMessage', 'ListAgents', 'EnterWorktree', 'ExitWorktree', 'ReportFindings', 'TaskStop'] as const;
export function buildArgs(kind: CliAgentKind, i: AgentRunInput, ids: { lastMsgFile: string; sessionId: string; streamInput?: boolean }): BuiltArgs {
  // 不传 model 时**兜到 MAIN_MODEL**,而不是放任 CLI 用它自带的默认模型 ——
  // codex 自带默认是 `qwen3.5-27b`,在本网关上「无可用渠道」,实测一路 503:
  // ① issue 分析 3 次重试全废 → S1 前置未过 needsHuman(jq3458_e2e);
  // ③ 广谱构造 3 次 turn.failed → 用例数 0 被降级 inconclusive,再被归因成测试阶段的锅;
  // eval-e-rework 合成场景 9/9 全 infra。这些调用点散落在 ①/③/脚本里,逐个补 model 治不干净,
  // 所以在装配层统一兜底(effectiveModel)。`__default__` 仍保留原语义:显式不传 -m,由网关 default 策略自选;
  // 单模型模式下两者都改成 MAIN_MODEL。
  const model = effectiveModel(i.model);
  const prompt = i.appendSystemPrompt ? `${i.appendSystemPrompt}\n\n${i.query}` : i.query;
  if (kind === 'codex') {
    // OP-2③(codex 侧,放在建 provider 前尽早 fail-fast): codex 不支持按子代理锁模型
    // (upstream openai/codex #14039、#11795,还出过回归),放开委派必然让子代理用不可控默认模型。
    if (!i.readOnly && process.env.ASSAYER_ALLOW_SUBAGENTS === '1') {
      throw new Error(
        'ASSAYER_ALLOW_SUBAGENTS=1 is incompatible with CODING_AGENT=codex: codex cannot pin the model per subagent' +
        '(upstream openai/codex #14039, #11795); allowing delegation would make subagents use an uncontrollable default model.' +
        'Please use claude-code instead, or leave this switch off (codex multi-agent is disabled by default).',
      );
    }
    // OneAPI 必须显式声明为 provider:只设 OPENAI_BASE_URL 会先卡在 WebSocket 重连上直到超时。
    const provider = `model_providers.oneapi={name="oneapi",base_url=${JSON.stringify(loadEnv().ONEAPI_BASE_URL)},env_key="ONEAPI_API_KEY",wire_api="responses"}`;
    const sandbox = i.readOnly ? 'read-only' : 'workspace-write';
    const a = ['exec'];
    // 续接: `codex exec resume <session-id> [prompt]`,子命令必须紧跟 exec。
    // resume 不认 `-s` / `--cd`(实测 unexpected argument),沙箱改用 -c 覆盖;工作目录由进程 cwd 决定。
    if (i.conversationId) {
      a.push('resume', i.conversationId, '-c', `sandbox_mode="${sandbox}"`);
    } else {
      a.push('-s', sandbox);
      if (i.cwd) a.push('--cd', i.cwd);
    }
    a.push('--skip-git-repo-check', '--json', '-o', ids.lastMsgFile,
      '-c', 'model_provider=oneapi', '-c', provider);
    // OP-2①(codex 侧): codex 的多代理是 feature-gated 且默认关;这里对 modifier 显式【强制关掉】,
    // 防止用户自己在 ~/.codex/config.toml 开了 multi_agent 又踩"子代理用不可控模型"的坑。
    if (!i.readOnly) a.push('--disable', 'multi_agent', '--disable', 'multi_agent_v2');
    // 网络总开关:沙箱默认用 seccomp 拦 connect(),连 docker 的 unix socket 一起挡掉。
    // 开了它底座才能 docker exec 操两侧容器(实测 `_ping` 从 CURL_FAIL 变 OK)。文件写入范围不变。
    if (i.networkAccess) a.push('-c', 'sandbox_workspace_write.network_access=true');
    if (model) a.push('--model', model);
    const viaStdin = prompt.length > CODEX_STDIN_PROMPT_THRESHOLD;
    if (!viaStdin) a.push(prompt);
    return { args: a, lastMsgFile: ids.lastMsgFile, ...(viaStdin ? { stdinPrompt: prompt } : {}) };
  }
  // claude-code:print(-p)非交互;stream-json 需配 --verbose。
  // prompt 必须紧跟 -p:--add-dir 是变长参数,放在它后面的 prompt 会被当成目录吞掉。
  const a = ids.streamInput
    ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    : ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
  if (i.readOnly) a.push('--permission-mode', 'plan', '--allowedTools', 'Read,Glob,Grep');
  else a.push('--permission-mode', 'acceptEdits');
  // OP-2①: 默认禁止底座(modifier)自派子代理(Task/Agent)。CC 子代理不继承主 --model、也不读
  // ANTHROPIC_MODEL,而是回落到内置默认 id(实测 claude-opus-5-5),在自建/三方网关上无通道 → 503
  // 空转到 stage 超时;且它完全绕过模型回退链。内环本就由 assayer 编排分阶段(A→F),不依赖底座自己
  // spawn 子代理,故默认关掉以与后端/CLI 版本无关地消除整类问题。确需委派时用 ASSAYER_ALLOW_SUBAGENTS=1
  // 显式放开(放开时应同时锁 CLAUDE_CODE_SUBAGENT_MODEL=<配置模型>,见 OP-2③)。
  // 禁用名单覆盖 CC 的几条委派/编排途径:Task/Agent(直接派子代理)、Workflow(脚本编排多子代理)——
  // 回归实测仅禁 Task/Agent 时,模型会改走 Workflow 另辟委派路径,故一并禁掉。
  // 禁用名单合并成一条 --disallowedTools(重复 flag 后者覆盖前者,会漏掉前面的禁用):
  // - 非只读:默认禁子代理(Task/Agent/Workflow,见上方 OP-2①)
  // - 只读:plan 模式下 CC 仍会放行"只读"的 Bash 并能派 Agent 子代理(r2 gen-9 冒烟实锤),只读 = 只许 Read/Glob/Grep
  // - 断网(沙箱 netCut)或 webTools=false:另禁 WebFetch/WebSearch(claude-code 无网络沙箱,工具通道须显式关掉)
  const denied: string[] = [];
  // claude-code 2.1.x 还暴露一批与任务无关的工具(定时任务 / 唤醒 / 技能 / 工作树 / 子代理消息…)。沙箱 agent 只该有
  // Read / Edit / Write / Glob / Grep(+ Bash 档位);12-01 冒烟里 GLM 误触 CronCreate 后陷入 create/delete/list 循环 107 轮、13M token,正式跑同版本则一次没触——一律禁掉
  denied.push(...NON_CORE_TOOLS);
  if (i.readOnly) denied.push('Bash', 'Task', 'Agent', 'Workflow');
  else if (process.env.ASSAYER_ALLOW_SUBAGENTS !== '1') denied.push('Task', 'Agent', 'Workflow');
  if (!i.readOnly && i.bash === 'none') denied.push('Bash');
  if (sandboxOf(i).netCut || i.webTools === false) denied.push(...NET_TOOLS);
  if (denied.length) a.push('--disallowedTools', denied.join(','));
  // Bash 放行:bash 字段优先(命令级白名单 = 受控 docker 沙箱:只给 evo-docker;raw docker 等不匹配的 bash 拿不到审批)。
  // 没给 bash 时沿用旧口径:networkAccess 在 claude-code 上的含义是"放开 Bash"(它是按工具审批的,不做网络沙箱)。
  if (!i.readOnly && Array.isArray(i.bash) && i.bash.length) a.push('--allowedTools', i.bash.map((c) => `Bash(${c}:*)`).join(','));
  // 只文本底座:Read 图片 = 把 image_url 发给模型 → 400 整轮挂掉。按机制拦(prompt 约束不可靠):PreToolUse 钩子对图片扩展名 exit 2,
  // Claude Code 把 stderr 回给模型,它再改用 PIL 看元数据。--settings 收内联 JSON。
  if (i.noImages) a.push('--settings', NO_IMAGE_READ_SETTINGS);
  else if (!i.readOnly && (i.bash === 'all' || (i.bash === undefined && i.networkAccess))) a.push('--allowedTools', 'Bash');
  if (i.conversationId) a.push('--resume', i.conversationId);
  else a.push('--session-id', ids.sessionId);          // 预指定 → 会话记录路径可预知
  if (i.cwd) a.push('--add-dir', i.cwd);
  for (const d of i.extraDirs ?? []) if (d && d !== i.cwd) a.push('--add-dir', d);
  if (model) a.push('--model', model);
  if (i.onDelta) a.push('--include-partial-messages');
  return { args: a, sessionId: i.conversationId ?? ids.sessionId, ...(ids.streamInput ? { stdinPrompt: prompt } : {}) };
}

/** 底座自己的会话记录路径(供审计/复核取证)。codex 的日期目录未知 → 返回 glob 形态。 */
export function sessionStorePath(kind: CliAgentKind, sessionId: string | undefined, cwd: string | undefined, home?: string): string | undefined {
  if (!sessionId) return undefined;
  if (kind === 'claude-code') {
    const esc = (cwd ?? process.cwd()).replace(/[^a-zA-Z0-9]/g, '-');   // claude-code 把 cwd 非字母数字全转 '-'(下划线也转;原来的 \w 会把 _ 留下,路径含 _ 时预测错目录)
    return join(home ?? homedir(), '.claude', 'projects', esc, `${sessionId}.jsonl`);
  }
  return join(home ?? homedir(), '.codex', 'sessions', '*', '*', '*', `rollout-*-${sessionId}.jsonl`);
}

export function makeCliCodingAgent(kind: CliAgentKind): CodingAgent {
  return {
    id: kind,
    async run(input: AgentRunInput): Promise<AgentRunOutput> {
      await ensureAgentInstalled(kind);
      // 运行中人工指导:调用开始前已到的,拼在本次 prompt 最前面(codex exec 跑起来后收不了新输入,
      // 这等同于 codex 的排队语义 —— 下一轮生效);claude-code 另外在调用进行中经 stdin 插话。
      const inbox = steerInboxDir();
      const early = inbox ? await takePendingSteers(inbox) : [];
      const i: AgentRunInput = early.length ? { ...input, query: `${formatSteer(early)}\n\n${input.query}` } : input;
      const streamInput = wantsStreamInput(kind, !!inbox, !!i.nudge);
      const nudge = streamInput ? i.nudge : undefined;
      const baseTimeout = i.timeoutMs ?? 300_000;
      // 配了 nudge:硬超时放宽一倍,到检查点看进展(见下方);按流水线总预算截断,minTimeoutMs 为下限(见 effectiveTimeouts)
      const { hard: hardTimeout, check: checkAt } = effectiveTimeouts(baseTimeout, { nudge: !!nudge, ...(i.minTimeoutMs ? { minTimeoutMs: i.minTimeoutMs } : {}), leftMs: budgetLeftMs() });
      const ids = { lastMsgFile: join(tmpdir(), `evo-agent-last-${randomUUID()}.txt`), sessionId: randomUUID(), streamInput };
      const built = buildArgs(kind, i, ids);
      // codex 大 prompt 走 stdin(buildArgs 已据阈值决定省略 argv 并给 stdinPrompt):一次性写入后关闭,非 claude-code 的流式插话。
      const codexStdin = kind === 'codex' && typeof built.stdinPrompt === 'string';
      // OP-2③: 解析出本次调用实际用的模型(与 buildArgs 同口径),供 agentEnv 在放开子代理时锁定子代理模型。
      const resolvedModel = effectiveModel(i.model);
      const interactive = kind === 'claude-code' && !!i.onDelta;
      if (i.eventLogPath) await mkdir(dirname(i.eventLogPath), { recursive: true }).catch(() => {});

      const events: AgentEvent[] = [];
      let sessionId = built.sessionId;
      let doneText = '';
      const rawLines: string[] = [];

      // 写权限硬限定:进程 cwd = 目标 repo;只读会话由 sandbox / 工具白名单兜住。
      // 可知性隔离 / 断网 / 受控 docker:沙箱配置由宿主给(i.sandbox),缺省按 harness 环境变量取。
      // 隔离开着时:有私有 HOME 就放回整个 HOME;没有时盖住共享 HOME 里的会话记录目录,只放回本次会话所在的项目目录。
      // TMPDIR 也放回(claude-code 的后台命令输出写在 $TMPDIR/claude-<uid>/ 下);有私有 /tmp 时 claude-code 的 TMPDIR 指过去。
      const sbx = sandboxOf(i);
      const iso = sbx.hide.length > 0;
      const ownHome = sbx.home ?? '';
      if (ownHome) {
        await mkdir(ownHome, { recursive: true }).catch(() => {});
        const cfg = join(ownHome, '.claude.json');
        await readFile(cfg).catch(() => appendFile(cfg, JSON.stringify({ hasCompletedOnboarding: true }))).catch(() => {});
      }
      const privTmpCC = kind === 'claude-code' && iso && !!sbx.tmp;
      const ccStore = kind === 'claude-code' && iso && !ownHome ? dirname(sessionStorePath(kind, built.sessionId, i.cwd)!) : '';
      if (ccStore) await mkdir(ccStore, { recursive: true }).catch(() => {});
      const wrapped = wrapSpawn(BIN[kind], built.args, sbx, {
        keep: [...(i.cwd ? [i.cwd] : []), ...(i.extraDirs ?? []), ...(ccStore ? [ccStore] : []), ...(privTmpCC ? [] : [tmpdir()])],
        ...(ccStore ? { extraHide: [dirname(ccStore)] } : {}),
        gatewayUrl: safeGateway(),
      });
      const child = execa(wrapped.file, wrapped.args, {
        cwd: i.cwd,
        env: {
          ...process.env, ...agentEnv(kind, resolvedModel), ...wrapped.env, ...(privTmpCC ? { TMPDIR: '/tmp' } : {}),
          ...(interactive ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}),
        },
        timeout: hardTimeout,
        stdin: streamInput || codexStdin ? 'pipe' : 'ignore',   // codex exec 会读 stdin 直到 EOF,管道不关就一直挂着
        reject: false,
        // 看门狗 kill:execa 会连子进程树一起终止,不留孤儿(替代对容器内进程的 pkill)
        ...(i.abortSignal ? { cancelSignal: i.abortSignal, forceKillAfterDelay: 5_000 } : {}),
      });
      // 硬超时到点的时刻;到点之后(进程收尾时)再出来的行不算「还在干活」
      const deadlineAt = Date.now() + hardTimeout;
      let lastLineAt = -Infinity;
      const ackInfo = { agent: kind, ...(i.tag ? { tag: i.tag } : {}), ...(i.model ? { model: i.model } : {}) };
      if (inbox && early.length) void ackSteers(inbox, early, { via: 'prompt', ...ackInfo });

      // codex 大 prompt:把 PROMPT 从 stdin 一次性喂入后关闭(codex 读到 EOF 才开跑)。
      if (codexStdin && child.stdin) { try { child.stdin.write(built.stdinPrompt!); child.stdin.end(); } catch { /* 管道异常由下方 execa 结果兜 */ } }

      // claude-code stream-json 输入:先发首条消息;有收件箱时每 5s 查一次,新指导作为用户消息写进 stdin;
      // 收到 result 事件即关 stdin,否则它会一直等下一条输入。
      let stdinOpen = streamInput && !!child.stdin;
      let steerTimer: NodeJS.Timeout | undefined;
      let nudgeTimer: NodeJS.Timeout | undefined;
      let gotResult = false;
      let denials: PermissionDenial[] = [];
      let nudged = false;
      let killedAtCheck = false;
      const meter = new ProgressMeter();
      // 上下文守卫:读 stream-json 每轮的 usage,到上限或出现压缩事件就停进程
      let ctxHit: { tokens: number; why: string } | undefined;
      const guard = kind === 'claude-code' ? i.contextGuard : undefined;
      // 效率度量:claude-code(stream-json 的 result / assistant usage)与 codex(turn.completed 的 usage)
      const usage = new UsageMeter();
      const closeStdin = (): void => {
        if (!stdinOpen) return;
        stdinOpen = false;
        if (steerTimer) clearInterval(steerTimer);
        child.stdin?.end();
      };
      const send = (text: string): void => {
        child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
      };
      if (stdinOpen) {
        child.stdin!.on('error', () => { stdinOpen = false; });
        send(built.stdinPrompt ?? '');
        if (inbox) steerTimer = setInterval(() => {
          void (async () => {
            const msgs = await takePendingSteers(inbox!);
            if (!msgs.length) return;
            if (!stdinOpen) { releaseSteers(msgs); return; }
            send(formatSteer(msgs));
            await ackSteers(inbox!, msgs, { via: 'stdin', ...ackInfo });
          })().catch(() => {});
        }, 5_000);
      }
      // 检查点:到 checkAt 时最近 windowMs 内对话变长了 → 发时间提醒接着跑到 hardTimeout;没变长 → 当场结束。
      if (nudge && checkAt !== null) {
        const at = checkAt;
        nudgeTimer = setTimeout(() => {
          if (gotResult) return;
          if (stdinOpen && meter.grewWithin(nudge.windowMs, Date.now())) {
            send(nudgeMessage(nudge.text, hardTimeout - at));
            nudged = true;
          } else {
            killedAtCheck = true;
            child.kill('SIGTERM');
          }
        }, at);
      }

      const pump = child.stdout
        ? (async () => {
            for await (const line of createInterface({ input: child.stdout! })) {
              // 最后一次有输出行的时刻(任何非空行,含思考计数行与流式增量);只给超时判法用,不影响 meter
              if (line.trim()) { const at = Date.now(); if (at <= deadlineAt) lastLineAt = at; }
              // 交互式调用的流式增量:只回调,不进 raw / 事件日志 / 事件表(看门狗计数与落盘记录都和非交互一致)
              if (interactive) {
                const d = parseClaudeDelta(line);
                if (d !== undefined) {
                  if (d && (d.text || d.start)) { try { i.onDelta!(d); } catch { /* 回调异常不影响底座 */ } }
                  continue;
                }
              }
              rawLines.push(line);
              meter.add(line, Date.now());
              if (i.eventLogPath) await appendFile(i.eventLogPath, line + '\n', 'utf8').catch(() => {});
              if (line.includes('"result"') && isResultLine(line)) { gotResult = true; denials = parsePermissionDenials(line); closeStdin(); }
              usage?.add(line);
              if (guard && !ctxHit && !gotResult) {
                const u = contextUsageOf(line);
                if (u && (u.compacted || u.tokens >= guard.maxTokens)) {
                  ctxHit = { tokens: u.tokens, why: u.compacted ? 'the agent started auto-compacting its context' : `context usage ${u.tokens} is at or above the limit ${guard.maxTokens}` };
                  closeStdin(); child.kill('SIGTERM');
                }
              }
              const e = parseEventLine(kind, line, Date.now());
              if (!e) continue;
              if (e.sessionId) sessionId = e.sessionId;
              if (e.kind === 'done' && e.text) doneText = e.text;
              events.push(e);
              try { i.onEvent?.(e); } catch { /* 回调异常不影响底座 */ }
            }
          })()
        : Promise.resolve();

      const r = await child;
      if (nudgeTimer) clearTimeout(nudgeTimer);
      closeStdin();
      await pump.catch(() => {});
      const timedOut = r.timedOut === true || killedAtCheck;
      // 只在硬超时到点时判;检查点上因没有进展被提前结束的(killedAtCheck)不算
      const active = r.timedOut === true && !killedAtCheck && activeAtTimeout({ lastLineAt, deadlineAt, events });

      const execCode = r.exitCode ?? -1;
      const errorText = [r.stderr ?? '', ...events.filter((e) => e.kind === 'error').map((e) => e.text ?? '')].join('\n');
      const infra = classifyInfra(errorText, execCode);

      // 最终回复: codex 从 -o 文件取(--json 下 stdout 只有事件);claude-code 取 result 事件。
      // 按通道显式择一并把来源带出去 —— 不再兜底到原始事件流(raw 已单独承载,见 AgentRunOutput.bodySource)。
      const fromFile = built.lastMsgFile ? await readFile(built.lastMsgFile, 'utf8').catch(() => '') : '';
      const picked = pickBody(events, fromFile, doneText);
      const body = picked.body;
      // 「底座没给最终回复」是 harness/传输层故障,不是模型能力问题 → 归成 infra,
      // 调用方(reviewer/run.ts)已有的 infra 分支会同模型重试且不消耗回退链。
      // deadModels 黑名单只认 kind==='gateway',新 kind 不会污染它。
      const noReply: AgentInfraFailure | null = picked.source === 'none' || picked.source === 'preamble'
        ? { kind: 'no-reply', detail: `the agent produced no final reply (body source=${picked.source}, ${events.length} event(s), execCode=${execCode})` }
        : null;
      // 按输出特征识别拒答 / 供应商拦截:有回复但不是一次正常产出,归通道失败(交 iter 的 resilience 处理,适配器不重试)。
      const refusal: AgentInfraFailure | null = isRefusalBody(body)
        ? { kind: 'refusal', detail: `the agent reply contains only a refusal marker: ${body.trim().slice(0, 80)}` }
        : isFilteredBody(body)
          ? { kind: 'content-filter', detail: `the agent reply is a vendor block notice: ${body.trim().slice(0, 120)}` }
          : null;
      const store = sessionStorePath(kind, sessionId, i.cwd, ownHome || undefined);

      return {
        status: execCode === 0 ? 'ok' : 'error',
        body,
        bodySource: picked.source,
        raw: rawLines.join('\n'),
        execCode,
        events,
        ...(usage?.get() ? { usage: usage.get()! } : {}),
        ...(denials.length ? { permissionDenials: denials } : {}),
        ...(sessionId ? { conversationId: sessionId } : {}),
        ...(store ? { sessionStorePath: store } : {}),
        ...(ctxHit ? { infra: { kind: 'context-limit' as const, detail: ctxHit.why } }
          : infra ?? refusal ?? noReply ? { infra: (infra ?? refusal ?? noReply)! } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        ...(active ? { activeAtTimeout: true } : {}),
        ...(nudged ? { nudged: true } : {}),
      };
    },
  };
}

/** claude-code stream-json 的一行 → 本轮上下文用量(assistant 消息的 usage)或压缩事件;别的行返回 undefined。 */
export function contextUsageOf(line: string): { tokens: number; compacted?: boolean } | undefined {
  if (!line.includes('usage') && !line.includes('compact')) return undefined;
  let o: LooseJson; try { o = JSON.parse(line); } catch { return undefined; }
  if (o?.type === 'system' && /compact/.test(String(o.subtype ?? ''))) return { tokens: 0, compacted: true };
  const u = o?.type === 'assistant' ? o?.message?.usage : undefined;
  if (!u) return undefined;
  const n = (x: unknown): number => (typeof x === 'number' ? x : 0);
  return { tokens: n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens) + n(u.output_tokens) };
}

/**
 * claude-code stream-json → 本次进程的计费 token()。
 * 实测(v0.3 gen-4 日志):同一条 API 回复按内容块拆成多行 assistant,usage 逐行重复(1735 行 / 891 个 message.id),
 * 且流里的 output_tokens 只是占位(多为 1)。所以有 result 事件就用它的 usage(进程级合计);
 * 没有(进程被停)才退回流里按 message.id 去重求和,标 partial。input 含缓存写入。
 */
export class UsageMeter {
  private byMsg = new Map<string, Record<string, unknown>>();
  private fromResult: AgentUsage | undefined;
  add(line: string): void {
    if (!line.includes('usage')) return;
    let o: LooseJson; try { o = JSON.parse(line); } catch { return; }
    const u = o?.usage ?? o?.message?.usage;
    if (!u || typeof u !== 'object') return;
    if (o.type === 'result') this.fromResult = toUsage(u);
    // codex:每个 turn 结束一行 turn.completed,usage 是该 turn 的合计(可能多个 turn,取累加)
    else if (o.type === 'turn.completed') this.fromResult = addUsage(this.fromResult, toUsage({ ...u, cache_read_input_tokens: u.cache_read_input_tokens ?? u.cached_input_tokens }));
    else if (o.type === 'assistant') this.byMsg.set(String(o.message?.id ?? `#${this.byMsg.size}`), u);
  }
  get(): AgentUsage | undefined {
    if (this.fromResult) return this.fromResult;
    if (!this.byMsg.size) return undefined;
    const sum: AgentUsage = { input: 0, cacheRead: 0, output: 0, partial: true };
    for (const u of this.byMsg.values()) { const x = toUsage(u); sum.input += x.input; sum.cacheRead += x.cacheRead; sum.output += x.output; }
    return sum;
  }
}
function toUsage(u: Record<string, unknown>): AgentUsage {
  const n = (x: unknown): number => (typeof x === 'number' ? x : 0);
  return { input: n(u.input_tokens) + n(u.cache_creation_input_tokens), cacheRead: n(u.cache_read_input_tokens), output: n(u.output_tokens) };
}
const addUsage = (a: AgentUsage | undefined, b: AgentUsage): AgentUsage => (a ? { input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output, ...(a.partial || b.partial ? { partial: true } : {}) } : b);

/** 本次调用的沙箱配置:宿主给了就用,否则按 harness 环境变量取。 */
function sandboxOf(i: AgentRunInput): SandboxProfile { return i.sandbox ?? profileFromEnv(); }
function safeGateway(): string | undefined { try { return loadEnv().ONEAPI_BASE_URL; } catch { return undefined; } }
/** agent 的 HOME(私有 HOME 优先)。 */
export function agentHome(i: Pick<AgentRunInput, 'sandbox'> = {}): string { return sandboxHome(i.sandbox ?? profileFromEnv()); }

/** 最终回复只是拒答标记(整段就是 `<<<REFUSED>>>` 这类标记,或极短且含该标记)。 */
export function isRefusalBody(body: string): boolean {
  const t = body.trim();
  return /^<{2,3}\s*REFUSED\s*>{2,3}$/i.test(t) || (t.length <= 40 && /<{2,3}\s*REFUSED\s*>{2,3}/i.test(t));
}

/** 最终回复是供应商的内容拦截文案(不是模型产出)。限定短正文,免得误伤正常回复里引用这句话。 */
export function isFilteredBody(body: string): boolean {
  const t = body.trim();
  return t.length <= 1500 && /real-time cyber safeguards|Cyber Verification Program|flagged for possible \w+ risk/i.test(t);
}

// ── 常驻会话(console-polish 3.5b,仅 claude-code,控制台决策工位用) ──
// 每轮新起 claude-code 进程要先花 ~3.5 s 启动并恢复会话。常驻:第一轮起进程后不关 stdin,之后每条消息直接写进 stdin
// (stream-json 输入),一轮以 result 事件为界。模型、权限、工具表、目录这些都在启动参数里 —— 变了由调用方关掉重起。

/** 每轮可变的部分;其余(模型 / 只读 / 工具 / 目录 / 沙箱 / 续接的会话)在 startPersistentClaude 时定死 */
export interface PersistentTurnInput {
  query: string;
  onEvent?: (e: AgentEvent) => void;
  onDelta?: AgentRunInput['onDelta'];
  abortSignal?: AbortSignal;
  eventLogPath?: string;
  timeoutMs?: number;
  /** 拼在这条消息前面(和非常驻时每轮重发一致);不给用启动时的 */
  appendSystemPrompt?: string;
}
export interface PersistentAgent {
  readonly alive: boolean;
  readonly busy: boolean;
  turn(t: PersistentTurnInput): Promise<AgentRunOutput>;
  close(): void;
}

export async function startPersistentClaude(base: Omit<AgentRunInput, 'query' | 'onEvent' | 'onDelta' | 'abortSignal' | 'eventLogPath'>): Promise<PersistentAgent> {
  await ensureAgentInstalled('claude-code');
  const ids = { lastMsgFile: '', sessionId: randomUUID(), streamInput: true };
  // onDelta 占位:让 buildArgs 带上 --include-partial-messages;appendSystemPrompt 每轮拼在消息前面(和非常驻时每轮重发一致)
  const built = buildArgs('claude-code', { ...base, query: '', appendSystemPrompt: undefined, onDelta: () => undefined }, ids);
  const sbx = sandboxOf(base as AgentRunInput);
  const iso = sbx.hide.length > 0;
  const ownHome = sbx.home ?? '';
  if (ownHome) {
    await mkdir(ownHome, { recursive: true }).catch(() => {});
    const cfg = join(ownHome, '.claude.json');
    await readFile(cfg).catch(() => appendFile(cfg, JSON.stringify({ hasCompletedOnboarding: true }))).catch(() => {});
  }
  const privTmp = iso && !!sbx.tmp;
  const ccStore = iso && !ownHome ? dirname(sessionStorePath('claude-code', built.sessionId, base.cwd)!) : '';
  if (ccStore) await mkdir(ccStore, { recursive: true }).catch(() => {});
  const wrapped = wrapSpawn(BIN['claude-code'], built.args, sbx, {
    keep: [...(base.cwd ? [base.cwd] : []), ...(base.extraDirs ?? []), ...(ccStore ? [ccStore] : []), ...(privTmp ? [] : [tmpdir()])],
    ...(ccStore ? { extraHide: [dirname(ccStore)] } : {}),
    gatewayUrl: safeGateway(),
  });
  const child = execa(wrapped.file, wrapped.args, {
    cwd: base.cwd,
    env: { ...process.env, ...agentEnv('claude-code', effectiveModel(base.model)), ...wrapped.env, ...(privTmp ? { TMPDIR: '/tmp' } : {}), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    stdin: 'pipe', reject: false, forceKillAfterDelay: 5_000,
  });
  let alive = true;
  let sessionId = built.sessionId;
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
  child.stdin?.on('error', () => { alive = false; });

  interface Cur { events: AgentEvent[]; raw: string[]; doneText: string; isError: boolean; denials: PermissionDenial[]; t: PersistentTurnInput; done: (o: AgentRunOutput) => void; logs: Promise<void>[] }
  let cur = null as Cur | null;
  const finish = (why?: { infra?: AgentInfraFailure; timedOut?: boolean; exit?: number }): void => {
    const c = cur; if (!c) return;
    cur = null;
    const picked = pickBody(c.events, '', c.doneText);
    const errorText = [stderr, ...c.events.filter((e) => e.kind === 'error').map((e) => e.text ?? '')].join('\n');
    const infra = why?.infra ?? classifyInfra(errorText, why?.exit)
      ?? (picked.source === 'none' || picked.source === 'preamble' ? { kind: 'no-reply' as const, detail: `the resident agent produced no final reply this turn (${c.events.length} event(s))` } : null);
    void Promise.all(c.logs).finally(() => c.done({
      status: !why && !c.isError ? 'ok' : 'error', body: picked.body, bodySource: picked.source, raw: c.raw.join('\n'),
      execCode: why?.exit ?? 0, events: c.events, conversationId: sessionId,
      ...(c.denials.length ? { permissionDenials: c.denials } : {}),
      ...(infra ? { infra } : {}), ...(why?.timedOut ? { timedOut: true } : {}),
    }));
  };
  void (async () => {
    for await (const line of createInterface({ input: child.stdout! })) {
      const c = cur;
      const d = parseClaudeDelta(line);
      if (d !== undefined) { if (c && d && (d.text || d.start)) { try { c.t.onDelta?.(d); } catch { /* ignore */ } } continue; }
      if (!c) continue;
      c.raw.push(line);
      if (c.t.eventLogPath) c.logs.push(appendFile(c.t.eventLogPath, line + '\n', 'utf8').catch(() => {}));
      const e = parseEventLine('claude-code', line, Date.now());
      if (!e) continue;
      if (e.sessionId) sessionId = e.sessionId;
      if (e.kind === 'done' && e.text) c.doneText = e.text;
      c.events.push(e);
      try { c.t.onEvent?.(e); } catch { /* ignore */ }
      if (isResultLine(line)) { c.isError = /"is_error":true/.test(line); c.denials = parsePermissionDenials(line); finish(); }
    }
  })().catch(() => {});
  void child.then((r) => { alive = false; finish({ exit: r.exitCode ?? -1 }); });

  return {
    get alive() { return alive; },
    get busy() { return !!cur; },
    async turn(t) {
      if (!alive) throw new Error('the resident agent process has exited');
      if (cur) throw new Error('the previous turn has not finished yet');
      if (t.eventLogPath) await mkdir(dirname(t.eventLogPath), { recursive: true }).catch(() => {});
      return await new Promise<AgentRunOutput>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const onAbort = (): void => { alive = false; child.kill('SIGTERM'); };
        cur = { events: [], raw: [], doneText: '', isError: false, denials: [], t, logs: [], done: (o) => { clearTimeout(timer); t.abortSignal?.removeEventListener('abort', onAbort); resolve(o); } };
        if (t.abortSignal?.aborted) { onAbort(); return; }
        t.abortSignal?.addEventListener('abort', onAbort, { once: true });
        if (t.timeoutMs) timer = setTimeout(() => { alive = false; child.kill('SIGTERM'); finish({ timedOut: true, exit: -1 }); }, t.timeoutMs);
        const sys = t.appendSystemPrompt ?? base.appendSystemPrompt;
        const text = sys ? `${sys}\n\n${t.query}` : t.query;
        child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
      });
    },
    close() { if (!alive) return; alive = false; child.stdin?.end(); setTimeout(() => child.kill('SIGTERM'), 2_000).unref(); },
  };
}
