// 进化产物inspect / 固化:控制台 / 命令行共用,目录布局只在这里知道。
//   evo iter evogen    --run-dir <archive/iter-runs/<runId>> --gen gen-k [--json]   某代的改动 diff / 分析 / 决策
//   evo iter evosettle --run-dir <…> --name <kebab>                              终选那代固化为库里的普通 iter
import type { LooseJson } from '@assayer/shared';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { iterV3 } from '@assayer/shared';
const { diffGraphs } = iterV3;
type GraphDiff = ReturnType<typeof diffGraphs>;
import { caseEffMeans, meanFit, outcomesOf, setFitness, scoreFitness, fitnessOf, type GenEval } from './v3/touchstone/census.js';
import { copyIterWithRefs } from './v3/touchstone/state.js';
import { loadTopic } from './v3/topics/index.js';

export interface EvoCase { id: string; outcomes: string[]; tokens: number | null; wallSec: number | null; score?: number | null }
/** 终选后 test 上的一次评测(制品 topic;progress.test 同形) */
export interface EvoFinalTest { final: string; ids: string[]; outcomes: Record<string, string>; scores: Record<string, number | null>; meanScore: number | null; delivered: number; misrelease: number; blocked: number; misblock: number; error: number; fitness: number | null }
export interface EvoGenDetail {
  gen: string; parent: string | null; status: 'evaluated' | 'rejected' | 'running'; reason?: string;
  proposal: Record<string, unknown> | null;      // Resumer 结论 JSON(parent / change / expected / costAnalysis / goldAuditResponse …)
  actual: { nodes: string[]; files: string[] } | null;   // 宿主算出的实际改动
  goldResponse: Record<string, unknown> | null;
  costAnalysis: unknown;
  eval: { runs: number; delivered: number; misrelease: number; fitness: number; cases: EvoCase[] } | null;
  goldAudit: { round: number; blocked: string[]; tests?: string } | null;
  notes: string | null;                          // Resumer 分析笔记(work/notes/notes.md)
  diff: string | null;                           // 候选 iter vs 亲代 iter 的 unified diff;gen-0 / 没有 diff 命令 = null
  graph: (GraphDiff & { parentEdgesOfRemoved: boolean }) | null;   // 节点级差分(含 unchanged,前端折叠)
  actualMismatch: boolean;                       // 宿主说改了节点,图差分却没找到改动(或反过来)
  finalTest: EvoFinalTest | null;                // 这次进化的 test 结果(只在终选那代上有意义;没有 = null)
}
/** 结果页(终选卡):终选 vs gen-0 的对比、test 逐题产物、谱系与累计改动。只读产物目录,不重算终选。 */
export interface EvoSide { runs: number; delivered: number; misrelease: number; fitness: number; tokensMean: number | null; wallMean: number | null }
export interface EvoTestCase { id: string; outcome: string | null; score: number | null; reasons: string[]; artifacts: string[]; base: { outcome: string | null; score: number | null; artifacts: string[] } | null }
export interface EvoFinalView {
  final: string; decidedBy: string | null; step: number | null; noise: number | null;
  /** 终选 / gen-0 在 train(与 val,有就带)上的均值;final = gen-0 时 base = null */
  train: { final: EvoSide | null; base: EvoSide | null; ids: number };
  val: { final: EvoSide | null; base: EvoSide | null; ids: number } | null;
  /** test:终选必有;gen-0 在 test 上的对照(baseline)老运行没有 = null */
  test: { ids: string[]; final: { meanScore: number | null; delivered: number; misrelease: number }; base: { meanScore: number | null; delivered: number; misrelease: number } | null; cases: EvoTestCase[] } | null;
  lineage: Array<{ gen: string; parent: string | null; change: string | null; fit: number | null }>;
  diff: string | null; files: string[];
}
export type EvoSettleResult = { ok: true; id: string; path: string; graphPath: string; gen: string; seed: string } | { ok: false; error: string }

const J = (p: string): unknown => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; } };
const readText = (p: string): string | null => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
/** 读这一代的候选 iter:derive 刚建目录、文件还没落盘时等一小会儿再读。
 *  看板是秒级轮询,撞上写入瞬间不该报「还没有候选」(实测 gen-1 被误报过一次);多于一份才是真错误。 */
