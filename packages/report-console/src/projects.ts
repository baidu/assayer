// 项目:存在 archive/projects/<pid>.json。两种:
//  - 目录项目(有 dir):打开服务器上的一个目录,下面挂的是对话(kind='chat'),agent 在该目录里工作;
//  - 代码仓项目(老的):一组代码仓 + 执行底座/模型的设置,下面挂 issue(archive/reports/<issueId>/ 下的 S1 run)。
import { randomBytes } from 'node:crypto';
import { accessSync, constants as fsc, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, sep } from 'node:path';
import { lintTestCmd } from '@assayer/shared';
import { readJsonSafe } from './artifacts.js';
import { CODING_AGENTS } from './config.js';
import { draftStatus, readDraft } from './draft.js';

export interface ProjectRepo {
    id: string;
    url: string;
    baseCommit?: string;
    buildCmd?: string;
    testCmd?: string;
    regressionCmd?: string;
}

/** kind='chat':目录项目下的对话(repoId 为空);缺省 = 代码仓项目下的 issue */
export interface ProjectIssue { id: string; repoId: string; title: string; createdAt: string; kind?: 'chat' }

export interface Project {
    id: string;
    name: string;
    codingAgent: string;
    /** 空 = 用 .env 的 MAIN_MODEL */
    model?: string;
    /** 目录项目:服务器本机目录的 realpath。有它就不要求代码仓 */
    dir?: string;
    repos: ProjectRepo[];
    issues: ProjectIssue[];
    createdAt: string;
    updatedAt: string;
}

export type IssueStatus = 'triage' | 'drafting' | 'fixed' | 'needs_human' | 'interrupted' | 'chat';

export const projectsRoot = (archiveRoot: string): string => join(archiveRoot, 'projects');

const newId = (prefix: string): string => `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

const mmdd = (now = new Date()): string => `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;

/** 任务 id:<prefix>_<MMDD>_<序号>,序号避开 root 下已存在的目录(同一天同一 prefix 多次新建也不撞) */
export function nextDatedId(root: string, prefix: string, now = new Date()): string {
    const base = `${prefix}_${mmdd(now)}`;
    for (let i = 1; i < 100; i++) {
        const id = `${base}_${String(i).padStart(2, '0')}`;
        if (!existsSync(join(root, id))) return id;
    }
    return `${base}_${Date.now().toString(36)}`;
}

