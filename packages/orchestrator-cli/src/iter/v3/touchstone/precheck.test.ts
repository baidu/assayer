//:提议前按需复核(precheck)
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, appendFileSync, mkdtempSync, rmSync } from 'node:fs';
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
import { obsCount } from './census.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const EVO = join(ROOT, 'iters/v3/touchstone');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 8 }, (_, i) => `repo__repo-${1000 + i}`);
const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners(); iterV3.registerExecTier('shell', { bash: 'all' }); });
const fakeEval: Evaluate = async (_p, ids) => Object.fromEntries(ids.map((id, i) => [id, { outcome: (i < 3 ? 'D' : 'M') as Outcome }]));
const PROPOSAL = '{"parent":"gen-0","analysis":"a","change":"c","mechanism":"m","expected":"e"}';

async function run1Gen(bodies: (call: number, cwd: string) => string) {
  const root = mkdtempSync(join(tmpdir(), 'evo-pre-'));
  const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: fakeEval, lintWords: [], validate });
  let call = 0; const prompts: string[] = [];
  const agent = { id: 'resumer', run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
    call++; prompts.push(i.query);
    return { status: 'ok', body: bodies(call, i.cwd!), raw: '', bodySource: 'done', conversationId: `c${call}` };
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
const edit = (cwd: string): void => appendFileSync(join(cwd, 'candidate/prompts/gen0-modify.md'), '\n机制');

describe('precheck', () => {
  it('Resumer 先要补跑 gen-0 的 2 道题 → 补到 3 次、普查更新、再问一次后正常提议', async () => {
    const t = await run1Gen((c, cwd) => (c === 1 ? JSON.stringify({ precheck: { gen: 'gen-0', ids: [IDS[3], IDS[4]], k: 3 } }) : (edit(cwd), PROPOSAL)));
    try {
      expect(t.r.exit.kind).toBe('done');
      expect(t.calls()).toBe(2);
      const g0 = t.st.evalOf('gen-0')!;
      expect(obsCount(g0, IDS[3]!)).toBeGreaterThanOrEqual(3);
      expect(obsCount(g0, IDS[5]!)).toBeLessThan(3);            // 没要求的题不补(终选另算)
      expect(t.prompts[1]).toContain('提议前复核');
      expect(t.prompts[1]).toContain('补到 3 次观测');
      expect(t.st.entry('gen-1')!.status).toBe('evaluated');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('一代只给 1 次;非训练题被拒;一直要 precheck 不提议 → 回边用完整代拒绝', async () => {
    const t = await run1Gen(() => JSON.stringify({ precheck: { gen: 'gen-0', ids: ['other__other-1'], k: 3 } }));
    try {
      expect(t.calls()).toBe(3);                                  // 原问 + 2 次回边
      expect(t.prompts[1]).toContain('不在训练题集里');
      expect(t.st.entry('gen-1')!.status).toBe('rejected');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('已用过一次后再要 → 拒绝并提示直接提议', async () => {
    const t = await run1Gen((c, cwd) => (c <= 2 ? JSON.stringify({ precheck: { gen: 'gen-0', ids: [IDS[1]], k: 2 } }) : (edit(cwd), PROPOSAL)));
    try {
      expect(t.calls()).toBe(3);
      expect(t.prompts[2]).toContain('本代已经用过一次');
      expect(t.st.entry('gen-1')!.status).toBe('evaluated');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });
});
