// 回放检查:把某个决策点的 train 历史(各代评测 + 当时的改动摘要 + 证据)
// 搭成进化器状态,让真 Resumer 跑一次 generation 子图(评测换成桩:照抄亲代结局,不起 SWE 任务),看它的诊断与提议。
// 用法:tsx replay.ts <replay.json>
//   replay = { root, harnessOut(r2 的 out 目录,证据所在), seedDir(v0.3 种子目录), touchstoneIter, suite:{name, idsFile, sha256}, dataset,
//              points: [{ name, gens: [{ gen, exps: [r2 实验名…], reserve?: [同一代另外的实验名,precheck 时按顺序取用], iter?: 'seed-min.iter.json', parent?, change?, expected? }] }],
//              gold?: { harness(v0.3 实验目录), runId, conc, env }  ← 给了就真跑 gold 门禁审计 }
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { iterV3, cliAgent, sandbox, getCodingAgent } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { loadIds } from '../seed/scheduler.js';
import { TouchstoneState, copyIterWithRefs, type Evaluate } from './state.js';
import { registerTouchstoneRunners, makeTouchstoneExec } from './runners.js';
import { lintWords, goldOf, type TrainMeta } from './lint.js';
import { sweSummary } from '../seed/summary.js';
import { readCase, makeHarnessGoldAudit, makeHarnessBadAudit } from './runTouchstone.js';
import type { CaseEff } from './census.js';

interface Replay { root: string; harnessOut: string; seedDir: string; touchstoneIter: string; suite: { name: string; idsFile: string; sha256: string }; dataset: string; goldDir?: string;
  /** backfillEff.ts 的输出目录(<实验>/<题>.json);旧产物没有 efficiency 时从这里取 */
  effBackfill?: string;
  gold?: { harness: string; runId: string; conc?: number; env?: Record<string, string> };
  points: Array<{ name: string; gens: Array<{ gen: string; exps: string[]; reserve?: string[]; iter?: string; parent?: string; change?: string; expected?: string }> }> }

