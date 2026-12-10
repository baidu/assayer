// file: runner 的执行器:进化器写在 iter 目录里的 runner 代码,不在宿主进程里跑,
// 而是起一个子进程:经隔离基建 wrapSpawn(adapters/sandbox/)盖住 oracle / 评测数据、私有 HOME 与 /tmp,再套 unshare -n 断网;
// 环境变量只给最小集(看不到模型网关凭据);要操作容器只能走 evo-docker。解释器经 exec 端口调这里,结果随端口录制,回放不重跑。
//
// 沙箱能力声明(节点 sandbox 字段,运行中不可变):默认拒绝一切;声明 llm 时经本地 LLM 网关(broker 模式,
// 凭据不进沙箱)访问模型,声明 net/tools/env 时按需放开。见 doc: dgm-candidates-sandbox。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, relative, join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wrapSpawn, isolated, type SandboxProfile } from '../../adapters/sandbox/profile.js';
import { startLlmGateway, type LlmGateway } from './llmGateway.js';
import type { V3RunnerSandbox } from './schema.js';

export interface FileRunnerReq { ref: string; hash: string; lang: 'ts' | 'py'; inputs: Record<string, unknown>; config: Record<string, unknown>; timeoutMs?: number; sandbox?: V3RunnerSandbox }
export interface FileRunnerHost {
  /** iter 文件所在目录(`file:` 相对它解析,与载入时一致) */
  baseDir: string;
  /** 隔离基建配置(SandboxProfile);不给或 hide 为空 = 不做可见性隔离(只用于本机单测,日志标明) */
  profile?: SandboxProfile;
  /** 断网(unshare -n),缺省开 */
  netCut?: boolean;
  repoRoot?: string; tsx?: string; python?: string;
  /** 本次额外放回隔离视图的路径(如运行输出目录) */
  keep?: string[];
  log?: (msg: string) => void;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../../../..');
const MARK = '__EVO_RUNNER_RESULT__';
const DEFAULT_TIMEOUT_MS = 60_000;
export const fileRunnerLang = (ref: string): 'ts' | 'py' => (ref.endsWith('.py') ? 'py' : 'ts');
const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
let unshareOk: boolean | undefined;
const canUnshareNet = () => (unshareOk ??= spawnSync('unshare', ['-Urn', 'true']).status === 0);

/** 跑一次 file: runner。代码以磁盘文件为准,但必须与载入时记的哈希一致(执行的就是被哈希的那份)。 */
export async function execFileRunner(req: FileRunnerReq, host: FileRunnerHost): Promise<Record<string, unknown>> {
  const rel = req.ref.slice('file:'.length);
  const file = resolve(host.baseDir, rel);
  const r = relative(resolve(host.baseDir), file);
  if (!rel || isAbsolute(rel) || r.startsWith('..')) throw new Error(`${req.ref}: may only reference files inside the directory of the iter`);
  if (!existsSync(file)) throw new Error(`${req.ref}: file does not exist (${file})`);
  const got = sha256(readFileSync(file, 'utf8'));
  if (got !== req.hash) throw new Error(`${req.ref}: the on-disk file hash differs from the one recorded at load time (loaded ${req.hash.slice(0, 12)}, now ${got.slice(0, 12)})`);
  const repo = host.repoRoot ?? REPO_ROOT;
  const bin = req.lang === 'py' ? (host.python ?? 'python3') : (host.tsx ?? join(repo, 'node_modules', '.bin', 'tsx'));
  const args = [join(HERE, 'fileRunner', req.lang === 'py' ? 'wrap.py' : 'wrap.mjs'), file];
  // 最小环境:语言运行时要的,外加仓库与 third_party 的 Python 路径;不透传宿主环境(凭据、网关地址都不给)
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'C.UTF-8', HOME: '/tmp',
    PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: [repo, join(repo, 'third_party', 'gepa', 'src'), join(repo, 'third_party', 'dgm')].join(':'),
  };
  const profile = host.profile;
  const sbx = req.sandbox;
  // 沙箱能力:llm 需要访问本地网关、net 需要出网,两者都要求关闭网络命名空间隔离(v1 限制,见 dgm-candidates-sandbox)。
  const netCut = host.netCut !== false && !sbx?.net && !sbx?.llm;
  if (host.netCut !== false && !netCut) host.log?.(`[file-runner] ${req.ref}: sandbox.net/llm declared, network namespace isolation disabled`);
  let w = profile ? wrapSpawn(bin, args, profile, { keep: [resolve(host.baseDir), repo, HERE, ...(host.keep ?? [])] }) : { file: bin, args, env: {} as Record<string, string> };
  if (netCut) {
    if (w.file === 'unshare') w = { ...w, args: [w.args[0] === '-Urm' ? '-Urmn' : w.args[0]!, ...w.args.slice(1)] };
    else if (canUnshareNet()) w = { ...w, file: 'unshare', args: ['-Urn', w.file, ...w.args] };
    else host.log?.(`[file-runner] ${req.ref}: this host does not support unshare -n, network not disconnected`);
  }
  if (!profile || !isolated(profile)) host.log?.(`[file-runner] ${req.ref}: no visibility isolation applied (no isolation profile given)`);
  // 能力注入:模型凭据只保存在宿主侧的网关里,runner 环境只拿到本地地址(不注入 API key)。
  let gateway: LlmGateway | undefined;
  if (sbx?.llm) {
    const apiKey = process.env.ONEAPI_API_KEY;
    if (!apiKey) throw new Error(`${req.ref}: sandbox.llm requires ONEAPI_API_KEY (host environment variable)`);
    const model = typeof sbx.llm === 'string' ? sbx.llm : undefined;
    gateway = await startLlmGateway({
      baseUrl: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1',
      apiKey,
      ...(model ? { model } : {}),
    });
    env.LLM_BASE_URL = gateway.url;
    if (model) env.LLM_MODEL = model;
  }
  if (sbx?.tools) env.SANDBOX_TOOLS = '1';
  Object.assign(env, sbx?.env ?? {});
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const { stdout, stderr, code, timedOut } = await new Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }>((res, rej) => {
      const p = spawn(w.file, w.args, { env: { ...env, ...w.env }, cwd: resolve(host.baseDir), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = ''; let err = ''; let to = false;
      const t = setTimeout(() => { to = true; p.kill('SIGKILL'); }, timeoutMs);
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { clearTimeout(t); rej(e); });
      p.on('close', (c) => { clearTimeout(t); res({ stdout: out, stderr: err, code: c, timedOut: to }); });
      p.stdin.end(JSON.stringify({ inputs: req.inputs, config: req.config }));
    });
    if (timedOut) throw new Error(`${req.ref}: timed out (${timeoutMs} ms)`);
    const line = stdout.split('\n').reverse().find((l) => l.startsWith(MARK));
    if (!line) throw new Error(`${req.ref}: no result (exit code ${code})${stderr ? ':' + stderr.slice(-800) : ''}`);
    const o = JSON.parse(line.slice(MARK.length)) as { ok: boolean; result?: unknown; error?: string };
    if (!o.ok) throw new Error(`${req.ref}:${o.error}`);
    return o.result && typeof o.result === 'object' && !Array.isArray(o.result) ? o.result as Record<string, unknown> : { value: o.result };
  } finally {
    await gateway?.close();
  }
}
