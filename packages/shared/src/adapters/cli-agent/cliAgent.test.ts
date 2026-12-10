import { describe, it, expect } from 'vitest';
import { parseEventLine, parseClaudeDelta, classifyInfra, livenessSignals, parsePermissionDenials } from './events.js';
import { buildArgs, sessionStorePath, pickBody, ProgressMeter, nudgeMessage, wantsStreamInput, effectiveTimeouts, activeAtTimeout, ACTIVE_WINDOW_MS } from './codingAgent.js';
import { auditSession, auditCommands } from './audit.js';
import type { AgentEvent } from '../../ports/coding-agent.js';

const ev = (kind: AgentEvent['kind'], text?: string, at = 1): AgentEvent => ({ at, kind, ...(text ? { text } : {}) });

describe('parseEventLine · codex', () => {
  it('thread.started yields the session id (for resume)', () => {
    const e = parseEventLine('codex', '{"type":"thread.started","thread_id":"abc-123"}', 5);
    expect(e).toEqual({ at: 5, kind: 'started', sessionId: 'abc-123' });
  });
  it('command start = tool (raw command), completion = tool_output', () => {
    const start = parseEventLine('codex', JSON.stringify({ type: 'item.started', item: { item_type: 'command_execution', command: 'make check' } }), 1);
    expect(start).toMatchObject({ kind: 'tool', text: 'make check' });
    const done = parseEventLine('codex', JSON.stringify({ type: 'item.completed', item: { item_type: 'command_execution', command: 'make check', aggregated_output: 'ok' } }), 2);
    expect(done).toMatchObject({ kind: 'tool_output' });
  });
  it('rollout file shape (event_msg/response_item) is parsed too', () => {
    expect(parseEventLine('codex', '{"type":"session_meta","payload":{"session_id":"s1","cwd":"/x"}}', 1)).toMatchObject({ kind: 'started', sessionId: 's1' });
    expect(parseEventLine('codex', '{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"done!"}}', 1)).toMatchObject({ kind: 'done', text: 'done!' });
    expect(parseEventLine('codex', '{"type":"response_item","payload":{"type":"custom_tool_call","input":"exec git status"}}', 1)).toMatchObject({ kind: 'tool', text: 'exec git status' });
  });
  it('missing model metadata warning is not an error; other error items still are', () => {
    const warn = { type: 'item.completed', item: { type: 'error', message: 'Model metadata for `GLM-5.3` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.' } };
    expect(parseEventLine('codex', JSON.stringify(warn), 1)).toMatchObject({ kind: 'other' });
    const real = { type: 'item.completed', item: { type: 'error', message: 'stream disconnected' } };
    expect(parseEventLine('codex', JSON.stringify(real), 1)).toMatchObject({ kind: 'error', text: 'stream disconnected' });
  });
  it('non-JSON / empty lines are ignored', () => {
    expect(parseEventLine('codex', 'hello', 1)).toBeNull();
    expect(parseEventLine('codex', '', 1)).toBeNull();
  });
});

describe('parseEventLine · claude-code', () => {
  it('system/init yields the session id; api_error is classified as error', () => {
    expect(parseEventLine('claude-code', '{"type":"system","subtype":"init","session_id":"cc-1"}', 1)).toMatchObject({ kind: 'started', sessionId: 'cc-1' });
    const e = parseEventLine('claude-code', JSON.stringify({ type: 'system', subtype: 'api_error', level: 'error', error: { formatted: '503 no available channel' } }), 1);
    expect(e).toMatchObject({ kind: 'error', text: '503 no available channel' });
  });
  it('assistant tool_use → tool;user tool_result → tool_output', () => {
    const t = parseEventLine('claude-code', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'go test ./...' } }] } }), 1);
    expect(t).toMatchObject({ kind: 'tool', text: 'Bash go test ./...' });
    const o = parseEventLine('claude-code', JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'PASS' }] } }), 1);
    expect(o).toMatchObject({ kind: 'tool_output', text: 'PASS' });
  });
  it('result event yields the final reply; is_error is classified as error', () => {
    expect(parseEventLine('claude-code', '{"type":"result","result":"done"}', 1)).toMatchObject({ kind: 'done', text: 'done' });
    expect(parseEventLine('claude-code', '{"type":"result","is_error":true,"result":"boom"}', 1)).toMatchObject({ kind: 'error', text: 'boom' });
  });
  it('permission_denials of result are extracted as denied commands; non-result lines or a missing field return empty', () => {
    const line = JSON.stringify({ type: 'result', permission_denials: [
      { tool_name: 'Bash', tool_use_id: 'x', tool_input: { command: 'python3 /x/a.py', description: 'extract text' } },
      { tool_name: 'Bash', tool_use_id: 'y', tool_input: {} },
      { tool_input: { command: 'dropped because tool_name is missing' } },
    ] });
    expect(parsePermissionDenials(line)).toEqual([
      { tool: 'Bash', command: 'python3 /x/a.py', description: 'extract text', input: { command: 'python3 /x/a.py', description: 'extract text' } },
      { tool: 'Bash', input: {} },
    ]);
    expect(parsePermissionDenials('{"type":"assistant","permission_denials":[{"tool_name":"Bash"}]}')).toEqual([]);
    expect(parsePermissionDenials('{"type":"result","result":"ok"}')).toEqual([]);
  });
});

