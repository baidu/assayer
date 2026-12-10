import { execa } from 'execa';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, resolve, sep } from 'node:path';
import { loadEnv } from '../config/env.js';

// S1 目标仓 intake:URL→clone/fetch;本地路径→clone --local。完整历史只留在 mirror(<存储根>/.mirrors/<slug>),
// 交给底座的工作目录(<存储根>/<slug>)每次按基态文件树重建成【单提交】新仓:
// 只 reset --hard 时 origin/*、tag、reflog 仍指向基态之后的提交,上游修复对底座可见(jq-3458 实测可 git show 修复提交)。
export interface ProvisionInput { repo: string; baseCommit?: string; }
/** commit = 源仓里的基态 sha(对外记录用);workCommit = 工作目录里重建后的单提交 sha。 */
export interface RepoRefs { url?: string; localSource?: string; commit: string; branch: string; workCommit: string; }
export interface ProvisionResult { slug: string; repoDir: string; mirrorDir: string; cwdInContainer: string; refs: RepoRefs; }

// 钉死身份/日期/消息:同一文件树重建出的 sha 恒定(重入幂等),也不带源仓作者与时间线信息。
const PINNED_ENV = {
  GIT_AUTHOR_NAME: 'evo-assayer', GIT_AUTHOR_EMAIL: 'evo-assayer@localhost',
  GIT_COMMITTER_NAME: 'evo-assayer', GIT_COMMITTER_EMAIL: 'evo-assayer@localhost',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};
const PINNED_MESSAGE = 'base';

export function isGitUrl(s: string): boolean {
  return /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(s) || /\.git$/.test(s);
}

export function resolveRepoSlug(repo: string): string {
  const base = basename(repo.replace(/\/+$/, '').replace(/\.git$/, ''));
  return base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
}

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await execa('git', ['-C', cwd, ...args], { reject: false, env });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).slice(-400)}`);
  return r.stdout.trim();
}

async function isGitRepo(dir: string): Promise<boolean> {
  return stat(join(dir, '.git')).then((s) => s.isDirectory()).catch(() => false);
}

const within = (child: string, parent: string): boolean => {
  const c = resolve(child); const p = resolve(parent);
  return c === p || c.startsWith(p + sep) || p.startsWith(c + sep);
};

async function syncMirror(repo: string, mirrorDir: string): Promise<void> {
  if (await isGitRepo(mirrorDir)) {
    // 先把 origin 对齐到本次请求的 repo,再 fetch。
    // 不对齐会出事:mirrorDir 按 slug 命名(resolveRepoSlug 只取 basename),同名仓换了路径/URL 后
    // slug 不变 → 命中旧 mirror → 只从【旧 origin】fetch,新路径里的提交永远拉不到,
    // 表现为 "baseCommit 不存在/非法"(实测:fixture 仓换目录后,新建的 held-out 分支拉不到)。
    const cur = await execa('git', ['-C', mirrorDir, 'remote', 'get-url', 'origin'], { reject: false });
    if (cur.exitCode === 0 && cur.stdout.trim() !== repo) {
      await git(mirrorDir, ['remote', 'set-url', 'origin', repo]);
    }
    await git(mirrorDir, ['fetch', '--all', '--tags', '--prune']);
    return;
  }
  await mkdir(join(mirrorDir, '..'), { recursive: true });
  // --no-hardlinks:存储根常在网络盘,与源仓不同文件系统时硬链接会报 Invalid cross-device link
  const args = isGitUrl(repo) ? ['clone', repo, mirrorDir] : ['clone', '--local', '--no-hardlinks', repo, mirrorDir];
  const r = await execa('git', args, { reject: false });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} ${args[1]} failed: ${(r.stderr || r.stdout).slice(-400)}`);
}

/** 把 mirror 里 commit 的文件树导出到 dest。用临时 index + checkout-index 而非 git archive:
 *  archive 会按 .gitattributes 的 export-ignore 丢文件,导出树就不等于基态树了。 */
async function exportTree(mirrorDir: string, commit: string, dest: string): Promise<void> {
  const idxDir = await mkdtemp(join(tmpdir(), 'evo-idx-'));
  try {
    const env = { GIT_INDEX_FILE: join(idxDir, 'index'), GIT_WORK_TREE: dest };
    await git(mirrorDir, ['read-tree', commit], env);
    await git(mirrorDir, ['checkout-index', '-a', '-f'], env);
  } finally {
    await rm(idxDir, { recursive: true, force: true });
  }
}

