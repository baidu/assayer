//:进化器全链路(脚本化 Resumer + 假评测,3 代)
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync, appendFileSync, readdirSync } from 'node:fs';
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
import { firewallIdFiles, readFirewallIds } from './firewallIds.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const EVO = join(ROOT, 'iters/v3/touchstone');
const SEED = join(ROOT, 'iters/v3/seed/seed-min.iter.json');
const IDS = Array.from({ length: 8 }, (_, i) => `repo__repo-${1000 + i}`);
let root = '';
beforeAll(() => {
  registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners();
  iterV3.registerExecTier('shell', { bash: 'all' });
  root = mkdtempSync(join(tmpdir(), 'evo-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
// 假评测:prompt 文件里每出现一次"机制"多交付一题,其余误放
const fakeEval: Evaluate = async (iterPath, ids) => {
  const p = readFileSync(join(dirname(iterPath), 'prompts/gen0-modify.md'), 'utf8');
  const good = (p.match(/机制/g) ?? []).length;
  return Object.fromEntries(ids.map((id, i) => [id, { outcome: (i < 2 + good ? 'D' : 'M') as Outcome, evidenceDir: `/tmp/ev/${id}` }]));
};

describe('进化器 iter', () => {
  it('运行前校验通过', () => {
    const r = iterV3.validateV3Iter(JSON.parse(readFileSync(join(EVO, 'resumer.iter.json'), 'utf8')), { baseDir: EVO, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
    expect(r.errors).toEqual([]);
  });

  it('3 代:正常改进 / lint 命中后改正 / 校验连续失败整代拒绝;复核触发;终选确定', async () => {
    const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: fakeEval, lintWords: ['repo-1003'], validate });
    let call = 0; const prompts: string[] = [];
    const agent = { id: 'resumer', run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
      call++; prompts.push(i.query);
      const cand = join(i.cwd!, 'candidate');
      const pf = join(cand, 'prompts/gen0-modify.md');
      let body = '{"parent":"gen-0","analysis":"a","change":"c","mechanism":"m","expected":"e"}';
      if (call === 1) appendFileSync(pf, '\n机制甲');                                   // gen-1:改进
      else if (call === 2) appendFileSync(pf, '\n像 repo-1003 那样处理');               // gen-2 第 1 次:带题号 → lint 命中
      else if (call === 3) { writeFileSync(pf, readFileSync(pf, 'utf8').replace('\n像 repo-1003 那样处理', '\n机制乙\n机制丙')); body = body.replace('"gen-0"', '"gen-1"'); }
      else { writeFileSync(join(cand, 'seed-min.iter.json'), '{"formatVersion":"0.3.0"}'); }   // gen-3:三次都给坏候选
      return { status: 'ok', body, raw: '', bodySource: 'done', conversationId: `c${call}` };
    } };
    const session = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent, cwd: '/nowhere', sandbox: { hide: [], keep: [] } }));
    const it0 = JSON.parse(readFileSync(join(EVO, 'resumer.iter.json'), 'utf8'));
    it0.iterator.graph.nodes.find((n: { id: string }) => n.id === 'genGate').max = 3;
    const v = iterV3.validateV3Iter(it0, { baseDir: EVO });
    const r = await iterV3.runGraph3({ graph: v.iter!.iterator.graph, templates: v.iter!.iterator.templates, policies: v.iter!.iterator.policies, mode: 'live', files: v.files,
      defaultModel: 'm', live: { session: (req: Record<string, unknown>) => session(req as never), exec: makeTouchstoneExec(st) } });
    expect(r.exit.kind).toBe('done');
    expect(st.gens()).toEqual(['gen-0', 'gen-1', 'gen-2', 'gen-3']);
    expect(st.entry('gen-1')!.status).toBe('evaluated');
    expect(st.entry('gen-2')).toMatchObject({ status: 'evaluated', parent: 'gen-1' });
    expect(st.entry('gen-3')!.status).toBe('rejected');
    expect(call).toBe(6);                                        // 1 + 2(lint 改正)+ 3(校验失败 2 次重问后整代拒绝)
    expect(prompts[2]).toContain('出现了训练题的具体标识');      // lint 命中后的重问带原因
    expect(prompts[4]).toContain('没通过校验');
    // gen-1 与 gen-0 差 1(噪声带内)→ 复核过;gen-2 比 gen-1 多 2 → 也在噪声带内
    expect(st.evalOf('gen-1')!.runs.length).toBeGreaterThan(1);
    const final = JSON.parse(readFileSync(join(root, 'final.json'), 'utf8'));
    expect(final.final).toBe('gen-2');
    expect(existsSync(final.iterPath)).toBe(true);
  });

  it('进化器只能评测训练题集', async () => {
    const st = new TouchstoneState({ root, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: fakeEval, lintWords: [], validate });
    await expect(st.evaluate('gen-0', { suite: 'test33' })).rejects.toThrow('只能评测训练题集');
  });
});

