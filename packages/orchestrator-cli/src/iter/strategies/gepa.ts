import { join } from 'node:path';
import type { Iter, IterStrategy, IterRunContext, IterRunResult, IterInvocation } from '@assayer/shared';
import { pinnedModel } from '@assayer/shared';

// GEPA 策略:把 .iter 字段按 api.py 的 optimize() 映射成 job,交 bridge 跑。
// 模型无关:把 OneAPI 的 base_url+key 注入 litellm(openai/<model> 走 /chat/completions)。

const taskOpt = (argv: string[], n: string): string | undefined => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
/** LiteLLM-style name of the gateway's MAIN_MODEL; undefined when unset (then pass --task-lm / --reflection-lm). */
const defaultLm = (): string | undefined => { const m = pinnedModel().trim(); return m ? `openai/${m}` : undefined; };

export function buildGepaJob(iter: Iter, argv: string[]): Record<string, unknown> {
  const opt = iter.optimizer;
  const mini = opt.evalStages.find((s) => s.tasks === 'minibatch');
  const params = opt.params ?? {};
  return {
    candidate_selection_strategy: opt.selectParent === 'pareto-weighted' ? 'pareto'
      : opt.selectParent === 'greedy-rank' ? 'current_best' : 'pareto',
    frontier_type: opt.archive.frontierType ?? 'instance',
    reflection_minibatch_size: mini?.size ?? 3,
    module_selector: opt.propose.target === 'whole' ? 'all' : 'round_robin',
    use_merge: !!opt.merge,
    max_merge_invocations: opt.merge?.maxTimes ?? 5,
    acceptance_criterion: params.acceptEqual === true ? 'improvement_or_equal' : 'strict_improvement',
    max_metric_calls: Number(taskOpt(argv, '--max-metric-calls')) || (iter.budget.caps.rollouts ?? 12),
    seed: iter.taskSuite.seed,
    task_lm: taskOpt(argv, '--task-lm') ?? defaultLm(),
    reflection_lm: taskOpt(argv, '--reflection-lm') ?? defaultLm(),
    trainset: taskOpt(argv, '--trainset'),
    valset: taskOpt(argv, '--valset'),
    seed_candidate: taskOpt(argv, '--seed-candidate'),
  };
}

export const gepaStrategy: IterStrategy = {
  ref: 'registry://optimizer/gepa',
  supports(iter) {
    return iter.artifact.class === 'knowledge' ? null : `gepa only supports artifact.class=knowledge (got ${iter.artifact.class})`;
  },
  async run(ctx: IterRunContext): Promise<IterRunResult> {
    const job = buildGepaJob(ctx.iter, ctx.task.argv);
    if (!job.trainset) return { status: 'blocked', ungoverned: true, detail: 'GEPA requires --trainset <jsonl>' };
    const jobFile = join(ctx.outDir, 'gepa-job.json');
    const resultFile = join(ctx.outDir, 'gepa-result.json');
    const repoRoot = ctx.repoRoot;
    const inv: IterInvocation = {
      cmd: 'python3',
      args: [join(repoRoot, 'scripts/iter/gepa_bridge.py'), '--job', jobFile, '--out', resultFile],
      env: {
        PYTHONPATH: join(repoRoot, 'third_party/gepa/src'),
        OPENAI_API_KEY: process.env.ONEAPI_API_KEY ?? '',
        OPENAI_API_BASE: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1',
        OPENAI_BASE_URL: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1',
      },
      cwd: repoRoot,
      jobFile,
      job,
    };
    if (!ctx.live) {
      return { status: 'planned', ungoverned: true, plan: inv, detail: 'dry-run: would write gepa-job.json and run GEPA through the LLM gateway; add --live --allow-ungoverned to run for real' };
    }
    const { writeFile, readFile, mkdir } = await import('node:fs/promises');
    await writeFile(jobFile, JSON.stringify(job, null, 2));
    const r = await ctx.spawn(inv);
    // 完整日志落盘:detail 只放尾巴,排查模型调用失败要看全量
    const stdoutLog = join(ctx.outDir, 'gepa-stdout.log');
    const stderrLog = join(ctx.outDir, 'gepa-stderr.log');
    await writeFile(stdoutLog, r.stdout);
    await writeFile(stderrLog, r.stderr);
    const logs = `Logs: ${stdoutLog} / ${stderrLog}`;
    if (r.code !== 0) return { status: 'failed', ungoverned: true, outDir: ctx.outDir, detail: `GEPA bridge exit code ${r.code}: ${r.stderr.slice(-800)}\n${logs}` };

    // 带 --dir 跑(目录对话):结果回写到目录的 gepa/ 下,「改动」页签可见;best-candidate.json 与 seed 同格式,可直接当下次的种子
    let wrote = '';
    if (ctx.task.workdir !== repoRoot) {
      try {
        const raw = await readFile(resultFile, 'utf8');
        const out = JSON.parse(raw) as { best_candidate?: unknown };
        const dest = join(ctx.task.workdir, 'gepa');
        await mkdir(dest, { recursive: true });
        await writeFile(join(dest, 'best-candidate.json'), `${JSON.stringify(out.best_candidate ?? null, null, 2)}\n`);
        await writeFile(join(dest, 'gepa-result.json'), raw);
        wrote = `\nWritten back: ${join(dest, 'best-candidate.json')}, ${join(dest, 'gepa-result.json')}`;
      } catch (e) {
        wrote = `\nFailed to write back: ${e instanceof Error ? e.message : String(e)} (results are still in ${resultFile})`;
      }
    }
    return { status: 'done', ungoverned: true, outDir: ctx.outDir, detail: `GEPA finished → ${resultFile}${wrote}\n${logs}\n${r.stdout.slice(-400)}` };
  },
};