export async function listProjects(archiveRoot: string): Promise<Project[]> {
    const root = projectsRoot(archiveRoot);
    const names = (await readdir(root).catch(() => [] as string[])).filter((n) => n.endsWith('.json'));
    const out = await Promise.all(names.map((n) => readJsonSafe<Project>(join(root, n))));
    return out.filter((p): p is Project => !!p?.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function readProject(archiveRoot: string, id: string): Promise<Project | null> {
    return readJsonSafe<Project>(join(projectsRoot(archiveRoot), `${id}.json`));
}

/** tmp + rename:侧栏每几秒读一次,不能读到半截文件 */
export function saveProject(archiveRoot: string, p: Project): void {
    const root = projectsRoot(archiveRoot);
    mkdirSync(root, { recursive: true });
    const tmp = join(root, `.${p.id}.json.tmp`);
    writeFileSync(tmp, JSON.stringify(p, null, 2) + '\n', 'utf8');
    renameSync(tmp, join(root, `${p.id}.json`));
}

/** 只删项目记录;issue 的产物目录不动 */
export function deleteProject(archiveRoot: string, id: string): void {
    rmSync(join(projectsRoot(archiveRoot), `${id}.json`), { force: true });
}

// 同一进程内串行化读-改-写(实现在 project-lock.ts,草稿也用同一把锁)
export { withProjectLock } from './project-lock.js';

/** issue 标题:描述/链接的第一行 */
export function issueTitle(issueUrl: string): string {
    const first = issueUrl.split('\n').map((s) => s.trim()).find(Boolean) ?? issueUrl;
    return first.length > 80 ? `${first.slice(0, 80)}…` : first;
}

export async function projectOfIssue(archiveRoot: string, issueId: string): Promise<Project | null> {
    return (await listProjects(archiveRoot)).find((p) => p.issues.some((i) => i.id === issueId)) ?? null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
// 模型名会进子进程环境变量与 CLI 参数(不过 shell),仍限制成常见字符
export const MODEL_RE = /^[A-Za-z0-9._:/ -]{1,80}$/;

/** 左栏改标题:去掉换行与首尾空白,1–80 字;不合法返回 null */
export function cleanTitle(raw: unknown): string | null {
    const t = typeof raw === 'string' ? raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
    return t && [...t].length <= 80 ? t : null;
}
// 仓库地址 / 基线会作为 git 参数:禁止以 - 开头(防被当成选项)、禁止空白
const REPO_RE = /^[^\s-][^\s]{0,499}$/;
const REF_RE = /^[\w./][\w./-]{0,99}$/;

/** 目录校验:绝对路径、存在、是目录、可读;返回 realpath(同一目录的不同写法归一,用于去重)。 */
export function checkDir(raw: string): { dir?: string; error?: string } {
    if (!raw) return { error: 'Enter a directory' };
    if (!isAbsolute(raw)) return { error: 'The directory must be an absolute path on the server (starting with /)' };
    if (raw.length > 500 || /[\0\n]/.test(raw)) return { error: 'Invalid directory path' };
    let real: string;
    try { real = realpathSync(raw); } catch { return { error: `Directory not found: ${raw}` }; }
    try { if (!statSync(real).isDirectory()) return { error: `Not a directory: ${raw}` }; } catch { return { error: `Cannot read: ${raw}` }; }
    try { accessSync(real, fsc.R_OK | fsc.X_OK); } catch { return { error: `No read permission: ${raw}` }; }
    return { dir: real };
}

/** 暴露模式(非 loopback 且无鉴权)下,可写 agent 等于远程执行:显式配了 EVO_DIR_ALLOW_ROOTS 才限根;
 *  没配 = 所有目录都能打开(用户明确要求;控制台只应放可信内网) */
export function dirAllowed(dir: string, exposed: boolean, roots = process.env.EVO_DIR_ALLOW_ROOTS ?? ''): string | null {
    if (!exposed) return null;
    const list = roots.split(',').map((r) => r.trim()).filter(Boolean);
    if (!list.length) return null;
    const ok = list.some((r) => { const rr = (() => { try { return realpathSync(r); } catch { return r; } })(); return dir === rr || dir.startsWith(rr + sep); });
    return ok ? null : `Only directories under these roots can be opened: ${list.join(', ')}`;
}

/** 校验并规整表单。existing 给了就是编辑:保留 id、issues、createdAt 和已有仓的 id。
 *  给了 dir(或编辑的是目录项目)= 目录项目:不要求代码仓,名称缺省取目录名;dir 建好后不可改。 */
export function parseProject(b: Record<string, unknown>, existing?: Project): { project?: Project; errors: string[] } {
    const errors: string[] = [];
    let dir = existing?.dir;
    if (!existing && str(b.dir)) {
        const c = checkDir(str(b.dir));
        if (c.error) errors.push(c.error); else dir = c.dir;
    }
    const isDir = !!dir || (!existing && !!str(b.dir));
    const name = str(b.name) || (dir ? basename(dir) || dir : '');
    if (!name) errors.push('Project name cannot be empty');
    else if (name.length > 60) errors.push('Project name must be at most 60 characters');
    const codingAgent = str(b.codingAgent);
    if (!CODING_AGENTS.some((a) => a.id === codingAgent)) errors.push(`Unknown coding agent: ${codingAgent || '(empty)'}`);
    const model = str(b.model);
    if (model && !MODEL_RE.test(model)) errors.push('Model name may only contain letters, digits, spaces and . _ : / -');
    const rawRepos = Array.isArray(b.repos) ? (b.repos as Array<Record<string, unknown>>) : [];
    if (!rawRepos.length && !isDir) errors.push('At least one repository is required');
    if (rawRepos.length > 20) errors.push('At most 20 repositories are allowed');
    const repos: ProjectRepo[] = rawRepos.slice(0, 20).map((r, i) => {
        const n = `Repository ${i + 1}`;
        const url = str(r.url);
        if (!REPO_RE.test(url)) errors.push(`${n}: the URL cannot be empty, contain whitespace, or start with -`);
        const baseCommit = str(r.baseCommit);
        if (baseCommit && !REF_RE.test(baseCommit)) errors.push(`${n}: the baseline must be a branch name or commit`);
        const testCmd = str(r.testCmd);
        const regressionCmd = str(r.regressionCmd);
        const buildCmd = str(r.buildCmd);
        for (const p of testCmd ? lintTestCmd(testCmd) : []) errors.push(`${n} test command: ${p}`);
        for (const p of regressionCmd ? lintTestCmd(regressionCmd) : []) errors.push(`${n} regression command: ${p}`);
        if ([testCmd, regressionCmd, buildCmd].some((c) => c.length > 2000)) errors.push(`${n}: commands must be at most 2000 characters`);
        const keepId = str(r.id);
        const id = existing?.repos.some((x) => x.id === keepId) ? keepId : newId('r');
        return {
            id, url,
            ...(baseCommit ? { baseCommit } : {}),
            ...(buildCmd ? { buildCmd } : {}),
            ...(testCmd ? { testCmd } : {}),
            ...(regressionCmd ? { regressionCmd } : {}),
        };
    });
    if (existing) {
        const used = new Set(existing.issues.map((i) => i.repoId));
        for (const r of existing.repos) {
            if (used.has(r.id) && !repos.some((x) => x.id === r.id)) errors.push(`Repository ${r.url} still has tasks and cannot be removed`);
        }
    }
    if (errors.length) return { errors };
    const now = new Date().toISOString();
    return {
        errors,
        project: {
            id: existing?.id ?? newId('p'),
            name, codingAgent,
            ...(model ? { model } : {}),
            ...(dir ? { dir } : {}),
            repos,
            issues: existing?.issues ?? [],
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        },
    };
}

/**
 * issue 的粗粒度状态,侧栏用。结论看 verdict.json。
 * 草稿阶段(判断中 / 对话中)排在结论之前:停在问题分析的任务转成对话后,旧 verdict 还在,但当前在对话。
 * 开源版没有作业队列 / 运行器,不再有"在跑 / 排队"两种状态。
 */
export async function issueStatus(archiveRoot: string, id: string, kind?: 'chat'): Promise<IssueStatus> {
    if (kind === 'chat') {
        // 目录对话:跑过默认代码 iter 才会有结论;否则就是一段对话
        const v = await readJsonSafe<{ verdict?: string }>(join(archiveRoot, 'reports', id, 'verdict.json'));
        return v?.verdict === 'fixed' ? 'fixed' : v?.verdict ? 'needs_human' : 'chat';
    }
    const ds = draftStatus(await readDraft(archiveRoot, id));
    if (ds) return ds;
    const v = await readJsonSafe<{ verdict?: string }>(join(archiveRoot, 'reports', id, 'verdict.json'));
    if (v?.verdict === 'fixed') return 'fixed';
    if (v?.verdict) return 'needs_human';
    return 'interrupted';
}

// ── issue 的产物树(右栏「文件」) ──

export const ISSUE_ROOTS = ['reports', 'logs', 'diffs', 'tests'] as const;
export type IssueRoot = (typeof ISSUE_ROOTS)[number];
export interface TreeEntry { root: IssueRoot; path: string; size: number; mtimeMs: number }

const TREE_MAX = 3000;

export async function issueTree(archiveRoot: string, issueId: string): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
    const entries: TreeEntry[] = [];
    let truncated = false;
    const walk = async (root: IssueRoot, base: string, rel: string, depth: number): Promise<void> => {
        if (depth > 8) return;
        const items = await readdir(join(base, rel), { withFileTypes: true }).catch(() => []);
        for (const it of items.sort((a, b) => a.name.localeCompare(b.name))) {
            if (entries.length >= TREE_MAX) { truncated = true; return; }
            const p = rel ? `${rel}/${it.name}` : it.name;
            if (it.isDirectory()) await walk(root, base, p, depth + 1);
            else if (it.isFile()) {
                const st = await stat(join(base, p)).catch(() => null);
                if (st) entries.push({ root, path: p, size: st.size, mtimeMs: st.mtimeMs });
            }
        }
    };
    for (const root of ISSUE_ROOTS) await walk(root, join(archiveRoot, root, issueId), '', 0);
    return { entries, truncated };
}
