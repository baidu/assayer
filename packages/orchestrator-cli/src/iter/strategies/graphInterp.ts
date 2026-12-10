// graph-interp 策略:对单个输入跑一遍候选 iter 的 0.3 图(= 评测里"跑一题"的那一半,不判分)。
// 产物落 archive/iter-runs/<runId>/artifact/,控制台产物树直接看。种子的 0.2 包装与固化出来的 iter 都用它,所以"载入即可执行"。
//   evo iter run --iter ppt-seed --live -- --brief "…" [--material /path]      (inputs 按 0.2 包装的 inputs 段 → --flag)
//   evo iter run --iter ppt-seed --live -- --case case.json                     (数据集一行;input 段优先,没有就把整行当 input)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { iterV3, type Iter, type IterStrategy, type IterRunContext, type IterRunResult } from '@assayer/shared';
import { v3IterPathOf } from '../select.js';
import { GRAPH_INTERP } from '../seedInit.js';
import { runArtifactCase, materialPaths, stageInputFiles } from '../v3/topics/artifact/caseRunner.js';
import { registerArtifactRunners } from '../v3/topics/artifact/runners.js';
import { coderSession, judgeSession, judgeModelOf } from '../v3/topics/artifact/sessions.js';
import { copyIterWithRefs } from '../v3/touchstone/state.js';
import { loadTopic, TOPICS_DIR, type Topic } from '../v3/topics/index.js';
import type { JudgeSession } from '../v3/topics/artifact/judge.js';

type RawSession = iterV3.RawSession;

export interface GraphInterpDeps {
  /** 测试注入:宿主会话(缺省 = 真会话,coding agent + 只读判官) */
  makeSessions?: (workDir: string, input: Record<string, unknown>) => { session: RawSession; judge: JudgeSession };
  /** 测试注入:0.3 图文件(缺省按 iter id 在 iters/v3/ 下找) */
  v3File?: string;
  topicDir?: string;
}

/** 任务参数 → 本题输入:`--case <file>`(数据集一行:input 段为输入,judge 段为逐题 rubric / 参考)或按 inputs 段逐个 `--flag <值>`;不认识的 flag 报错。 */
export function parseCaseArgs(iter: Iter, argv: string[], repoRoot: string): { input: Record<string, unknown>; judge: Record<string, unknown>; model?: string; judgeModel?: string; errors: string[] } {
  const inputs = iter.inputs ?? [];
  const flags = new Map(inputs.map((i) => [i.flag ?? `--${i.id}`, i]));
  const input: Record<string, unknown> = {};
  const judge: Record<string, unknown> = {};
  const errors: string[] = [];
  let model: string | undefined; let judgeModel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const def = flags.get(a);
    if (a === '--model' || a === '--judge-model') {   // 通用可选:即使 iter 没声明也认
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) { errors.push(`${a} is missing a value`); continue; }
      i++; if (a === '--model') model = v; else judgeModel = v;
      continue;
    }
    if (a === '--case') {
      const f = argv[++i] ?? '';
      const p = f.startsWith('/') ? f : join(repoRoot, f);
      if (!existsSync(p)) { errors.push(`--case file not found: ${p}`); continue; }
      try {
        const row = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
        Object.assign(input, (row.input && typeof row.input === 'object' ? row.input : row) as Record<string, unknown>);
        if (row.judge && typeof row.judge === 'object') Object.assign(judge, row.judge as Record<string, unknown>);
      } catch (e) { errors.push(`--case is not valid JSON: ${e instanceof Error ? e.message : String(e)}`); }
      continue;
    }
    if (!def) { errors.push(`Unknown argument ${a} (available:${inputs.map((x) => x.flag ?? `--${x.id}`).join(' ') || 'none'})`); continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { errors.push(`${a} is missing a value`); continue; }
    i++; input[def.id] = v;
  }
  for (const d of inputs) if (d.required !== false && (input[d.id] === undefined || input[d.id] === '')) errors.push(`Missing required fields ${d.flag ?? `--${d.id}`} (${d.label})`);
  return { input, judge, ...(model ? { model } : {}), ...(judgeModel ? { judgeModel } : {}), errors };
}