const iterFileIn = (dir: string): string | null => {
  for (let i = 0; i < 6; i++) {
    if (existsSync(dir)) {
      const f = readdirSync(dir).filter((x) => x.endsWith('.iter.json'));
      if (f.length === 1) return join(dir, f[0]!);
      if (f.length > 1) return null;
    }
    if (i < 5) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } catch { break; } }
  }
  return null;
};
const genDir = (runDir: string, gen: string): string => join(runDir, 'gens', /^gen-\d+$/.test(gen) ? gen : '');
const loadIter = (f: string | null): { graph: iterV3.V3Graph; templates: Record<string, iterV3.V3Graph>; raw: iterV3.V3Iter } | null => {
  if (!f) return null;
  const raw = J(f) as iterV3.V3Iter;
  return raw?.iterator?.graph ? { graph: raw.iterator.graph, templates: raw.iterator.templates ?? {}, raw } : null;
};

/** fitness 口径按这次进化的 topic:制品类(artifact / image …,topic.evaluate = artifact)= 分数均值 − 罚 × 误放,
 *  否则按 SWE 公式会把交付数当 fit(12-07 修图运行显示 7.33);算完恢复,不污染进程 */
function withTopicFitness<T>(runDir: string, f: () => T): T {
  const spec = J(join(runDir, 'spec.json')) as { topic?: string } | undefined;
  let t: ReturnType<typeof loadTopic> | null = null;
  try { t = spec?.topic ? loadTopic(spec.topic) : null; } catch { t = null; }
  const scored = t?.evaluate === 'artifact' || spec?.topic === 'artifact';
  const prev = fitnessOf();
  if (scored) setFitness(scoreFitness(t?.fitness.misreleasePenalty ?? 1));
  try { return f(); } finally { if (scored) setFitness(prev); }
}
export function evoGen(runDir: string, gen: string): EvoGenDetail | { error: string } {
  return withTopicFitness(runDir, () => evoGenInner(runDir, gen));
}
function evoGenInner(runDir: string, gen: string): EvoGenDetail | { error: string } {
  const gd = genDir(runDir, gen);
  const iterFile = iterFileIn(join(gd, 'iter'));
  if (!iterFile) return { error: `No candidate iter yet for this generation (${gd}/iter)` };
  const entry = J(join(gd, 'entry.json')) as Record<string, LooseJson> | undefined;
  const ev = J(join(gd, 'eval.json')) as GenEval | undefined;
  const parentGen = (entry?.parent ?? ev?.parent) as string | undefined;   // 中断补记的 entry 没有 parent
  const parentIter = parentGen ? loadIter(iterFileIn(join(genDir(runDir, parentGen), 'iter'))) : null;
  const cand = loadIter(iterFile)!;

  let evalSum: EvoGenDetail['eval'] = null;
  if (ev && ev.runs.length) {
    const ids = [...new Set(ev.runs.flatMap((r) => Object.keys(r)))];
    const m = meanFit(ev, ids); const effs = caseEffMeans(ev); const outs = outcomesOf(ev);
    evalSum = { runs: m.runs, delivered: Number(m.delivered.toFixed(2)), misrelease: Number(m.misrelease.toFixed(2)), fitness: Number(m.fitness.toFixed(2)),
      // 判官分(制品 topic):各次跑的均值;code topic 没有 scores → 不带
      cases: ids.map((id) => ({ id, outcomes: outs[id] ?? [], tokens: effs[id]?.tokens ?? null, wallSec: effs[id]?.wallSec ?? null,
        ...(ev.scores ? { score: meanOf(ev.scores.map((r) => r[id]).filter((x): x is number => typeof x === 'number')) } : {}) })) };
  }
  const ft = J(join(runDir, 'final_test.json')) as EvoFinalTest | undefined;
  const finalJson = J(join(runDir, 'final.json')) as { final?: string } | undefined;
  // 整个 iter 目录比(iter json + 它引用的 prompts/*.md 等):只比 json 会漏掉改 prompt 文件的代(12-02 修图 gen-1 显示「改 0」)
  const dd = parentIter ? iterDirDiff(runDir, parentGen!, gen) : { diff: null, files: [] };
  const diff = dd.diff;
  let graph: EvoGenDetail['graph'] = null;
  let actualMismatch = false;
  if (cand) {
    const d = parentIter ? diffGraphs({ graph: cand.graph, templates: cand.templates }, { graph: parentIter.graph, templates: parentIter.templates }, dd.files)
      : { nodes: iterV3.viewV3(cand.graph, cand.templates).nodes.map((n) => ({ ...n, state: 'unchanged' as const })), edges: iterV3.viewV3(cand.graph, cand.templates).edges, changed: [], added: [], removed: [], total: 0 };
    graph = { ...d, total: d.nodes.length, parentEdgesOfRemoved: true };
    const actualNodes: string[] = entry?.actual?.nodes ?? [];
    const graphChanged = d.changed.length + d.added.length;
    actualMismatch = (actualNodes.length > 0 && graphChanged === 0) || (actualNodes.length === 0 && graphChanged > 0 && parentIter !== null);
  }
  const ga = J(join(gd, 'goldaudit.json')) as { round?: number; blocked?: string[]; tests?: string } | undefined;
  return {
    gen, parent: parentGen ?? null, status: entry?.status ?? 'running', ...(entry?.reason ? { reason: String(entry.reason) } : {}),
    proposal: entry?.proposal ?? null,
    actual: entry?.actual ?? null,
    goldResponse: entry?.goldResponse ?? null,
    costAnalysis: entry?.costAnalysis ?? null,
    eval: evalSum,
    goldAudit: ga && typeof ga.round === 'number' ? { round: ga.round, blocked: ga.blocked ?? [], ...(ga.tests ? { tests: ga.tests } : {}) } : null,
    notes: readText(join(gd, 'work', 'notes', 'notes.md')),
    diff, graph, actualMismatch,
    // test 结果只挂在终选那代上(别代拿到会误读)
    finalTest: ft && ft.final && ft.final === gen && finalJson?.final === gen ? ft : null,
  };
}
/** 两代 iter 目录的递归差分(cwd = gens/,diff 里的路径读起来是 gen-k/iter/…);files = 改过的文件(相对 iter 目录) */
export function iterDirDiff(runDir: string, fromGen: string, toGen: string): { diff: string | null; files: string[] } {
  const r = spawnSync('diff', ['-ruN', `${fromGen}/iter`, `${toGen}/iter`], { cwd: join(runDir, 'gens'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.error) return { diff: null, files: [] };
  const out = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim();
  const mark = ` ${toGen}/iter/`;
  const files = out.split('\n').filter((l) => l.startsWith('diff -ruN ') && l.includes(mark)).map((l) => l.slice(l.indexOf(mark) + mark.length));
  return { diff: out || null, files };
}

const meanOf = (xs: number[]): number | null => (xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3)) : null);

