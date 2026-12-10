// 目录项目里的对话(open-dir-project):开场信息、改动基线、「改动」页签的数据。
// 只读 git 状态(rev-parse / stash create / diff / ls-files),不碰用户的分支、暂存区与工作区。
import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { ConsoleConfig } from './config.js';
import { projectOfIssue, type Project } from './projects.js';
import type { DirStart } from './decide/session.js';

const exec = promisify(execFile);
const DIFF_CAP = 1024 * 1024;
const NEW_FILE_DIFFS = 50;

async function git(dir: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await exec('git', ['-C', dir, ...args], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
    return { ok: true, out: stdout };
  } catch (e) {
    // git diff --no-index 有差异时退出码 1,stdout 照样是 diff
    const x = e as { code?: number; stdout?: string };
    return x.code === 1 && typeof x.stdout === 'string' ? { ok: true, out: x.stdout } : { ok: false, out: '' };
  }
}

const isGit = async (dir: string): Promise<boolean> => (await git(dir, ['rev-parse', '--is-inside-work-tree'])).out.trim() === 'true';
const untracked = async (dir: string): Promise<string[]> => (await git(dir, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])).out.split('\0').filter(Boolean);

/** 对话开始时的快照:有未提交改动时 stash create 出一个不挂任何 ref 的 commit;干净时取 HEAD;非 git / 空仓库返回 null */
export async function gitBaseline(dir: string): Promise<{ commit: string; untracked: string[] } | null> {
  if (!(await isGit(dir))) return null;
  const stash = (await git(dir, ['stash', 'create'])).out.trim();
  const commit = stash || (await git(dir, ['rev-parse', 'HEAD'])).out.trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) return null;
  return { commit, untracked: await untracked(dir) };
}

/** 这个 issue 若是目录项目下的对话,返回项目;否则 null */
export async function dirProjectOf(cfg: ConsoleConfig, issueId: string): Promise<Project | null> {
  const p = await projectOfIssue(cfg.archiveRoot, issueId);
  return p?.dir && p.issues.some((i) => i.id === issueId && i.kind === 'chat') ? p : null;
}

export async function dirStartOf(cfg: ConsoleConfig, issueId: string, access: 'write' | 'read' = 'write'): Promise<DirStart | null> {
  const p = await dirProjectOf(cfg, issueId);
  if (!p?.dir) return null;
  const ents = await readdir(p.dir, { withFileTypes: true }).catch(() => []);
  const topFiles = ents.filter((e) => e.name !== '.git').map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().slice(0, 50);
  const baseline = await gitBaseline(p.dir);
  return { dir: p.dir, topFiles, git: baseline !== null || (await isGit(p.dir)), access, baseline };
}

export interface DirChange { status: string; path: string }
export interface DirChanges { git: boolean; baseline: string | null; files: DirChange[]; diff: string; truncated: boolean }

/** 「改动」页签:从会话基线到现在,目录里改了什么(已跟踪文件的 diff + 新出现的未跟踪文件) */
export async function dirChanges(dir: string, baseline: { commit: string; untracked: string[] } | null | undefined): Promise<DirChanges> {
  if (!(await isGit(dir))) return { git: false, baseline: null, files: [], diff: '', truncated: false };
  const base = baseline?.commit ?? (await git(dir, ['rev-parse', 'HEAD'])).out.trim();
  if (!/^[0-9a-f]{40}$/.test(base)) return { git: true, baseline: null, files: [], diff: '', truncated: false };
  // 只看项目目录内的改动:目录对话的目录常常是大仓库的子目录,不限定就会把整个仓库的提交都列进来
  const files: DirChange[] = (await git(dir, ['diff', '--name-status', '--relative', base, '--', '.'])).out.split('\n').filter(Boolean).map((l) => {
    const [status = '', ...rest] = l.split('\t');
    return { status: status.slice(0, 1), path: rest.at(-1) ?? '' };
  });
  const before = new Set(baseline?.untracked ?? []);
  const added = (await untracked(dir)).filter((f) => !before.has(f));
  for (const f of added) files.push({ status: 'A', path: f });
  let diff = (await git(dir, ['diff', '--relative', base, '--', '.'])).out;
  for (const f of added.slice(0, NEW_FILE_DIFFS)) {
    if (diff.length > DIFF_CAP) break;
    diff += (await git(dir, ['diff', '--no-index', '--', '/dev/null', f])).out;
  }
  const truncated = diff.length > DIFF_CAP || added.length > NEW_FILE_DIFFS;
  return { git: true, baseline: base, files, diff: diff.slice(0, DIFF_CAP), truncated };
}
