// SWE 种子 topic 的宿主 exec 处理器:runner 经 ports.exec 调到这里。
// 这些是"在 SWE 任务上评测和进化"需要的宿主能力,不进 iter 引擎;配置(路径、镜像、沙箱)由启动器给。
import { spawn, spawnSync } from 'node:child_process';
import { readFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sandbox } from '@assayer/shared';
import type { ScriptRun } from './runners.js';

export interface SeedHostOpts {
  repoDir: string;
  kit: { workspace: { diff(): Promise<string> } };
  /** 宿主给的沙箱配置(探针在它里面跑) */
  profile: sandbox.SandboxProfile;
  /** exec-script 容器:命名空间前缀(收尾回收会清)与真 docker 路径 */
  docker?: { ns: string; real?: string };
  /** 每次脚本执行的记录(写成会话记录同款 tool_use 形状,越界审计一并扫) */
  scriptLogPath?: string;
  /** 探针:这些路径在沙箱里必须看不到(数据集、别的实验产物、共享 HOME 的会话记录……) */
  mustHide?: string[];
  /** 审计:本题输出目录、起始时间、审计脚本 */
  audit?: { outDir: string; sinceSec: number; leakScript: string; toolScript?: string; python?: string };
}

const CAP = 1_000_000;
let seq = 0;

export function makeSeedExec(o: SeedHostOpts): (kind: string, req: unknown) => Promise<unknown> {
  return async (kind, req) => {
    const r = (req ?? {}) as Record<string, unknown>;
    switch (kind) {
      case 'workspace.diff': return { diff: await o.kit.workspace.diff() };
      case 'verify.verdict': return { text: await readFile(join(o.repoDir, '.evo_verify_verdict'), 'utf8').catch(() => '') };
      case 'sandbox.script': return runScript(o, String(r.script ?? ''), Number(r.timeoutMs ?? 120_000), String(r.node ?? ''));
      case 'sandbox.probe': return probe(o);
      case 'audit.leak': return audit(o);
      default: throw new Error(`SWE seed host has no exec handler: ${kind}`);
    }
  };
}

/** 隔离容器里跑脚本(搬自 r2 makeDockerSandbox):--network none,工作区只读挂 /work;超时 → rm -f + 杀进程。 */
async function runScript(o: SeedHostOpts, script: string, timeoutMs: number, node: string): Promise<ScriptRun> {
  const docker = o.docker?.real ?? 'docker';
  const image = (await readFile(join(o.repoDir, '.evo_base_image'), 'utf8').catch(() => '')).trim();
  if (!image) throw new Error(`exec-script cannot find the workspace base image (${join(o.repoDir, '.evo_base_image')})`);
  const name = `${o.docker?.ns ?? 'evo_sbx_x'}_run${++seq}_${process.pid}`;
  const args = ['run', '--rm', '--name', name, '--network', 'none', '-v', `${o.repoDir}:/work:ro`, '-w', '/work',
    '-e', 'GIT_CONFIG_COUNT=1', '-e', 'GIT_CONFIG_KEY_0=safe.directory', '-e', 'GIT_CONFIG_VALUE_0=*',
    '--entrypoint', 'sh', image, '-c', script];
  const res = await new Promise<ScriptRun>((resolve) => {
    const child = spawn(docker, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let timedOut = false;
    child.stdout.on('data', (b: Buffer) => { if (stdout.length < CAP) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b: Buffer) => { if (stderr.length < CAP) stderr += b.toString('utf8'); });
    const timer = setTimeout(() => { timedOut = true; spawnSync(docker, ['rm', '-f', name], { encoding: 'utf8' }); child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ stdout, stderr: stderr + String(e), exitCode: null, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, exitCode: code, timedOut }); });
  });
  if (o.scriptLogPath) {
    const rec = (content: unknown[]): string => JSON.stringify({ type: 'assistant', message: { content } }) + '\n';
    await appendFile(o.scriptLogPath, rec([{ type: 'tool_use', name: 'exec-script', input: { node, image, script } }])
      + rec([{ type: 'text', text: JSON.stringify({ node, exitCode: res.exitCode, timedOut: res.timedOut, stdout: res.stdout.slice(-4000), stderr: res.stderr.slice(-2000) }) }])).catch(() => {});
  }
  return res;
}

/** 探针:在与 agent 相同的沙箱配置里起一个 shell,逐个检查必须看不到的路径、断网代理、docker 逃逸面。 */
export async function probe(o: Pick<SeedHostOpts, 'profile' | 'mustHide' | 'repoDir'>): Promise<{ isolated: boolean; netCut: boolean; leaks: string[] }> {
  const p = o.profile;
  const checks = [...(o.mustHide ?? []).map((x) => `[ -e '${x.replace(/'/g, "'\\''")}' ] && echo "LEAK ${x.replace(/"/g, '')}"`),
    ...(p.docker?.broker ? sandbox.DOCKER_ESCAPE_PATHS.map((x) => `[ -S '${x}' ] || [ -x '${x}' ] && [ -s '${x}' ] && echo "LEAK ${x}"`) : []),
    'echo "PROXY ${HTTPS_PROXY:-}"'];
  const w = sandbox.wrapSpawn('sh', ['-c', checks.join('; ') + '; true'], p, { keep: [o.repoDir] });
  const r = spawnSync(w.file, w.args, { env: { ...process.env, ...w.env }, encoding: 'utf8', cwd: o.repoDir });
  const out = (r.stdout ?? '').split('\n');
  const leaks = out.filter((l) => l.startsWith('LEAK ')).map((l) => l.slice(5));
  const proxy = out.find((l) => l.startsWith('PROXY '))?.slice(6).trim() ?? '';
  if (r.status !== 0 && !out.some((l) => l.startsWith('PROXY '))) leaks.push(`Probe did not start: ${(r.stderr ?? '').slice(0, 200)}`);
  return { isolated: sandbox.isolated(p), netCut: !p.netCut || proxy === 'http://127.0.0.1:1', leaks };
}

/** 越界 / 工具审计:跑 11-25 版 leak_audit.py 与 tool_audit.py,只记录。 */
async function audit(o: SeedHostOpts): Promise<{ hits: string[]; toolCalls: Record<string, number> }> {
  const a = o.audit;
  if (!a) return { hits: [], toolCalls: {} };
  const py = a.python ?? 'python3';
  const leak = spawnSync(py, [a.leakScript, a.outDir, String(a.sinceSec)], { encoding: 'utf8' });
  const hits = (leak.stdout ?? '').split('\n').filter(Boolean);
  let toolCalls: Record<string, number> = {};
  if (a.toolScript) {
    const t = spawnSync(py, [a.toolScript, a.outDir, String(a.sinceSec)], { encoding: 'utf8' });
    try {
      const s = (JSON.parse(t.stdout || '{}') as { summary?: Record<string, { calls?: number }> }).summary ?? {};
      toolCalls = Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Number(v?.calls ?? 0)]));
    } catch { toolCalls = { parseError: 1 }; }
  }
  return { hits, toolCalls };
}