/**
 * 固化:终选那代的 0.3 图 + 引用文件 → iters/v3/<name>/,0.2 包装(克隆 seed 的包装)→ iters/<name>.iter.json;meta.id 改名、去 role、写 origin。
 * 目标以这次进化的为准:候选图是从种子一路改下来的,iterator.config.goal 还留着种子的通用目标;进化时真正用的目标在 spec.goal,
 * 只在运行期注入。不写回的话,固化出来的 iter 直接跑会按种子的通用目标生产(而不是进化时验证过的那条讲义目标)。
 */
export function evoSettle(runDir: string, name: string, repoRoot: string): EvoSettleResult {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return { ok: false, error: 'Name must use lowercase letters/digits/hyphens (kebab-case)' };
  const fin = J(join(runDir, 'final.json')) as { final?: string; iterPath?: string } | undefined;
  if (!fin?.final) return { ok: false, error: 'This evolution run has no final pick (final.json)' };
  const spec = J(join(runDir, 'spec.json')) as { seedIter?: string; artifact?: string; goal?: string } | undefined;
  const goal = (spec?.goal ?? '').trim();
  const seed = spec?.seedIter ? basename(spec.seedIter).replace(/\.iter\.json$/, '') : 'unknown';
  const srcIter = iterFileIn(join(genDir(runDir, fin.final), 'iter'));
  if (!srcIter) return { ok: false, error: `Final pick ${fin.final} has no candidate iter` };
  const wrapperPath = join(repoRoot, 'iters', `${name}.iter.json`);
  const graphDir = join(repoRoot, 'iters', 'v3', name);
  if (existsSync(wrapperPath)) return { ok: false, error: `An iter with this name already exists: ${name}` };
  if (existsSync(graphDir)) return { ok: false, error: `Directory already exists: iters/v3/${name}` };

  // 0.3 图 + 引用文件(保留原名拷到 _src/ 备查,主文件按新名写)
  // Built in a staging directory outside iters/v3 and renamed into place once complete, so a concurrent lookup by id
  // (v3IterPathOf) never sees the half-built directory with the seed's file name in it.
  const stage = join(repoRoot, 'iters', `.settle-${name}-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  copyIterWithRefs(srcIter, stage);
  const srcName = basename(srcIter);
  const srcRaw = J(join(stage, srcName)) as iterV3.V3Iter;
  const meta: Record<string, unknown> = { ...srcRaw.meta, id: name };
  delete meta.role;
  meta.origin = `evolver:${seed}@${fin.final}`;
  // 把这次进化的目标写进固化图:运行期读的是 iterator.config.goal(graphInterp → registerArtifactRunners / judge 的 rubric 都从它取)
  const fixed = (goal ? { ...srcRaw, meta, iterator: { ...srcRaw.iterator, config: { ...(srcRaw.iterator.config ?? {}), goal } } } : { ...srcRaw, meta }) as iterV3.V3Iter;
  const v = iterV3.validateV3Iter(fixed, { baseDir: stage, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
  if (!v.ok) { rmSync(stage, { recursive: true, force: true }); return { ok: false, error: `The pinned iter is invalid:\n${v.errors.map((e) => `  ${e.path} ${e.message}`).join('\n')}` }; }
  mkdirSync(join(stage, '_src'), { recursive: true });
  renameSync(join(stage, srcName), join(stage, '_src', srcName));
  writeFileSync(join(stage, `${name}.iter.json`), JSON.stringify(fixed, null, 2) + '\n');
  mkdirSync(join(repoRoot, 'iters', 'v3'), { recursive: true });
  renameSync(stage, graphDir);
  const graphFile = join(graphDir, `${name}.iter.json`);

  // 0.2 包装:克隆 seed 的包装(touchstone 的可经 S1 流水线跑;seed-min 的 strategy 未注册,只作目录可见 + 作下次进化的 seed)
  const seedWrapper = join(repoRoot, 'iters', `${seed}.iter.json`);
  const wrapperSrc = existsSync(seedWrapper) ? seedWrapper : join(repoRoot, 'iters', 'seed-min.iter.json');
  const w = J(wrapperSrc) as Record<string, LooseJson> | undefined;
  if (!w) { rmSync(graphDir, { recursive: true, force: true }); return { ok: false, error: `No 0.2 wrapper available to clone (${wrapperSrc})` }; }
  const wm = { ...(w.meta ?? {}) } as Record<string, unknown>;
  delete wm.role;
  // 制品 topic:包装沿用种子的(strategy graph-interp、inputs = caseSchema),制品类以 spec 为准
  const wrapper: Record<string, unknown> = { ...w, meta: { ...wm, id: name, name: `${name} · pinned from evolution of ${seed}@${fin.final}`,
    description: `Pinned from ${seed} after evolving ${fin.final.replace('gen-', '')} generations; graph file iters/v3/${name}/${name}.iter.json.\n${goal ? `Evolution goal: ${goal.slice(0, 200)}${goal.length > 200 ? '…' : ''}\n` : ''}${wm.description ?? ''}` } };
  if (spec?.artifact) wrapper.artifact = { ...(w.artifact as Record<string, unknown>), class: spec.artifact };
  writeFileSync(wrapperPath, JSON.stringify(wrapper, null, 2) + '\n');
  return { ok: true, id: name, path: wrapperPath, graphPath: graphFile, gen: fin.final, seed };
}

const sideOf = (ev: GenEval | undefined, ids: readonly string[]): EvoSide | null => {
  if (!ev || !ev.runs.length) return null;
  const m = meanFit(ev, ids); const e = caseEffMeans(ev);
  const avg = (xs: Array<number | null | undefined>): number | null => { const v = xs.filter((x): x is number => typeof x === 'number'); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const r2 = (x: number): number => Number(x.toFixed(3));
  const tk = avg(ids.map((id) => e[id]?.tokens)); const wl = avg(ids.map((id) => e[id]?.wallSec));
  return { runs: m.runs, delivered: r2(m.delivered), misrelease: r2(m.misrelease), fitness: r2(m.fitness), tokensMean: tk === null ? null : Math.round(tk), wallMean: wl === null ? null : Math.round(wl) };
};
/** 一题工作区里的产物文件(artifact/ 下,相对运行目录);最多 20 个 */
const artifactsIn = (runDir: string, evidence: string | null | undefined): string[] => {
  if (!evidence) return [];
  const a = join(evidence, 'artifact'); const out: string[] = [];
  const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true })) { if (out.length >= 20) return; const f = join(d, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) out.push(relative(runDir, f).split(sep).join('/')); } };
  try { if (existsSync(a)) walk(a); } catch { /* 读不到就空 */ }
  return out.filter((f) => !f.startsWith('..'));
};
const judgeReasons = (evidence: string | null | undefined): string[] => {
  const j = evidence ? J(join(evidence, 'judge.json')) as { judge?: { reasons?: unknown } } | undefined : undefined;
  return Array.isArray(j?.judge?.reasons) ? (j!.judge!.reasons as unknown[]).map(String) : [];
};
type FinalTestFile = EvoFinalTest & { evidence?: Record<string, string | null>; baseline?: (EvoFinalTest & { evidence?: Record<string, string | null> }) | null };

export function evoFinal(runDir: string): EvoFinalView | { error: string } {
  return withTopicFitness(runDir, () => evoFinalInner(runDir));
}
function evoFinalInner(runDir: string): EvoFinalView | { error: string } {
  const fin = J(join(runDir, 'final.json')) as { final?: string; decidedBy?: string; step?: number } | undefined;
  if (!fin?.final) return { error: 'This evolution run has no final pick (final.json)' };
  const final = fin.final; const isSeed = final === 'gen-0';
  const prog = J(join(runDir, 'progress.json')) as { noise?: number; gens?: Array<{ gen: string; fit: number | null }> } | undefined;
  const evOf = (g: string, f: string): GenEval | undefined => J(join(genDir(runDir, g), f)) as GenEval | undefined;
  const idsOf = (ev: GenEval | undefined): string[] => (ev ? [...new Set(ev.runs.flatMap((r) => Object.keys(r)))] : []);
  const trainIds = idsOf(evOf('gen-0', 'eval.json')).length ? idsOf(evOf('gen-0', 'eval.json')) : idsOf(evOf(final, 'eval.json'));
  const valIds = idsOf(evOf(final, 'val.json')).length ? idsOf(evOf(final, 'val.json')) : idsOf(evOf('gen-0', 'val.json'));
  const train = { final: sideOf(evOf(final, 'eval.json'), trainIds), base: isSeed ? null : sideOf(evOf('gen-0', 'eval.json'), trainIds), ids: trainIds.length };
  const val = valIds.length ? { final: sideOf(evOf(final, 'val.json'), valIds), base: isSeed ? null : sideOf(evOf('gen-0', 'val.json'), valIds), ids: valIds.length } : null;
  const ft = J(join(runDir, 'final_test.json')) as FinalTestFile | undefined;
  const bl = ft?.baseline ?? null;
  const test: EvoFinalView['test'] = ft && ft.final === final ? {
    ids: ft.ids,
    final: { meanScore: ft.meanScore, delivered: ft.delivered, misrelease: ft.misrelease },
    base: bl ? { meanScore: bl.meanScore, delivered: bl.delivered, misrelease: bl.misrelease } : null,
    cases: ft.ids.map((id) => ({ id, outcome: ft.outcomes[id] ?? null, score: ft.scores[id] ?? null, reasons: judgeReasons(ft.evidence?.[id]), artifacts: artifactsIn(runDir, ft.evidence?.[id]),
      base: bl ? { outcome: bl.outcomes[id] ?? null, score: bl.scores[id] ?? null, artifacts: artifactsIn(runDir, bl.evidence?.[id]) } : null })),
  } : null;
  // 谱系:终选 → … → gen-0,每代 Resumer 的一句改动说明
  const lineage: EvoFinalView['lineage'] = [];
  for (let g: string | undefined = final; g && !lineage.some((x) => x.gen === g);) {
    const entry = J(join(genDir(runDir, g), 'entry.json')) as { parent?: string; proposal?: { change?: unknown } } | undefined;
    const par: string | undefined = entry?.parent ?? evOf(g, 'eval.json')?.parent;
    const ch = entry?.proposal?.change;
    lineage.unshift({ gen: g, parent: par ?? null, change: ch == null ? null : typeof ch === 'string' ? ch : JSON.stringify(ch), fit: prog?.gens?.find((x) => x.gen === g)?.fit ?? null });
    g = par;
  }
  const dd = isSeed ? { diff: null, files: [] } : iterDirDiff(runDir, 'gen-0', final);
  return { final, decidedBy: fin.decidedBy ?? null, step: fin.step ?? null, noise: prog?.noise ?? null, train, val, test, lineage, diff: dd.diff, files: dd.files };
}
