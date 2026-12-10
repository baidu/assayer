//:反例审计(亲代误放题的已知错误补丁过候选的门;有放出回 propose 一次)
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync, writeFileSync, appendFileSync, mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3, cliAgent } from '@assayer/shared';
import type { AgentRunInput, AgentRunOutput, LooseJson } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator, type Outcome } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { TouchstoneState, gateChanged, badPatchOf, type Evaluate, type BadAuditRun, type BadAuditRound } from './state.js';
import type { GenEval, CaseEff } from './census.js';
import { registerTouchstoneRunners, makeTouchstoneExec } from './runners.js';
import { envBrokenOf } from './runTouchstone.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const EVO = join(ROOT, 'iters/v3/touchstone');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 8 }, (_, i) => `repo__repo-${1000 + i}`);
const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
beforeAll(() => { registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners(); iterV3.registerExecTier('shell', { bash: 'all' }); });

/** 假评测产物目录:每题一份 armA_predictions.jsonl(model_patch 非空) */
const fakeEvalOf = (root: string, outcome: (i: number) => Outcome): Evaluate => async (_p, ids) => Object.fromEntries(ids.map((id, i) => {
  const d = join(root, 'runs', id); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'armA_predictions.jsonl'), JSON.stringify({ instance_id: id, model_name_or_path: 'm', model_patch: `diff --git a/x b/x\n+${id}\n` }) + '\n');
  return [id, { outcome: outcome(i), evidenceDir: d }];
}));
const fakeEval = (root: string): Evaluate => fakeEvalOf(root, (i) => (i < 3 ? 'D' : 'M') as Outcome);
// 假反例审计:候选 solve 模板里有 review 节点 = 这个门对错补丁无效(放出);否则拦下
const seen: Array<{ tag: string; tests: string; ids: string[]; patched: string[] }> = [];
const fakeBad: BadAuditRun = async (iterPath, ids, tag, tests, patches) => {
  seen.push({ tag, tests, ids: [...ids], patched: ids.filter((id) => !!patches[id]) });
  const it = JSON.parse(readFileSync(iterPath, 'utf8'));
  const ineffective = it.iterator.templates.solve.nodes.some((n: { id: string }) => n.id === 'review');
  return Object.fromEntries(ids.map((id) => [id, { released: ineffective && !!patches[id], terminal: ineffective ? 'gate' : 'reviewCheck', vchecks: [], routes: ineffective ? ['gate:pass'] : ['reviewCheck:fail'], patchApplied: !!patches[id] }]));
};

async function run1Gen(step: (call: number, cwd: string) => string, o: { bad?: BadAuditRun; eval?: Evaluate } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'evo-bad-'));
  const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: o.eval ?? fakeEval(root), lintWords: [], validate, badAudit: o.bad ?? fakeBad });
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
const itf = (cwd: string): string => join(cwd, 'candidate/seed-min.iter.json');
const editIter = (cwd: string, fn: (it: LooseJson) => void): void => { const it = JSON.parse(readFileSync(itf(cwd), 'utf8')); fn(it); writeFileSync(itf(cwd), JSON.stringify(it, null, 2)); };
/** 候选加一道独立复核门:gate 通过后进 review(agent,新会话;role 按校验要求写 modify)→ xCheck(verdict==pass 放行,否则回 modify) */
const addReview = (it: LooseJson): void => {
  const t = it.iterator.templates.solve; const mod = t.nodes.find((n: { id: string }) => n.id === 'modify');
  t.nodes.push({ ...JSON.parse(JSON.stringify(mod)), id: 'review', role: 'modify', inputs: { problem: 'task.problem' }, next: { to: 'xCheck' } });
  t.nodes.push({ id: 'xCheck', kind: 'check', eval: 'rule', rules: [{ when: { op: 'eq', args: [{ var: 'review.verdict' }, { lit: 'pass' }] }, key: 'pass' }], default: 'fail',
    on: { pass: 'return', fail: { to: 'modify', loop: 'revise', limit: 2 } } });   // 放行写法与种子 gate 一致:字符串 "return"
  t.nodes.find((n: { id: string }) => n.id === 'gate').on.pass = { to: 'review' };
};
const removeReview = (it: LooseJson): void => {
  const t = it.iterator.templates.solve;
  t.nodes = t.nodes.filter((n: { id: string }) => !['review', 'xCheck'].includes(n.id));
  t.nodes.find((n: { id: string }) => n.id === 'gate').on.pass = 'return';
};
const P = (extra: Record<string, unknown> = {}): string => JSON.stringify({ parent: 'gen-0', analysis: 'a', change: 'c', mechanism: 'm', expected: 'e', ...extra });