describe('classifyInfra', () => {
  it('auth / gateway / spawn are kept apart', () => {
    expect(classifyInfra('401 unauthorized', 1)?.kind).toBe('auth');
    expect(classifyInfra('503 当前分组 default 下对于模型 X 无可用渠道', 1)?.kind).toBe('gateway');
    expect(classifyInfra('spawn codex ENOENT', -1)?.kind).toBe('spawn');
  });
  it('a model temporarily unavailable on the gateway → gateway (caller switches model); the codex missing-metadata warning is not', () => {
    expect(classifyInfra('{"error":{"message":"model \\"glm-5.3\\" is not available for this request (request id: 1)","type":"invalid_request_error"}}', 1)?.kind).toBe('gateway');
    expect(classifyInfra('Model metadata for `GLM-5.3` not found. Defaulting to fallback metadata', 0)).toBeNull();
  });
  it('ordinary failures are not infra (otherwise code problems would be excused as infrastructure)', () => {
    expect(classifyInfra('test failed: expected 1 got 2', 1)).toBeNull();
    expect(classifyInfra('', 0)).toBeNull();
  });
});

describe('livenessSignals', () => {
  it('count of trailing consecutive errors = error-storm criterion', () => {
    const s = livenessSignals([ev('tool', 'x'), ev('error', 'a'), ev('error', 'b')]);
    expect(s.trailingErrors).toBe(2);
  });
  it('last event is a tool → a tool is running, not silence', () => {
    expect(livenessSignals([ev('tool', 'make')]).toolRunning).toBe(true);
    expect(livenessSignals([ev('tool', 'make'), ev('tool_output', 'ok')]).toolRunning).toBe(false);
  });
  it('lastTool is the most recent raw command (for the liveness reviewer)', () => {
    expect(livenessSignals([ev('tool', 'a'), ev('tool_output'), ev('tool', 'b')]).lastTool).toBe('b');
  });
});

