// coding-agent 会话端口的缺省实现:v0.3 agent 节点(backend coding-agent、driver 缺省 coding-agent)的请求原样交给底座。
// 引擎已经渲染好 prompt / system / skills、取好模型链与会话 id;这里只做"请求字段 → 底座参数"的映射,
// 外加宿主给的任务上下文(cwd、沙箱、额外可读目录、事件落盘)。不重试、不判断策略:
// 稳定性由外层 resilientSession 包,权限按节点 policy.capabilities 映射,隔离由沙箱配置(宿主给)提供。
import type { CodingAgent, AgentRunInput } from '../../ports/coding-agent.js';
import type { SandboxProfile } from '../sandbox/profile.js';
import type { RawSession, SessionResult } from '../../iter/v3/resilience.js';
import { resolveExecTier } from '../../iter/v3/runtime.js';
import type { V3Exec, V3Resilience } from '../../iter/v3/schema.js';
import { contextWindowOf, contextRatioOf } from './modelWindows.js';

export interface CodingAgentSessionOpts {
  agent: CodingAgent;
  /** 本题工作区(底座进程 cwd) */
  cwd: string;
  sandbox?: SandboxProfile;
  extraDirs?: string[];
  /** exec=true(或没写 exec)时用的执行档名;缺省 'shell' */
  defaultExecTier?: string;
  /** 单次调用缺省超时(节点 policy.resilience.timeoutMs 优先) */
  timeoutMs?: number;
  /** 事件流落盘路径(按角色区分时可传函数) */
  eventLogPath?: string | ((role: string | undefined) => string);
}

/** 节点 capabilities.exec → 底座 Bash 权限。未注册的档名直接报错(运行前校验已拦,这里兜底)。 */
export function bashFor(exec: V3Exec | undefined, defaultTier = 'shell'): AgentRunInput['bash'] {
  if (exec === false) return 'none';
  const names = exec === undefined || exec === true ? [defaultTier] : exec.allow;
  const cmds: string[] = [];
  for (const n of names) {
    const t = resolveExecTier(n);
    if (!t) throw new Error(`exec tier "${n}" is not registered`);
    if (t.bash === 'all') return 'all';
    cmds.push(...t.bash);
  }
  return cmds.length ? [...new Set(cmds)] : 'none';
}

export function makeCodingAgentRawSession(o: CodingAgentSessionOpts): RawSession {
  return async (req): Promise<SessionResult> => {
    if (req.driver !== 'coding-agent') throw new Error(`session driver ${req.driver} has no host implementation (only coding-agent is provided by default)`);
    const caps = (req.capabilities ?? {}) as { readOnly?: boolean; network?: boolean; exec?: V3Exec };
    const role = typeof req.role === 'string' ? req.role : undefined;
    const system = [req.system, req.appendSystemPrompt].filter((x): x is string => typeof x === 'string' && !!x).join('\n\n');
    // 节点 args 可以按作用域取值给出本次会话的工作目录(如进化器每代的工作区);iter 里只写取值路径,不写宿主路径
    const args = (req.args ?? {}) as { cwd?: unknown; extraDirs?: unknown };
    const cwd = typeof args.cwd === 'string' && args.cwd.startsWith('/') ? args.cwd : o.cwd;
    const extraDirs = [...(o.extraDirs ?? []), ...(Array.isArray(args.extraDirs) ? args.extraDirs.filter((x): x is string => typeof x === 'string' && x.startsWith('/')) : [])];
    // 上下文守卫:按节点稳定性策略取阈值,按所用模型取窗口()
    const ratio = contextRatioOf(req.resilience as V3Resilience | undefined);
    const guard = ratio ? { maxTokens: Math.floor(contextWindowOf(typeof req.model === 'string' ? req.model : undefined) * ratio) } : undefined;
    const out = await o.agent.run({
      ...(guard ? { contextGuard: guard } : {}),
      query: String(req.prompt ?? ''),
      cwd,
      ...(extraDirs.length ? { extraDirs } : {}),
      ...(req.model ? { model: req.model } : {}),
      timeoutMs: Number(req.timeoutMs ?? o.timeoutMs ?? 1_500_000),
      ...(system ? { appendSystemPrompt: system } : {}),
      ...(typeof req.conversationId === 'string' && req.conversationId ? { conversationId: req.conversationId } : {}),
      ...(role ? { tag: role } : {}),
      readOnly: caps.readOnly === true,
      bash: caps.readOnly ? 'none' : bashFor(caps.exec, o.defaultExecTier),
      ...(caps.network === false ? { webTools: false } : {}),
      ...(o.sandbox ? { sandbox: o.sandbox } : {}),
      ...(o.eventLogPath ? { eventLogPath: typeof o.eventLogPath === 'function' ? o.eventLogPath(role) : o.eventLogPath } : {}),
    });
    return {
      body: out.body, bodySource: out.bodySource,
      ...(out.conversationId ? { conversationId: out.conversationId } : {}),
      ...(out.infra ? { infra: out.infra } : {}),
      ...(out.timedOut ? { timedOut: true } : {}),
      ...(out.activeAtTimeout ? { activeAtTimeout: true } : {}),
      execCode: out.execCode ?? null,
      ...(out.usage ? { usage: out.usage } : {}),
      ...(out.sessionStorePath ? { sessionStorePath: out.sessionStorePath } : {}),
    };
  };
}
