// 进化器启动器:跑 Resumer 进化器 iter。评测在本机经评测调度器起 batch.sh 单题 worker。
// 用法:tsx runTouchstone.ts <spec.json>
//   spec = { runId, root(进化器状态目录), harness(实验目录,含 scripts/batch.sh 与 out/), seedIter, touchstoneIter,
//            suite: { name, idsFile, sha256 }, dataset(SWE-bench jsonl,取训练题元数据做 lint 词表),
//            conc, tail, lock(路线锁), maxGens?, env(评测 worker 共用的环境变量), resumerModel?, mustHide?[],
//            storage?: { minFreeGb?(缺省 25), intervalSec?(缺省 30), paths?[] }(工作目录所在盘剩余空间不足就中止,退出码 3,写 INFRA_ABORT.json) }
import type { LooseJson } from '@assayer/shared';
import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { iterV3, cliAgent, sandbox, getCodingAgent } from '@assayer/shared';
import { registerSeedRunners } from '../seed/runners.js';
import { registerSweEvaluator, classifyOutcome, releasedFromTerminal, type Outcome } from '../seed/evaluator.js';
import { registerSeedExecTiers } from '../seed/runSeed.js';
import { runPipeline, loadIds, acquireRouteLock } from '../seed/scheduler.js';
import { TouchstoneState, type Evaluate, type GoldAuditRun, type BadAuditRun, type PatchAuditRun, type GoldRunResult } from './state.js';
import type { CaseEff } from './census.js';
import { registerTouchstoneRunners, makeTouchstoneExec } from './runners.js';
import { lintWords, goldOf, type TrainMeta } from './lint.js';
import { sweSummary } from '../seed/summary.js';
import { loadTopic, caseIdOf } from '../topics/index.js';
import { setFitness, scoreFitness } from './census.js';
import { makeArtifactEvolver, runFinalTest, type ArtifactEvolver } from '../topics/artifact/evolver.js';
import { buildProgress, writeProgress, phaseOf, currentGen, type Phase } from './progress.js';
import { startForensics, type Forensics } from './forensics.js';

interface Spec {
  runId: string; root: string; seedIter: string; touchstoneIter: string;
  /** topic:code = 路线二的 SWE harness 评测(缺省);artifact = 通用制品(caseRunner + judge) */
  topic?: string;
  /** artifact topic:进化目标 / 测试集(终选后跑一次写 final_test.json)/ 仓库根(定位 iters/) */
  goal?: string; test?: { idsFile: string; sha256: string }; repoRoot?: string; timeoutMs?: number;
  /** 模型(对话回填):judgeModel 评测判官(进化中冻结);seedModel 被进化 iter 的起点模型(init 前写进 gen-0 的 iterator.config.model);resumerModel 已有 */
  judgeModel?: string; seedModel?: string;
  /** 预算估算(策略算好写进来,progress 暴露给控制台):会话数 = 代数 × 训练题数 × 每题会话(生产 + 判官) */
  budget?: { gens: number; train: number; sessionsPerCase: number; sessions: number; threshold: number };
  harness?: string;              // seed topic 必填:含 scripts/batch.sh 与 out/ 的实验目录
  suite: { name: string; idsFile: string; sha256: string }; dataset: string;
  /** 外部验证集(train 之外、test 之前):每代候选 k=1 记 val.json;只用于采纳检查/终选,不参与每代亲代选择 */
  val?: { idsFile: string; sha256: string };
  conc: number; tail?: number; lock: string; goldDir?: string; maxGens?: number; env?: Record<string, string>; resumerModel?: string; mustHide?: string[];
  /** 系统部件目录(放进每代工作区的 CATALOG.md);缺省取进化器 iter 旁边的 CATALOG.md */
  catalog?: string;
  /** 复核(precheck / recheck)的观测上限,缺省 3;终选补跑不受此限 */
  maxRecheckK?: number;
  /** seed topic:逐题驱动脚本(收 `run <题号文件>`),缺省 scripts/batch.sh */
  caseScript?: string;
  /** v6 Resumer 取证:给提议节点一个受控 docker 命名空间 + 训练题 base 镜像(见 forensics.ts);缺省开(seed topic) */
  resumerForensics?: boolean;
  /** Resumer 单次会话时限(ms),缺省 3 小时(取证要起容器跑测试,1 小时会被截断) */
  resumerTimeoutMs?: number;
  /** 存储监测:工作目录所在盘剩余空间不足时立即中止进化(见 StorageSpec) */
  storage?: StorageSpec;
}

