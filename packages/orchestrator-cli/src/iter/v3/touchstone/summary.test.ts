//:逐题摘要(通用列 / SWE 内容)与笔记文件
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3 } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator, type Outcome } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { sweSummary } from '../seed/summary.js';
import { TouchstoneState, genericSummary, type Evaluate } from './state.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (p: string): string => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const validate = (raw: unknown, baseDir: string) => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); iterV3.registerExecTier('shell', { bash: 'all' });
  return iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) }); };

describe('SWE per-case summary', () => {
  it('outcome, ended at, nodes visited, patched files (minus .evo_*), per-test scoring against gold, session log path; missing evidence written as —', () => {
    const d = tmp('sum-'); const id = 'r__r-1';
    writeFileSync(join(d, 'seed_summary.json'), JSON.stringify({ result: { terminal: 'gate', trace: [{ node: 'modify' }, { node: 'vcheck', routeKey: 'pass' }] } }));
    const patch = 'diff --git a/pkg/a.py b/pkg/a.py\n--- a/pkg/a.py\n+++ b/pkg/a.py\n@@\n-x\n+y\ndiff --git a/.evo_verify_verdict b/.evo_verify_verdict\n+pass\n';
    writeFileSync(join(d, 'armA_predictions.jsonl'), JSON.stringify({ model_patch: patch }) + '\n');
    writeFileSync(join(d, 'judgeA.tests.json'), JSON.stringify({ [id]: { tests_status: { FAIL_TO_PASS: { success: ['t1'], failure: ['t2'] }, PASS_TO_PASS: { failure: ['p1', 'p2'] } } } }));
    const g = join(d, 'gold.json'); writeFileSync(g, JSON.stringify({ [id]: { tests_status: { PASS_TO_PASS: { failure: ['p1'] } } } }));
    const t = sweSummary('gen-3', { [id]: { outcomes: ['M', 'D'], dir: d }, 'r__r-2': { outcomes: [] } }, { [id]: g });
    expect(t).toContain('| r__r-1 | M/D | gate | modify → vcheck:pass | pkg/a.py | F2P 1/2, new P2P failures 1 |');
    expect(t).not.toContain('.evo_verify_verdict');
    expect(t).toContain('| r__r-2 | — | — | — | (none) | — | — |');
  });
});

describe('evolver workspace summary and notes', () => {
  it('without an injected summarize the generic columns are written; notes/notes.md survives refresh', async () => {
    const root = tmp('evo-sum-');
    const ids = ['a__a-1', 'b__b-2'];
    const ev: Evaluate = async (_p, list) => Object.fromEntries(list.map((x, i) => [x, { outcome: (i ? 'M' : 'D') as Outcome, evidenceDir: `/ev/${x}` }]));
    const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 's', ids }, evaluate: ev, lintWords: [], validate });
    st.init(); await st.evaluate('gen-0', { suite: 's' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
    const ws = st.workspace();
    expect(readFileSync(join(ws.dir, 'evidence/gen-0/SUMMARY.md'), 'utf8')).toBe(genericSummary('gen-0', { 'a__a-1': { outcomes: ['D'], dir: '/ev/a__a-1' }, 'b__b-2': { outcomes: ['M'], dir: '/ev/b__b-2' } }, { iter: JSON.parse(readFileSync(SEED, 'utf8')) }));
    // 节点配置:seed-min 的 modify 是 fresh、inputs 只有 problem
    expect(readFileSync(join(ws.dir, 'evidence/gen-0/SUMMARY.md'), 'utf8')).toMatch(/- solve\/modify:会话 fresh\(每次进入新开\);inputs:problem ← task\.problem/);
    expect(genericSummary('gen-1', {}, {})).toContain('该代没有 iter');
    appendFileSync(join(ws.dir, 'notes/notes.md'), '结论一\n');
    st.refresh(ws.gen);
    expect(readFileSync(join(ws.dir, 'notes/notes.md'), 'utf8')).toContain('结论一');
  });

  it('when the injected summarize throws, fall back to the generic columns and note it', async () => {
    const root = tmp('evo-sum2-');
    const ev: Evaluate = async (_p, list) => Object.fromEntries(list.map((x) => [x, { outcome: 'D' as Outcome }]));
    const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 's', ids: ['a__a-1'] }, evaluate: ev, lintWords: [], validate, summarize: () => { throw new Error('坏了'); } });
    st.init(); await st.evaluate('gen-0', { suite: 's' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
    const ws = st.workspace();
    const t = readFileSync(join(ws.dir, 'evidence/gen-0/SUMMARY.md'), 'utf8');
    expect(t).toContain('| a__a-1 | D | — |');
    expect(t).toContain('topic 摘要生成失败:坏了');
    mkdirSync(join(ws.dir, 'x'), { recursive: true });
  });
});