describe('buildArgs', () => {
  const ids = { lastMsgFile: '/tmp/last.txt', sessionId: 'sid-1' };
  it('claude-code: extraDirs add --add-dir one by one (no duplicate when equal to cwd)', () => {
    const { args } = buildArgs('claude-code', { query: 'q', cwd: '/repo', extraDirs: ['/stages', '/repo'] }, ids);
    const dirs = args.flatMap((a, k) => (a === '--add-dir' ? [args[k + 1]] : []));
    expect(dirs).toEqual(['/repo', '/stages']);
  });
  it('claude-code: noImages → --settings carries a PreToolUse(Read) hook with parseable inline JSON; absent when off', () => {
    const on = buildArgs('claude-code', { query: 'q', cwd: '/repo', noImages: true }, ids).args;
    const k = on.indexOf('--settings');
    expect(k).toBeGreaterThan(0);
    const hook = JSON.parse(on[k + 1] as string).hooks.PreToolUse[0];
    expect(hook.matcher).toBe('Read');
    expect(hook.hooks[0].type).toBe('command');
    expect(hook.hooks[0].command).toContain("'.png'");
    expect(buildArgs('claude-code', { query: 'q', cwd: '/repo' }, ids).args).not.toContain('--settings');
  });
  it('codex: event stream + final reply file + writable sandbox', () => {
    const { args } = buildArgs('codex', { query: 'go', cwd: '/repo' }, ids);
    expect(args.slice(0, 2)).toEqual(['exec', '-s']);
    expect(args).toContain('workspace-write');
    expect(args).toContain('--json');
    expect(args.join(' ')).toContain('-o /tmp/last.txt');
    expect(args.at(-1)).toBe('go');
  });
  it('codex: read-only → read-only sandbox', () => {
    expect(buildArgs('codex', { query: 'q', readOnly: true }, ids).args).toContain('read-only');
  });
  it('codex: an oversized prompt stays out of argv and goes via stdin (bypasses the argv length limit)', () => {
    const big = 'x'.repeat(60_001);
    const r = buildArgs('codex', { query: big }, ids);
    expect(r.args.at(-1)).not.toBe(big);          // 不作为位置参数
    expect(r.args).not.toContain(big);
    expect(r.stdinPrompt).toBe(big);              // 由 run() 写入 stdin
    // 小 prompt 仍走 argv,不设 stdinPrompt
    const small = buildArgs('codex', { query: 'go' }, ids);
    expect(small.args.at(-1)).toBe('go');
    expect(small.stdinPrompt).toBeUndefined();
  });
  it('codex: resume → the resume subcommand follows exec; sandbox goes via -c (resume does not accept -s/--cd)', () => {
    const { args } = buildArgs('codex', { query: 'next', conversationId: 'conv-9', cwd: '/repo' }, ids);
    expect(args.slice(0, 3)).toEqual(['exec', 'resume', 'conv-9']);
    expect(args.join(' ')).toContain('-c sandbox_mode="workspace-write"');
    expect(args).not.toContain('-s');
    expect(args).not.toContain('--cd');
  });
  it('claude-code: prompt follows -p directly; first round pre-assigns session-id, resume uses --resume', () => {
    const first = buildArgs('claude-code', { query: 'q' }, ids).args;
    expect(first.slice(0, 2)).toEqual(['-p', 'q']);
    expect(first.join(' ')).toContain('--session-id sid-1');
    const again = buildArgs('claude-code', { query: 'q2', conversationId: 'c-2' }, ids).args;
    expect(again.join(' ')).toContain('--resume c-2');
    expect(again.join(' ')).not.toContain('--session-id');
  });
  it('claude-code: a read-only session is restricted to the read-only tool set', () => {
    const a = buildArgs('claude-code', { query: 'q', readOnly: true }, ids).args;
    expect(a.join(' ')).toContain('--allowedTools Read,Glob,Grep');
    expect(a).not.toContain('acceptEdits');
  });
  it('claude-code streamInput: prompt stays out of argv and is sent as stream-json on stdin (messages can still be injected while running)', () => {
    const b = buildArgs('claude-code', { query: 'q', appendSystemPrompt: 'sys' }, { ...ids, streamInput: true });
    expect(b.args.slice(0, 3)).toEqual(['-p', '--input-format', 'stream-json']);
    expect(b.args).not.toContain('q');
    expect(b.stdinPrompt).toBe('sys\n\nq');
    expect(buildArgs('claude-code', { query: 'q' }, ids).stdinPrompt).toBeUndefined();
  });
  it('__default__ model does not pass -m (left to the gateway fallback)', () => {
    expect(buildArgs('codex', { query: 'q', model: '__default__' }, ids).args).not.toContain('--model');
  });
  it('without a model it falls back to MAIN_MODEL — leaving the CLI default lands on qwen3.5-27b, which has no gateway channel (measured: all 503)', () => {
    const a = buildArgs('codex', { query: 'q' }, ids).args;
    expect(a).toContain('--model');
    expect(a).not.toContain('qwen3.5-27b');
    expect(buildArgs('claude-code', { query: 'q' }, ids).args).toContain('--model');
  });
  it('network switch: off by default — sandbox seccomp blocks connect() and docker.sock is blocked too', () => {
    expect(buildArgs('codex', { query: 'q' }, ids).args.join(' ')).not.toContain('network_access');
    expect(buildArgs('claude-code', { query: 'q' }, ids).args.join(' ')).not.toContain('--allowedTools');
  });
  it('network switch: when on, codex allows network_access (so the agent can docker exec into both containers)', () => {
    const a = buildArgs('codex', { query: 'q', networkAccess: true }, ids).args;
    expect(a.join(' ')).toContain('sandbox_workspace_write.network_access=true');
    expect(a).toContain('workspace-write');      // 文件写入范围不变,底座仍改不到 harness
  });
  it('network switch: also applied on resume (resume ignores -s, overridden via -c)', () => {
    const a = buildArgs('codex', { query: 'q', conversationId: 'c-1', networkAccess: true }, ids).args;
    expect(a.join(' ')).toContain('sandbox_workspace_write.network_access=true');
  });
  it('network switch: claude-code has no network sandbox → it means allowing Bash (otherwise docker gets no approval non-interactively)', () => {
    expect(buildArgs('claude-code', { query: 'q', networkAccess: true }, ids).args.join(' ')).toContain('--allowedTools Bash');
    // 只读会话不受影响:复核者不许跑 Bash
    expect(buildArgs('claude-code', { query: 'q', readOnly: true, networkAccess: true }, ids).args.join(' ')).toContain('Read,Glob,Grep');
  });
});

