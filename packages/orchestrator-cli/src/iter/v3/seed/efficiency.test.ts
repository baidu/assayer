//:效率记录——底座 usage 读取、端口内合计、按节点拆分、seed_summary 字段形状
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3, cliAgent } from '@assayer/shared';
import type { AgentRunInput, AgentRunOutput } from '@assayer/shared';
import { registerSeedRunners } from './runners.js';
import { registerSweEvaluator } from './evaluator.js';
import { registerSeedExecTiers, efficiencyOf, meterSession } from './runSeed.js';
import { effFromLog } from './backfillEff.js';
import { frictionFromLog } from './friction.js';
import { readCase } from '../touchstone/runTouchstone.js';
import { TouchstoneState, type Evaluate } from '../touchstone/state.js';
import { effCells, frictionSummary, noVerdictSummary, type CaseEff, type GenEval } from '../touchstone/census.js';
import type { Outcome } from './evaluator.js';

const SEED = join(dirname(fileURLToPath(import.meta.url)), '../../../../../../iters/v3/seed');
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); });

const asst = (id: string, u: Record<string, number>): string => JSON.stringify({ type: 'assistant', message: { id, usage: u } });

describe('claude-code usage 读取', () => {
  it('有 result 事件:用它的合计(流里同一 message.id 的重复行与占位 output 不计)', () => {
    const m = new cliAgent.UsageMeter();
    m.add(asst('a', { input_tokens: 100, output_tokens: 1 }));
    m.add(asst('a', { input_tokens: 100, output_tokens: 1 }));
    m.add(JSON.stringify({ type: 'result', usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 300, output_tokens: 50 } }));
    expect(m.get()).toEqual({ input: 120, cacheRead: 300, output: 50 });
  });
  it('没有 result(进程被停):按 message.id 去重求和,标 partial;没有任何 usage → undefined', () => {
    const m = new cliAgent.UsageMeter();
    m.add(asst('a', { input_tokens: 100, cache_read_input_tokens: 10, output_tokens: 1 }));
    m.add(asst('a', { input_tokens: 100, cache_read_input_tokens: 10, output_tokens: 7 }));
    m.add(asst('b', { input_tokens: 200, output_tokens: 3 }));
    m.add('not json usage');
    expect(m.get()).toEqual({ input: 300, cacheRead: 10, output: 10, partial: true });
    expect(new cliAgent.UsageMeter().get()).toBeUndefined();
  });
});

describe('codex usage 读取', () => {
  it('turn.completed 的 usage 累加(input 含缓存写入;cacheRead 取 cached_input_tokens);别的行不计', () => {
    const m = new cliAgent.UsageMeter();
    m.add(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
    m.add(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 30 } }));
    m.add(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 10 } }));
    expect(m.get()).toEqual({ input: 1200, cacheRead: 600, output: 60 });
  });
});

describe('会话端口合计', () => {
  it('重试与交接笔记的 usage 都算进本次端口调用;没报用量时不带 usage', async () => {
    let n = 0;
    const raw: iterV3.RawSession = async (req) => {
      n++;
      if (n === 1) return { body: '', infra: { kind: 'context-limit' }, conversationId: 'c1', usage: { input: 10, cacheRead: 0, output: 1, partial: true } };
      if (n === 2) return { body: 'OK', usage: { input: 5, cacheRead: 0, output: 1 } };   // 交接笔记
      return { body: String(req.prompt).includes('[Handoff] This is a new session continuing previous work') ? '完成' : '?', usage: { input: 20, cacheRead: 3, output: 4 } };
    };
    const r = await iterV3.resilientSession(raw)({ driver: 'coding-agent', model: 'm', prompt: 'x', resilience: { impl: 'registry://resilience/context-handoff' } });
    expect(r.body).toBe('完成');
    expect(r.usage).toEqual({ input: 35, cacheRead: 3, output: 6, partial: true });
    const plain = await iterV3.resilientSession(async () => ({ body: 'ok' }))({ driver: 'coding-agent', model: 'm', prompt: 'x' });
    expect(plain.usage).toBeUndefined();
  });
});