/** 把种子的 agent 节点模型改成指定值(只改 iterator.config.model;gen-0 的 iter 文件,之后各代都继承)。 */
export function applyModelOverride(iterFile: string, model: string): void {
  const raw = JSON.parse(readFileSync(iterFile, 'utf8')) as { iterator?: { config?: Record<string, unknown> } };
  raw.iterator = { ...(raw.iterator ?? {}), config: { ...(raw.iterator?.config ?? {}), model } };
  writeFileSync(iterFile, JSON.stringify(raw, null, 2) + '\n');
}

/** 往 gen-0 的 iterator.config 里补写本次进化的上下文(topic 名 / 进化目标)。制品类 topic 共用一份单 agent 种子,种子里不带这些;
 *  单图运行按 config.topic 选 judge 与 caseSchema,所以要和起点模型一样在 init 后写进 gen-0。 */
export function applySeedContext(iterFile: string, ctx: Record<string, unknown>): void {
  const raw = JSON.parse(readFileSync(iterFile, 'utf8')) as { iterator?: { config?: Record<string, unknown> } };
  raw.iterator = { ...(raw.iterator ?? {}), config: { ...(raw.iterator?.config ?? {}), ...ctx } };
  writeFileSync(iterFile, JSON.stringify(raw, null, 2) + '\n');
}

/**
 * 没放出、且最后一个 agent 步骤是 status=infra(网关 503 / 无回复等通道故障):这题是环境没跑成,不是门拦下的。
 * 以前这种按 B(拦下)算,看起来像「没交付」,会把网关风暴算进 fit(handoff-residuals 6)。
 */
export function endedByInfra(s: { released?: unknown; result?: { trace?: Array<{ kind?: string; status?: string }> } } | null | undefined): boolean {
  if (!s || s.released === true) return false;
  const agents = (s.result?.trace ?? []).filter((t) => t?.kind === 'agent');
  return agents.length > 0 && agents[agents.length - 1]!.status === 'infra';
}

/**
 * 读一次跑的逐题结局(与 gen_matrix.py 同口径,只多一条:通道故障结束的记 X)与效率(seed_summary.efficiency;旧产物没有记 null)。
 * 最后一步是 infra 但属于「超时未收敛」(会话跑满时限、到点时还在干活)的不记 X:这是候选自己没在时限内做完,按没放出归类(B),也就不会整题重跑。
 */
export function readCase(outDir: string): { outcome: Outcome; efficiency: CaseEff | null } {
  let terminal = ''; let efficiency: CaseEff | null = null; let infra = false;
  try {
    const s = JSON.parse(readFileSync(join(outDir, 'seed_summary.json'), 'utf8'));
    terminal = String(s?.result?.terminal ?? s?.error ?? '');
    efficiency = s?.efficiency ?? null;
    infra = endedByInfra(s);
  } catch { /* 没跑出来 */ }
  if (infra && efficiency?.nonConverged?.last !== true) return { outcome: 'X', efficiency };
  const judge = existsSync(join(outDir, 'judgeA.result')) ? readFileSync(join(outDir, 'judgeA.result'), 'utf8').trim() : '';
  return { outcome: classifyOutcome(releasedFromTerminal(terminal), judge), efficiency };
}

export interface EvaluateHooks { onStart?: (total: number) => void; onCase?: (id: string, outcome: Outcome) => void }
const requireHarness = (spec: Pick<Spec, 'harness'>): string => { if (!spec.harness) throw new Error('seed topic requires harness (an experiment directory containing scripts/batch.sh and out/)'); return spec.harness; };

