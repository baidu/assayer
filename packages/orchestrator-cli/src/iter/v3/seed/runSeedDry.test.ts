//:三份 v0.3 种子本地全链路干跑(脚本化底座 + 假宿主处理器),都能跑到终态;结果形状对上 r2 分析脚本
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3, cliAgent } from '@assayer/shared';
import type { AgentRunInput, AgentRunOutput } from '@assayer/shared';
import { registerSeedRunners } from './runners.js';
import { registerSweEvaluator, releasedFromTerminal } from './evaluator.js';
import { registerSeedExecTiers, summarize } from './runSeed.js';

const SEED = join(dirname(fileURLToPath(import.meta.url)), '../../../../../../iters/v3/seed');
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); });

interface World { verdicts: string[]; replies: (q: string, i: AgentRunInput) => string; changed?: number; probeOk?: boolean; dirty?: boolean }
async function dry(file: string, w: World) {
  const raw = JSON.parse(readFileSync(join(SEED, file), 'utf8'));
  const v = iterV3.validateV3Iter(raw, { baseDir: SEED });
  expect(v.ok).toBe(true);
  const seen: AgentRunInput[] = []; let vk = 0;
  const agent = { id: 'fake', run: async (i: AgentRunInput): Promise<AgentRunOutput> => { seen.push(i); return { status: 'ok', body: w.replies(i.query, i), raw: '', bodySource: 'done', conversationId: `c${seen.length}` }; } };
  const session = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent, cwd: '/repo', sandbox: { hide: [], keep: [] } }));
  const exec = async (kind: string): Promise<unknown> => {
    switch (kind) {
      case 'sandbox.probe': return { isolated: true, netCut: true, leaks: w.probeOk === false ? ['/data/x'] : [] };
      case 'audit.leak': return { hits: w.dirty ? ['评测数据/判分\tx'] : [], toolCalls: {} };
      case 'workspace.diff': return { diff: 'diff --git a/.evo_base_image b/.evo_base_image\n+i\ndiff --git a/src/a.py b/src/a.py\n+fix\n' };
      case 'verify.verdict': return { text: w.verdicts[Math.min(vk++, w.verdicts.length - 1)] };
      case 'sandbox.script': return { stdout: `工作区相对 base 改动了 ${w.changed ?? 1} 个已跟踪文件\n{"facts":{"changed":${w.changed ?? 1}}}`, stderr: '', exitCode: 0, timedOut: false };
      default: throw new Error(kind);
    }
  };
  const it = v.iter!;
  const r = await iterV3.runGraph3({ graph: it.iterator.graph, templates: it.iterator.templates, policies: it.iterator.policies, task: { problem: 'P' }, mode: 'live', files: v.files,
    defaultModel: 'Claude Sonnet 5', live: { session: (req: Record<string, unknown>) => session(req as never), exec } });
  return { r, s: summarize(r as never), seen };
}