describe('评测宿主带回效率', () => {
  const eff = (t: number): CaseEff => ({ wallSec: 10, tokens: { input: t, cacheRead: 0, output: 0, total: t }, byNode: { modify: { calls: 1, tokens: t } } });
  it('readCase 读 seed_summary.efficiency;旧产物没有 → null', () => {
    const d = mkdtempSync(join(tmpdir(), 'evo-eff-'));
    writeFileSync(join(d, 'seed_summary.json'), JSON.stringify({ result: { terminal: 'gate' }, efficiency: eff(5) }));
    writeFileSync(join(d, 'judgeA.result'), 'RESOLVED\n');
    expect(readCase(d).efficiency).toEqual(eff(5));
    writeFileSync(join(d, 'seed_summary.json'), JSON.stringify({ result: { terminal: 'gate' } }));
    expect(readCase(d).efficiency).toBeNull();
  });
  it('eval.json 的 effs 与 runs 按下标对齐;复核只跑子集;旧档案没有 effs 时补空位', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-eff-'));
    const ids = ['a', 'b'];
    let n = 0;
    const evaluate: Evaluate = async (_p, sub) => { n++; return Object.fromEntries(sub.map((id) => [id, { outcome: 'D' as const, efficiency: id === 'b' && n === 1 ? null : eff(n * 100) }])); };
    const st = new TouchstoneState({ root, seedIter: join(SEED, 'seed-min.iter.json'), suite: { name: 's', ids }, evaluate, lintWords: [], validate: (raw, baseDir) => iterV3.validateV3Iter(raw, { baseDir }) });
    st.init();
    await st.evaluate('gen-0', {});
    await st.evaluate('gen-0', { ids: ['a'], k: 1 });
    let ev = st.evalOf('gen-0')!;
    expect(ev.runs.length).toBe(2);
    expect(ev.effs).toEqual([{ a: eff(100), b: null }, { a: eff(200) }]);
    // 旧档案:有 runs 没有 effs
    writeFileSync(join(root, 'gens', 'gen-0', 'eval.json'), JSON.stringify({ gen: 'gen-0', runs: ev.runs }));
    await st.evaluate('gen-0', { ids: ['b'], k: 1 });
    ev = st.evalOf('gen-0')!;
    expect(ev.effs).toEqual([{}, {}, { b: eff(300) }]);
    // 工作区:逐题摘要(通用列)带 token / 墙钟 / 按节点;档案摘要带每题 token
    const ws = st.workspace();
    const sum = readFileSync(join(ws.dir, 'evidence', 'gen-0', 'SUMMARY.md'), 'utf8');
    expect(sum).toContain('| b | D/D | 0.0M | 0m | modify ×1 / 0.0M |');
    expect(ws.archiveText).toContain('每题 token');
    expect(ws.censusText).toContain('# 跨代逐题 token / 墙钟');
  });
});