export async function runGraphInterp(ctx: IterRunContext, deps: GraphInterpDeps = {}): Promise<IterRunResult> {
  const { iter } = ctx;
  const { input, judge: jc, model, judgeModel, errors } = parseCaseArgs(iter, ctx.task.argv, ctx.repoRoot);
  if (errors.length) return { status: 'blocked', ungoverned: false, detail: errors.join('\n') };
  const v3Errors: string[] = [];
  const v3File = deps.v3File ?? v3IterPathOf(ctx.repoRoot, iter.meta.id, v3Errors);
  if (v3Errors.length) return { status: 'blocked', ungoverned: false, detail: v3Errors.join('\n') };
  const graph = JSON.parse(readFileSync(v3File, 'utf8')) as { iterator?: { config?: Record<string, unknown> } };
  const iterConfig: Record<string, unknown> = { ...(graph.iterator?.config ?? {}), ...(model ? { model } : {}) };   // --model 只改本次运行的图配置,不改文件
  const goal = String(iterConfig.goal ?? '');
  if (!ctx.live) {
    return { status: 'planned', ungoverned: false,
      plan: { cmd: 'graph-interp', args: ctx.task.argv, env: {}, cwd: ctx.outDir, jobFile: v3File, job: { graph: v3File, goal, input } },
      detail: `dry-run: would run graph ${v3File} in ${ctx.outDir} (goal: ${goal.slice(0, 80)}…; inputs: ${Object.keys(input).join(',') || 'none'}); add --live to run for real` };
  }
  // topic 从图配置取(seed init 写的 iterator.config.topic;老图没有 = artifact)
  let topic: Topic;
  const topicName = typeof iterConfig.topic === 'string' && iterConfig.topic ? iterConfig.topic : 'artifact';
  try { topic = loadTopic(topicName); } catch (e) { return { status: 'blocked', ungoverned: false, detail: e instanceof Error ? e.message : String(e) }; }
  const topicDir = deps.topicDir ?? join(TOPICS_DIR, topicName);
  const judgeM = judgeModelOf({ judgeModel }, iterConfig);
  const workDir = ctx.outDir;
  mkdirSync(workDir, { recursive: true });
  // 用户给的图片等输入文件由宿主拷进 workDir/input/(生产者沙箱盖住整个仓库,只能这样拿到原图;与进化器同口径)
  const staged = stageInputFiles(workDir, input);
  // 生产者 / 判官都盖住整个仓库(候选图、脚本、别的运行),只放回本题工作区 + 参考资料
  const host = { workDir, extraDirs: materialPaths(staged, topic.caseSchema), logDir: join(workDir, 'logs'), hide: [ctx.repoRoot] };
  const sessions: NonNullable<GraphInterpDeps['makeSessions']> = deps.makeSessions ?? ((w: string, inp: Record<string, unknown>) => ({ session: coderSession({ ...host, workDir: w, extraDirs: materialPaths(inp, topic.caseSchema) }), judge: judgeSession({ ...host, workDir: w, extraDirs: materialPaths(inp, topic.caseSchema) }, judgeM) }));
  // 跑图时把 model 覆盖写进 task 以外的图配置:caseRunner 读的是文件,这里通过 deps.v3File 不可改 → 用 iterConfig 覆盖需重写一份临时图
  const runFile = model ? writeModelOverride(v3File, model, join(workDir, '_iter')) : v3File;
  const judgeFor = (w: string): JudgeSession => sessions(w, staged).judge;
  registerArtifactRunners({ goal, judge: { kind: topic.judge!.kind, k: 1, sessionFor: judgeFor }, topicDir });
  const s = sessions(workDir, staged);
  const run = await runArtifactCase({ iterFile: runFile, input: staged, goal, workDir, session: s.session, topicDir, traceFile: true, stepsFile: join(workDir, 'steps.jsonl'),
    ...(typeof jc.rubric === 'string' ? { rubric: jc.rubric } : {}), ...(typeof jc.reference === 'string' ? { reference: jc.reference } : {}) });
  writeFileSync(join(workDir, 'result.json'), JSON.stringify({ released: run.released, terminal: run.terminal, blockedReason: run.blockedReason ?? null, error: run.error ?? null, selfScore: run.selfScore ?? null, artifactDir: run.artifactDir, efficiency: run.efficiency, trace: run.trace }, null, 2));
  const eff = run.efficiency ? `;token ${run.efficiency.tokens?.total ?? '—'}` : '';
  const tail = `${run.blockedReason ? `${run.blockedReason}${run.selfScore !== undefined ? `(self-assessed ${run.selfScore})` : ''}` : run.error ?? 'released'}${eff}`;
  return run.released
    ? { status: 'done', ungoverned: false, outDir: workDir, detail: `Artifacts: ${run.artifactDir} (${tail})` }
    : { status: 'failed', ungoverned: false, outDir: workDir, detail: `Not released: ${tail} (see ${workDir}/trace.json)` };
}

/** --model 覆盖:把图与其引用文件拷到 <workDir>/_iter/,改 iterator.config.model 后用这份跑(原文件不动)。 */
export function writeModelOverride(v3File: string, model: string, dstDir?: string): string {
  const raw = JSON.parse(readFileSync(v3File, 'utf8')) as { iterator?: { config?: Record<string, unknown> } };
  const dir = dstDir ?? join(v3File, '..', `_run-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  copyIterWithRefs(v3File, dir);
  const out = join(dir, v3File.split('/').pop()!);
  raw.iterator = { ...(raw.iterator ?? {}), config: { ...(raw.iterator?.config ?? {}), model } };
  writeFileSync(out, JSON.stringify(raw, null, 2) + '\n');
  return out;
}

export const graphInterpStrategy: IterStrategy = {
  ref: GRAPH_INTERP,
  supports(iter) {
    return iter.artifact.class === 'code'
      ? `graph-interp only serves non-code artifacts (got artifact.class=code); the code class uses the code-fix pipeline strategy; this wrapper is only for catalog visibility / as an evolution seed`
      : null;
  },
  run: (ctx) => runGraphInterp(ctx),
};