/** 在 dest 建只含一个提交的新仓,并清掉一切可能残留旧对象的入口。 */
async function rebuildCleanGit(dest: string): Promise<string> {
  await git(dest, ['init', '-q']);
  await git(dest, ['add', '-A', '-f']);
  await git(dest, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', PINNED_MESSAGE], PINNED_ENV);
  await git(dest, ['reflog', 'expire', '--expire=now', '--all']);
  await git(dest, ['gc', '-q', '--prune=now']);
  return git(dest, ['rev-parse', 'HEAD']);
}

export interface HistoryCheck { ok: boolean; problems: string[]; }

/** 工作目录历史洁净断言:HEAD 为单提交且无 remote/tag/stash/alternates/unreachable 对象。 */
export async function checkCleanHistory(repoDir: string, expectHead?: string): Promise<HistoryCheck> {
  const problems: string[] = [];
  const out = async (args: string[]) => (await execa('git', ['-C', repoDir, ...args], { reject: false })).stdout.trim();
  const head = await out(['rev-parse', 'HEAD']);
  if (expectHead && head !== expectHead) problems.push(`HEAD=${head} is not the expected ${expectHead}`);
  const all = await out(['rev-list', '--all', '--count']);
  if (all !== '1') problems.push(`reachable commit count=${all || '?'}, expected 1`);
  if (await out(['remote'])) problems.push('remote exists');
  if (await out(['tag'])) problems.push('tag exists');
  if (await out(['stash', 'list'])) problems.push('stash exists');
  if (await stat(join(repoDir, '.git', 'objects', 'info', 'alternates')).then(() => true).catch(() => false)) problems.push('alternates exists');
  const fsck = await out(['fsck', '--unreachable', '--no-reflogs']);
  const unreachable = fsck.split('\n').filter((l) => l.startsWith('unreachable '));
  if (unreachable.length) problems.push(`${unreachable.length} unreachable object(s) exist`);
  return { ok: problems.length === 0, problems };
}

export async function provisionRepo(input: ProvisionInput, reposRootOverride?: string): Promise<ProvisionResult> {
  const reposRoot = reposRootOverride ?? loadEnv().EVO_REPOS_ROOT;
  await mkdir(reposRoot, { recursive: true });
  const slug = resolveRepoSlug(input.repo);
  const repoDir = join(reposRoot, slug);
  const mirrorDir = join(reposRoot, '.mirrors', slug);

  if (!isGitUrl(input.repo)) {
    if (!(await isGitRepo(input.repo))) throw new Error(`local path is not a git repo: ${input.repo}`);
    // 工作目录每次整目录重建,源仓若就是/含/在它里面会被删掉
    if (within(input.repo, repoDir)) throw new Error(`local source repo overlaps the work tree, refusing to manage it: ${input.repo}`);
  }
  await syncMirror(input.repo, mirrorDir);

  const ref = input.baseCommit ?? 'HEAD';
  const chk = await execa('git', ['-C', mirrorDir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { reject: false });
  if (chk.exitCode !== 0) throw new Error(`baseCommit does not exist or is invalid: ${ref}`);
  const commit = chk.stdout.trim();
  const branch = input.baseCommit ? 'HEAD' : await git(mirrorDir, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD');

  await rm(repoDir, { recursive: true, force: true });
  await mkdir(repoDir, { recursive: true });
  await exportTree(mirrorDir, commit, repoDir);
  const workCommit = await rebuildCleanGit(repoDir);
  const hist = await checkCleanHistory(repoDir, workCommit);
  if (!hist.ok) throw new Error(`work tree history is not clean: ${hist.problems.join('; ')}`);

  const refs: RepoRefs = isGitUrl(input.repo)
    ? { url: input.repo, commit, branch, workCommit }
    : { localSource: input.repo, commit, branch, workCommit };
  return { slug, repoDir, mirrorDir, cwdInContainer: `/data/repos/${slug}`, refs };
}

// 工作区相对基态的补丁(② 改码后取)。先 add -A:未跟踪新文件也会被 COPY 进 cand 镜像,diff 必须同样包含它们。
export async function gitDiff(repoDir: string): Promise<string> {
  await execa('git', ['-C', repoDir, 'add', '-A'], { reject: false });
  // stripFinalNewline:false —— 少了结尾换行,`git apply` 会报 "corrupt patch at line N+1"(jq#3458 实测)
  const r = await execa('git', ['-C', repoDir, 'diff', '--cached', '--binary', 'HEAD'], { reject: false, stripFinalNewline: false });
  return r.stdout;
}