describe('续跑', () => {
  it('已评测的代不重跑;半路中断的代记拒绝', async () => {
    const r2 = mkdtempSync(join(tmpdir(), 'evo-resume-'));
    try {
      let n = 0;
      const ev: Evaluate = async (p, ids, tag) => { n++; return fakeEval(p, ids, tag); };
      const st = new TouchstoneState({ root: r2, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: ev, lintWords: [], validate });
      st.init(); await st.evaluate('gen-0', { suite: 'route2_seed16' }); st.admit({ gen: 'gen-0', status: 'evaluated' });
      await st.evaluate('gen-0', { suite: 'route2_seed16' });   // 重放 eval0:不重跑
      expect(n).toBe(1);
      st.workspace();                                            // gen-1 建了工作区但没入档 = 中断
      expect(st.recover()).toBe(1);
      expect(st.entry('gen-1')).toMatchObject({ status: 'rejected', reason: 'interrupted' });
    } finally { rmSync(r2, { recursive: true, force: true }); }
  });
});

describe('防火墙', () => {
  // 题号文件不进 git:找不到时明确 skip(以前直接 return,在主工作树里永远「通过」却什么都没查)
  const fwFiles = firewallIdFiles(ROOT);
  if (!fwFiles.length) console.warn('[防火墙] 找不到 test33 / val12 题号文件(设 EVO_FIREWALL_IDS 或放在 iters/v3/seed/splits/),题号检查跳过');
  it.skipIf(!fwFiles.length)('进化器与种子定义不含 test33 / val12 题号', () => {
    const test = readFirewallIds(fwFiles);
    expect(test.length).toBeGreaterThan(0);
    const seedDir = join(ROOT, 'iters/v3/seed');
    const seedTexts = readdirSync(seedDir).filter((f) => /\.(json|md)$/.test(f)).map((f) => readFileSync(join(seedDir, f), 'utf8'))
      .concat(existsSync(join(seedDir, 'prompts')) ? readdirSync(join(seedDir, 'prompts')).map((f) => readFileSync(join(seedDir, 'prompts', f), 'utf8')) : []);
    const texts = [readFileSync(join(EVO, 'resumer.iter.json'), 'utf8'), readFileSync(join(EVO, 'prompts/resumer.md'), 'utf8'), readFileSync(join(EVO, 'CATALOG.md'), 'utf8'), ...seedTexts];
    for (const id of test) { const short = id.split('__')[1]!; for (const t of texts) { expect(t).not.toContain(id); expect(t).not.toContain(short); } }
  });
  it('提效只给目标与用法,不给做法结论', () => {
    const prompt = readFileSync(join(EVO, 'prompts/resumer.md'), 'utf8'); const cat = readFileSync(join(EVO, 'CATALOG.md'), 'utf8');
    expect(prompt).toContain('效果一样时选效率高的');
    expect(prompt).toContain('误放不拿效率换');
    expect(cat).toContain('"mode": "reuse"');
    expect(prompt).toContain('现象要追到根因');
    expect(prompt).toContain('"costAnalysis"');
    expect(prompt).toContain('调用序列');
    for (const t of [prompt, cat]) for (const p of ['接着修', '复用会话更好', '续接更好', '从头重做', '建议复用', '推荐']) expect(t).not.toContain(p);
  });
});