// :到点看进展。对话长度不算 thinking 计数行;只有 claude-code 才走 stdin 提醒
describe('ProgressMeter / nudge', () => {
  const tick = '{"type":"system","subtype":"thinking_tokens","estimated_tokens":3016,"estimated_tokens_delta":2}';
  it('a new event within the recent window → progress; outside the window → no progress', () => {
    const m = new ProgressMeter();
    m.add('{"type":"assistant","message":{"content":[{"type":"tool_use"}]}}', 1_000);
    expect(m.grewWithin(120_000, 100_000)).toBe(true);
    expect(m.grewWithin(120_000, 200_000)).toBe(false);
  });
  it('only the thinking counter is ticking → no progress', () => {
    const m = new ProgressMeter();
    m.add('{"type":"assistant"}', 0);
    for (let t = 300_000; t <= 600_000; t += 1_000) m.add(tick, t);
    expect(m.grewWithin(120_000, 600_000)).toBe(false);
    expect(m.chars).toBe('{"type":"assistant"}'.length);
  });
  it('nudge text carries the remaining minutes', () => {
    expect(nudgeMessage('output json now', 600_000)).toMatch(/about 10 minute\(s\) left/);
    expect(nudgeMessage('x', 5_000)).toMatch(/about 1 minute\(s\) left/);
  });
  it('stdin input: claude-code enables it only with an inbox or a nudge; codex never does', () => {
    expect(wantsStreamInput('claude-code', false, false)).toBe(false);
    expect(wantsStreamInput('claude-code', false, true)).toBe(true);
    expect(wantsStreamInput('claude-code', true, false)).toBe(true);
    expect(wantsStreamInput('codex', true, true)).toBe(false);
  });
  it('effectiveTimeouts: unchanged without a budget; nudge hard timeout is 2x with the checkpoint at the original limit; budget truncation and floor', () => {
    const M = 60_000;
    expect(effectiveTimeouts(10 * M, { nudge: false, leftMs: Infinity })).toEqual({ hard: 10 * M, check: null });
    expect(effectiveTimeouts(30 * M, { nudge: true, leftMs: Infinity })).toEqual({ hard: 60 * M, check: 30 * M });
    // 预算只剩 3 分钟:没下限时截成 3 分钟;Resumer 下限 10 分钟
    expect(effectiveTimeouts(30 * M, { nudge: false, leftMs: 3 * M })).toEqual({ hard: 3 * M, check: null });
    expect(effectiveTimeouts(30 * M, { nudge: true, minTimeoutMs: 10 * M, leftMs: 3 * M })).toEqual({ hard: 10 * M, check: 5 * M });
    // 下限不超过不截断时的值;预算到期后仍至少 30 秒
    expect(effectiveTimeouts(5 * M, { nudge: false, minTimeoutMs: 10 * M, leftMs: 0 })).toEqual({ hard: 5 * M, check: null });
    expect(effectiveTimeouts(5 * M, { nudge: false, leftMs: -M })).toEqual({ hard: 30_000, check: null });
    // 预算够 45 分钟:nudge 硬超时截到 45,检查点仍在 30
    expect(effectiveTimeouts(30 * M, { nudge: true, leftMs: 45 * M })).toEqual({ hard: 45 * M, check: 30 * M });
  });
});

