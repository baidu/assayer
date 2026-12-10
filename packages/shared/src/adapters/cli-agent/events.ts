import type { AgentDelta, AgentEvent, AgentInfraFailure } from '../../ports/coding-agent.js';

// 底座事件解析: 把 codex `exec --json` / claude-code `--output-format stream-json` 的原始 JSONL
// 归一化成 AgentEvent( 的信号源)。纯函数,便于单测。

function str(x: unknown): string { return typeof x === 'string' ? x : ''; }

// codex 对内置表外的模型名(如网关上的 GLM-5.3)会发一条 item.type=error 的提示,随后用兜底元数据照常跑;不是失败。
const CODEX_BENIGN_ERROR_RE = /^Model metadata for `[^`]*` not found/;

/** codex: 事件形如 {type:'item.completed', item:{...}} / {type:'thread.started', thread_id} / 旧版 {msg:{type}}。 */
export function parseCodexEvent(line: string, at: number): AgentEvent | null {
  let j: Record<string, unknown>;
  try { j = JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  // 新版 codex exec --json: thread.started / turn.* / item.*
  const t = str(j.type);
  if (t === 'thread.started') return { at, kind: 'started', sessionId: str(j.thread_id) || undefined };
  if (t === 'turn.failed' || t === 'error') {
    const err = (j.error ?? {}) as Record<string, unknown>;
    return { at, kind: 'error', text: str(err.message) || str(j.message) || line.slice(0, 500) };
  }
  if (t === 'turn.completed') {
    const u = (j.usage ?? {}) as Record<string, unknown>;
    return { at, kind: 'usage', text: JSON.stringify(u).slice(0, 300) };
  }
  if (t.startsWith('item.')) {
    const item = (j.item ?? {}) as Record<string, unknown>;
    const it = str(item.item_type) || str(item.type);
    if (it === 'command_execution') {
      const cmd = str(item.command);
      return t === 'item.started'
        ? { at, kind: 'tool', text: cmd }
        : { at, kind: 'tool_output', text: `${cmd}\n${str(item.aggregated_output)}`.slice(0, 4000) };
    }
    if (it === 'agent_message') return { at, kind: 'message', text: str(item.text) };
    if (it === 'reasoning') return { at, kind: 'reasoning', text: str(item.text) };
    if (it === 'file_change' || it === 'patch_apply') return { at, kind: 'tool', text: `apply_patch ${JSON.stringify(item.changes ?? '').slice(0, 800)}` };
    if (it === 'error') {
      const msg = str(item.message);
      return { at, kind: CODEX_BENIGN_ERROR_RE.test(msg) ? 'other' : 'error', text: msg };
    }
    return { at, kind: 'other', text: it };
  }
  // 兼容 rollout 文件/旧 event_msg 形态: {type:'event_msg'|'response_item', payload:{type,...}}
  const p = (j.payload ?? {}) as Record<string, unknown>;
  const pt = str(p.type);
  if (t === 'session_meta' || pt === 'session_meta') return { at, kind: 'started', sessionId: str(p.session_id) || str(p.id) || undefined };
  if (pt === 'task_started') return { at, kind: 'other', text: 'task_started' };
  if (pt === 'task_complete') return { at, kind: 'done', text: str(p.last_agent_message) };
  if (pt === 'token_count') return { at, kind: 'usage', text: JSON.stringify(p.info ?? {}).slice(0, 300) };
  if (pt === 'custom_tool_call' || pt === 'function_call') return { at, kind: 'tool', text: str(p.input) || str(p.arguments) };
  if (pt === 'custom_tool_call_output' || pt === 'function_call_output') return { at, kind: 'tool_output', text: str(p.output) };
  if (pt === 'reasoning') return { at, kind: 'reasoning', text: JSON.stringify(p.summary ?? '').slice(0, 500) };
  if (pt === 'message') {
    const c = Array.isArray(p.content) ? p.content : [];
    const text = c.map((x) => str((x as Record<string, unknown>)?.text)).filter(Boolean).join('\n');
    return { at, kind: 'message', text };
  }
  return null;
}

/** claude-code: stream-json 每行一个 {type:'system'|'assistant'|'user'|'result', ...}。 */
export function parseClaudeEvent(line: string, at: number): AgentEvent | null {
  let j: Record<string, unknown>;
  try { j = JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  const t = str(j.type);
  if (t === 'system') {
    const sub = str(j.subtype);
    if (sub === 'init') return { at, kind: 'started', sessionId: str(j.session_id) || undefined };
    if (sub === 'api_error' || str(j.level) === 'error') {
      const e = (j.error ?? {}) as Record<string, unknown>;
      return { at, kind: 'error', text: str(e.formatted) || str(e.message) || sub };
    }
    return { at, kind: 'other', text: sub };
  }
  if (t === 'result') {
    if (j.is_error === true) return { at, kind: 'error', text: str(j.result) || str(j.subtype) };
    return { at, kind: 'done', text: str(j.result) };
  }
  const m = (j.message ?? {}) as Record<string, unknown>;
  const content = Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : [];
  if (t === 'assistant') {
    const tool = content.find((c) => str(c.type) === 'tool_use');
    if (tool) {
      const inp = (tool.input ?? {}) as Record<string, unknown>;
      const text = str(inp.command) || str(inp.file_path) || str(inp.pattern) || JSON.stringify(inp).slice(0, 800);
      return { at, kind: 'tool', text: `${str(tool.name)} ${text}`.trim() };
    }
    const think = content.find((c) => str(c.type) === 'thinking');
    if (think) return { at, kind: 'reasoning', text: str(think.thinking).slice(0, 500) };
    const txt = content.filter((c) => str(c.type) === 'text').map((c) => str(c.text)).join('\n');
    return { at, kind: 'message', text: txt };
  }
  if (t === 'user') {
    const res = content.find((c) => str(c.type) === 'tool_result');
    if (res) {
      const body = typeof res.content === 'string' ? res.content : JSON.stringify(res.content ?? '');
      return { at, kind: 'tool_output', text: body.slice(0, 4000) };
    }
    return null;
  }
  return null;
}

/**
 * claude-code `--include-partial-messages` 的 stream_event 行。不是这种行返回 undefined(调用方照常按事件解析);
 * 是但不带可显示的字(message_start / 签名增量 / 工具参数增量等)返回 null(调用方丢掉)。
 */
export function parseClaudeDelta(line: string): AgentDelta | null | undefined {
  if (!line.startsWith('{"type":"stream_event"')) return undefined;
  let j: Record<string, unknown>;
  try { j = JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  // 子 agent(parent_tool_use_id 非空)的增量不显示
  if (j.parent_tool_use_id) return null;
  const ev = (j.event ?? {}) as Record<string, unknown>;
  const et = str(ev.type);
  if (et === 'content_block_start') {
    const cb = (ev.content_block ?? {}) as Record<string, unknown>;
    const ct = str(cb.type);
    if (ct === 'thinking') return { kind: 'thinking', text: str(cb.thinking), start: true };
    if (ct === 'text') return { kind: 'text', text: str(cb.text), start: true };
    return null;
  }
  if (et === 'content_block_delta') {
    const d = (ev.delta ?? {}) as Record<string, unknown>;
    const dt = str(d.type);
    if (dt === 'thinking_delta') return { kind: 'thinking', text: str(d.thinking) };
    if (dt === 'text_delta') return { kind: 'text', text: str(d.text) };
  }
  return null;
}

export function parseEventLine(kind: 'codex' | 'claude-code', line: string, at: number): AgentEvent | null {
  const s = line.trim();
  if (!s || s[0] !== '{') return null;
  return kind === 'codex' ? parseCodexEvent(s, at) : parseClaudeEvent(s, at);
}

const AUTH_RE = /\b(401|403)\b|unauthorized|invalid[_ ]api[_ ]key|authentication[_ ]error|not logged in|please run .*login/i;
// 「某个模型在网关上暂不可用」也是 per-model 的网关状况(实测 2026-11-02:`model "glm-5.3" is not available for this request`),
// 不归 gateway 的话调用方会把它当模型没产出 JSON,用同一个模型白烧重试
const GATEWAY_RE = /\b(429|5\d\d)\b|无可用渠道|no available channel|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|upstream|bad gateway|service unavailable|rate.?limit|is not available for this request/i;
const SPAWN_RE = /ENOENT|command not found|not found: |spawn \w+ (ENOENT|EACCES)|Permission denied/i;
// 供应商内容安全拦截。放在 gateway 之前判:拦截消息里会带 "try rephrasing / retrying" 之类字样,
// 不能被当成网关抖动(gateway 会把模型拉进 deadModels 黑名单,而拦截是逐次随机的)。
const CONTENT_FILTER_RE = /flagged for possible \w+ risk|content (was )?flagged|content[_ ]policy|content[_ ]filter/i;

/** infra 分类。text = 底座 stderr/报错事件文本。非 infra 返回 null。 */
export function classifyInfra(text: string, execCode?: number): AgentInfraFailure | null {
  const s = String(text || '');
  if (!s.trim()) return null;
  if (AUTH_RE.test(s)) return { kind: 'auth', detail: s.slice(-400) };
  if (CONTENT_FILTER_RE.test(s)) return { kind: 'content-filter', detail: s.slice(-400) };
  if (GATEWAY_RE.test(s)) return { kind: 'gateway', detail: s.slice(-400) };
  // spawn 只在进程本身没跑起来时才算(有正常事件产出就不是 spawn 问题)
  if (SPAWN_RE.test(s) && (execCode === undefined || execCode !== 0)) return { kind: 'spawn', detail: s.slice(-400) };
  return null;
}

/** claude-code result 行里的 permission_denials(被权限拒绝的工具调用)。不是 result 行或没有被拒的返回空数组。 */
export function parsePermissionDenials(line: string): Array<{ tool: string; command?: string; description?: string; input?: Record<string, unknown> }> {
  if (!line.includes('permission_denials')) return [];
  let j: Record<string, unknown>;
  try { j = JSON.parse(line) as Record<string, unknown>; } catch { return []; }
  if (j.type !== 'result' || !Array.isArray(j.permission_denials)) return [];
  const out: Array<{ tool: string; command?: string; description?: string; input?: Record<string, unknown> }> = [];
  for (const d of j.permission_denials as Array<Record<string, unknown>>) {
    const tool = str(d?.tool_name);
    if (!tool) continue;
    const input = (d.tool_input && typeof d.tool_input === 'object' ? d.tool_input : {}) as Record<string, unknown>;
    const command = str(input.command);
    const description = str(input.description);
    out.push({ tool, ...(command ? { command } : {}), ...(description ? { description } : {}), input });
  }
  return out;
}

/** 看门狗用的事件流摘要( 的信号逐项对应)。 */
export interface LivenessSignals {
  /** 事件总数,增长即有进展。 */
  count: number;
  /** 最后一条事件的宿主时刻。 */
  lastAt: number;
  /** 末尾连续 error 事件数: 报错风暴判据。 */
  trailingErrors: number;
  /** 最后一条是 tool 且还没有对应 tool_output: 工具正在跑,不计静默。 */
  toolRunning: boolean;
  /** 最近的命令原文(给探活 reviewer 看)。 */
  lastTool?: string;
}

export function livenessSignals(events: readonly AgentEvent[]): LivenessSignals {
  const count = events.length;
  const last = events[count - 1];
  let trailingErrors = 0;
  for (let i = count - 1; i >= 0 && events[i]!.kind === 'error'; i--) trailingErrors++;
  const lastTool = [...events].reverse().find((e) => e.kind === 'tool')?.text;
  return {
    count,
    lastAt: last?.at ?? 0,
    trailingErrors,
    toolRunning: last?.kind === 'tool',
    ...(lastTool ? { lastTool } : {}),
  };
}
