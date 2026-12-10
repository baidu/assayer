export interface ExecResult { code: number; stdout: string; stderr: string; }
export interface RunOpts {
  image: string;
  name: string;
  network?: string;
  mounts?: string[];      // "hostPath:containerPath[:ro]"
  cmd?: string[];
  detach?: boolean;
}
export interface ExecOpts {
  timeoutMs?: number;
  env?: Record<string, string>;
  /**
   * 实时把 stdout/stderr 追加到该文件(同时仍完整返回给调用方)。
   * 为什么需要:一次 agent 调用能跑几十分钟,execa 默认只在进程结束时一次性给结果,
   * 期间控制台/终端一个字都看不到 —— 分不清「在干活」还是「卡死」。
   */
  liveLog?: string;
  /** 写进 liveLog 的抬头(哪个阶段/哪个模型/哪个容器),滚动日志里好定位 */
  liveTag?: string;
}
export interface DockerDriver {
  exec(container: string, cmd: string[], opts?: ExecOpts): Promise<ExecResult>;
  run(opts: RunOpts): Promise<ExecResult>;
  rm(name: string): Promise<void>;
  imageExists(image: string): Promise<boolean>;
  resolveHostPath(p: string): string;
}
