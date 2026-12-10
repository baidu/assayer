import { join } from 'node:path';
import type { Iter, IterStrategy, IterRunContext, IterRunResult, IterInvocation } from '@assayer/shared';

// DGM 策略:把 .iter 映射成 third_party/dgm/DGM_outer.py 的 argv。
// 注意源码坑:DGM_outer.py 的 choices 写成 ['random','score_prop','score_child_prop' 'best'](缺逗号),
// 显式传 score_child_prop / best 都会被 argparse 拒 → 对 score-child-prop 不传该参数(走默认)。

export function buildDgmArgs(iter: Iter, argv: string[]): string[] {
  const opt = iter.optimizer;
  const p = opt.params ?? {};
  const args: string[] = [];
  const gen = iter.budget.caps.generations;
  if (typeof gen === 'number') args.push('--max_generation', String(gen));
  if (typeof p.selfimproveSize === 'number') args.push('--selfimprove_size', String(p.selfimproveSize));
  if (typeof p.workers === 'number') args.push('--selfimprove_workers', String(p.workers));
  args.push('--update_archive', opt.archive.keepRefuted ? 'keep_all' : 'keep_better');
  if (typeof p.evalNoise === 'number') args.push('--eval_noise', String(p.evalNoise));
  // 选亲代:score-child-prop 是默认,【不传】(躲 choices 缺逗号的坑);greedy-rank→score_prop;single-line→退化成无达尔文。
  if (opt.selectParent === 'greedy-rank') args.push('--choose_selfimproves_method', 'score_prop');
  else if (opt.selectParent === 'single-line') args.push('--run_baseline', 'no_darwin');
  if (argv.includes('--polyglot')) args.push('--polyglot');
  if (argv.includes('--shallow_eval')) args.push('--shallow_eval');
  return args;
}

export const dgmStrategy: IterStrategy = {
  ref: 'registry://optimizer/dgm',
  supports(iter) {
    if (iter.artifact.class !== 'code') return `dgm only supports artifact.class=code (got ${iter.artifact.class})`;
    if (iter.artifact.target !== 'registry://target/agent-self-repo') return `dgm requires artifact.target to be registry://target/agent-self-repo (got ${iter.artifact.target})`;
    return null;
  },
  async run(ctx: IterRunContext): Promise<IterRunResult> {
    const repoRoot = ctx.repoRoot;
    const argv = ctx.task.argv;
    const instance = ((): string | undefined => { const i = argv.indexOf('--instance'); return i >= 0 ? argv[i + 1] : undefined; })();

    // 单题真解题闭环(option B):--instance <id> → dgm_solve_one.sh(取题→GLM agent 产 patch→评测服务判分)。
    if (instance) {
      const solve: IterInvocation = {
        cmd: 'bash',
        args: [join(repoRoot, 'scripts/iter/dgm_solve_one.sh'), instance],
        env: {
          ONEAPI_API_KEY: process.env.ONEAPI_API_KEY ?? '',
          ONEAPI_BASE_URL: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1',
        },
        cwd: repoRoot,
      };
      if (!ctx.live) {
        return { status: 'planned', ungoverned: true, plan: solve, detail: `dry-run: would run the DGM single-instance loop (the coding agent solves ${instance} → the evaluation service scores it); add --live --allow-ungoverned to run for real (about 10 minutes)` };
      }
      const r = await ctx.spawn(solve);
      const m = /RESOLVED\s+(\S+)\s+([01])/.exec(r.stdout + '\n' + r.stderr);
      const tail = (r.stdout + r.stderr).split('\n').slice(-6).join('\n');
      if (r.code !== 0 && !m) return { status: 'failed', ungoverned: true, outDir: ctx.outDir, detail: `DGM single-instance loop failed (code ${r.code}):\n${tail}` };
      const resolved = m ? m[2] === '1' : false;
      return { status: 'done', ungoverned: true, outDir: ctx.outDir, detail: `DGM solved ${instance}: RESOLVED=${resolved ? 1 : 0}\n${tail}` };
    }

    // 无 --instance:给出全量 DGM_outer 多代自改的计划(真跑是更重的后续)。
    const inv: IterInvocation = {
      cmd: 'python3',
      args: [join(repoRoot, 'third_party/dgm/DGM_outer.py'), '--output_dir', ctx.outDir, ...buildDgmArgs(ctx.iter, argv)],
      env: {
        ONEAPI_API_KEY: process.env.ONEAPI_API_KEY ?? '',
        ONEAPI_BASE_URL: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1',
        OPENAI_API_KEY: process.env.ONEAPI_API_KEY ?? '',
        OPENAI_BASE_URL: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1',
      },
      cwd: join(repoRoot, 'third_party/dgm'),
    };
    return {
      status: 'planned', ungoverned: true, plan: inv,
      detail: 'Pass an instance to solve one case for real: evo iter run --iter dgm --live --allow-ungoverned -- --instance <id>.'
        + 'The DGM_outer plan above is the full multi-generation self-modification run (heavier; requires installing DGM dependencies and a remote evaluation service, and is left for later).',
    };
  },
};