export function makeHarnessEvaluate(spec: Spec, hooks: EvaluateHooks = {}): Evaluate {
  const harness = requireHarness(spec);
  /** 起一批题(每题一次 batch.sh);progress=false 时不报逐题进度(重跑不重复计数) */
  const batch = (exp: string, ids: readonly string[], iterPath: string, progress = true): Promise<unknown> => runPipeline([{ exp, ids: [...ids] }], {
    conc: spec.conc, tail: spec.tail ?? 4, log: (m) => console.log(`[eval] ${m}`),
    runCase: (e, id) => new Promise<void>((res, rej) => {
      const dir = join(harness, 'out', '_ids'); mkdirSync(dir, { recursive: true });
      const f = join(dir, `${e}__${id}.txt`); writeFileSync(f, id + '\n');
      const c = spawn('bash', [join(harness, 'scripts/batch.sh'), 'run', f], { cwd: harness, stdio: 'ignore',
        env: { ...process.env, ...(spec.env ?? {}), EVO_EXP: e, EVO_SEED_ITER: iterPath, CONC: '1', ARMS: 'a' } });
      c.on('error', rej); c.on('close', (code) => {
        if (code !== 0) { rej(new Error(`batch.sh exit code ${code}`)); return; }
        if (progress) { try { hooks.onCase?.(id, readCase(join(harness, 'out', e, id)).outcome); } catch { /* 进度钩子不阻断评测 */ } }
        res();
      });
    }),
  });
  return async (iterPath, ids, tag) => {
    const exp = `${spec.runId}_${tag}`.replace(/[^A-Za-z0-9_]/g, '_');
    hooks.onStart?.(ids.length);   // 进度快照:评测开始 → 逐题计数清零
    await batch(exp, ids, iterPath);
    const out = Object.fromEntries(ids.map((id) => { const d = join(harness, 'out', exp, id); return [id, { ...readCase(d), evidenceDir: d }]; }));
    // 通道故障没跑成的题(X)重跑一次:重跑不是 X 就用重跑的结果(证据目录随之换成 _rx 那份);只重跑一次,控制成本
    const xs = ids.filter((id) => out[id]!.outcome === 'X');
    if (xs.length && process.env.EVO_INFRA_RERUN !== '0') {
      console.log(`[eval] ${exp}: ${xs.length} cases hit an infrastructure failure (X), rerunning once`);
      const rx = `${exp}_rx`;
      await batch(rx, xs, iterPath, false);
      for (const id of xs) { const d = join(harness, 'out', rx, id); const r = readCase(d); if (r.outcome !== 'X') out[id] = { ...r, evidenceDir: d }; }
    }
    return out;
  };
}

/** 这次审计运行是否"环境失效":依赖执行的节点因为镜像起不来而全部 fail-open / fail-closed,
 *  放出与拦截都不反映门的性质。判据:tape 里 exec-script 报「Unable to find image」,或会话记录里 evo-docker 找不到 base 别名。 */
export function envBrokenOf(evidenceDir: string): string | undefined {
  let exec = 0; let sess = 0;
  try {
    for (const e of JSON.parse(readFileSync(join(evidenceDir, 'seed_tape.json'), 'utf8')) as Array<{ port?: string; response?: { stderr?: unknown } }>) {
      if (e.port === 'exec' && /Unable to find image/.test(String(e.response?.stderr ?? ''))) exec++;
    }
  } catch { /* 没有 tape */ }
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const x of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, x.name);
      if (x.isDirectory()) walk(p);
      else if (x.name.endsWith('.jsonl')) sess += (readFileSync(p, 'utf8').match(/Unable to find image 'evo_sbx_[0-9a-f]+_[a-z0-9_.-]*_base:base'/g) ?? []).length;
    }
  };
  walk(join(evidenceDir, 'A', 'archive', 'logs'));
  if (!exec && !sess) return undefined;
  return [exec ? `exec-script could not find the image ${exec} times` : '', sess ? `evo-docker inside sessions could not find the base image alias ${sess} times` : ''].filter(Boolean).join(';') + '(run environment broken; this case is not counted as released / blocked)';
}

/** 补丁审计的通用实现(gold 审计与反例审计共用):每次调用给一组题各自的补丁,以 gold 模式(goldMode.ts:补丁当作产出)起 batch.sh,不判分,
 *  读放没放出与全部 check 节点的路由序列。gold:patchesOf(id) 给维护者补丁;bad:给亲代误放题的已知错误补丁。
 *  opts.onResult:每题跑完立刻回调一次(反例审计用它早返回,见 state.badAudit);返回值仍是全部题的完整结果。 */
