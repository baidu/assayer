import { describe, it, expect, vi, beforeEach } from 'vitest';
import { withSeedAgents } from '../testing/seedAgents.js';

//证据清单 + 追问循环。日志过大时 reviewer 可以派子 agent 深读,
// 判不准时提 needMore 再起局部 reviewer —— 但追问必须有预算,否则不收敛。
const calls: Array<{ name: string; query: string }> = [];
let script: Array<Record<string, unknown> | null> = [];

vi.mock('./run.js', () => ({
  runReviewer: vi.fn(async (i: { name: string; query: string }) => {
    calls.push({ name: i.name, query: i.query });
    const next = script.shift() ?? null;
    return { json: next, raw: '', attempts: 1, model: 'stub' };
  }),
}));

const { reviewWithProbe } = await import('./probe.js');

const base = {
  name: 'f-attr', module: 'modify', question: '两侧同样 SEGV,判不出是脚本问题还是修复无效',
  evidence: [{ path: '/tmp/probe-01-repro-base.log', desc: 'baseline 复现输出' }],
};

beforeEach(() => { calls.length = 0; script = []; delete process.env.EVO_REVIEW_PROBE_ROUNDS; });

describe('reviewWithProbe', () => {
  it('一轮就给结论:直接返回五类 verdict + 证据出处', () => withSeedAgents(async () => {
      script = [{ verdict: 'fix-ineffective', backTo: 'A', reason: '两侧字节级一致', evidence: ['/tmp/probe-01-repro-base.log'] }];
      const r = await reviewWithProbe(base);
      expect(r.verdict).toBe('fix-ineffective');
      expect(r.backTo).toBe('A');
      expect(r.probeRounds).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.query).toContain('/tmp/probe-01-repro-base.log');   // 给的是路径,不是日志正文
  }));

  it('needMore → 起局部子 agent 深读,答案回灌后再判', () => withSeedAgents(async () => {
      script = [
        { needMore: [{ path: '/tmp/probe-02-buildcmd.log', range: 'tail', question: 'make 真的重编了吗' }] },
        { answer: '有 CC src/compile.o,确实重编', quote: 'CC src/compile.o' },
        { verdict: 'fix-ineffective', backTo: 'A', reason: '已重编但行为没变', evidence: ['/tmp/probe-02-buildcmd.log'] },
      ];
      const r = await reviewWithProbe(base);
      expect(r.verdict).toBe('fix-ineffective');
      expect(r.probeRounds).toBe(1);
      expect(calls.map((c) => c.name)).toEqual(['f-attr-r1', 'probe-probe-02-buildcmd.log', 'f-attr-r2']);
      expect(calls[2]!.query).toContain('确实重编');                        // 子 agent 的答案回灌了
  }));

  it('一直追问不收敛 → 到预算就停,返回 unknown(交上层 fail-closed)', () => withSeedAgents(async () => {
      process.env.EVO_REVIEW_PROBE_ROUNDS = '1';
      script = [
        { needMore: [{ path: '/tmp/a.log', question: 'q1' }] },
        { answer: 'a1' },
        { needMore: [{ path: '/tmp/b.log', question: 'q2' }] },   // 预算用完,不再深读
      ];
      const r = await reviewWithProbe(base);
      expect(r.verdict).toBe('unknown');
      expect(calls.filter((c) => c.name.startsWith('probe-'))).toHaveLength(1);
  }));

  it('非法 verdict → unknown,不放行', () => withSeedAgents(async () => {
      script = [{ verdict: 'looks-fine', reason: '随口说的' }];
      expect((await reviewWithProbe(base)).verdict).toBe('unknown');
  }));
});
