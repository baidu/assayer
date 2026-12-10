import { execa } from 'execa';
import { probeNetArgs } from './net.js';
import { classifyInfra, retryableInfra } from '../../util/infraFailure.js';

// 同一探测容器内 apply 候选:base 镜像只建一次,每轮在容器里复位 → git apply → 跑测试。
// 好处:候选不必重建镜像(jq 这类构建两分钟的仓收益最大),且"被测的就是交付的改动"天然成立 → 不需要 sentinel。

export interface ExecResult { exitCode: number; stdout: string; stderr: string }
export interface RunOpts {
  input?: string;
  timeoutMs?: number;
  /** 中止(时长检查判定挂住时由调用方触发);中止的结果按超时口径返回 exit 124 */
  signal?: AbortSignal;
  /** 运行中的输出(stdout + stderr 原样),时长检查取"到目前为止的输出尾部"用 */
  onOutput?: (chunk: string) => void;
}
export interface DockerRunner { (args: string[], opts?: RunOpts): Promise<ExecResult> }

export const realDocker: DockerRunner = async (args, opts = {}) => {
  const p = execa('docker', args, {
    reject: false,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    timeout: opts.timeoutMs ?? 1_200_000,
    ...(opts.signal ? { cancelSignal: opts.signal } : {}),
  });
  if (opts.onOutput) {
    // 多字节字符可能跨块:每路一个流式解码器
    const dec = { out: new TextDecoder(), err: new TextDecoder() };
    p.stdout?.on('data', (b: Buffer) => opts.onOutput!(dec.out.decode(b, { stream: true })));
    p.stderr?.on('data', (b: Buffer) => opts.onOutput!(dec.err.decode(b, { stream: true })));
  }
  const r = await p;
  // 被中止:docker CLI 收到 SIGTERM 会以 0 退出(实测,同下面的超时),不能看退出码,按中止改写
  if (r.isCanceled) return { exitCode: 124, stdout: String(r.stdout ?? ''), stderr: `${String(r.stderr ?? '')}\n[evo] command was judged hung by the duration check and was aborted` };
  // 超时被杀时 docker CLI 收到 SIGTERM 会以 0 退出(实测),不改写的话挂住的命令会被当成"通过"
  if (r.timedOut) return { exitCode: 124, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}\n[evo] command timed out (${opts.timeoutMs ?? 1_200_000}ms) and was terminated` };
  return { exitCode: r.exitCode ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

export interface ProbeOptions {
  image: string;
  container: string;
  /** 容器内仓库路径;留空则用镜像自己的 WORKDIR(见 resolveWorkdir)。 */
  workdir?: string;
  docker?: DockerRunner;
}

/**
 * 解析容器内仓库路径。
 * 关键坑(真机实测):provisionRepo 给的 cwdInContainer 是【宿主挂载约定】(/data/repos/<slug>),
 * 而用仓库自带 Dockerfile 建出来的镜像里,代码在 Dockerfile 自己的 WORKDIR(如 /app)。
 * 用错路径会让所有 docker exec 直接失败、被误读成"测试全挂"。故优先 preferred(存在才用),否则取镜像 WORKDIR。
 */
export async function resolveWorkdir(image: string, preferred: string | undefined, d: DockerRunner): Promise<string> {
  if (preferred) {
    const r = await d(['run', '--rm', ...probeNetArgs(), '--entrypoint', 'sh', image, '-c', `[ -d ${shq(preferred)} ] && echo EVO_DIR_OK`]);
    if (r.stdout.includes('EVO_DIR_OK')) return preferred;
  }
  const insp = await d(['image', 'inspect', image, '--format', '{{.Config.WorkingDir}}']);
  const wd = insp.stdout.trim();
  return wd || '/';
}

const out = (r: ExecResult): string => `${r.stdout}\n${r.stderr}`.trim();

export class ProbeContainer {
  private readonly d: DockerRunner;
  private started = false;
  /** 镜像内是否有可用 git 仓(无则 apply 走 docker cp 降级)。 */
  private hasGit = false;

  private wd: string;

  constructor(private readonly o: ProbeOptions) {
    this.d = o.docker ?? realDocker;
    this.wd = o.workdir ?? '';
  }

  get name(): string { return this.o.container; }
  get workdir(): string { return this.wd; }
  get gitAvailable(): boolean { return this.hasGit; }

  async start(): Promise<{ ok: boolean; log: string }> {
    if (this.started) return { ok: true, log: '(already started)' };
    await this.d(['rm', '-f', this.o.container]);                 // 同名残留先清
    this.wd = await resolveWorkdir(this.o.image, this.o.workdir, this.d);
    // sleep infinity 常驻;--entrypoint 覆盖:带 ENTRYPOINT 的镜像会把 sleep 当参数。
    // 评测服务网桥 IP 被占满 / docker 守护进程暂时连不上:等一等再起(别人的实验会释放),仍不行就带 [infra:<kind>] 标记交出去
    const tries = Math.max(1, Number(process.env.EVO_INFRA_RETRIES ?? 3) || 3);
    const waitMs = Math.max(0, Number(process.env.EVO_INFRA_RETRY_MS ?? 60_000) || 0);
    let r = await this.d(['run', '-d', ...probeNetArgs(), '--name', this.o.container, '-w', this.wd, '--entrypoint', 'sh', this.o.image, '-c', 'sleep infinity']);
    for (let k = 1; r.exitCode !== 0 && k < tries; k++) {
      const inf = classifyInfra(out(r));
      if (!inf || !retryableInfra(inf.kind)) break;
      await new Promise((res) => setTimeout(res, waitMs * k));
      await this.d(['rm', '-f', this.o.container]);
      r = await this.d(['run', '-d', ...probeNetArgs(), '--name', this.o.container, '-w', this.wd, '--entrypoint', 'sh', this.o.image, '-c', 'sleep infinity']);
    }
    if (r.exitCode !== 0) {
      const inf = classifyInfra(out(r));
      return { ok: false, log: inf ? `[infra:${inf.kind}] probe container failed to start (retried ${tries - 1} time(s)): ${out(r)}` : out(r) };
    }
    this.started = true;
    const g = await this.sh("command -v git >/dev/null 2>&1 && git -c safe.directory='*' rev-parse --git-dir >/dev/null 2>&1 && echo EVO_GIT_OK");
    this.hasGit = g.stdout.includes('EVO_GIT_OK');
    return { ok: true, log: out(r) };
  }

  private runSeq = 0;

  /**
   * 容器内跑 sh -c(非登录 shell:-lc 会 source /etc/profile 重置 PATH,某些镜像里 node/npm 就找不到)。
   * opts.signal 中止时:结束 docker exec 只断开了宿主侧,容器里的进程(脚本起的 node 服务等)还在。
   * 可中止的命令带一个环境变量标记(子进程都会继承),中止后只杀带这个标记的进程 ——
   * 不碰 PID 1(sh -c 'sleep infinity' 在部分 dash 里 sleep 不是 PID 1,杀全部会让容器退出)和之前留下的守护进程。
   */
  async sh(script: string, timeoutMs?: number, opts: { signal?: AbortSignal; onOutput?: (chunk: string) => void } = {}): Promise<ExecResult> {
    const token = opts.signal ? `${process.pid}-${Date.now().toString(36)}-${++this.runSeq}` : '';
    // 用 docker exec -e 注入:顶层 sh 自己的 /proc/<pid>/environ 也带上(脚本里 export 只影响之后起的子进程)
    const r = await this.d(['exec', ...(token ? ['-e', `EVO_RUN_TOKEN=${token}`] : []), '-w', this.wd, this.o.container, 'sh', '-c', script], {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onOutput ? { onOutput: opts.onOutput } : {}),
    });
    if (token && opts.signal?.aborted) await this.killTagged(token);
    return r;
  }

  /** 杀掉带某次命令标记的进程(挂住的命令被中止后清场) */
  async killTagged(token: string): Promise<void> {
    const script = `for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx ${shq(`EVO_RUN_TOKEN=${token}`)} && kill -9 \${p#/proc/} 2>/dev/null; done; true`;
    await this.d(['exec', this.o.container, 'sh', '-c', script], { timeoutMs: 15_000 }).catch(() => undefined);
  }

  /** 容器里当前的进程(不依赖 ps:很多精简镜像没有它) */
  async processes(): Promise<string> {
    const r = await this.d(['exec', this.o.container, 'sh', '-c',
      "for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); [ -n \"$c\" ] && echo \"${p#/proc/} $c\"; done | head -40"], { timeoutMs: 15_000 }).catch(() => null);
    return r?.stdout ?? '';
  }

  /** 复位到基态:丢弃工作区改动 + 删未跟踪文件。无 git 时靠 applyFallback 记录的文件逐个还原。 */
  async reset(): Promise<{ ok: boolean; log: string }> {
    if (this.hasGit) {
      const r = await this.sh("git -c safe.directory='*' checkout -- . && git -c safe.directory='*' clean -fdq");
      return { ok: r.exitCode === 0, log: out(r) };
    }
    if (!this.copied.size) return { ok: true, log: '(no git, reset not needed)' };
    const log: string[] = [];
    for (const [rel, body] of this.copied) {
      const r = await this.writeFile(rel, body);
      log.push(`restore ${rel}: ${r.exitCode}`);
    }
    this.copied.clear();
    return { ok: true, log: log.join('\n') };
  }

  /** docker cp 降级用:记录被覆盖文件的基态内容,以便复位。 */
  private readonly copied = new Map<string, string>();

  /** 把 unified diff 打进容器。先 --check 干跑,避免半 apply。 */
  async applyDiff(diffIn: string): Promise<{ ok: boolean; log: string }> {
    if (!diffIn.trim()) return { ok: false, log: 'empty diff' };
    if (!this.hasGit) return { ok: false, log: 'no git repo inside the image, cannot git apply (fall back to applyFiles)' };
    // 结尾必须有换行:缺了 `git apply` 报 "corrupt patch at line N+1"。上游已保证,这里再兜一层
    // (diff 可能来自报告里存的 patch、人工投喂等路径)。
    const diff = diffIn.endsWith('\n') ? diffIn : `${diffIn}\n`;
    const check = await this.d(['exec', '-i', '-w', this.wd, this.o.container,
      'sh', '-c', "git -c safe.directory='*' apply --check -"], { input: diff });
    if (check.exitCode !== 0) return { ok: false, log: `git apply --check failed:\n${out(check)}` };
    const r = await this.d(['exec', '-i', '-w', this.wd, this.o.container,
      'sh', '-c', "git -c safe.directory='*' apply -"], { input: diff });
    return { ok: r.exitCode === 0, log: out(r) };
  }

  /** 无 git 时的降级:逐个覆盖改动文件(先存基态内容以便复位)。 */
  async applyFiles(files: Array<{ rel: string; content: string }>): Promise<{ ok: boolean; log: string }> {
    const log: string[] = [];
    for (const f of files) {
      if (!this.copied.has(f.rel)) {
        const cur = await this.sh(`cat ${shq(f.rel)} 2>/dev/null || true`);
        this.copied.set(f.rel, cur.stdout);
      }
      const r = await this.writeFile(f.rel, f.content);
      if (r.exitCode !== 0) return { ok: false, log: `failed to write ${f.rel}: ${out(r)}` };
      log.push(`cp ${f.rel}`);
    }
    return { ok: true, log: log.join('\n') };
  }

  private async writeFile(rel: string, content: string): Promise<ExecResult> {
    // 经 stdin 写,避免把文件内容拼进 shell 命令行(引号/长度/注入)
    return this.d(['exec', '-i', '-w', this.wd, this.o.container, 'sh', '-c', `cat > ${shq(rel)}`], { input: content });
  }

  /** 容器内当前工作区 diff(R2 用:与宿主交付 diff 比对,证明被测的就是交付的改动)。 */
  async diff(): Promise<string> {
    if (!this.hasGit) return '';
    // 含未跟踪新文件:add -A -N 让 git diff HEAD 带上容器内新建文件(交付补丁/制品比对要与宿主侧口径一致),
    // 取完 reset 撤回 intent-to-add,保持容器索引干净。add/reset 静默,stdout 只留 diff。
    const r = await this.sh("git -c safe.directory='*' add -A -N >/dev/null 2>&1; git -c safe.directory='*' diff HEAD; git -c safe.directory='*' reset -q >/dev/null 2>&1");
    return r.stdout;
  }

  /** 工作区是否有脏项(测试副作用改了源码 → 报出,不混进交付)。 */
  async dirtyFiles(): Promise<string[]> {
    if (!this.hasGit) return [];
    const r = await this.sh("git -c safe.directory='*' status --porcelain");
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.d(['rm', '-f', this.o.container]);
    this.started = false;
  }
}

/** 单引号包裹 + 转义,供 sh -c 安全拼路径。 */
export function shq(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** 规范化 diff 以便两侧比对:去掉 index 行与文件模式行,统一行尾。 */
export function normalizeDiff(d: string): string {
  return String(d || '')
    .split('\n')
    .filter((l) => !/^index [0-9a-f]+\.\.[0-9a-f]+/.test(l) && !/^(old|new) mode /.test(l))
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.length > 0)
    .join('\n');
}