describe('旧产物回填(backfillEff)', () => {
  const init = (s: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: s });
  const result = (inp: number, out: number, ms: number) => JSON.stringify({ type: 'result', duration_ms: ms, usage: { input_tokens: inp, cache_read_input_tokens: 0, output_tokens: out } });
  it('会话段数与 agent 步数相同 → 按节点拆分;被停的段按去重求和标 partial', () => {
    const log = [init('s1'), asst('m1', { input_tokens: 9, output_tokens: 1 }), result(100, 10, 2000),
      init('s2'), result(50, 5, 1000),
      init('s3'), asst('m2', { input_tokens: 30, output_tokens: 1 }), asst('m2', { input_tokens: 30, output_tokens: 1 })].join('\n');
    const trace = [{ node: 'modify', kind: 'claim' }, { node: 'verify', kind: 'claim' }, { node: 'vcheck', kind: 'check' }, { node: 'modify', kind: 'claim' }];
    const e = effFromLog(log, trace, undefined);
    expect(e).toEqual({ wallSec: 3, durationSec: 3, tokens: { input: 180, cacheRead: 0, output: 16, total: 196, partial: true },
      byNode: { modify: { calls: 2, tokens: 141 }, verify: { calls: 1, tokens: 55 } },
      seq: [{ node: 'modify', continued: false, tokens: 110 }, { node: 'verify', continued: false, tokens: 55 }, { node: 'modify', continued: false, tokens: 31 }] });
  });
  it('调用序列:同一 session_id 再出现记为续接;对不上时节点记 ?', () => {
    const e = effFromLog([init('s1'), result(10, 1, 500), init('s1'), result(5, 1, 500), init('s2'), result(7, 1, 500)].join('\n'), [{ node: 'verify', kind: 'agent' }], 1);
    expect(e.seq).toEqual([{ node: '?', continued: false, tokens: 11 }, { node: '?', continued: true, tokens: 6 }, { node: '?', continued: false, tokens: 8 }]);
    expect(effCells([e])[2]).toBe('?(新) 0.0M → ?(续) 0.0M → ?(新) 0.0M');
  });
  it('段数对不上 → byNode null,只给合计;没有 usage → tokens null;墙钟给了就用', () => {
    const e = effFromLog([init('s1'), result(10, 1, 500), init('s2'), result(10, 1, 500)].join('\n'), [{ node: 'modify', kind: 'agent' }], 42.4);
    expect([e.byNode, e.tokens?.total, e.wallSec]).toEqual([null, 22, 42]);
    expect(effFromLog(init('s1'), [{ node: 'modify', kind: 'agent' }], 1).tokens).toBeNull();
  });
});

