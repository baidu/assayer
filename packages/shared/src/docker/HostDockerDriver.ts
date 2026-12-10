import { execa } from 'execa';
import { createWriteStream } from 'node:fs';
import type { DockerDriver, ExecOpts, ExecResult, RunOpts } from './DockerDriver.js';

// M0:orchestrator 与 host 路径镜像(同路径挂载),故 resolveHostPath 恒等。
export class HostDockerDriver implements DockerDriver {
  resolveHostPath(p: string): string { return p; }

  private async docker(args: string[], timeoutMs?: number): Promise<ExecResult> {
    const r = await execa('docker', args, { timeout: timeoutMs, reject: false });
    // 超时被杀时 docker CLI 会以 0 退出(实测),必须按超时报,否则挂住的命令被当成成功
    if (r.timedOut) return { code: 124, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}\n[evo] command timed out (${timeoutMs}ms) and was terminated` };
    return { code: r.exitCode ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  // 边跑边把输出追加到 liveLog:execa 照常缓冲完整结果,额外挂 'data' 监听不影响它。
  // 注意两条硬约束:
  //  1) 必须给 write stream 挂 'error':路径不可写时 Node 会抛未处理的 'error' 事件,直接把 ① 进程带走;
  //  2) 本方法【绝不能抛】—— 调用方在 catch 里会退回普通模式重跑同一条命令,
  //     而这条命令可能是一次 25 分钟的 agent 调用,重跑等于白烧一遍额度。
  private async dockerStreaming(args: string[], liveLog: string, opts: ExecOpts): Promise<ExecResult> {
    const sub = execa('docker', args, { timeout: opts.timeoutMs, reject: false });
    let ws: import('node:fs').WriteStream | null = null;
    try {
      ws = createWriteStream(liveLog, { flags: 'a' });
      ws.on('error', () => { ws = null; });          // 落盘失败就退化成「不记日志」,不影响命令本身
      ws.write(`\n===== ${new Date().toISOString()} ${opts.liveTag ?? args.slice(0, 3).join(' ')} =====\n`);
      sub.stdout?.on('data', (c: Buffer) => { ws?.write(c); });
      sub.stderr?.on('data', (c: Buffer) => { ws?.write(c); });
    } catch { ws = null; }
    const r = await sub;
    const code = r.timedOut ? 124 : (r.exitCode ?? -1);
    try {
      ws?.write(`\n----- end of this call, code=${code}${r.timedOut ? ' (timed out)' : ''} -----\n`);
      ws?.end();
    } catch { /* 收尾写失败无所谓 */ }
    // 超时被杀时 docker CLI 会以 0 退出(实测),按超时报
    return { code, stdout: r.stdout ?? '', stderr: r.timedOut ? `${r.stderr ?? ''}\n[evo] command timed out (${opts.timeoutMs}ms) and was terminated` : (r.stderr ?? '') };
  }

  async exec(container: string, cmd: string[], opts?: ExecOpts): Promise<ExecResult> {
    const envArgs: string[] = [];
    for (const [k, v] of Object.entries(opts?.env ?? {})) envArgs.push('-e', `${k}=${v}`);
    const args = ['exec', ...envArgs, container, ...cmd];
    // dockerStreaming 内部已吞掉所有落盘异常,不会抛 → 这里不需要 try/catch 兜底重跑
    if (opts?.liveLog) return this.dockerStreaming(args, opts.liveLog, opts);
    return this.docker(args, opts?.timeoutMs);
  }

  async run(opts: RunOpts): Promise<ExecResult> {
    const args = ['run'];
    if (opts.detach) args.push('-d');
    else args.push('--rm');
    args.push('--name', opts.name);
    if (opts.network) args.push('--network', opts.network);
    for (const m of opts.mounts ?? []) args.push('-v', m);
    args.push(opts.image);
    if (opts.cmd) args.push(...opts.cmd);
    return this.docker(args);
  }

  async rm(name: string): Promise<void> { await this.docker(['rm', '-f', name]); }

  async imageExists(image: string): Promise<boolean> {
    const r = await this.docker(['image', 'inspect', image]);
    return r.code === 0;
  }
}
export const dockerDriver = new HostDockerDriver();