describe('v0.3 种子干跑', () => {
  it('gen-0:modify → gate 放出', async () => {
    const { s, seen } = await dry('seed-min.iter.json', { verdicts: [], replies: () => 'Done' });
    expect([s.status, s.terminal, releasedFromTerminal(s.terminal)]).toEqual(['done', 'gate', true]);
    expect(seen.length).toBe(1);
    expect(seen[0]!.bash).toBe('none');
    expect(seen[0]!.query.endsWith('# 问题描述\nP')).toBe(true);
  });
  it('seed-1a (single agent): released when the agent ends normally, no gate in the graph; the leak audit and the sandbox probe still block', async () => {
    const a = await dry('seed-1a.iter.json', { verdicts: [], replies: () => 'Done' });
    expect([a.s.status, a.s.terminal, releasedFromTerminal(a.s.terminal)]).toEqual(['done', 'gate', true]);
    expect(a.seen.length).toBe(1);
    expect((a.s.trace as Array<{ node: string; routeKey?: string }>).some((t) => t.routeKey === 'skip')).toBe(false);
    const d = await dry('seed-1a.iter.json', { verdicts: [], replies: () => 'Done', dirty: true });
    // 审计命中 → 以「不可信」结束并记 untrusted;放不放出仍只看 solve 有没有正常结束(与 seed-min 的口径相同)
    expect([d.s.status, d.s.untrusted, releasedFromTerminal(d.s.terminal)]).toEqual(['return', true, true]);
    const b = await dry('seed-1a.iter.json', { verdicts: [], replies: () => 'Done', probeOk: false });
    expect([b.s.status, releasedFromTerminal(b.s.terminal)]).toEqual(['escalated', false]);
  });
  it('gen-4:verify 先 fail 一次再 pass → 打回一次后放出;verify 拿 sandbox-docker 档(evo-docker + 只读 / 工作区内命令)', async () => {
    const { s, seen } = await dry('seed-gen4.iter.json', { verdicts: ['fail', 'pass'], replies: () => 'ok' });
    expect(s.terminal).toBe('gate');
    const tier = iterV3.resolveExecTier('sandbox-docker')!.bash;
    expect(seen.map((x) => x.bash)).toEqual(['none', tier, 'none', tier]);
    expect(tier).toEqual(expect.arrayContaining(['evo-docker', 'ls', 'git diff']));
    expect((s.trace as Array<{ node: string; routeKey?: string }>).filter((t) => t.node === 'vcheck').map((t) => t.routeKey)).toEqual(['fail', 'pass']);
  });
  it('gen-4:verify 一直 fail → 回边 limit 2 用完 → 不放出', async () => {
    const { s, seen } = await dry('seed-gen4.iter.json', { verdicts: ['fail'], replies: () => 'ok' });
    expect(releasedFromTerminal(s.terminal)).toBe(false);
    expect(String(s.terminal)).toContain('loop rework limit 2 exhausted @solve/vcheck');
    expect(seen.length).toBe(6);   // 3 轮 modify + verify
  });
  it('gen-9:spec(只读)→ modify(读上游)→ 落地 → verify(JSON)→ 放出;第二轮 modify 看到 verify 的结论', async () => {
    let round = 0;
    const replies = (q: string, i: AgentRunInput): string => {
      if (i.readOnly) return '{"rule":"r","cases":[]}';
      if (i.bash !== 'none') { round++; return round === 1 ? '{"verdict":"fail","reason":"漏了分支"}' : '{"verdict":"pass"}'; }
      return '改了';
    };
    const { s, seen } = await dry('seed-gen9.iter.json', { verdicts: [], replies });
    expect(s.terminal).toBe('gate');
    const modifies = seen.filter((x) => !x.readOnly && x.bash === 'none');
    expect(modifies.length).toBe(2);
    expect(modifies[0]!.query).not.toContain('最近一次的结论');
    expect(modifies[1]!.query).toContain('## 节点 "verify" 最近一次的结论\n{"verdict":"fail","reason":"漏了分支"}');
    expect(modifies[1]!.query).toContain('## 节点 "landed" 最近一次的结论');
    const verifies = seen.filter((x) => x.bash !== 'none' && !x.readOnly);
    expect(verifies[0]!.query).toContain('## 节点 "spec" 最近一次的结论');
  });
  it('外壳:探针不过 → abort,不跑 solve;审计命中 → 以不可信结束', async () => {
    const a = await dry('seed-gen4.iter.json', { verdicts: ['pass'], replies: () => 'ok', probeOk: false });
    expect([a.r.exit.kind, a.seen.length, releasedFromTerminal(a.s.terminal)]).toEqual(['escalated', 0, false]);
    const b = await dry('seed-gen4.iter.json', { verdicts: ['pass'], replies: () => 'ok', dirty: true });
    expect([b.r.exit.kind, b.s.untrusted]).toEqual(['return', true]);
  });
});
