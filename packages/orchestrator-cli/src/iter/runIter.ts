import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import {
  loadIterFile, resolveIterStrategy, strategyResolver,
  type Iter, type IterStrategy, type IterRunContext, type IterRunResult, type IterTask, type Spawner,
} from '@assayer/shared';
import { iterPathOf } from './select.js';

const realSpawner: Spawner = (inv) => new Promise((res) => {
  execFile(inv.cmd, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    const code = err == null ? 0 : (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1);
    res({ code, stdout: String(stdout), stderr: String(stderr) });
  });
});

export interface RunIterOptions {
  iterRef: string;                 // iter id 或 .iter.json 路径
  dir?: string;                    // 目标目录(找 <dir>/.iter/ 与定位任务)
  taskArgv: string[];              // `--` 之后的任务参数
  live?: boolean;
  allowUngoverned?: boolean;
  runId?: string;                  // 调用方指定 runId(控制台用自己的 runId,产物目录 archive/iter-runs/<runId> 启动即知)
  spawn?: Spawner;                 // 测试可注入
  repoRoot?: string;
}

function taskKind(iter: Iter): IterTask['kind'] {
  if (iter.artifact.class === 'knowledge') return 'knowledge-suite';
  if (iter.artifact.class === 'iterator') return 'agent-self';
  return 'issue';
}

export async function runIter(o: RunIterOptions): Promise<IterRunResult> {
  const repoRoot = o.repoRoot ?? process.cwd();
  const file = iterPathOf(o.iterRef, o.dir, repoRoot);
  if (!file) return { status: 'blocked', ungoverned: false, detail: `Iter "${o.iterRef}" not found (looked in iters/ and ${o.dir ?? '.'}/.iter/; or pass a .json path)` };

  const v = loadIterFile(file, { resolver: strategyResolver });
  if (!v.ok || !v.iter) return { status: 'blocked', ungoverned: v.ungoverned, detail: `Invalid iter:\n${v.errors.map((e) => `  ${e.path} ${e.message}`).join('\n')}` };
  const iter = v.iter;

  const strategy: IterStrategy | undefined = resolveIterStrategy(iter.optimizer.strategy);
  if (!strategy) return { status: 'blocked', ungoverned: v.ungoverned, detail: `Strategy not registered: ${iter.optimizer.strategy}` };
  const unsupported = strategy.supports(iter);
  if (unsupported) return { status: 'blocked', ungoverned: v.ungoverned, detail: unsupported };

  if (v.ungoverned && o.live && !o.allowUngoverned) {
    return { status: 'blocked', ungoverned: true, detail: 'This iter is ungoverned (research-grade/tainted); a --live run requires --allow-ungoverned explicitly, and its output is not adopted/merged' };
  }

  const runId = o.runId ?? `${iter.meta.id}-${Date.now().toString(36)}`;
  const outDir = join(repoRoot, 'archive', 'iter-runs', runId);
  if (o.live) await mkdir(outDir, { recursive: true });

  const ctx: IterRunContext = {
    iter, live: !!o.live, spawn: o.spawn ?? realSpawner, outDir, repoRoot,
    task: { kind: taskKind(iter), argv: o.taskArgv, workdir: o.dir ? resolve(repoRoot, o.dir) : repoRoot },
  };
  const res = await strategy.run(ctx);
  return { ...res, ungoverned: res.ungoverned || v.ungoverned };
}
