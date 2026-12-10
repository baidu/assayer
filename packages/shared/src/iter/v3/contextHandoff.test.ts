//:上下文交接(context-handoff)、上下文守卫与模型窗口表
import { describe, it, expect } from 'vitest';
import { resilientSession, HANDOFF_NOTE_PROMPT, HANDOFF_CONTINUE_PREFIX, type RawSession } from './resilience.js';
import { contextUsageOf } from '../../adapters/cli-agent/codingAgent.js';
import { contextWindowOf, contextRatioOf, CONSERVATIVE_WINDOW } from '../../adapters/cli-agent/modelWindows.js';

const CH = { impl: 'registry://resilience/context-handoff' };

describe('context-handoff', () => {
  it('上下文满 → 原会话写交接笔记(不带守卫)→ 新会话带接续说明重发原任务;不占稳定性额度', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const raw: RawSession = async (req) => {
      calls.push({ prompt: req.prompt, conv: req.conversationId, res: req.resilience });
      if (calls.length === 1) return { body: '', infra: { kind: 'context-limit', detail: '用量 ≥ 上限' }, conversationId: 'c1' };
      if (req.prompt === HANDOFF_NOTE_PROMPT) return { body: 'OK', conversationId: 'c1' };
      return { body: '完成', conversationId: 'c2' };
    };
    const r = await resilientSession(raw)({ driver: 'coding-agent', model: 'm', prompt: '原任务', resilience: { ...CH, quota: { perModel: 1 } } });
    expect(r.body).toBe('完成');
    expect(r.handoffs).toBe(1);
    expect(calls[1]).toEqual({ prompt: HANDOFF_NOTE_PROMPT, conv: 'c1', res: undefined });
    expect(calls[2]).toMatchObject({ prompt: HANDOFF_CONTINUE_PREFIX + '原任务', conv: undefined });
    expect((r.attempts as unknown[]).length).toBe(1);
  });

  it('最多交接 2 次,第 3 次仍满 → 按失败结束', async () => {
    let n = 0;
    const raw: RawSession = async (req) => (req.prompt === HANDOFF_NOTE_PROMPT ? { body: 'OK' } : (n++, { body: '', infra: { kind: 'context-limit' }, conversationId: `c${n}` }));
    const r = await resilientSession(raw)({ driver: 'coding-agent', model: 'm', prompt: 'x', resilience: CH });
    expect(n).toBe(3);
    expect(r.status).toBe('infra');
    expect(r.handoffs).toBe(2);
  });

  it('缺省 watchdog-rotate 遇到 context-limit 直接停(重试也会立刻再满)', async () => {
    let n = 0;
    const raw: RawSession = async () => { n++; return { body: '', infra: { kind: 'context-limit' } }; };
    const r = await resilientSession(raw)({ driver: 'coding-agent', model: 'm', prompt: 'x' });
    expect(n).toBe(1);
    expect(r.status).toBe('infra');
  });
});

describe('上下文守卫的输入', () => {
  it('stream-json 行:assistant usage 求和;压缩事件;别的行忽略', () => {
    expect(contextUsageOf(JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 3 } } }))).toEqual({ tokens: 118 });
    expect(contextUsageOf(JSON.stringify({ type: 'system', subtype: 'compact_boundary' }))).toEqual({ tokens: 0, compacted: true });
    expect(contextUsageOf(JSON.stringify({ type: 'user', message: { content: 'usage' } }))).toBeUndefined();
    expect(contextUsageOf('not json usage')).toBeUndefined();
  });
  it('模型窗口:片段最长匹配,环境变量可覆盖,查不到用保守缺省', () => {
    expect(contextWindowOf('Claude Sonnet 5', {})).toBe(128_000);
    expect(contextWindowOf('GPT-6-astra', {})).toBe(272_000);
    expect(contextWindowOf('unknown-x', {})).toBe(CONSERVATIVE_WINDOW);
    expect(contextWindowOf('Claude Sonnet 5', { EVO_MODEL_CONTEXT_WINDOWS: '{"sonnet 5": 1000000}' })).toBe(1_000_000);
  });
  it('阈值:killOn 的 context>N% 优先;选了 context-handoff 缺省 80%;都没有不守卫', () => {
    expect(contextRatioOf({ liveness: { killOn: ['context>80%'] } })).toBe(0.8);
    expect(contextRatioOf(CH)).toBe(0.8);
    expect(contextRatioOf({})).toBeUndefined();
    expect(contextRatioOf(undefined)).toBeUndefined();
  });
});
