//:进化器接入 gold 门禁审计
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, writeFileSync, appendFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3, cliAgent } from '@assayer/shared';
import type { AgentRunInput, AgentRunOutput } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator, type Outcome } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { TouchstoneState, type Evaluate, type GoldAuditRun } from './state.js';
import { registerTouchstoneRunners, makeTouchstoneExec } from './runners.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const EVO = join(ROOT, 'iters/v3/touchstone');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 8 }, (_, i) => `repo__repo-${1000 + i}`);
const GOLD = Object.fromEntries(IDS.map((id) => [id, { patch: `diff --git a/x b/x\n` }]));
const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners(); iterV3.registerExecTier('shell', { bash: 'all' }); });
const fakeEval: Evaluate = async (_p, ids) => Object.fromEntries(ids.map((id, i) => [id, { outcome: (i < 3 ? 'D' : 'M') as Outcome }]));
// 假 gold 审计:候选 prompt 里有"严格"就拦下所有题
const seenTests: string[] = [];
const fakeGold: GoldAuditRun = async (iterPath, ids, _tag, tests) => {
  seenTests.push(tests);
  const strict = readFileSync(join(dirname(iterPath), 'prompts/gen0-modify.md'), 'utf8').includes('严格');
  return Object.fromEntries(ids.map((id) => [id, { released: !strict, terminal: strict ? 'loop rework' : 'gate', vchecks: strict ? ['fail', 'fail'] : ['pass'] }]));
};

async function run1Gen(step: (call: number, cwd: string) => string, withGold = true) {
  const root = mkdtempSync(join(tmpdir(), 'evo-gold-'));
  const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: fakeEval, lintWords: [], validate, trainGold: GOLD, ...(withGold ? { goldAudit: fakeGold } : {}) });
  let call = 0; const prompts: string[] = [];
  const agent = { id: 'resumer', run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
    call++; prompts.push(i.query);
    return { status: 'ok', body: step(call, i.cwd!), raw: '', bodySource: 'done', conversationId: `c${call}` };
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
const pf = (cwd: string): string => join(cwd, 'candidate/prompts/gen0-modify.md');
const P = (extra: Record<string, unknown> = {}): string => JSON.stringify({ parent: 'gen-0', analysis: 'a', change: 'c', mechanism: 'm', expected: 'e', ...extra });

describe('gold 门禁审计', () => {
  it('没要 goldAudit → 直接评测', async () => {
    const t = await run1Gen((_c, cwd) => (appendFileSync(pf(cwd), '\n机制'), P()));
    try {
      expect(t.calls()).toBe(1);
      expect(t.r.trace.some((x) => x.node === 'goldAudit')).toBe(false);
      expect(t.st.entry('gen-1')!.status).toBe('evaluated');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('收紧后 gold 被拦 → 带报告回 propose → 改窄后再审放行 → 评测;档案记两轮', async () => {
    const t = await run1Gen((c, cwd) => {
      if (c === 1) { appendFileSync(pf(cwd), '\n严格判据'); return P({ goldAudit: { ids: [IDS[1], IDS[2]] } }); }
      writeFileSync(pf(cwd), readFileSync(pf(cwd), 'utf8').replace('严格判据', '窄判据'));
      return P({ goldAudit: { ids: [IDS[1], IDS[2]] }, goldAuditResponse: { decision: 'fixed', reason: '判据改窄' } });
    });
    try {
      expect(t.calls()).toBe(2);
      expect(t.prompts[1]).toContain('gold 门禁审计结果');
      expect(t.prompts[1]).toContain('2 道里 2 道的 gold 补丁被候选的门拦下');
      expect(existsSync(join(t.root, 'gens/gen-1/work/evidence/_goldaudit/round1', IDS[1]!, 'result.json'))).toBe(true);
      const e = t.st.entry('gen-1')!;
      expect(e.status).toBe('evaluated');
      expect(e.goldAudit).toMatchObject({ ran: true, round: 2, blocked: [], tests: 'keep' });
      expect(seenTests.slice(-2)).toEqual(['keep', 'keep']);
      expect(e.goldResponse).toEqual({ decision: 'fixed', reason: '判据改窄' });
      expect(e.actual!.files).toContain('file:prompts/gen0-modify.md');
      expect(t.prompts[1]).toContain('不是任何一代的评测证据');
      expect(existsSync(join(t.root, 'gens/gen-1/work/evidence/_goldaudit/README.md'))).toBe(true);
      expect(t.prompts[1]).toContain('tests=keep');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('第 2 次仍误拦 → 照常评测,档案记未过;非训练题 / 超过 6 道不执行', async () => {
    // 第 2 次不表态 → 要它补;第 3 次仍不表态 → 照常走,档案记未表态;第 2 轮审计仍误拦 → 照常评测
    const t = await run1Gen((c, cwd) => { if (c === 1) appendFileSync(pf(cwd), '\n严格判据'); return P({ goldAudit: { ids: [IDS[1]] } }); });
    try {
      expect(t.calls()).toBe(3);
      expect(t.prompts[2]).toContain('需要补表态');
      expect(t.st.entry('gen-1')).toMatchObject({ status: 'evaluated', goldAudit: { ran: true, round: 2, blocked: [IDS[1]] }, goldResponse: { missing: true } });
      expect(readFileSync(join(t.root, 'gens/gen-1/goldaudit.json'), 'utf8')).toContain(IDS[1]);
    } finally { rmSync(t.root, { recursive: true, force: true }); }
    const u = await run1Gen((_c, cwd) => (appendFileSync(pf(cwd), '\n机制'), P({ goldAudit: { ids: ['other__other-1'] } })));
    try {
      expect(u.calls()).toBe(1);
      expect(u.st.entry('gen-1')).toMatchObject({ status: 'evaluated', goldAudit: { ran: false } });
    } finally { rmSync(u.root, { recursive: true, force: true }); }
  });
  it('表态 fixed 但候选与审计时完全相同 → 档案记不符', async () => {
    const t = await run1Gen((c, cwd) => {
      if (c === 1) { appendFileSync(pf(cwd), '\n严格判据'); return P({ goldAudit: { ids: [IDS[1]] } }); }
      return P({ goldAuditResponse: { decision: 'fixed', reason: '改了' } });
    });
    try {
      expect(t.calls()).toBe(2);
      expect(t.st.entry('gen-1')!.goldResponse).toMatchObject({ decision: 'fixed', mismatch: expect.stringContaining('完全相同') });
      const ws = t.st.workspace();                                  // 下一代的档案摘要
      expect(ws.archiveText).toContain('实际改动(宿主算出,对账以此为准)');
      expect(ws.archiveText).toContain('file:prompts/gen0-modify.md');
      expect(ws.archiveText).toContain('完全相同');
      expect(ws.archiveText).toContain('改动(Resumer 自述)');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });
});
