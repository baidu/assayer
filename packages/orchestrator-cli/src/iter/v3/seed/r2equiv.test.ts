//:单测级等价。同一组脚本化场景,r2 runGraph 的节点序列 / 路由键 / 终态 / 发给底座的 prompt
// (夹具 __fixtures__/r2equiv.expected.json,由参考检出只读导出)与 v0.3 solve 子图逐项一致。
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3, cliAgent } from '@assayer/shared';
import type { AgentRunInput, AgentRunOutput } from '@assayer/shared';
import { registerSeedRunners } from './runners.js';
import { registerSweEvaluator, releasedFromTerminal } from './evaluator.js';
import { registerSeedExecTiers, summarize } from './runSeed.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEED = join(HERE, '../../../../../../iters/v3/seed');
const scen = JSON.parse(readFileSync(join(HERE, '__fixtures__/r2equiv.scenarios.json'), 'utf8')) as Array<{ name: string; v3: string; replies: Record<string, string[]>; diffs: string[]; verdicts: string[]; landed: number[] }>;
const want = JSON.parse(readFileSync(join(HERE, '__fixtures__/r2equiv.expected.json'), 'utf8')) as Array<{ name: string; status: string; terminal: string; visits: string[]; prompts: Array<{ node: string; prompt: string }> }>;
const GLUE = new Set(['gateRun', 'vverdict', 'modifyUp', 'verifyUp', 'probe', 'probeCheck', 'solve', 'audit', 'auditCheck']);
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); });

async function runV3(s: (typeof scen)[number]) {
  const v = iterV3.validateV3Iter(JSON.parse(readFileSync(join(SEED, s.v3), 'utf8')), { baseDir: SEED });
  const k: Record<string, number> = {};
  const pick = <T>(arr: T[], key: string): T => { const i = k[key] ?? 0; k[key] = i + 1; return arr[Math.min(i, arr.length - 1)]!; };
  const prompts: Array<{ node: string; prompt: string }> = []; let conv = 0;
  const agent = { id: 'fake', run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
    prompts.push({ node: i.tag!, prompt: i.query });
    return { status: 'ok', body: pick(s.replies[i.tag!]!, i.tag!), raw: '', bodySource: 'done', conversationId: `c${++conv}` };
  } };
  const session = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent, cwd: '/repo', sandbox: { hide: [], keep: [] } }));
  const exec = async (kind: string): Promise<unknown> => {
    if (kind === 'sandbox.probe') return { isolated: true, netCut: true, leaks: [] };
    if (kind === 'audit.leak') return { hits: [], toolCalls: {} };
    if (kind === 'workspace.diff') return { diff: pick(s.diffs, 'diff') };
    if (kind === 'verify.verdict') return { text: pick(s.verdicts, 'verdict') };
    if (kind === 'sandbox.script') { const n = pick(s.landed, 'landed'); return { stdout: `工作区相对 base 改动了 ${n} 个已跟踪文件\n{"facts":{"changed":${n}}}`, stderr: '', exitCode: 0, timedOut: false }; }
    throw new Error(kind);
  };
  const it = v.iter!;
  const r = await iterV3.runGraph3({ graph: it.iterator.graph, templates: it.iterator.templates, policies: it.iterator.policies, task: { problem: 'P-问题' },
    mode: 'live', files: v.files, defaultModel: 'm', live: { session: (req: Record<string, unknown>) => session(req as never), exec } });
  const visits = r.trace.filter((t) => !GLUE.has(t.node)).map((t) => (t.routeKey ? `${t.node}:${t.routeKey}` : t.node));
  return { visits, prompts, s: summarize(r as never) };
}

describe('r2 runGraph ≡ v0.3 solve 子图(脚本化场景)', () => {
  it.each(scen.map((s) => s.name))('%s', async (name) => {
    const s = scen.find((x) => x.name === name)!; const w = want.find((x) => x.name === name)!;
    const got = await runV3(s);
    expect(got.visits).toEqual(w.visits);
    expect(releasedFromTerminal(got.s.terminal)).toBe(w.status === 'done');
    expect(got.prompts).toEqual(w.prompts);
  });
});
