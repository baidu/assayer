// 差分等价测试的全端口替身。
// 同一份脚本(scenario)分别驱动原生模块与 0.3 图:两边都用这里的替身,
// 替身按脚本返回结果并把每次外部调用记进一条共享的 call log;差分跑子比对两边的 call log + 落盘 + 返回。
import type { CodingAgent, AgentRunInput, AgentRunOutput } from '../../ports/coding-agent.js';

/** 一次外部调用的记录(两边逐条比对;port 区分来源)。 */
export interface Call {
  /** gate / watch / route / reviewer-opts / mod / files:变异测试额外记下的门禁结论、看门狗判定、图上路由键、复核官选项、外环模块调用与结论文件(差分测试不用)。 */
  port: 'agent' | 'kit' | 'reviewer' | 'clock' | 'gate' | 'watch' | 'route' | 'reviewer-opts' | 'mod' | 'files';
  op: string;
  /** 参与比对的请求摘要(prompt 原文、阶段、模型、命令…);不含时间戳、随机 id。 */
  req: unknown;
}

export interface CallLog {
  calls: Call[];
  push(c: Call): void;
}
export function newCallLog(): CallLog {
  const calls: Call[] = [];
  return { calls, push: (c) => calls.push(c) };
}

// ── 脚本:按"调用序号"或"标签"给结果 ──────────────────────────────────────
/** 一次 agent 会话的脚本结果。files = 写进内存工作区的文件(path→内容);killed = 看门狗判定。 */
export interface AgentScript {
  body?: string;
  bodySource?: AgentRunOutput['bodySource'];
  files?: Record<string, string>;
  infra?: AgentRunOutput['infra'];
  killed?: 'storm' | 'nonconverge' | 'unreachable' | 'stuck';
  execCode?: number;
  /** 底座自报失败(CLI 非正常退出等):回复照常返回,status 为 error。 */
  status?: 'error';
}

/** 内存工作区:记录 agent 写进来的文件,供 diff / reset 用。 */
export class MemWorkspace {
  files = new Map<string, string>();
  base = new Map<string, string>();
  write(f: Record<string, string>): void { for (const [k, v] of Object.entries(f)) this.files.set(k, v); }
  diff(): string {
    const out: string[] = [];
    for (const [k, v] of [...this.files].sort()) if (this.base.get(k) !== v) out.push(`--- a/${k}\n+++ b/${k}\n${v}`);
    return out.join('\n');
  }
  reset(): void { this.files = new Map(this.base); }
}

class Queue<T> {
  private i = new Map<string, number>();
  constructor(private byOp: Record<string, T[]>, private fallback: (op: string) => T) {}
  next(op: string): T {
    const xs = this.byOp[op];
    if (!xs || !xs.length) return this.fallback(op);
    const k = this.i.get(op) ?? 0; this.i.set(op, k + 1);
    return xs[Math.min(k, xs.length - 1)] ?? this.fallback(op);
  }
}

export interface FakeAgent extends CodingAgent { readonly seen: AgentRunInput[] }
/** scripted coding agent:按 tag 或调用序取脚本;记录请求(tag/model/readOnly/query 原文/conversationId)。 */
export function fakeCodingAgent(log: CallLog, ws: MemWorkspace, scripts: Record<string, AgentScript[]>): FakeAgent {
  const q = new Queue<AgentScript>(scripts, () => ({ body: '', bodySource: 'none' }));
  const seen: AgentRunInput[] = [];
  return {
    id: 'fake',
    get seen() { return seen; },
    async run(input: AgentRunInput): Promise<AgentRunOutput> {
      seen.push(input);
      const op = input.tag ?? 'agent';
      // 请求按固定字段顺序记(两侧拼入参的写法不同,键序不该算差异):模型、权限、会话、时限、目录、事件流路径、追加系统提示、正文
      log.push({ port: 'agent', op, req: { tag: input.tag, model: input.model, readOnly: input.readOnly, networkAccess: input.networkAccess, conversationId: input.conversationId,
        timeoutMs: input.timeoutMs, cwd: input.cwd, extraDirs: input.extraDirs, eventLogPath: input.eventLogPath, appendSystemPrompt: input.appendSystemPrompt, query: input.query } });
      const s = q.next(op);
      if (s.files) ws.write(s.files);
      return {
        status: s.infra ? 'infra' : s.status ?? 'ok', body: s.body ?? '', raw: s.body ?? '',
        bodySource: s.bodySource ?? (s.body ? 'message' : 'none'),
        ...(s.infra ? { infra: s.infra } : {}),
        ...(s.killed ? { timedOut: s.killed !== 'storm', events: [{ at: 0, kind: 'error', text: `killed:${s.killed}` }] } : {}),
        execCode: s.execCode ?? 0,
      } as AgentRunOutput;
    },
  };
}

export function fakeClock(log: CallLog, budget: boolean[]): { budgetExhausted(): boolean } {
  let i = 0;
  return { budgetExhausted() { const v = budget[Math.min(i, budget.length - 1)] ?? false; i++; log.push({ port: 'clock', op: 'budget', req: {} }); return v; } };
}