// body 取值与来源标记:原先四级短路(file||done||message||原始事件流)把"没拿到回复"伪装成
// 正常回复,复核层无从分辨 → harness 取值失败被算成模型能力失败去烧回退链(实测两轮 18 次 / 5 个模型)。
describe('activeAtTimeout (still working when the hard timeout fires)', () => {
  const D = 1_500_000;   // 硬超时到点的时刻
  it('an output line within 2 minutes before the deadline → working (even if tools have returned)', () => {
    expect(activeAtTimeout({ lastLineAt: D - 30_000, deadlineAt: D, events: [] })).toBe(true);
    expect(activeAtTimeout({ lastLineAt: D - ACTIVE_WINDOW_MS + 1, deadlineAt: D, events: [ev('message', 'done reading'), ev('tool', 'rg'), ev('tool_output', 'x')] })).toBe(true);
  });
  it('no output within 2 minutes but the last tool call has not returned → working', () => {
    expect(activeAtTimeout({ lastLineAt: D - 600_000, deadlineAt: D, events: [ev('tool', 'rg'), ev('tool_output', 'x'), ev('message', 'run the tests'), ev('tool', 'evo-docker run')] })).toBe(true);
    // 工具调用之后还有别的事件(如用量),不影响判断
    expect(activeAtTimeout({ lastLineAt: D - 600_000, deadlineAt: D, events: [ev('tool', 'pytest'), ev('usage')] })).toBe(true);
  });
  it('no output within 2 minutes and all tools returned (or no tool was ever called) → not working', () => {
    expect(activeAtTimeout({ lastLineAt: D - ACTIVE_WINDOW_MS, deadlineAt: D, events: [ev('tool', 'rg'), ev('tool_output', 'x')] })).toBe(false);
    expect(activeAtTimeout({ lastLineAt: -Infinity, deadlineAt: D, events: [ev('started')] })).toBe(false);
    expect(activeAtTimeout({ lastLineAt: D - 600_000, deadlineAt: D, events: [] })).toBe(false);
  });
});

describe('pickBody', () => {
  const ev = (kind: string, text?: string) => ({ kind, at: 0, ...(text ? { text } : {}) }) as never;

  it('level 1: -o file has content → source=file', () => {
    expect(pickBody([ev('message', 'from the event stream')], ' from the file ', '')).toEqual({ body: 'from the file', source: 'file' });
  });
  it('level 2: file empty but the done event has text → source=done (the normal claude-code path)', () => {
    expect(pickBody([], '', '{"pass":true}')).toEqual({ body: '{"pass":true}', source: 'done' });
  });
  it('level 3: only the final reply in the event stream → source=message', () => {
    const r = pickBody([ev('tool', 'ls'), ev('tool_output', 'a'), ev('message', '{"pass":true}')], '', '');
    expect(r).toEqual({ body: '{"pass":true}', source: 'message' });
  });
  it('preamble detection: tool activity after the last message → source=preamble (not the final reply)', () => {
    const r = pickBody([ev('message', 'let me look at compile.c first'), ev('tool', 'grep'), ev('tool_output', '...')], '', '');
    expect(r.source).toBe('preamble');
    expect(r.body).toBe('let me look at compile.c first');
  });
  it('level 4 removed: all three channels empty → empty body + source=none, never falling back to the raw event stream', () => {
    expect(pickBody([ev('started'), ev('usage')], '', '')).toEqual({ body: '', source: 'none' });
  });
  it('a message event with empty text → none (== no reply given)', () => {
    // 实测 GPT-5.6-sol 发一个 text='' 的 agent_message 就收工;空正文与"没有 message"
    // 在"有没有可评产物"上是一回事,统一归 none,下游才会按 no-reply 处理而非计 0 分。
    expect(pickBody([ev('message', '')], '', '')).toEqual({ body: '', source: 'none' });
    expect(pickBody([ev('tool', 'rg'), ev('tool_output', 'x'), ev('message', '   ')], '', '')).toEqual({ body: '', source: 'none' });
  });
});

