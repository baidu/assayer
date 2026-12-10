import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRunInput, AgentRunOutput } from '../ports/coding-agent.js';

// 统一复核调用层的行为测试: 只读会话 / 不续会话 / 模型回退链 / infra 分流 / 框架落盘。
const runs: AgentRunInput[] = [];
let replies: Array<Partial<AgentRunOutput>> = [];

vi.mock('../ports/registry.js', () => ({
  getCodingAgent: () => ({
    id: 'stub',
    run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
      runs.push(i);
      const r = replies.shift() ?? {};
      return { status: 'ok', body: '', bodySource: 'file', raw: '', execCode: 0, ...r };
    },
  }),
}));

const { runReviewer, reviewerModelChain, resetDeadModels, listDeadModels } = await import('./run.js');

beforeEach(() => { runs.length = 0; replies = []; resetDeadModels(); });

describe('runReviewer', () => {
  it('只读会话、不续改码会话、cwd 指向只读副本', async () => {
    replies = [{ body: '```json\n{"pass":true}\n```' }];
    const r = await runReviewer({ name: 'x', query: 'q', readRoot: '/ro/copy' });
    expect(r.json).toEqual({ pass: true });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ readOnly: true, cwd: '/ro/copy' });
    expect(runs[0]!.conversationId).toBeUndefined();   // 复核者 ≠ 被改对象
  });

  it('未产出 JSON → 按回退链换模型重试,并带上重试提示', async () => {
    replies = [{ body: '我先问一下…' }, { body: '{"pass":false}' }];
    const r = await runReviewer({ name: 'x', query: 'q', retryNote: '(请只输出 JSON)' });
    expect(r.json).toEqual({ pass: false });
    expect(runs).toHaveLength(2);
    expect(runs[0]!.model).not.toBe(runs[1]!.model);   // 换了模型
    expect(runs[1]!.query).toContain('(请只输出 JSON)');
  });

  it('infra 命中 → 先同模型重试(不消耗回退链)', async () => {
    const infra = { infra: { kind: 'gateway' as const, detail: '503 无可用渠道' }, body: '' };
    replies = [infra, infra, { body: '{"pass":true}' }];
    const r = await runReviewer({ name: 'x', query: 'q', chain: ['m1', 'm2'] });
    expect(r.json).toEqual({ pass: true });
    expect(runs.map((x) => x.model)).toEqual(['m1', 'm1', 'm1']);   // 三次都同一档,没白烧链
  });

  it('同模型 infra 重试用尽 → 换下一档模型(网关最常见是"某模型无可用渠道",per-model 而非整体故障)', async () => {
    const infra = { infra: { kind: 'gateway' as const, detail: '503 无可用渠道' }, body: '' };
    replies = [infra, infra, infra, { body: '{"pass":false}' }];
    const r = await runReviewer({ name: 'x', query: 'q', chain: ['m1', 'm2'] });
    expect(r.json).toEqual({ pass: false });
    expect(runs.map((x) => x.model)).toEqual(['m1', 'm1', 'm1', 'm2']);
  });

  it('整条链都是 infra → 才回 infra 交上层 escalate', async () => {
    const infra = { infra: { kind: 'gateway' as const, detail: '503' }, body: '' };
    replies = Array.from({ length: 12 }, () => infra);
    const r = await runReviewer({ name: 'x', query: 'q', chain: ['m1', 'm2'] });
    expect(r.json).toBeNull();
    expect(r.infra?.kind).toBe('gateway');
    expect(new Set(runs.map((x) => x.model))).toEqual(new Set(['m1', 'm2']));
  });

  it('结论由框架落盘(只读会话写不了文件)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rev-'));
    replies = [{ body: '{"pass":true,"concerns":[]}' }];
    await runReviewer({ name: 'acr', query: 'q', reviewDir: dir });
    expect(JSON.parse(await readFile(join(dir, 'review-acr.json'), 'utf8'))).toEqual({ pass: true, concerns: [] });
  });

  it('模型链用尽仍无 JSON → json=null(调用方据各自语义 fail-closed 或放行)', async () => {
    replies = [];                                      // 全部空响应
    const r = await runReviewer({ name: 'x', query: 'q', chain: ['m1', 'm2'], maxAttempts: 2 });
    expect(r.json).toBeNull();
    expect(r.attempts).toBe(2);
  });

  it('maxAttempts 限流(活性探测只跑一档)', async () => {
    replies = [];
    await runReviewer({ name: 'liveness', query: 'q', maxAttempts: 1 });
    expect(runs).toHaveLength(1);
  });

  it('__default__ 档不传 model(由网关兜底)', async () => {
    replies = [{ body: '' }, { body: '{"ok":1}' }];
    await runReviewer({ name: 'x', query: 'q', chain: ['only', '__default__'], maxAttempts: 2 });
    expect(runs[1]!.model).toBeUndefined();
  });
});

describe('N11 复核调用到点看进展', () => {
  it('默认传 nudge;EVO_REVIEW_NUDGE=0 不传', async () => {
    replies = [{ body: '{"pass":true}' }];
    await runReviewer({ name: 'x', query: 'q' });
    expect(runs[0]!.nudge?.windowMs).toBe(120_000);
    expect(runs[0]!.nudge?.text).toContain('只输出要求的 json');
    process.env.EVO_REVIEW_NUDGE = '0';
    try {
      replies = [{ body: '{"pass":true}' }];
      await runReviewer({ name: 'y', query: 'q' });
      expect(runs[1]!.nudge).toBeUndefined();
    } finally { delete process.env.EVO_REVIEW_NUDGE; }
  });
});