describe('efficiencyOf', () => {
  it('按路径末段归到节点,调用次数含无 usage 的调用;totals 缺失 → tokens null;没录制 → byNode null', () => {
    const tape = [
      { path: 'solve/modify', port: 'session', request: {}, response: { usage: { input: 100, cacheRead: 0, output: 10 } } },
      { path: 'solve/verify', port: 'session', request: {}, response: { usage: { input: 50, cacheRead: 5, output: 5 } } },
      { path: 'solve/modify', port: 'session', request: { conversationId: 'c1' }, response: { usage: { input: 30, cacheRead: 0, output: 3 } } },
      { path: 'solve/vcheck', port: 'exec', response: {} },
      { path: 'solve/verify', port: 'session', response: { body: 'x' } },
    ];
    const e = efficiencyOf({ wallSec: 12.6, totals: { input: 180, cacheRead: 5, output: 18 }, tape });
    expect(e).toEqual({ wallSec: 13, tokens: { input: 180, cacheRead: 5, output: 18, total: 203 },
      byNode: { modify: { calls: 2, tokens: 143 }, verify: { calls: 2, tokens: 60 } },
      seq: [{ node: 'modify', continued: false, tokens: 110 }, { node: 'verify', continued: false, tokens: 60 }, { node: 'modify', continued: true, tokens: 33 }, { node: 'verify', continued: false, tokens: null }] });
    expect(effCells([e])[2]).toBe('modify(新) 0.0M → verify(新) 0.0M → modify(续) 0.0M → verify(新) —');
    expect(efficiencyOf({ wallSec: 1, totals: undefined })).toEqual({ wallSec: 1, tokens: null, byNode: null });
    const none = efficiencyOf({ wallSec: 1, totals: undefined, tape: [{ path: 'modify', port: 'session', response: { body: 'x' } }] });
    expect(none.byNode).toEqual({ modify: { calls: 1, tokens: null } });
  });

  it('超时未收敛:按尝试计次数与耗时,标出调用序列里的那几次;last = 最后一次会话调用以未收敛结束', async () => {
    // 用稳定性层真实产出的会话结果:底座跑满时限被停、到点时还在干活
    const killed = { body: '', bodySource: 'none', timedOut: true, activeAtTimeout: true, execCode: 143, infra: { kind: 'no-reply', detail: '底座未产出最终回复(execCode=143)' }, usage: { input: 40, cacheRead: 0, output: 2, partial: true } };
    const session = (outs: Array<Record<string, unknown>>) => { let k = 0; return iterV3.resilientSession(async () => outs[k++] as never); };
    const nc = await session([killed, killed])({ driver: 'coding-agent', chain: ['m'] } as never) as { attempts: Array<{ ms: number }> };
    nc.attempts[0]!.ms = 1_500_400; nc.attempts[1]!.ms = 1_499_800;
    const retried = await session([killed, { body: '改好了', usage: { input: 9, cacheRead: 0, output: 1 } }])({ driver: 'coding-agent', chain: ['m'] } as never) as { attempts: Array<{ ms: number }> };
    retried.attempts[0]!.ms = 1_500_000; retried.attempts[1]!.ms = 60_000;
    const ok = { path: 'solve/verify', port: 'session', request: {}, response: { body: 'x', attempts: [{ model: 'm', ok: true, ms: 5000 }] } };
    const call = (response: unknown) => ({ path: 'solve/modify', port: 'session', request: {}, response });

    const e = efficiencyOf({ wallSec: 3100, totals: undefined, tape: [call(retried), ok, call(nc)] });
    expect(e.nonConverged).toEqual({ calls: 3, sec: 4500, last: true });
    expect(e.seq!.map((c) => c.nonConverged ?? false)).toEqual([true, false, true]);
    expect(effCells([e])[2]).toBe('modify(新,超时未收敛) 0.0M → verify(新) — → modify(新,超时未收敛) 0.0M');
    // 中途未收敛过、最后一次会话调用正常结束 → last = false
    expect(efficiencyOf({ wallSec: 1, totals: undefined, tape: [call(nc), ok] }).nonConverged).toEqual({ calls: 2, sec: 3000, last: false });
    // 通道故障(到点时没在干活)不算未收敛;没有未收敛时不写这个字段
    const ch = await session([{ ...killed, activeAtTimeout: undefined }, { ...killed, activeAtTimeout: undefined }])({ driver: 'coding-agent', chain: ['m'] } as never);
    const none = efficiencyOf({ wallSec: 1, totals: undefined, tape: [call(ch)] });
    expect('nonConverged' in none).toBe(false); expect(none.seq).toEqual([{ node: 'modify', continued: false, tokens: 84 }]);
    // 录制里的 attempts 是次数而不是逐次记录(T1)→ 不当成未收敛,也不报错
    expect(efficiencyOf({ wallSec: 1, totals: undefined, tape: [{ path: 'a', port: 'session', request: {}, response: { body: 'x', attempts: 1 } }] }).seq).toEqual([{ node: 'a', continued: false, tokens: null }]);
  });

  it('gen-4 干跑:verify fail 一次 → modify / verify 各 2 次,外层合计与按节点之和一致', async () => {
    const raw = JSON.parse(readFileSync(join(SEED, 'seed-gen4.iter.json'), 'utf8'));
    const v = iterV3.validateV3Iter(raw, { baseDir: SEED });
    let k = 0; let vk = 0;
    const agent = { id: 'fake', run: async (_i: AgentRunInput): Promise<AgentRunOutput> => {
      k++; return { status: 'ok', body: 'ok', raw: '', bodySource: 'done', conversationId: `c${k}`, usage: { input: 100 * k, cacheRead: k, output: 10 } };
    } };
    const metered = meterSession(iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent, cwd: '/repo', sandbox: { hide: [], keep: [] } })));
    const exec = async (kind: string): Promise<unknown> => {
      switch (kind) {
        case 'sandbox.probe': return { isolated: true, netCut: true, leaks: [] };
        case 'audit.leak': return { hits: [], toolCalls: {} };
        case 'workspace.diff': return { diff: 'diff --git a/src/a.py b/src/a.py\n+fix\n' };
        case 'verify.verdict': return { text: ['fail', 'pass'][Math.min(vk++, 1)] };
        case 'sandbox.script': return { stdout: '{"facts":{"changed":1}}', stderr: '', exitCode: 0, timedOut: false };
        default: throw new Error(kind);
      }
    };
    const it3 = v.iter!;
    const r = await iterV3.runGraph3({ graph: it3.iterator.graph, templates: it3.iterator.templates, policies: it3.iterator.policies, task: { problem: 'P' }, mode: 'live', files: v.files,
      defaultModel: 'Claude Sonnet 5', live: { session: (req: Record<string, unknown>) => metered.session(req as never), exec } });
    const e = efficiencyOf({ wallSec: 3, totals: metered.totals(), tape: r.tape.events });
    expect(e.tokens).toEqual({ input: 1000, cacheRead: 10, output: 40, total: 1050 });
    expect(Object.fromEntries(Object.entries(e.byNode!).map(([n, x]) => [n, x.calls]))).toEqual({ modify: 2, verify: 2 });
    expect(Object.values(e.byNode!).reduce((s, x) => s + (x.tokens ?? 0), 0)).toBe(1050);
    // gen-4 的 modify 没设 session:打回后再进入是新会话
    expect(e.seq!.map((c) => `${c.node}:${c.continued}`)).toEqual(['modify:false', 'verify:false', 'modify:false', 'verify:false']);
  });
});