describe('gen-0 只带种子引用的文件', () => {
  it('seed-min 只复制 gen0-modify.md,不漏别代的 prompt', () => {
    const r3 = mkdtempSync(join(tmpdir(), 'evo-init-'));
    try {
      const st = new TouchstoneState({ root: r3, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: fakeEval, lintWords: [], validate });
      st.init();
      expect(readdirSync(join(r3, 'gens/gen-0/iter/prompts'))).toEqual(['gen0-modify.md']);
    } finally { rmSync(r3, { recursive: true, force: true }); }
  });
});

describe('提议遇网关故障:冷却后重试,不直接烧掉一代(handoff-residuals 5)', () => {
  const run = async (infraCalls: number): Promise<{ st: TouchstoneState; calls: number }> => {
    process.env.EVO_INFRA_COOLDOWN_S = '0';
    const r0 = mkdtempSync(join(tmpdir(), 'evo-cool-'));
    const st = new TouchstoneState({ root: r0, seedIter: SEED, suite: { name: 'route2_seed16', ids: IDS }, evaluate: fakeEval, lintWords: ['repo-1003'], validate });
    let calls = 0;
    const agent = { id: 'resumer', run: async (i: AgentRunInput): Promise<AgentRunOutput> => {
      calls++;
      if (calls <= infraCalls) return { status: 'error', body: '', raw: '', bodySource: 'none', infra: { kind: 'gateway', detail: '503 当前分组 default 下无可用渠道' } };
      appendFileSync(join(i.cwd!, 'candidate', 'prompts/gen0-modify.md'), '\n机制甲');
      return { status: 'ok', body: '{"parent":"gen-0","analysis":"a","change":"c","mechanism":"m","expected":"e"}', raw: '', bodySource: 'done', conversationId: `c${calls}` };
    } };
    const session = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent, cwd: '/nowhere', sandbox: { hide: [], keep: [] } }));
    const it0 = JSON.parse(readFileSync(join(EVO, 'resumer.iter.json'), 'utf8'));
    it0.iterator.graph.nodes.find((n: { id: string }) => n.id === 'genGate').max = 1;
    const v = iterV3.validateV3Iter(it0, { baseDir: EVO });
    const r = await iterV3.runGraph3({ graph: v.iter!.iterator.graph, templates: v.iter!.iterator.templates, policies: v.iter!.iterator.policies, mode: 'live', files: v.files,
      defaultModel: 'm', live: { session: (req: Record<string, unknown>) => session(req as never), exec: makeTouchstoneExec(st) } });
    expect(r.exit.kind).toBe('done');
    tmps.push(r0);
    return { st, calls };
  };
  const tmps: string[] = [];
  afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); delete process.env.EVO_INFRA_COOLDOWN_S; });

  it('一次提议(同模型 2 次)撞 503 → 冷却 → 第二次成功:这一代正常评测,不多占代数', async () => {
    const { st, calls } = await run(2);
    expect(st.gens()).toEqual(['gen-0', 'gen-1']);
    expect(st.entry('gen-1')!.status).toBe('evaluated');
    expect(calls).toBe(3);
  });

  it('连续 4 次提议都撞 503(冷却 3 次后仍失败)才记成拒绝,原因里带 infra', async () => {
    const { st, calls } = await run(99);
    expect(st.entry('gen-1')).toMatchObject({ status: 'rejected' });
    expect(st.entry('gen-1')!.reason).toMatch(/infra/);
    expect(calls).toBe(8);
  });
});