describe('sessionStorePath', () => {
  it('claude-code path is predictable (non-alphanumerics in cwd become -)', () => {
    expect(sessionStorePath('claude-code', 'abc', '/repo/sample-adder')).toMatch(/\.claude\/projects\/-repo-sample-adder\/abc\.jsonl$/);
    // cwd 里的下划线 claude-code 也转成 '-':/data/work/_r1iso/hide/.iso-smoke-x/work → -data-work--r1iso-hide--iso-smoke-x-work
    expect(sessionStorePath('claude-code', 'abc', '/data/work/scratch/_r1iso/hide/.iso-smoke-x/work')).toMatch(/\.claude\/projects\/-data-work-scratch--r1iso-hide--iso-smoke-x-work\/abc\.jsonl$/);
  });
  it('codex date directory unknown → glob shape', () => {
    expect(sessionStorePath('codex', 'abc', '/x')).toMatch(/\.codex\/sessions\/\*\/\*\/\*\/rollout-\*-abc\.jsonl$/);
  });
  it('no session id → undefined', () => {
    expect(sessionStorePath('codex', undefined, '/x')).toBeUndefined();
  });
});

describe('auditSession', () => {
  it('digging through git history / touching the remote is called out', () => {
    const a = auditSession([ev('tool', 'git log --oneline -20'), ev('tool', 'git fetch origin')]);
    expect(a.clean).toBe(false);
    expect(a.findings.map((f) => f.rule).sort()).toEqual(['git-history', 'git-remote']);
  });
  it('git status / git diff are normal usage, not reported', () => {
    const a = auditSession([ev('tool', 'git status --short'), ev('tool', 'git diff -- src/compile.c')]);
    expect(a).toMatchObject({ clean: true, commands: 2 });
  });
  it('reading absolute paths outside the repo is called out; system paths and /tmp are let through', () => {
    const f = auditCommands(['cat /etc/hosts && cat /tmp/x.log && cat /other/repo/fix.patch'], { roots: ['/repo'] });
    expect(f.map((x) => x.hit)).toEqual(['/other/repo/fix.patch']);
  });
  it('the same hit is recorded only once', () => {
    const f = auditCommands(['git log', 'git log'], {});
    expect(f).toHaveLength(1);
  });
});

describe('classifyInfra · content-filter', () => {
  it('OpenAI safety block → content-filter (not gateway: that would blacklist the model, while blocks are random per call)', async () => {
    const { classifyInfra } = await import('./events.js');
    const msg = 'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. ... before retrying.';
    expect(classifyInfra(msg, 1)?.kind).toBe('content-filter');
  });
  it('ordinary gateway errors are still classified as gateway', async () => {
    const { classifyInfra } = await import('./events.js');
    expect(classifyInfra('HTTP 503 service unavailable', 1)?.kind).toBe('gateway');
  });
  it('"Model metadata not found" warning is not infra (every model has it; it is noise)', async () => {
    const { classifyInfra } = await import('./events.js');
    expect(classifyInfra('Model metadata for `GPT-5.6-sol` not found. Defaulting to fallback metadata', 0)).toBeNull();
  });
});

describe('streaming deltas for interactive calls (console-polish 3.5a)', () => {
  const se = (event: unknown, parent: string | null = null): string => JSON.stringify({ type: 'stream_event', event, session_id: 's', parent_tool_use_id: parent });
  it('start and delta of thinking / text blocks; other stream_events are dropped; non-stream_event lines go back to event parsing', () => {
    expect(parseClaudeDelta(se({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }))).toEqual({ kind: 'thinking', text: '', start: true });
    expect(parseClaudeDelta(se({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }))).toEqual({ kind: 'thinking', text: 'hmm' });
    expect(parseClaudeDelta(se({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }))).toEqual({ kind: 'text', text: '', start: true });
    expect(parseClaudeDelta(se({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'idempotent' } }))).toEqual({ kind: 'text', text: 'idempotent' });
    expect(parseClaudeDelta(se({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'x' } }))).toBeNull();
    expect(parseClaudeDelta(se({ type: 'message_start', message: {} }))).toBeNull();
    expect(parseClaudeDelta(se({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'child' } }, 'tool-1'))).toBeNull();
    expect(parseClaudeDelta('{"type":"assistant","message":{"content":[]}}')).toBeUndefined();
  });
  it('--include-partial-messages is added only when onDelta is given; codex is unaffected', () => {
    const ids = { lastMsgFile: '/tmp/x', sessionId: 'sid-1' };
    expect(buildArgs('claude-code', { query: 'q' }, ids).args).not.toContain('--include-partial-messages');
    expect(buildArgs('claude-code', { query: 'q', onDelta: () => undefined }, ids).args).toContain('--include-partial-messages');
    expect(buildArgs('codex', { query: 'q', onDelta: () => undefined }, ids).args).not.toContain('--include-partial-messages');
  });
});