function makeHarnessPatchAudit(spec: Pick<Spec, 'runId' | 'root' | 'harness' | 'conc' | 'tail' | 'env'>, kind: 'gold' | 'bad'): PatchAuditRun {
  const harness = requireHarness(spec);
  const out = join(harness, 'out');
  const resultOf = (exp: string, id: string): GoldRunResult => {
    const d = join(out, exp, id);
    let s: LooseJson = {}; try { s = JSON.parse(readFileSync(join(d, 'seed_summary.json'), 'utf8')); } catch { /* 没跑出来 */ }
    const trace: Array<{ node?: string; routeKey?: string }> = s?.result?.trace ?? [];
    const envBroken = envBrokenOf(d);
    return { released: !!s?.released, terminal: String(s?.result?.terminal ?? s?.error ?? 'missing'), evidenceDir: d,
      vchecks: trace.filter((t) => t.node === 'vcheck').map((t) => String(t.routeKey ?? '')),
      routes: trace.filter((t) => t.routeKey != null).map((t) => `${t.node}:${t.routeKey}`),
      patchApplied: !!patches?.[id], restoreErrors: s?.goldMode?.restoreErrors ?? [], efficiency: s?.efficiency ?? null,
      ...(envBroken ? { envBroken } : {}) };
  };
  let patches: Record<string, string | undefined> = {};
  return async (iterPath, ids, tag, tests, p, opts) => {
    patches = p ?? {};
    const exp = `${spec.runId}_${kind}_${tag}`.replace(/[^A-Za-z0-9_]/g, '_');
    const pdir = join(spec.root, `_${kind}patch`); mkdirSync(pdir, { recursive: true });
    await runPipeline([{ exp, ids: [...ids] }], {
      conc: spec.conc, tail: spec.tail ?? 4, log: (m) => console.log(`[${kind}] ${m}`),
      runCase: (e, id) => new Promise<void>((res, rej) => {
        const pf = join(pdir, `${id}.patch`); writeFileSync(pf, patches[id] ?? '');
        const dir = join(out, '_ids'); mkdirSync(dir, { recursive: true });
        const f = join(dir, `${e}__${id}.txt`); writeFileSync(f, id + '\n');
        const c = spawn('bash', [join(harness, 'scripts/batch.sh'), 'run', f], { cwd: harness, stdio: 'ignore',
          env: { ...process.env, ...(spec.env ?? {}), EVO_EXP: e, EVO_SEED_ITER: iterPath, EVO_SEED_GOLD_PATCH: pf, EVO_SEED_GOLD_TESTS: tests, EVO_SKIP_JUDGE: '1', CONC: '1', ARMS: 'a' } });
        c.on('error', rej); c.on('close', (code) => {
          if (code !== 0) { rej(new Error(`batch.sh exit code ${code}`)); return; }
          try { opts?.onResult?.(id, resultOf(e, id)); } catch { /* 回调出错不影响主流程 */ }
          res();
        });
      }),
    });
    return Object.fromEntries(ids.map((id) => [id, resultOf(exp, id)]));
  };
}

/** gold 门禁审计的真实现:每题写一份 gold 补丁,起 batch.sh(gold 模式、不判分),读放没放出与 verify 裁决序列。 */
export function makeHarnessGoldAudit(spec: Pick<Spec, 'runId' | 'root' | 'harness' | 'conc' | 'tail' | 'env'>, gold: Record<string, { patch?: string }>): GoldAuditRun {
  const run = makeHarnessPatchAudit(spec, 'gold');
  return (iterPath, ids, tag, tests) => run(iterPath, ids, tag, tests, Object.fromEntries(ids.map((id) => [id, gold[id]?.patch])));
}

/** 反例审计的真实现:补丁由调用方按题给(亲代误放题的 model_patch)。 */
export function makeHarnessBadAudit(spec: Pick<Spec, 'runId' | 'root' | 'harness' | 'conc' | 'tail' | 'env'>): BadAuditRun {
  return makeHarnessPatchAudit(spec, 'bad');
}

/** 存储监测(spec.storage,都可选):minFreeGb 工作目录所在盘的最小剩余空间(缺省 25G,与准备脚本拒绝解包的阈值一致);
 *  intervalSec 运行期间多久检查一次(缺省 30);paths 额外要监测的目录。不大于 0 的阈值表示不检查。 */
export interface StorageSpec { minFreeGb?: number; intervalSec?: number; paths?: string[] }

/** 进化因存储不足中止时写在运行目录里的记录。 */
export interface InfraAbortRecord { at: string; reason: 'storage'; message: string; path: string; freeGb: number | null; minFreeGb: number }

