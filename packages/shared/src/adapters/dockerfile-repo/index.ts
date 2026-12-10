import { execa } from 'execa';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { probeNetArgs, buildNetArgs } from './net.js';

export * from './guards.js';
export * from './caseParse.js';
export * from './probe.js';
export * from './kit.js';

// P4 · dockerfile-repo:用目标仓自带 Dockerfile 建 baseline/candidate 镜像,并在镜像内跑仓库测试命令。
// 判据(② 内环):同一 testCmd 下 baseline 应 FAIL、candidate 应 PASS。
export interface BuildResult { ok: boolean; image: string; log: string; }
export interface TestResult { pass: boolean; exitCode: number; log: string; }

export async function hasDockerfile(repoDir: string, dockerfile = 'Dockerfile'): Promise<boolean> {
  return stat(join(repoDir, dockerfile)).then((s) => s.isFile()).catch(() => false);
}

// 表单未指定 testCmd 时按约定探测。
export async function detectTestCmd(repoDir: string): Promise<string | null> {
  const pkg = await readFile(join(repoDir, 'package.json'), 'utf8')
    .then((t) => { try { return JSON.parse(t) as { scripts?: Record<string, string> }; } catch { return null; } })
    .catch(() => null);
  if (pkg?.scripts?.test) return 'npm test';
  const has = (f: string) => stat(join(repoDir, f)).then(() => true).catch(() => false);
  if (await has('pytest.ini') || await has('pyproject.toml') || await has('setup.py')) return 'pytest -q';
  if (await has('go.mod')) return 'go test ./...';
  const mk = await readFile(join(repoDir, 'Makefile'), 'utf8').catch(() => '');
  if (/^test:/m.test(mk)) return 'make test';
  return null;
}

export async function buildRepoImage(
  repoDir: string, tag: string, dockerfile = 'Dockerfile', labels: Record<string, string> = {},
): Promise<BuildResult> {
  const args = ['build', ...buildNetArgs(), '-t', tag, '-f', join(repoDir, dockerfile)];
  for (const [k, v] of Object.entries(labels)) args.push('--label', `${k}=${v}`);
  args.push(repoDir);
  const r = await execa('docker', args, { reject: false });
  const log = ((r.stdout ?? '') + '\n' + (r.stderr ?? '')).slice(-8000);
  return { ok: r.exitCode === 0, image: tag, log };
}

/** 读镜像 label(缺失返回空串)。base 镜像用它记基态 commit,避免重复构建 —— 见 buildBase 的缓存短路。 */
export async function imageLabel(image: string, key: string): Promise<string> {
  const r = await execa('docker', ['image', 'inspect', '-f', `{{index .Config.Labels "${key}"}}`, image], { reject: false });
  return r.exitCode === 0 ? (r.stdout ?? '').trim() : '';
}

// 在镜像里跑测试命令(容器跑完即删)。workdir 缺省用镜像 WORKDIR。
export async function runRepoTest(
  image: string,
  testCmd: string,
  opts: { workdir?: string; timeoutMs?: number } = {},
): Promise<TestResult> {
  const args = ['run', '--rm', ...probeNetArgs()];
  if (opts.workdir) args.push('-w', opts.workdir);
  // 用 sh -c(非登录 shell):继承镜像 ENV 的 PATH;-lc 会 source /etc/profile 重置 PATH,
  // 某些 node 镜像里会导致 node/npm 找不到(exit 127),污染 baseline/candidate 判别。
  // 必须覆盖 ENTRYPOINT:否则带 ENTRYPOINT 的仓库会把 `sh -c testCmd` 当成 entrypoint 的参数,测试根本没跑。
  args.push('--entrypoint', 'sh', image, '-c', testCmd);
  const r = await execa('docker', args, { reject: false, timeout: opts.timeoutMs ?? 1_200_000 });
  const log = ((r.stdout ?? '') + '\n' + (r.stderr ?? '')).slice(-8000);
  return { pass: r.exitCode === 0, exitCode: r.exitCode ?? -1, log };
}

export interface ImageGitCheck { status: 'checked' | 'nogit' | 'norepo'; ok: boolean; problems: string[]; }

// 镜像内 git 历史断言:宿主侧校验只能证明工作目录干净,证明不了镜像(缓存层、Dockerfile 里的 git 操作)。
// 镜像里没有 git 或没有 .git(被 .dockerignore 排除)时无历史可泄露,视为通过。
export async function checkImageGit(image: string, expectHead: string): Promise<ImageGitCheck> {
  const G = "git -c safe.directory='*'";
  const script = [
    'command -v git >/dev/null 2>&1 || { echo EVO_NOGIT; exit 0; }',
    `${G} rev-parse --git-dir >/dev/null 2>&1 || { echo EVO_NOREPO; exit 0; }`,
    `echo "EVO_HEAD=$(${G} rev-parse HEAD)"`,
    `echo "EVO_COUNT=$(${G} rev-list --all --count)"`,
    `${G} fsck --unreachable --no-reflogs 2>/dev/null | grep -c '^unreachable ' | sed 's/^/EVO_UNREACH=/'`,
  ].join('\n');
  const r = await execa('docker', ['run', '--rm', ...probeNetArgs(), '--entrypoint', 'sh', image, '-c', script], { reject: false, timeout: 300_000 });
  const out = r.stdout ?? '';
  if (out.includes('EVO_NOGIT')) return { status: 'nogit', ok: true, problems: [] };
  if (out.includes('EVO_NOREPO')) return { status: 'norepo', ok: true, problems: [] };
  const kv = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const problems: string[] = [];
  if (r.exitCode !== 0) problems.push(`check script exit code ${r.exitCode}: ${(r.stderr ?? '').slice(-300)}`);
  if (kv('EVO_HEAD') !== expectHead) problems.push(`in-image HEAD=${kv('EVO_HEAD') || '?'}, expected ${expectHead}`);
  if (kv('EVO_COUNT') !== '1') problems.push(`in-image reachable commit count=${kv('EVO_COUNT') || '?'}, expected 1`);
  if (kv('EVO_UNREACH') !== '0') problems.push(`in-image unreachable object count=${kv('EVO_UNREACH') || '?'}`);
  return { status: 'checked', ok: problems.length === 0, problems };
}

export async function removeImage(tag: string): Promise<void> {
  await execa('docker', ['rmi', '-f', tag], { reject: false });
}
export { probeNetArgs, buildNetArgs } from './net.js';