describe('环境摩擦', () => {
  const init = (sid: string): string => JSON.stringify({ type: 'system', subtype: 'init', session_id: sid });
  const turn = (id: string, cmd: string, u = { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 5 }): string => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: cmd } }], usage: u } });
  const deniedRes = (id: string): string => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'This command requires approval' }] } });
  const okRes = (id: string): string => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  it('frictionFromLog:数被拒调用、累加那一轮用量、同一轮多个只算一次、取最常见前缀;没有被拒 → undefined', () => {
    const log = [init('s1'),
      turn('a1', 'evo-docker run --rm img'), okRes('a1'),
      turn('a2', 'pwd -P'), deniedRes('a2'),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a3', name: 'Bash', input: { command: 'ls -la /data/work/x' } }, { type: 'tool_use', id: 'a4', name: 'Bash', input: { command: 'tar czf - .' } }] , usage: { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 10 } } }),
      deniedRes('a3'), deniedRes('a4'),
      turn('a5', 'pwd -P'), deniedRes('a5'),
    ].join('\n');
    expect(frictionFromLog(log)).toEqual({ deniedToolCalls: 4, deniedTokens: 155 + 1010 + 155, topDenied: ['bash pwd -P', 'bash ls -la /data/work/x', 'bash tar czf - .'] });
    // 文件读写越出沙箱也算;标签带工具名与路径
    const fs = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g1', name: 'Glob', input: { path: '/x/out/e/t/sbx', pattern: '*' } }], usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 1 } } });
    const fsDeny = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'g1', is_error: true, content: 'Claude requested permissions to read from /x/out/e/t/sbx' }] } });
    expect(frictionFromLog([init('s1'), fs, fsDeny].join('\n'))).toEqual({ deniedToolCalls: 1, deniedTokens: 11, topDenied: ['glob /x/out/e/t/sbx'] });
    expect(frictionFromLog([init('s1'), turn('a1', 'ls'), okRes('a1')].join('\n'))).toBeUndefined();
    expect(frictionFromLog('')).toBeUndefined();
  });
  it('result 行的 permission_denials 也算:会话里找不到对应轮的只计次', () => {
    const log = [init('s1'), turn('a1', 'evo-docker ps'), okRes('a1'), JSON.stringify({ type: 'result', permission_denials: [{ tool_name: 'Bash', tool_use_id: 'z9', tool_input: { command: 'find / -name x' } }] })].join('\n');
    expect(frictionFromLog(log)).toEqual({ deniedToolCalls: 1, deniedTokens: 0, topDenied: ['bash find / -name x'] });
  });
  it('底座不报逐轮用量(usage 全 0):按该会话 result 的总用量 / 轮数估,并标 estimated', () => {
    const zero = { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
    const log = [init('s1'), turn('a1', 'ls', zero), okRes('a1'), turn('a2', 'pwd -P', zero), deniedRes('a2'), turn('a3', 'evo-docker ps', zero), okRes('a3'),
      JSON.stringify({ type: 'result', num_turns: 3, usage: { input_tokens: 1500, cache_read_input_tokens: 1500, output_tokens: 0 } }), init('s2'), turn('b1', 'find /', zero), deniedRes('b1')].join('\n');
    // s1:3000 / 3 轮 = 1000;s2 没有 result 行 → 估不出,只计次
    expect(frictionFromLog(log)).toEqual({ deniedToolCalls: 2, deniedTokens: 1000, topDenied: ['bash find /', 'bash pwd -P'], estimated: true });
  });
  it('effFromLog 带上 friction;census 的 frictionSummary 汇总占比与前缀', () => {
    const log = [init('s1'), turn('a1', 'pwd -P', { input_tokens: 900, cache_read_input_tokens: 100, output_tokens: 0 }), deniedRes('a1'), JSON.stringify({ type: 'result', duration_ms: 10, usage: { input_tokens: 900, cache_read_input_tokens: 100, output_tokens: 0 } })].join('\n');
    const e = effFromLog(log, [{ node: 'modify', kind: 'agent' }], 1);
    expect(e.friction).toEqual({ deniedToolCalls: 1, deniedTokens: 1000, topDenied: ['bash pwd -P'] });
    const g: GenEval = { gen: 'gen-1', runs: [{ a: 'M' as Outcome, b: 'D' as Outcome }], effs: [{ a: { ...e, tokens: { input: 900, cacheRead: 100, output: 0, total: 1000 } }, b: { wallSec: 1, tokens: { input: 3000, cacheRead: 0, output: 0, total: 3000 }, byNode: null } }] };
    expect(frictionSummary(g)).toEqual({ deniedCalls: 1, deniedTokens: 1000, share: 0.25, top: ['bash pwd -P'], cases: 1, estimated: false });
    expect(frictionSummary({ gen: 'x', runs: [{}], effs: [{ a: null }] })).toBeNull();
  });
  it('复核没结论(skip 路由)→ effFromLog 标 noVerdict;census 的 noVerdictSummary 数观测与其中放出的;老档案 null', () => {
    const log = init('s1');
    expect(effFromLog(log, [{ node: 'verify', kind: 'agent' }, { node: 'verifyGate', kind: 'check', routeKey: 'skip' }], 1).noVerdict).toBe(true);
    expect(effFromLog(log, [{ node: 'verify', kind: 'agent' }, { node: 'verifyGate', kind: 'check', routeKey: 'pass' }], 1).noVerdict).toBeUndefined();
    const nv = { wallSec: 1, tokens: null, byNode: null, noVerdict: true };
    const g: GenEval = { gen: 'gen-1', runs: [{ a: 'M' as Outcome, b: 'D' as Outcome, c: 'B' as Outcome }, { a: 'M' as Outcome, c: 'b' as Outcome }], effs: [{ a: nv, b: nv, c: { wallSec: 1, tokens: null, byNode: null } }, { a: nv, c: nv }] };
    expect(noVerdictSummary(g)).toEqual({ observations: 4, released: 3, cases: ['a', 'b', 'c'] });   // c 第 2 跑也没结论但被拦(b)
    expect(noVerdictSummary({ gen: 'x', runs: [{ a: 'D' as Outcome }], effs: [{ a: { wallSec: 1, tokens: null, byNode: null } }] })).toBeNull();
    expect(noVerdictSummary({ gen: 'old', runs: [{ a: 'M' as Outcome }] })).toBeNull();
  });
  it('sandbox-docker 执行档:evo-docker + 只读 / 工作区内命令,不含 shell 类(python / sed / tar / git commit)', () => {
    const t = iterV3.resolveExecTier('sandbox-docker')!;
    expect(t.bash).toEqual(expect.arrayContaining(['evo-docker', 'ls', 'cat', 'grep', 'find', 'cp', 'git diff', 'git status']));
    expect((t.bash as string[]).some((c) => /python|sed|awk|tar|curl|commit|push/.test(c))).toBe(false);
  });
});