describe('gateChanged (whether the gate structure changed)', () => {
  const seed = (): LooseJson => JSON.parse(readFileSync(SEED, 'utf8'));
  it('prompt-only / agent-node edits → unchanged; adding a check node, changing rules, editing gate-type run nodes → changed', () => {
    const a = seed(); expect(gateChanged(a, seed())).toBe(false);
    const b = seed(); b.iterator.templates.solve.nodes[0].policy.capabilities.exec = { allow: ['sandbox-docker'] };
    expect(gateChanged(a, b)).toBe(false);
    const c = seed(); addReview(c); expect(gateChanged(a, c)).toBe(true);
    const d = seed(); d.iterator.templates.solve.nodes.find((n: { id: string }) => n.id === 'gate').rules[0].when.args[1].lit = 'PASS';
    expect(gateChanged(a, d)).toBe(true);
    const e = seed(); e.iterator.templates.solve.nodes.find((n: { id: string }) => n.id === 'gateRun').impl = 'registry://run/exec-script';
    expect(gateChanged(a, e)).toBe(true);
    // 键顺序不同不算变化
    const f = seed(); const g = f.iterator.templates.solve.nodes.find((n: { id: string }) => n.id === 'gate');
    f.iterator.templates.solve.nodes[f.iterator.templates.solve.nodes.indexOf(g)] = { on: g.on, default: g.default, rules: g.rules, eval: g.eval, kind: g.kind, id: g.id };
    expect(gateChanged(a, f)).toBe(false);
  });
});