describe('reviewerModelChain', () => {
  it('CROSS_MODEL 打头(优先与主改码不同家族)、末档 __default__ 兜底', () => {
    const c = reviewerModelChain();
    expect(c.at(-1)).toBe('__default__');
    expect(c.length).toBeGreaterThan(1);
  });
  it('seed 优先于 CROSS_MODEL', () => {
    expect(reviewerModelChain('my-model')[0]).toBe('my-model');
  });
});

describe('网关不可用模型的进程内记忆', () => {
  it('某模型连着 gateway 失败 → 记进黑名单,后续复核直接跳过它(否则每次都白等约 1 分钟)', async () => {
    const infra = { infra: { kind: 'gateway' as const, detail: '503 无可用渠道' }, body: '' };
    replies = [infra, infra, infra, { body: '{"ok":1}' }];
    await runReviewer({ name: 'a', query: 'q', chain: ['dead', 'alive'] });
    expect(listDeadModels()).toContain('dead');

    runs.length = 0;
    replies = [{ body: '{"ok":2}' }];
    await runReviewer({ name: 'b', query: 'q', chain: ['dead', 'alive'] });
    expect(runs.map((x) => x.model)).toEqual(['alive']);   // 第二次直接用活的那档
  });

  it('鉴权类 infra 不记黑名单(那是配置问题,换模型也一样)', async () => {
    const infra = { infra: { kind: 'auth' as const, detail: '401' }, body: '' };
    replies = [infra, infra, infra, { body: '{"ok":1}' }];
    await runReviewer({ name: 'a', query: 'q', chain: ['m1', 'm2'] });
    expect(listDeadModels()).not.toContain('m1');
  });

  it('全链都被标坏时退回原链(不把自己饿死)', async () => {
    const infra = { infra: { kind: 'gateway' as const, detail: '503' }, body: '' };
    replies = Array.from({ length: 12 }, () => infra);
    await runReviewer({ name: 'a', query: 'q', chain: ['m1', 'm2'] });
    expect(listDeadModels().sort()).toEqual(['m1', 'm2']);
    runs.length = 0;
    replies = [{ body: '{"ok":1}' }];
    const r = await runReviewer({ name: 'b', query: 'q', chain: ['m1', 'm2'] });
    expect(r.json).toEqual({ ok: 1 });
    expect(runs.length).toBeGreaterThan(0);
  });
});

describe('no-reply 模型', () => {
  it('不回复 → 不同模型重试,直接换下一档', async () => {
    const nr = { infra: { kind: 'no-reply' as const, detail: '底座未产出最终回复' }, body: '' };
    replies = [nr, { body: '{"pass":true}' }];
    const r = await runReviewer({ name: 'a', query: 'q', chain: ['grok', 'glm'] });
    expect(r.json).toEqual({ pass: true });
    expect(runs.map((x) => x.model)).toEqual(['grok', 'glm']);
  });
  it('同一模型累计 2 次不回复 → 后续复核把它挪到链尾;gateway 黑名单规则不变', async () => {
    const nr = { infra: { kind: 'no-reply' as const, detail: 'x' }, body: '' };
    replies = [nr, { body: '{"ok":1}' }, nr, { body: '{"ok":2}' }];
    await runReviewer({ name: 'a', query: 'q', chain: ['grok', 'glm'] });
    await runReviewer({ name: 'b', query: 'q', chain: ['grok', 'glm'] });
    runs.length = 0;
    replies = [{ body: '{"ok":3}' }];
    await runReviewer({ name: 'c', query: 'q', chain: ['grok', 'glm'] });
    expect(runs.map((x) => x.model)).toEqual(['glm']);
    expect(listDeadModels()).not.toContain('grok');
  });
  it('链上只有一档时,不回复仍按原规则同模型重试', async () => {
    const nr = { infra: { kind: 'no-reply' as const, detail: 'x' }, body: '' };
    replies = [nr, { body: '{"ok":1}' }];
    const r = await runReviewer({ name: 'a', query: 'q', chain: ['only'] });
    expect(r.json).toEqual({ ok: 1 });
    expect(runs.map((x) => x.model)).toEqual(['only', 'only']);
  });
  it('挪到链尾也排在 __default__ 之前;正常回复一次就恢复原位;429 不记黑名单', async () => {
    const nr = { infra: { kind: 'no-reply' as const, detail: 'x' }, body: '' };
    replies = [nr, { body: '{"ok":1}' }, nr, { body: '{"ok":2}' }];
    await runReviewer({ name: 'a', query: 'q', chain: ['grok', 'glm', '__default__'] });
    await runReviewer({ name: 'b', query: 'q', chain: ['grok', 'glm', '__default__'] });
    runs.length = 0;
    replies = [{ infra: { kind: 'gateway' as const, detail: 'x' }, body: '' }, { infra: { kind: 'gateway' as const, detail: 'x' }, body: '' }, { infra: { kind: 'gateway' as const, detail: 'x' }, body: '' }, { body: '{"ok":3}' }];
    await runReviewer({ name: 'c', query: 'q', chain: ['grok', 'glm', '__default__'] });
    expect(runs.map((x) => x.model)).toEqual(['glm', 'glm', 'glm', 'grok']);   // glm 挂了才轮到被挪后的 grok,__default__ 在最后
    resetDeadModels();
    const rl = { infra: { kind: 'gateway' as const, detail: '429 Too Many Requests' }, body: '' };
    replies = [rl, rl, rl, { body: '{"ok":4}' }];
    await runReviewer({ name: 'd', query: 'q', chain: ['m1', 'm2'] });
    expect(listDeadModels()).not.toContain('m1');
  });
});