/** 中止时要做的两件事做成依赖,测试里用替身:结束进程、结束本次进程启动的子进程。 */
export interface AbortDeps {
  exit: (code: number) => void;
  killDescendants: () => number;
  log?: (m: string) => void;
}

/** 要监测的目录:进化工作目录(进化结果与中间产物所在处);代码 topic 再加实验目录的 out/ 与暂存目录(EVO_SCRATCH)。 */
export function storagePathsOf(spec: Pick<Spec, 'root' | 'harness' | 'env' | 'storage'>): string[] {
  const out = [spec.root];
  if (spec.harness) {
    out.push(join(spec.harness, 'out'));
    const scratch = spec.env?.EVO_SCRATCH ?? process.env.EVO_SCRATCH;
    if (scratch) out.push(scratch);
  }
  return [...new Set([...out, ...(spec.storage?.paths ?? [])])];
}

/** 读 /proc,列出与 self 同一个进程会话的进程号(没有 /proc 时返回空数组)。启动脚本用 setsid 起本进程,所以它启动的子进程都在这个会话里。 */
export function sessionPids(self: number): number[] {
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return []; }
  const out: number[] = [];
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    let text: string;
    try { text = readFileSync(join('/proc', n, 'stat'), 'utf8'); } catch { continue; }   // 进程刚好退出了
    const rest = text.slice(text.lastIndexOf(')') + 2).split(/\s+/);   // 跳过可能含空格的 comm
    if (Number(rest[2]) === self) out.push(Number(n));
  }
  return out;
}

/** 结束同一会话里的其它进程(会话、批处理脚本、训练进程),不结束 self。返回结束的进程数。 */
export function killSessionExcept(self: number, pids: readonly number[] = sessionPids(self), kill: (pid: number) => void = (p) => { try { process.kill(p, 'SIGKILL'); } catch { /* 已退出 */ } }): number {
  let n = 0;
  for (const p of pids) if (p !== self) { kill(p); n++; }
  return n;
}

/** 存储不足:写 INFRA_ABORT.json、提示、结束子进程、以退出码 3 结束进程。exit 的实现没有结束进程时,这里抛错以免运行继续。 */
export function abortForStorage(root: string, e: unknown, deps: AbortDeps): never {
  const err = e as { message?: string; path?: string; freeGb?: number | null; minFreeGb?: number };
  const rec: InfraAbortRecord = { at: new Date().toISOString(), reason: 'storage', message: String(err.message ?? e),
    path: String(err.path ?? ''), freeGb: err.freeGb ?? null, minFreeGb: err.minFreeGb ?? 0 };
  try { mkdirSync(root, { recursive: true }); writeFileSync(join(root, 'INFRA_ABORT.json'), JSON.stringify(rec, null, 2) + '\n'); }
  catch (we) { (deps.log ?? console.error)('[touchstone] failed to write INFRA_ABORT.json:', we instanceof Error ? we.message : String(we)); }
  (deps.log ?? console.error)(`[touchstone] evolution failed (environment failure): ${rec.message}; aborted (exit code 3). Free some space and start again to resume`);
  const n = deps.killDescendants();
  if (n) (deps.log ?? console.error)(`[touchstone] ended ${n} child process(es) started by this run`);
  deps.exit(3);
  throw new Error('Aborted for lack of storage: exit did not end the process');
}

/** 启动时的检查:通过就清掉上一次留下的 INFRA_ABORT.json,不通过就中止。check 与 deps 可替换,供测试。 */
export function storageStartup(root: string, o: { paths: readonly string[]; minFreeGb: number }, deps: AbortDeps, check: (p: readonly string[], g: number) => unknown = (p, g) => iterV3.checkStorage(p, g)): void {
  try { check(o.paths, o.minFreeGb); }
  catch (e) { abortForStorage(root, e, deps); }
  rmSync(join(root, 'INFRA_ABORT.json'), { force: true });
}