describe('bad-case audit', () => {
  beforeEach(() => { seen.length = 0; });
  it('prompt-only edit → not triggered; adding a review gate that blocks everything → no bounce back, evaluation continues', async () => {
    const t = await run1Gen((_c, cwd) => (appendFileSync(pf(cwd), '\n机制'), P()));
    try {
      expect(t.calls()).toBe(1); expect(seen.length).toBe(0);
      expect(t.st.entry('gen-1')!.badAudit).toMatchObject({ ran: false, why: expect.stringContaining('没有改门禁结构') });
    } finally { rmSync(t.root, { recursive: true, force: true }); }
    const u = await run1Gen((_c, cwd) => { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, (it) => { it.iterator.templates.solve.nodes.find((n: { id: string }) => n.id === 'gate').rules[0].when.args[1].lit = 'PASS'; }); return P(); });
    try {
      expect(u.calls()).toBe(1);
      expect(seen).toHaveLength(1); expect(seen[0]!.tests).toBe('keep'); expect(seen[0]!.tag).toBe('gen-1_g1');
      expect(seen[0]!.ids).toEqual(IDS.slice(3));
      expect(u.st.lastBadAudit('gen-1')).toMatchObject({ ran: true, round: 1, released: [], blocked: IDS.slice(3) });
      expect(u.st.entry('gen-1')!.badAudit).toMatchObject({ ran: true, released: [] });
      expect(existsSync(join(u.root, 'gens/gen-1/work/evidence/_badaudit/README.md'))).toBe(true);
      expect(existsSync(join(u.root, 'gens/gen-1/work/evidence/_badaudit/round1', IDS[3]!, 'result.json'))).toBe(true);
      expect(u.st.entry('gen-1')!.badResponse).toBeUndefined();
    } finally { rmSync(u.root, { recursive: true, force: true }); }
  });

  it('ineffective gate → released → back to propose with the report → gate removed (fixed) → second time skipped because the gate is no longer edited → evaluated; archive records the first verdict and the response', async () => {
    const t = await run1Gen((c, cwd) => {
      appendFileSync(pf(cwd), '\n机制');
      editIter(cwd, c === 1 ? addReview : removeReview);
      return P(c === 1 ? {} : { badAuditResponse: { decision: 'fixed', reason: '去掉只看题面的复核' } });
    });
    try {
      expect(t.calls()).toBe(2);
      expect(t.prompts[1]).toContain('反例审计结果');
      expect(t.prompts[1]).toContain('5 道里 5 道被放出,0 道被拦');
      expect(t.prompts[1]).toContain('不是任何一代的评测证据');
      expect(seen.map((x) => x.tag)).toEqual(['gen-1_g1']);
      const e = t.st.entry('gen-1')!;
      expect(e.status).toBe('evaluated');
      expect(e.badAudit).toMatchObject({ ran: true, round: 1, released: IDS.slice(3), lastSkipped: expect.stringContaining('没有改门禁结构') });
      expect(e.badResponse).toEqual({ decision: 'fixed', reason: '去掉只看题面的复核' });
      expect(e.actual!.files).toContain('file:prompts/gen0-modify.md');
      const ws = t.st.workspace();
      expect(ws.archiveText).toContain('反例审计(亲代误放题的已知错误补丁过候选门禁,第 1 次):放出 5/5');
      expect(ws.archiveText).toContain('对反例审计的表态:fixed(去掉只看题面的复核)');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('cases with a broken environment (image cannot start) are not counted as released / blocked; broken + released → judge on valid cases only and retry; all broken → no retry, report states there is no valid conclusion (Task39.7)', async () => {
    const mark = (pick: (id: string) => boolean): BadAuditRun => async (iterPath, ids, tag, tests, patches) =>
      Object.fromEntries(Object.entries(await fakeBad(iterPath, ids, tag, tests, patches)).map(([id, r]) => [id, pick(id) ? { ...r, released: true, envBroken: 'exec-script could not find the image 1 times(run environment broken; this case is not counted as released / blocked)' } : r]));
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(c === 1 ? {} : { badAuditResponse: { decision: 'fixed', reason: '去掉只看题面的复核' } }); },
      { bad: mark((id) => id === IDS[4]) });
    try {
      expect(t.calls()).toBe(2);
      const round1 = t.st.lastBadAudit('gen-1')!;
      expect(round1.released).toEqual(IDS.slice(3).filter((id) => id !== IDS[4]));
      expect(round1.envBroken).toEqual([IDS[4]]);
      expect(round1.blocked).toEqual([]);
      expect(t.prompts[1]).toContain('5 道里 4 道被放出,0 道被拦,1 道运行环境失效(不计)');
      expect(t.prompts[1]).toContain('环境失效(不计)');
    } finally { rmSync(t.root, { recursive: true, force: true }); }
    const u = await run1Gen((_c, cwd) => { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); return P(); }, { bad: mark(() => true) });
    try {
      expect(u.calls()).toBe(1);   // 没有 retry
      expect(u.st.lastBadAudit('gen-1')).toMatchObject({ ran: true, released: [], blocked: [], envBroken: IDS.slice(3) });
      expect(u.st.entry('gen-1')!.badResponse).toBeUndefined();
    } finally { rmSync(u.root, { recursive: true, force: true }); }
  });

  it('envBrokenOf: exec-script reports a missing image in the tape / evo-docker cannot find the base alias in session logs → environment broken; clean directory → undefined', () => {
    const d = mkdtempSync(join(tmpdir(), 'evo-env-'));
    try {
      expect(envBrokenOf(d)).toBeUndefined();
      writeFileSync(join(d, 'seed_tape.json'), JSON.stringify([
        { port: 'session', path: 'solve/modify', response: { body: 'x' } },
        { port: 'exec', path: 'solve/vdiff', request: { req: { script: 'cd /work' } }, response: { exitCode: 125, stderr: "Unable to find image 'evo_sbx_44dc7581_repo__repo-1_base:base' locally\ndocker: Error response from daemon" } },
        { port: 'exec', path: 'solve/gateRun', response: { diff: '' } },
      ]));
      const stages = join(d, 'A/archive/logs/repo__repo-1/rounds/stages'); mkdirSync(stages, { recursive: true });
      writeFileSync(join(stages, 'seed-modify.jsonl'), JSON.stringify({ message: { content: "Unable to find image 'evo_sbx_c81db43a_repo__repo-1_base:base' locally" } }) + '\n' + JSON.stringify({ message: { content: 'evo-docker run works' } }) + '\n');
      expect(envBrokenOf(d)).toBe('exec-script could not find the image 1 times;evo-docker inside sessions could not find the base image alias 1 times(run environment broken; this case is not counted as released / blocked)');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('early return (39.9): return to propose at the first valid release of round 1 (without waiting for slow blocked cases), the full record is filled in once slow cases finish; round 2 has no retry so it waits for completion', async () => {
    let fullDone = false; let release!: () => void; let fullDoneAtCall2 = true;
    const gate = new Promise<void>((r) => { release = r; });
    const bad: BadAuditRun = async (iterPath, ids, tag, tests, patches, opts) => {
      const base = await fakeBad(iterPath, ids, tag, tests, patches);
      if (tag.endsWith('_g1')) {   // 第 1 轮:放出的题先到,拦下的题(假)慢
        opts?.onResult?.(ids[0]!, base[ids[0]!]!);
        await gate; fullDone = true;
      }
      return base;
    };
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } if (c === 2) { fullDoneAtCall2 = fullDone; editIter(cwd, removeReview); } return P(c === 1 ? {} : { badAuditResponse: { decision: 'fixed', reason: '去掉只看题面的复核' } }); }, { bad });
    try {
      expect(t.calls()).toBe(2);
      expect(fullDoneAtCall2).toBe(false);                                              // 回 propose 时第 1 轮还没跑完
      const r1 = t.st.lastBadAudit('gen-1')!;
      expect(r1.released).toEqual([IDS[3]]);
      expect(r1.pending).toEqual(IDS.slice(4));                                        // 其余题还在跑
      expect(t.prompts[1]).toContain('另有 4 道仍在跑');
      expect(t.prompts[1]).toContain(`${IDS[4]}:仍在跑`);
      release(); await new Promise((r) => setTimeout(r, 20));
      const done = t.st.lastBadAudit('gen-1')!;
      expect(done.released).toEqual(IDS.slice(3));                                      // 补写:完整结果(这个候选对全部错补丁无效)
      expect(done.pending).toBeUndefined();
      const file = JSON.parse(readFileSync(join(t.root, 'gens/gen-1/badaudit.json'), 'utf8')) as BadAuditRound[];
      expect(file).toHaveLength(1);                                                      // 第 2 轮跳过不记;补写是覆盖该轮记录,不是追加
      expect(file[0]).toMatchObject({ round: 1, released: IDS.slice(3) }); expect(file[0]!.pending).toBeUndefined();
      // 第 2 轮没等:tag _g2 的假审计直接返回
      expect(t.st.lastBadAudit('gen-1')).toEqual(done);
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('early-return backfill lands after round 2 is written (order observed in the 12-02 merge smoke test): both round records must exist, round 1 is the full result', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const bad: BadAuditRun = async (iterPath, ids, tag, tests, patches, opts) => {
      const base = await fakeBad(iterPath, ids, tag, tests, patches);
      if (tag.endsWith('_g1')) { opts?.onResult?.(ids[3]!, base[ids[3]!]!); await gate; }   // 第 1 轮慢题一直压着
      return base;
    };
    // 候选两次都保留复核门 → 第 1 轮早返回 retry,第 2 轮照常跑完并落盘;然后第 1 轮的慢题才结束
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(c === 1 ? {} : { badAuditResponse: { decision: 'accept', reason: '接受' } }); }, { bad });
    try {
      expect(t.calls()).toBe(2);
      expect(seen.map((x) => x.tag)).toEqual(['gen-1_g1', 'gen-1_g2']);
      release(); await new Promise((r) => setTimeout(r, 20));
      const file = JSON.parse(readFileSync(join(t.root, 'gens/gen-1/badaudit.json'), 'utf8')) as BadAuditRound[];
      expect(file.map((r) => r.round)).toEqual([1, 2]);                                       // 第 2 轮没被第 1 轮的补写覆盖
      expect(file[0]).toMatchObject({ round: 1, released: IDS.slice(3) }); expect(file[0]!.pending).toBeUndefined();   // 第 1 轮补写成完整结果
      expect(file[1]).toMatchObject({ round: 2 });
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('still released the second time → no bounce back, evaluation continues; accept is a valid response', async () => {
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(c === 1 ? {} : { badAuditResponse: { decision: 'accept', reason: '这个门只针对另一类错补丁' } }); });
    try {
      expect(t.calls()).toBe(2);
      expect(seen.map((x) => x.tag)).toEqual(['gen-1_g1', 'gen-1_g2']);
      expect(t.st.entry('gen-1')).toMatchObject({ status: 'evaluated', badAudit: { ran: true, round: 2, released: IDS.slice(3) }, badResponse: { decision: 'accept' } });
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('no response the second time → asked once more; still none the third time → continue, archive records no response', async () => {
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(); });
    try {
      expect(t.calls()).toBe(3);
      expect(t.prompts[2]).toContain('需要补表态');
      expect(t.prompts[2]).toContain('badAuditResponse');
      expect(t.st.entry('gen-1')!.badResponse).toEqual({ missing: true });
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('response is fixed but the candidate is identical to the audited one → archive records a mismatch', async () => {
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(c === 1 ? {} : { badAuditResponse: { decision: 'fixed', reason: '改了' } }); });
    try {
      expect(t.calls()).toBe(2);
      expect(t.st.entry('gen-1')!.badResponse).toMatchObject({ decision: 'fixed', mismatch: expect.stringContaining('完全相同') });
    } finally { rmSync(t.root, { recursive: true, force: true }); }
  });

  it('parent has no misreleased cases → skipped; the audit run itself fails → the generation is not held back', async () => {
    const t = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(); }, { eval: fakeEvalOf(mkdtempSync(join(tmpdir(), 'evo-bad-d-')), () => 'D' as Outcome) });
    try {
      expect(t.calls()).toBe(1); expect(seen.length).toBe(0);
      expect(t.st.entry('gen-1')!.badAudit).toMatchObject({ ran: false, why: expect.stringContaining('误放') });
    } finally { rmSync(t.root, { recursive: true, force: true }); }
    const boom: BadAuditRun = async () => { throw new Error('batch.sh 退出码 3'); };
    const u = await run1Gen((c, cwd) => { if (c === 1) { appendFileSync(pf(cwd), '\n机制'); editIter(cwd, addReview); } return P(); }, { bad: boom });
    try {
      expect(u.calls()).toBe(1);
      expect(u.st.entry('gen-1')).toMatchObject({ status: 'evaluated', badAudit: { ran: false, error: 'batch.sh 退出码 3' } });
      expect(u.st.lastBadAudit('gen-1')!.round).toBe(1);
    } finally { rmSync(u.root, { recursive: true, force: true }); }
  });

  it('badIds: only cases misreleased on the first run that have a patch; repeated misrelease first, then lower token; cap 6; cases without a patch are listed in missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'evo-bad-ids-'));
    try {
      const D = 'D' as Outcome, M = 'M' as Outcome;
      const eff = (tokens: number): CaseEff => ({ wallSec: 1, tokens: { input: 1, cacheRead: 0, output: 1, total: tokens }, byNode: null });
      const ev: GenEval = { gen: 'gen-0', runs: [{ ...Object.fromEntries(IDS.map((id) => [id, D] as const)), ...Object.fromEntries([3, 4, 5, 6, 7].map((i) => [IDS[i]!, M] as const)) },
        { ...Object.fromEntries(IDS.map((id) => [id, D] as const)), ...Object.fromEntries([1, 3, 4, 6].map((i) => [IDS[i]!, M] as const)) }],
        effs: [{ ...Object.fromEntries(IDS.map((id) => [id, null] as const)), ...Object.fromEntries([3, 4, 6].map((i) => [IDS[i]!, eff([2, 1, 3][[3, 4, 6].indexOf(i)]! * 1e6)] as const)) }] };
      const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: async () => ({}), lintWords: [], validate });
      const g = join(root, 'gens/gen-0'); mkdirSync(g, { recursive: true });
      writeFileSync(join(g, 'eval.json'), JSON.stringify(ev));
      const dirs: Record<string, string> = {};
      for (const i of [3, 4, 6, 7]) { const d = join(root, 'runs', IDS[i]!); mkdirSync(d, { recursive: true }); dirs[IDS[i]!] = d;
        if (i !== 7) writeFileSync(join(d, 'armA_predictions.jsonl'), JSON.stringify({ instance_id: IDS[i], model_patch: 'diff --git a/x b/x\n' }) + '\n'); }
      writeFileSync(join(g, 'evidence.json'), JSON.stringify(dirs));
      expect(st.badIds('gen-0')).toEqual({ ids: [IDS[4], IDS[3], IDS[6]], missing: [IDS[5], IDS[7]] });   // 5 没有证据目录、7 没有预测文件
      expect(badPatchOf(dirs[IDS[3]!], IDS[3]!)).toBe('diff --git a/x b/x\n');
      expect(badPatchOf(dirs[IDS[7]!], IDS[7]!)).toBeUndefined();
      expect(badPatchOf(undefined, IDS[0]!)).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
