import type { Iter } from '../schemas/iter.js';

// P9 Optimizer 端口(iter-runtime spec)。
// 一个 IterStrategy 解释某个 optimizer.strategy 引用:默认管线包壳现有 run(),GEPA/DGM 各包自己的进程。

export interface IterTask {
  kind: 'issue' | 'knowledge-suite' | 'agent-self';
  argv: string[];
  workdir: string;
}

/** 将要执行的外部调用(dry-run 时只返回不执行)。 */
export interface IterInvocation {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  jobFile?: string;
  job?: unknown;
}

export interface IterRunResult {
  status: 'done' | 'planned' | 'blocked' | 'failed';
  ungoverned: boolean;
  plan?: IterInvocation;
  outDir?: string;
  detail?: string;
}

export type Spawner = (inv: IterInvocation) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface IterRunContext {
  iter: Iter;
  task: IterTask;
  live: boolean;
  spawn: Spawner;
  outDir: string;
  /** 仓库根:定位 scripts/ 与 third_party/ 等工具路径(≠ task.workdir 目标目录)。 */
  repoRoot: string;
}

export interface IterStrategy {
  /** 对应 optimizer.strategy,如 registry://optimizer/gepa。 */
  readonly ref: string;
  /** 不支持时返回原因(如 artifact.class 不匹配);支持返回 null。 */
  supports(iter: Iter): string | null;
  run(ctx: IterRunContext): Promise<IterRunResult>;
}