/** 运行期间的定时检查:每 intervalSec 秒检查一次,不通过就调用 onAbort(缺省接到 abortForStorage,立即中止,不等当前节点结束)。 */
export function startStorageWatch(o: { paths: readonly string[]; minFreeGb: number; intervalSec: number; onAbort: (e: unknown) => void },
  check: (p: readonly string[], g: number) => unknown = (p, g) => iterV3.checkStorage(p, g),
  setIntervalFn: typeof setInterval = setInterval, clearIntervalFn: typeof clearInterval = clearInterval): { stop: () => void; checks: () => number } {
  let checks = 0; let stopped = false;
  const tick = (): void => {
    if (stopped) return;
    checks++;
    try { check(o.paths, o.minFreeGb); } catch (e) { stopped = true; clearIntervalFn(timer); o.onAbort(e); }
  };
  const timer = setIntervalFn(tick, Math.max(1, Math.round(o.intervalSec * 1000)));
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => { if (stopped) return; stopped = true; clearIntervalFn(timer); }, checks: () => checks };
}

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Spec;
  if (!spec.touchstoneIter) throw new Error('spec is missing touchstoneIter (evolver iter file; the old key evolverIter is no longer used, the entry point is runTouchstone.ts)');
  const release = acquireRouteLock(spec.lock);
  let forensics: Forensics | null = null;
  // 存储监测:启动时查一次,运行期间定时查;工作目录所在盘剩余空间不足就立即中止(退出码 3),不让进化带着跑不出结果的题继续
  const storagePaths = storagePathsOf(spec);
  const minFreeGb = spec.storage?.minFreeGb ?? 25;
  const deps: AbortDeps = { exit: (code) => process.exit(code), killDescendants: () => killSessionExcept(process.pid) };
  const watch = startStorageWatch({ paths: storagePaths, minFreeGb, intervalSec: spec.storage?.intervalSec ?? 30, onAbort: (e) => abortForStorage(spec.root, e, deps) });
  try {
    storageStartup(spec.root, { paths: storagePaths, minFreeGb }, deps);
    registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers(); registerTouchstoneRunners();
    const ids = loadIds(spec.suite.idsFile, spec.suite.sha256);
    // topic 适配器:数据集每行的 id 字段 / lint 词 / 评测方式 / Resumer 说明都从 topic 来;进化对象 = topic(seed = 朴素种子 / artifact = 制品)
    const topic = loadTopic(spec.topic ?? 'seed');
    // 外部验证集(train 之外、test 之前):只在 seed topic 用(artifact topic 的 test 在终选后跑一次)
    const valIds = spec.val ? loadIds(spec.val.idsFile, spec.val.sha256) : [];
    const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
    // 进度快照:相位切换 / 评测每题 / 终选时写 <root>/progress.json
    const evalSeen: { total: number; outcomes: Record<string, Outcome> } = { total: 0, outcomes: {} };
    let lastPhase: string | null = null;
    let totalGens: number | null = spec.maxGens ?? null;
    const prog = (phase: Phase | 'done'): void => {
      try { writeProgress(buildProgress({ root: spec.root, ids, maxGens: totalGens, phase, cases: phase === 'evaluate' && evalSeen.total ? { done: Object.keys(evalSeen.outcomes).length, total: evalSeen.total, outcomes: evalSeen.outcomes } : null }), spec.root); }
      catch (e) { console.error('[touchstone] failed to write progress: ', e instanceof Error ? e.message : String(e)); }
    };
    const hooks = {
      // 评测一批开始就把相位切到 evaluate(onStep 是节点跑完才回调,评测节点本身要跑几十分钟,不等它)
      onStart: (total: number) => { evalSeen.total = total; evalSeen.outcomes = {}; lastPhase = 'evaluate'; prog('evaluate'); },
      onCase: (id: string, outcome: Outcome) => { evalSeen.outcomes[id] = outcome; if (lastPhase === 'evaluate') prog('evaluate'); },
    };
    let st: TouchstoneState;
    let artifact: ArtifactEvolver | null = null;
    let harness = '';
    if (topic.evaluate === 'artifact') {
      // 制品 topic:fitness 换 score 口径;评测 = caseRunner + 判官;Resumer 拿 {{topic}}(制品说明 + goal)
      setFitness(scoreFitness(topic.fitness.misreleasePenalty ?? 1));
      artifact = makeArtifactEvolver({ ...spec, seedIter: resolve(spec.seedIter), repoRoot: spec.repoRoot ?? process.cwd() }, topic.name, hooks);
      st = artifact.st;

    } else {
      if (!spec.harness) throw new Error('seed topic requires spec.harness (an experiment directory containing scripts/batch.sh and out/)');
      harness = spec.harness;
      const rows = readFileSync(spec.dataset, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrainMeta).filter((r) => ids.includes(caseIdOf(topic, r as unknown as Record<string, unknown>) as string));
      const harnessEval = makeHarnessEvaluate(spec, hooks);
      st = new TouchstoneState({ root: spec.root, seedIter: resolve(spec.seedIter), suite: { name: spec.suite.name, ids }, evaluate: harnessEval,
        ...(valIds.length ? { valIds, valEvaluate: harnessEval } : {}),
        ...(spec.maxRecheckK ? { maxRecheckK: spec.maxRecheckK } : {}),
        lintWords: [...new Set([...topic.lintWords, ...lintWords(rows)])], validate, catalog: spec.catalog ?? join(dirname(spec.touchstoneIter), 'CATALOG.md'),
        // seed 的真实缺省:单次会话时限读 EVO_SEED_SESSION_MS(runSeed.ts 同一来源),每模型 2 次、watchdog-rotate、shell 档(resilientSession / sessionPort 缺省)
        hostDefaults: { timeoutMs: Number(spec.env?.EVO_SEED_SESSION_MS ?? process.env.EVO_SEED_SESSION_MS ?? 1_500_000), perModel: 2, resilienceImpl: 'watchdog-rotate', defaultExecTier: 'shell' },
        trainGold: goldOf(rows, spec.goldDir), goldAudit: makeHarnessGoldAudit(spec, goldOf(rows)), badAudit: makeHarnessBadAudit(spec),
        summarize: (gen, cases, ctx) => sweSummary(gen, cases, Object.fromEntries(Object.entries(goldOf(rows, spec.goldDir)).map(([id, g]) => [id, g.testsJson])), ctx) });
    }

    // 制品 topic 共用单 agent 种子:种子里不带 topic 名与进化目标,落成 gen-0 后把本次进化的写进它的 config
    if (artifact) {
      st.init();
      const f = artifact.st.iterPath('gen-0');
      if (f) applySeedContext(f, { topic: topic.name, goal: spec.goal ?? '' }); else throw new Error('artifact: gen-0 has no candidate iter file');
    }
    // 被进化 iter 的起点模型(进化器输入 seedModel):先把种子落成 gen-0 再改它的 config.model(图里的 init 节点再来一次是空操作)
    if (spec.seedModel) {
      st.init();
      const f = st.iterPath('gen-0');
      if (f) applyModelOverride(f, spec.seedModel); else throw new Error('seedModel: gen-0 has no candidate iter file');
      console.log(`[touchstone] seedModel ${spec.seedModel} written to gen-0`);
    }

    // Resumer 的沙箱:盖住数据盘,只放回进化器状态目录、本次进化自己的评测产物(`${runId}_*`,证据软链目标)与底座。
    // 不放回整个实验产物目录:别的跑(test33、手动进化各代、回放、对照实验)的会话记录里有手动进化出的 prompt / 图。
    // 放回清单按每次起会话时的目录现状取(评测产物是边进化边生成的);沙箱放回在盖住之后生效,所以只能逐个放回自己的,不能放回父目录再盖子目录
    const base = sandbox.profileFromEnv();
    const outRoot = harness ? join(harness, 'out') : '';
    const ownRuns = () => (outRoot && existsSync(outRoot) ? readdirSync(outRoot).filter((x) => x.startsWith(`${spec.runId}_`)).map((x) => join(outRoot, x)) : []);
    // 取证(v6):只在 seed topic(本机 SWE harness 评测,有预烤 base 镜像)开
    forensics = topic.name === 'seed' && harness && spec.resumerForensics !== false ? await startForensics({ root: spec.root, runId: spec.runId, ids }) : null;
    const profile: sandbox.SandboxProfile = { ...base, netCut: true, hide: [...base.hide, ...(spec.mustHide ?? [])],
      get keep() { return [...base.keep, spec.root, ...ownRuns()]; },
      ...(base.home ? {} : { home: join(spec.root, '.resumer-home') }), ...(base.tmp ? {} : { tmp: join(spec.root, '.resumer-tmp') }),
      ...(forensics ? { docker: forensics.docker } : {}) };
    const raw = cliAgent.makeCodingAgentRawSession({ agent: getCodingAgent(), cwd: spec.root, sandbox: profile,
      timeoutMs: spec.resumerTimeoutMs ?? 10_800_000, eventLogPath: (role) => join(spec.root, 'logs', `${role ?? 'resumer'}.jsonl`) });
    const resilient = iterV3.resilientSession(raw);
    // 每次起会话前把新评测出的训练题镜像挂进命名空间(gen-0 评测前还没有)
    const session = (req: Parameters<typeof resilient>[0]) => { if (forensics) console.log(`[touchstone] forensics images ${forensics.refresh()}/${ids.length}`); return resilient(req); };

    const v = validate(JSON.parse(readFileSync(spec.touchstoneIter, 'utf8')), dirname(spec.touchstoneIter));
    if (!v.ok) throw new Error(`Evolver iter validation failed:${v.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    const it = v.iter!;
    // 续跑:半路中断的代记拒绝;已完成的代计入代数上限
    const done = st.recover();
    const gate = it.iterator.graph.nodes.find((n) => n.id === 'genGate') as { max: number };
    totalGens = spec.maxGens ?? gate.max;
    gate.max = Math.max(0, totalGens - done);
    if (done) console.log(`[touchstone] resuming: ${done} generations done, at most ${gate.max} more in this run`);
    prog(lastPhase ?? 'read');
      let r: Awaited<ReturnType<typeof iterV3.runGraph3>>;
      try {
        // onEnter:每个节点开始前再确认一次存储,不等定时器的间隔;存储不足时执行器直接抛出,不走「节点出错」
        r = await iterV3.runGraph3({ agents: it.iterator.agents, gates: it.iterator.gates, graph: it.iterator.graph, templates: it.iterator.templates, policies: it.iterator.policies, mode: 'live', files: v.files,
      ...(spec.resumerModel ? { defaultModel: spec.resumerModel } : {}),
      onEnter: () => { iterV3.checkStorage(storagePaths, minFreeGb); },
      live: { session: (req: Record<string, unknown>) => session(req as never), exec: makeTouchstoneExec(st) },
      onStep: (s, state) => {
        const ph = phaseOf(s.path);
        if (ph && ph !== lastPhase) { lastPhase = ph; prog(ph); console.log(`[touchstone] [${currentGen(spec.root)}] phase ${ph}`); }
        // 节点出错时把原因(约定 3:结果 vars.<节点>.error)一起打出来,不然日志里只有一个 error
        const err = s.status === 'error' ? (state().stack.find((f) => f.vars[s.node])?.vars[s.node] as { error?: unknown } | undefined)?.error : undefined;
        console.log(`[touchstone] ${s.path} ${s.routeKey ?? ''} ${s.status ?? ''}${err !== undefined ? ` ${String(err).slice(0, 300)}` : ''}`);
      } });
    } catch (e) {
      // 节点前检查发现的存储不足:同样走中止流程(写 INFRA_ABORT.json、结束子进程、退出码 3),不让后面的入档等节点继续
      if (e instanceof iterV3.StorageExceededError) abortForStorage(spec.root, e, deps);
      throw e;
    }
    writeFileSync(join(spec.root, 'touchstone_result.json'), JSON.stringify({ exit: r.exit, trace: r.trace }, null, 2));
    // 终选后在 test 上跑一次(制品 topic;test 题绝不进 Resumer 工作区),结果进 progress.json 给终选卡
    if (artifact) {
      const finPath = join(spec.root, 'final.json');
      const fin = existsSync(finPath) ? JSON.parse(readFileSync(finPath, 'utf8')) as { final?: string; iterPath?: string } : null;
      if (fin?.final && fin.iterPath) {
        lastPhase = 'final'; prog('final');
        const t = await runFinalTest(artifact, fin.iterPath, fin.final);
        console.log(`[touchstone] final_test ${fin.final}:${t ? `mean ${t.meanScore} / delivered ${t.delivered} / misreleased ${t.misrelease}(${t.ids.length} cases)${t.baseline ? `; vs gen-0: mean ${t.baseline.meanScore} / delivered ${t.baseline.delivered} / misreleased ${t.baseline.misrelease}` : ''}` : 'No test set; skipped'}`);
      }
    }
    lastPhase = 'done'; prog('done');
    console.log('[touchstone] done', r.exit);
  } finally { watch.stop(); await forensics?.close().catch(() => undefined); release(); }
}

const isMain = process.argv[1] && /runTouchstone\.(ts|js)$/.test(process.argv[1]);
if (isMain) main().catch((e) => { console.error('[touchstone] ERR', e); process.exit(1); });
