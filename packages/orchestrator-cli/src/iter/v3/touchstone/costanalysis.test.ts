//:开销分析必交项——开销前 3 题、补问、二次放行、档案记录、换亲代、无效率数据跳过
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, appendFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3, cliAgent } from '@assayer/shared';
import type { AgentRunInput, AgentRunOutput } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator, type Outcome } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { TouchstoneState, type Evaluate } from './state.js';
import { registerTouchstoneRunners, makeTouchstoneExec } from './runners.js';
import { costTop, census, renderCensus } from './census.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const EVO = join(ROOT, 'iters/v3/touchstone');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 8 }, (_, i) => `repo__repo-${1000 + i}`);
const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners(); iterV3.registerExecTier('shell', { bash: 'all' }); });
const eff = (t: number) => ({ wallSec: 60, tokens: { input: t, cacheRead: 0, output: 0, total: t }, byNode: null });
// 第 i 题 token = (i+1)M → 开销前 3 题是 1007 / 1006 / 1005
const evalEff: Evaluate = async (_p, ids) => Object.fromEntries(ids.map((id) => [id, { outcome: (IDS.indexOf(id) < 3 ? 'D' : 'M') as Outcome, efficiency: eff((IDS.indexOf(id) + 1) * 1e6) }]));
const TOP = [IDS[7]!, IDS[6]!, IDS[5]!];
const item = (id: string) => ({ id, where: 'modify ×3', why: '打回后重做', rootCause: '未解释:没看到输入记录' });
const proposal = (cost?: unknown[]) => JSON.stringify({ parent: 'gen-0', analysis: 'a', change: 'c', mechanism: 'm', expected: 'e', ...(cost ? { costAnalysis: cost } : {}) });

async function run1Gen(bodies: (call: number) => string) {
  const root = mkdtempSync(join(tmpdir(), 'evo-cost-'));
  const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: evalEff, lintWords: [], validate });
  let call = 0; const prompts: string[] = [];
  const agent = { id: 'resumer', run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
    call++; prompts.push(i.query);
    if (call === 1) appendFileSync(join(i.cwd!, 'candidate/prompts/gen0-modify.md'), '\n机制');
    return { status: 'ok', body: bodies(call), raw: '', bodySource: 'done', conversationId: `c${call}` };
  } };
  const session = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent, cwd: '/nowhere', sandbox: { hide: [], keep: [] } }));
  const it0 = JSON.parse(readFileSync(join(EVO, 'resumer.iter.json'), 'utf8'));
  it0.iterator.graph.nodes.find((n: { id: string }) => n.id === 'genGate').max = 1;
  it0.iterator.graph.nodes.find((n: { id: string }) => n.id === 'final').next = 'done';
  const v = iterV3.validateV3Iter(it0, { baseDir: EVO });
  const r = await iterV3.runGraph3({ graph: v.iter!.iterator.graph, templates: v.iter!.iterator.templates, policies: v.iter!.iterator.policies, mode: 'live', files: v.files,
    defaultModel: 'm', live: { session: (req: Record<string, unknown>) => session(req as never), exec: makeTouchstoneExec(st) } });
  return { root, st, r, prompts, calls: () => call };
}

describe('开销分析必交项', () => {
  it('普查列出各代开销前 3 题,提示里能看到', async () => {
    const t = await run1Gen(() => proposal(TOP.map(item)));
    try {
      expect(costTop(t.st.evalOf('gen-0')!, IDS).map((x) => x.id)).toEqual(TOP);
      expect(t.prompts[0]).toContain('各代开销最高的 3 题');
      expect(t.prompts[0]).toContain(`${IDS[7]} 8.0M`);
      expect(t.calls()).toBe(1);
      const e = t.st.entry('gen-1')!;
      expect([e.status, e.costAnalysis?.incomplete, e.costAnalysis?.required]).toEqual(['evaluated', false, TOP]);
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('缺题 / 缺字段 → 同会话补问一次(列出缺的),补齐后照常', async () => {
    const t = await run1Gen((c) => (c === 1 ? proposal([item(IDS[7]!), { id: IDS[6], where: 'x', why: '', rootCause: 'y' }]) : proposal(TOP.map(item))));
    try {
      expect(t.calls()).toBe(2);
      expect(t.prompts[1]).toContain('开销分析不全');
      expect(t.prompts[1]).toContain(`${IDS[6]} 缺 why`);
      expect(t.prompts[1]).toContain(`${IDS[5]} 没有分析`);
      expect(t.st.entry('gen-1')!.costAnalysis?.incomplete).toBe(false);
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('补问后仍不全 → 不再问,照常评测,档案记"不全"', async () => {
    const t = await run1Gen(() => proposal());
    try {
      expect(t.calls()).toBe(2);
      const e = t.st.entry('gen-1')!;
      expect(e.status).toBe('evaluated');
      expect(e.costAnalysis?.incomplete).toBe(true);
      expect(e.costAnalysis?.missing).toHaveLength(3);
      const ws = t.st.workspace();
      expect(ws.archiveText).toContain('开销分析(亲代 gen-0 的开销前 3 题)');
      expect(ws.archiveText).toContain('(不全:');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });
});

describe('respond 的开销检查(直接调用)', () => {
  it('按所选亲代的前 3 题核对;亲代不在档案里用缺省亲代;没有效率记录跳过', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-cost-'));
    try {
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 's', ids: IDS }, evaluate: evalEff, lintWords: [], validate });
      st.init(); await st.evaluate('gen-0', {});
      // gen-1:开销反过来(第 0 题最贵);没有 iter,所以缺省亲代仍是 gen-0
      mkdirSync(join(root, 'gens/gen-1'), { recursive: true });
      writeFileSync(join(root, 'gens/gen-1/eval.json'), JSON.stringify({ gen: 'gen-1', parent: 'gen-0', runs: [Object.fromEntries(IDS.map((id) => [id, 'D']))],
        effs: [Object.fromEntries(IDS.map((id, i) => [id, eff((8 - i) * 1e6)]))] }));
      const r1 = st.respond('gen-2', { parent: 'gen-1', costAnalysis: [IDS[0]!, IDS[1]!, IDS[2]!].map(item) });
      expect([r1.ask, (r1.cost as { required: string[] }).required]).toEqual([false, [IDS[0], IDS[1], IDS[2]]]);
      const r2 = st.respond('gen-3', { parent: 'gen-9', costAnalysis: TOP.map(item) });   // gen-9 不存在 → 缺省亲代 gen-0
      expect([r2.ask, (r2.cost as { parent: string }).parent]).toEqual([false, 'gen-0']);
      const st2 = new TouchstoneState({ root: mkdtempSync(join(tmpdir(), 'evo-cost-')), seedIter: SEED, suite: { name: 's', ids: IDS },
        evaluate: async (_p, ids) => Object.fromEntries(ids.map((id) => [id, { outcome: 'D' as Outcome }])), lintWords: [], validate });
      st2.init(); await st2.evaluate('gen-0', {});
      expect(st2.respond('gen-1', { parent: 'gen-0' })).toEqual({ status: 'ok', ask: false });
      expect(renderCensus(census([st2.evalOf('gen-0')!], IDS))).not.toContain('开销最高');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