async function main(): Promise<void> {
  const rp = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Replay;
  registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners();
  const ids = loadIds(rp.suite.idsFile, rp.suite.sha256);
  const rows = readFileSync(rp.dataset, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrainMeta).filter((r) => ids.includes(r.instance_id));
  const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
  const ev = JSON.parse(readFileSync(rp.touchstoneIter, 'utf8'));
  const v = validate(ev, dirname(rp.touchstoneIter));
  if (!v.ok) throw new Error(v.errors.map((e) => e.message).join('; '));
  const testDirs = readdirSync(rp.harnessOut).filter((x) => /test33/i.test(x)).map((x) => join(rp.harnessOut, x));

  for (const pt of rp.points) {
    const root = join(rp.root, pt.name); rmSync(root, { recursive: true, force: true }); mkdirSync(join(root, 'gens'), { recursive: true });
    // 历史:每代的评测(从 r2 产物读)、证据路径、当时的改动摘要;有 v0.3 iter 的代放进 iter
    // 效率:产物自带的(seed_summary.efficiency)优先,没有就取 effBackfill/<实验>/<题>.json(backfillEff.ts 补算)
    const effOf = (e: string, id: string): CaseEff | null => {
      const own = readCase(join(rp.harnessOut, e, id)).efficiency;
      if (own || !rp.effBackfill) return own;
      const f = join(rp.effBackfill, e, `${id}.json`);
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as CaseEff : null;
    };
    for (const g of pt.gens) {
      const d = join(root, 'gens', g.gen); mkdirSync(d, { recursive: true });
      const has = (e: string) => ids.filter((id) => existsSync(join(rp.harnessOut, e, id)));
      const runs = g.exps.map((e) => Object.fromEntries(has(e).map((id) => [id, readCase(join(rp.harnessOut, e, id)).outcome])));
      const effs = g.exps.map((e) => Object.fromEntries(has(e).map((id) => [id, effOf(e, id)])));
      writeFileSync(join(d, 'eval.json'), JSON.stringify({ gen: g.gen, ...(g.parent ? { parent: g.parent } : {}), runs, effs }, null, 2));
      writeFileSync(join(d, 'evidence.json'), JSON.stringify(Object.fromEntries(ids.map((id) => [id, join(rp.harnessOut, g.exps[0]!, id)]))));
      writeFileSync(join(d, 'entry.json'), JSON.stringify({ gen: g.gen, ...(g.parent ? { parent: g.parent } : {}), status: 'evaluated', proposal: { change: g.change ?? '', expected: g.expected ?? '' } }, null, 2));
      if (g.iter) copyIterWithRefs(join(rp.seedDir, g.iter), join(d, 'iter'));   // 只带该 iter 引用的 prompt,不漏别代的
    }
    // 评测桩:历史里的代被 precheck 时按顺序取该代的 reserve 实验(真实的另外几次跑);新候选照抄最新一代第 1 跑的结局
    // (只为让子图走完;回放只看 Resumer 的诊断与提议、候选能否过校验与 lint / gold 审计)
    const st0 = { ev: undefined as unknown };
    const used: Record<string, number> = {};
    const stub: Evaluate = async (iterPath, list) => {
      const s = st0.ev as TouchstoneState;
      const hist = pt.gens.find((g) => iterPath.includes(`/gens/${g.gen}/`));
      if (hist?.reserve?.length) {
        const k = used[hist.gen] = (used[hist.gen] ?? 0) + 1;
        const e = hist.reserve[(k - 1) % hist.reserve.length]!;
        return Object.fromEntries(list.map((id) => [id, { outcome: existsSync(join(rp.harnessOut, e, id)) ? readCase(join(rp.harnessOut, e, id)).outcome : 'X', evidenceDir: join(rp.harnessOut, e, id), efficiency: effOf(e, id) }]));
      }
      const last = s.evaluated().slice(-1)[0]!; return Object.fromEntries(list.map((id) => [id, { outcome: last.runs[0]![id] ?? 'X' }]));
    };
    const goldSpec = rp.gold ? { runId: `${rp.gold.runId}_${pt.name}`.replace(/[^A-Za-z0-9_]/g, '_'), root, harness: rp.gold.harness, conc: rp.gold.conc ?? 6, env: rp.gold.env ?? {} } : undefined;
    const st = new TouchstoneState({ root, seedIter: join(rp.seedDir, 'seed-min.iter.json'), suite: { name: rp.suite.name, ids }, evaluate: stub, lintWords: lintWords(rows), validate, catalog: join(dirname(rp.touchstoneIter), 'CATALOG.md'),
      trainGold: goldOf(rows, rp.goldDir), ...(goldSpec ? { goldAudit: makeHarnessGoldAudit(goldSpec as never, goldOf(rows)), badAudit: makeHarnessBadAudit({ ...goldSpec, root }) } : {}),
      summarize: (gen, cases, ctx) => sweSummary(gen, cases, Object.fromEntries(Object.entries(goldOf(rows, rp.goldDir)).map(([id, g]) => [id, g.testsJson])), ctx) });
    st0.ev = st;
    const base = sandbox.profileFromEnv();
    // 只放回本决策点历史里的实验产物:同一个 out 目录里还有之后各代与复核的产物,放回整个目录会把"未来"漏给 Resumer
    const exps = [...new Set(pt.gens.flatMap((g) => [...g.exps, ...(g.reserve ?? [])]))].map((e) => join(rp.harnessOut, e));
    const goldRuns = (): string[] => { if (!goldSpec) return []; const o = join(goldSpec.harness, 'out'); return existsSync(o) ? readdirSync(o).filter((x) => x.startsWith(`${goldSpec.runId}_gold_`)).map((x) => join(o, x)) : []; };
    const profile: sandbox.SandboxProfile = { ...base, hide: [...base.hide, ...testDirs], netCut: true,
      get keep() { return [...base.keep, root, ...exps, ...goldRuns()]; },
      home: join(root, '.resumer-home'), tmp: join(root, '.resumer-tmp') };
    const session = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({ agent: getCodingAgent(), cwd: root, sandbox: profile, timeoutMs: 3_600_000,
      eventLogPath: join(root, 'logs', 'resumer.jsonl') }));
    const graph = { entry: 'ws', nodes: [
      { id: 'ws', kind: 'run', category: 'exec', impl: 'registry://evo/workspace', next: { to: 'generation' } },
      { id: 'generation', kind: 'subgraph', template: 'generation', next: 'done', onExhausted: { to: 'rej' } },
      { id: 'rej', kind: 'run', category: 'exec', impl: 'registry://evo/admit', inputs: { gen: 'ws.gen', status: { lit: 'rejected' }, reason: 'generation.reason' }, next: 'done' },
    ] } as unknown as iterV3.V3Graph;
    const r = await iterV3.runGraph3({ agents: v.iter!.iterator.agents, gates: v.iter!.iterator.gates, graph, templates: v.iter!.iterator.templates, policies: v.iter!.iterator.policies, mode: 'live', files: v.files,
      live: { session: (req: Record<string, unknown>) => session(req as never), exec: makeTouchstoneExec(st) } });
    const next = st.gens().slice(-1)[0]!;
    writeFileSync(join(root, 'replay_result.json'), JSON.stringify({ point: pt.name, exit: r.exit, next, entry: st.entry(next), trace: r.trace }, null, 2));
    console.log(`[replay] ${pt.name} → ${next} ${st.entry(next)?.status}`);
  }
}
main().catch((e) => { console.error('[replay] ERR', e); process.exit(1); });
