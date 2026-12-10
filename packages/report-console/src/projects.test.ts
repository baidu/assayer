import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConsoleConfig } from './config.js';
import { createConsoleServer } from './server.js';
import { issueStatus, issueTree, listProjects, parseProject, readProject, saveProject } from './projects.js';
import { composeTaskText, draftStatus, TRIAGE_STALE_MS, writeDraft } from './draft.js';
import { issueTitle } from './projects.js';

const repo = { url: 'https://github.com/jqlang/jq.git', testCmd: 'make check', buildCmd: 'make -j4' };

describe('parseProject', () => {
    it('Normalizes the form and generates an id', () => {
        const { project, errors } = parseProject({ name: ' jq ', codingAgent: 'codex', model: 'GLM-5.3', repos: [repo] });
        expect(errors).toEqual([]);
        expect(project!.name).toBe('jq');
        expect(project!.id).toMatch(/^p_[a-z0-9]+$/);
        expect(project!.repos[0]).toMatchObject({ url: repo.url, testCmd: 'make check', buildCmd: 'make -j4' });
        expect(project!.repos[0]!.id).toMatch(/^r_/);
        expect(project!.issues).toEqual([]);
    });

    it('Rejects missing fields, unknown agents, repositories and baselines starting with -, and test commands that swallow failures', () => {
        const { project, errors } = parseProject({
            name: '', codingAgent: 'x', model: 'a;b',
            repos: [{ url: '--upload-pack=x', baseCommit: '-x', testCmd: 'make check || true' }],
        });
        expect(project).toBeUndefined();
        expect(errors.join('\n')).toMatch(/Project name cannot be empty/);
        expect(errors.join('\n')).toMatch(/Unknown coding agent/);
        expect(errors.join('\n')).toMatch(/Model name/);
        expect(errors.join('\n')).toMatch(/Repository 1: the URL/);
        expect(errors.join('\n')).toMatch(/baseline/);
        expect(errors.join('\n')).toMatch(/test command/);
        expect(parseProject({ name: 'x', codingAgent: 'codex', repos: [] }).errors).toContain('At least one repository is required');
    });

    it('Keeps id / issues / repository ids when editing; a repository with issues cannot be removed', () => {
        const base = parseProject({ name: 'a', codingAgent: 'codex', repos: [repo, { url: '/data/repo2' }] }).project!;
        const used = { ...base, issues: [{ id: 's1_1', repoId: base.repos[1]!.id, title: 't', createdAt: base.createdAt }] };
        const kept = parseProject({ name: 'b', codingAgent: 'claude-code', repos: used.repos }, used).project!;
        expect(kept.id).toBe(base.id);
        expect(kept.repos.map((r) => r.id)).toEqual(base.repos.map((r) => r.id));
        expect(kept.issues).toHaveLength(1);
        const dropped = parseProject({ name: 'b', codingAgent: 'codex', repos: [used.repos[0]] }, used);
        expect(dropped.errors.join()).toMatch(/still has tasks and cannot be removed/);
    });
});

describe('Issue status and the artifact tree', () => {
    it('Status: draft stage > verdict; there is no job queue, so no more running / queued', async () => {
        const root = await mkdtemp(join(tmpdir(), 'proj-'));
        await mkdir(join(root, 'reports', 'a'), { recursive: true });
        await mkdir(join(root, 'reports', 'b'), { recursive: true });
        await writeFile(join(root, 'reports', 'a', 'verdict.json'), '{"verdict":"fixed"}');
        await writeFile(join(root, 'reports', 'b', 'verdict.json'), '{"verdict":"needsHuman"}');
        expect(await issueStatus(root, 'a')).toBe('fixed');
        expect(await issueStatus(root, 'b')).toBe('needs_human');
        expect(await issueStatus(root, 'c')).toBe('interrupted');
    });

    it('Draft stage: judging / chatting take priority over the verdict; a timed-out judgment counts as chatting; once started, the verdict is used', async () => {
        const root = await mkdtemp(join(tmpdir(), 'proj-'));
        const base = { repoId: 'r', text: 't', createdAt: '2026-01-01T00:00:00Z', updatedAt: '' };
        writeDraft(root, { ...base, issueId: 'd1', state: 'triage' });
        writeDraft(root, { ...base, issueId: 'd2', state: 'drafting' });
        await writeFile(join(root, 'reports', 'd2', 'verdict.json'), '{"verdict":"needsHuman"}');
        writeDraft(root, { ...base, issueId: 'd3', state: 'started' });
        await writeFile(join(root, 'reports', 'd3', 'verdict.json'), '{"verdict":"fixed"}');
        expect(await issueStatus(root, 'd1')).toBe('triage');
        expect(await issueStatus(root, 'd2')).toBe('drafting');
        expect(await issueStatus(root, 'd3')).toBe('fixed');
        expect(draftStatus({ ...base, issueId: 'x', state: 'triage', updatedAt: new Date(Date.now() - TRIAGE_STALE_MS - 1).toISOString() })).toBe('drafting');
    });

    it('The artifact tree covers reports / logs / diffs / tests, with paths relative to their own roots', async () => {
        const root = await mkdtemp(join(tmpdir(), 'proj-'));
        await mkdir(join(root, 'reports', 'i', 'decision', 's'), { recursive: true });
        await mkdir(join(root, 'logs', 'i', 'rounds', 'stages'), { recursive: true });
        await mkdir(join(root, 'diffs', 'i'), { recursive: true });
        await writeFile(join(root, 'reports', 'i', '01-data-analysis.json'), '{}');
        await writeFile(join(root, 'reports', 'i', 'decision', 's', 'session.json'), '{}');
        await writeFile(join(root, 'logs', 'i', 'rounds', 'stages', 'stage-A.json'), '{}');
        await writeFile(join(root, 'diffs', 'i', 'n_1.patch'), 'diff');
        const t = await issueTree(root, 'i');
        expect(t.truncated).toBe(false);
        expect(t.entries.map((e) => `${e.root}:${e.path}`)).toEqual([
            'reports:01-data-analysis.json', 'reports:decision/s/session.json',
            'logs:rounds/stages/stage-A.json', 'diffs:n_1.patch',
        ]);
    });

    it('The issue title is the first line, truncated', () => {
        expect(issueTitle('\n  Fix slot overflow \nDetailed description')).toBe('Fix slot overflow');
        expect(issueTitle('x'.repeat(100))).toHaveLength(81);
    });
});

describe('Project HTTP', () => {
    let stop: (() => void) | null = null;
    afterEach(() => { stop?.(); stop = null; });

    async function boot(): Promise<{ base: string; root: string }> {
        const root = await mkdtemp(join(tmpdir(), 'proj-http-'));
        const cfg = { host: '127.0.0.1', port: 0, exposed: false, archiveRoot: root, analysisRoot: join(root, 'analysis'), requestsRoot: join(root, 'requests'), repoRoot: root, webDistDir: root, ns: 't', codingAgent: 'codex' } as unknown as ConsoleConfig;
        const srv = createConsoleServer(cfg);
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
        stop = () => { srv.closeAllConnections(); srv.close(); };
        return { base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, root };
    }
    const post = (url: string, body: unknown): Promise<Response> => fetch(url, { method: 'POST', body: JSON.stringify(body) });

    it('Create → edit → list → delete', async () => {
        const s = await boot();
        const created = await (await post(`${s.base}/api/projects`, { name: 'jq', codingAgent: 'codex', repos: [repo] })).json() as { project: { id: string } };
        const pid = created.project.id;
        expect((await post(`${s.base}/api/projects/${pid}`, { name: 'jq2', codingAgent: 'claude-code', repos: [repo] })).status).toBe(200);
        const list = await (await fetch(`${s.base}/api/projects`)).json() as { projects: Array<{ name: string; codingAgent: string }>; defaults: { codingAgent: string } };
        expect(list.projects.map((p) => [p.name, p.codingAgent])).toEqual([['jq2', 'claude-code']]);
        expect(list.defaults.codingAgent).toBe('codex');
        expect((await post(`${s.base}/api/projects`, { name: '', repos: [] })).status).toBe(400);
        expect((await post(`${s.base}/api/projects/nope`, { name: 'x', codingAgent: 'codex', repos: [repo] })).status).toBe(404);
        expect((await post(`${s.base}/api/projects/${pid}/delete`, {})).status).toBe(200);
        expect(await listProjects(s.root)).toEqual([]);
    });

    it('Creating an issue requires a description and a valid repository; the artifact tree and the root parameter prevent path traversal', async () => {
        const s = await boot();
        const p = parseProject({ name: 'jq', codingAgent: 'codex', repos: [repo, { url: '/data/r2' }] }).project!;
        saveProject(s.root, p);
        expect((await post(`${s.base}/api/projects/${p.id}/issues`, { repoId: p.repos[0]!.id, issueUrl: ' ' })).status).toBe(400);
        expect((await post(`${s.base}/api/projects/${p.id}/issues`, { repoId: 'r_nope', issueUrl: 'x' })).status).toBe(400);
        expect((await fetch(`${s.base}/api/issue/..%2Fx/tree`)).status).toBe(400);
        await mkdir(join(s.root, 'diffs', 'i'), { recursive: true });
        await writeFile(join(s.root, 'diffs', 'i', 'n_1.patch'), 'diff --git');
        const f = await (await fetch(`${s.base}/api/file?kind=issue&id=i&root=diffs&path=n_1.patch`)).json() as { text: string };
        expect(f.text).toBe('diff --git');
        expect((await fetch(`${s.base}/api/file?kind=issue&id=i&root=etc&path=passwd`)).status).toBe(400);
        expect((await fetch(`${s.base}/api/file?kind=issue&id=i&root=diffs&path=../../x`)).status).toBe(400);
    });

    it('Directory project file upload: written to the top level of the directory, duplicates renamed; invalid name 400; 409 for repository projects; 404 when absent', async () => {
        const s = await boot();
        const d = await mkdtemp(join(tmpdir(), 'upldir-'));
        const p = parseProject({ dir: d, codingAgent: 'codex' }).project!;
        saveProject(s.root, p);
        const up = (pid: string, name: string, body: string): Promise<Response> => fetch(`${s.base}/api/projects/${pid}/upload?name=${encodeURIComponent(name)}`, { method: 'POST', body });
        const r1 = await (await up(p.id, 'Screenshot.png', 'PNG')).json() as { ok: boolean; name: string };
        expect(r1).toMatchObject({ ok: true, name: 'Screenshot.png' });
        expect((await (await up(p.id, 'Screenshot.png', 'PNG2')).json() as { name: string }).name).toBe('Screenshot (1).png');
        expect((await up(p.id, '.env', 'x')).status).toBe(400);
        expect((await up(p.id, '../x.txt', 'x')).status).toBe(200);   // only the last path segment is taken and it lands in the directory
        const { readdir } = await import('node:fs/promises');
        expect((await readdir(p.dir!)).sort()).toEqual(['Screenshot (1).png', 'Screenshot.png', 'x.txt']);   // default sort: uppercase before lowercase
        const repoP = parseProject({ name: 'r', codingAgent: 'codex', repos: [repo] }).project!;
        saveProject(s.root, repoP);
        expect((await up(repoP.id, 'a.txt', 'x')).status).toBe(409);
        expect((await up('p_nope', 'a.txt', 'x')).status).toBe(404);
    });

    it('Renaming a directory chat: line breaks removed, 1–80 characters; 400 for non-chat issues', async () => {
        const s = await boot();
        const d = await mkdtemp(join(tmpdir(), 'rndir-'));
        const p0 = parseProject({ dir: d, codingAgent: 'codex' }).project!;
        const p = { ...p0, issues: [{ id: 'c1', repoId: '', title: 'New chat', createdAt: '', kind: 'chat' as const }, { id: 'i1', repoId: 'r', title: 'x', createdAt: '' }] };
        saveProject(s.root, p);
        expect((await post(`${s.base}/api/projects/${p.id}/chats/c1/rename`, { title: '  Research\nimage fix  ' })).status).toBe(200);
        expect((await readProject(s.root, p.id))!.issues.find((i) => i.id === 'c1')!.title).toBe('Research image fix');
        expect((await post(`${s.base}/api/projects/${p.id}/chats/c1/rename`, { title: '' })).status).toBe(400);
        expect((await post(`${s.base}/api/projects/${p.id}/chats/c1/rename`, { title: 'x'.repeat(81) })).status).toBe(400);
        expect((await post(`${s.base}/api/projects/${p.id}/chats/i1/rename`, { title: 'y' })).status).toBe(400);
    });

    it('Opening files in a directory chat with root=dir: relative paths resolve against the project directory; absolute paths are allowed only under the project directory / repository iters / run artifacts', async () => {
        const s = await boot();
        const d = await mkdtemp(join(tmpdir(), 'filedir-'));
        await writeFile(join(d, 'a.txt'), 'proj');
        await mkdir(join(s.root, 'iters', 'v3'), { recursive: true });
        await writeFile(join(s.root, 'iters', 'v3', 'p.md'), 'iter-layer');
        const p0 = parseProject({ dir: d, codingAgent: 'codex' }).project!;
        saveProject(s.root, { ...p0, issues: [{ id: 'c9', repoId: '', title: 't', createdAt: '', kind: 'chat' as const }] });
        const get = (path: string): Promise<Response> => fetch(`${s.base}/api/file?kind=issue&id=c9&root=dir&path=${encodeURIComponent(path)}`);
        expect(((await (await get('a.txt')).json()) as { text: string }).text).toBe('proj');
        const { realpath } = await import('node:fs/promises');
        expect(((await (await get(join(await realpath(s.root), 'iters/v3/p.md'))).json()) as { text: string }).text).toBe('iter-layer');
        expect((await get('/etc/passwd')).status).toBe(404);
        expect((await get('../x')).status).toBe(400);
    });

        // a valid request would really start the decision agent (reading the gateway key from the repo .env); only validation is tested here
    it('Creating a chat in a directory project: invalid model name 400, the chat is not registered', async () => {
        const s = await boot();
        const d = await mkdtemp(join(tmpdir(), 'chatdir-'));
        const p = parseProject({ dir: d, codingAgent: 'codex' }).project!;
        saveProject(s.root, p);
        expect((await post(`${s.base}/api/projects/${p.id}/chats`, { text: 'hi', model: 'bad;rm -rf' })).status).toBe(400);
        expect((await readProject(s.root, p.id))!.issues).toEqual([]);
    });

    it('Draft start endpoint: incomplete parameters 400; no draft / already started 409; only a task stalled at problem analysis can be turned into a chat; the browse root can preview the checked-out source', async () => {
        const s = await boot();
        expect((await post(`${s.base}/api/issue/d1/start`, {})).status).toBe(400);
        expect((await post(`${s.base}/api/issue/d1/start`, { card: { title: 't' } })).status).toBe(400);
        expect((await post(`${s.base}/api/issue/d1/start`, { direct: true })).status).toBe(409);
        writeDraft(s.root, { issueId: 'd1', repoId: 'r', text: 'x', state: 'started', createdAt: '', updatedAt: '' });
        expect((await post(`${s.base}/api/issue/d1/start`, { direct: true })).status).toBe(409);
        expect([404, 503]).toContain((await post(`${s.base}/api/issue/nope/draft`, {})).status);
        await mkdir(join(s.root, 'browse', 'd1', 'repo', 'lib'), { recursive: true });
        await writeFile(join(s.root, 'browse', 'd1', 'repo', 'lib', 'a.js'), 'x = 1');
        const f = await (await fetch(`${s.base}/api/file?kind=issue&id=d1&root=browse&path=repo/lib/a.js`)).json() as { text: string };
        expect(f.text).toBe('x = 1');
        // symlinks inside a third-party repo must not point out of the checkout directory
        await writeFile(join(s.root, 'secret.env'), 'TOKEN=1');
        await symlink(join(s.root, 'secret.env'), join(s.root, 'browse', 'd1', 'repo', 'leak'));
        expect((await fetch(`${s.base}/api/file?kind=issue&id=d1&root=browse&path=repo/leak`)).status).toBe(400);
        // the draft stage is now reflected by issue.status from /api/projects (GET /api/issue/:id was removed together with the pipeline scheduling layer)
        saveProject(s.root, { ...parseProject({ name: 'jq', codingAgent: 'codex', repos: [repo] }).project!, issues: [{ id: 'd1', repoId: 'r', title: 'x', createdAt: '' }] });
        const d = await (await fetch(`${s.base}/api/projects`)).json() as { projects: Array<{ issues: Array<{ id: string; status: string }> }> };
        expect(d.projects[0]!.issues[0]).toMatchObject({ id: 'd1', status: 'interrupted' });
    });
});

describe('composeTaskText', () => {
    it('Without a card the original description is used; with a card it assembles title / description / numbered acceptance criteria / related files, with the original description appended', () => {
        expect(composeTaskText('Original text', null)).toBe('Original text');
        const t = composeTaskText('See what is missing', { title: 'res.links supports arrays', description: 'Multiple links with the same rel', acceptance: ['Passing an array generates multiple entries', 'String form unchanged'], files: ['lib/response.js'] });
        expect(t).toBe('res.links supports arrays\n\nMultiple links with the same rel\n\nAcceptance criteria:\n1. Passing an array generates multiple entries\n2. String form unchanged\n\nRelated files: lib/response.js\n\n(Original description)\nSee what is missing');
    });
});

describe('Directory projects (open-dir-project)', () => {
    it('With dir a repository is not required; the name defaults to the directory name', async () => {
        const d = await mkdtemp(join(tmpdir(), 'projdir-'));
        const { project, errors } = parseProject({ dir: d, codingAgent: 'codex' });
        expect(errors).toEqual([]);
        expect(project!.dir).toBe(await (await import('node:fs/promises')).realpath(d));
        expect(project!.name).toBe((await import('node:path')).basename(project!.dir!));
        expect(project!.repos).toEqual([]);
    });
    it('Nonexistent directory / relative path / a file are all rejected', async () => {
        expect((parseProject({ dir: 'relative/path', codingAgent: 'codex' }).errors[0] ?? '').includes('absolute path')).toBe(true);
        expect((parseProject({ dir: '/nonexistent/xyz', codingAgent: 'codex' }).errors[0] ?? '').includes('not found')).toBe(true);
        const f = await mkdtemp(join(tmpdir(), 'projfile-'));
        const p = join(f, 'a.txt');
        await writeFile(p, 'x');
        expect((parseProject({ dir: p, codingAgent: 'codex' }).errors[0] ?? '').includes('Not a directory')).toBe(true);
    });
    it('Two spellings of the same directory are normalized (dedup relies on realpath); in exposed mode it must lie under an allowed root', async () => {
        const root = await mkdtemp(join(tmpdir(), 'allowroot-'));
        const sub = await mkdir(join(root, 'sub'), { recursive: true }).then(() => join(root, 'sub'));
        const real = await (await import('node:fs/promises')).realpath(sub);
        expect(parseProject({ dir: sub, codingAgent: 'codex' }).project!.dir).toBe(real);
        const { dirAllowed } = await import('./projects.js');
        expect(dirAllowed(real, false)).toBeNull();
        expect((dirAllowed(real, true, root) ?? '').length > 0).toBe(false);
        // EVO_DIR_ALLOW_ROOTS not set = no root restriction (the user explicitly asked that every directory be selectable; the console should only sit on a trusted intranet)
        expect(dirAllowed(real, true, '')).toBeNull();
        expect((dirAllowed('/etc', true, root) ?? '').length > 0).toBe(true);
    });
    it('Chat status: pipeline never run = chat, verdict fixed = fixed', async () => {
        const r = await mkdtemp(join(tmpdir(), 'st-'));
        await mkdir(join(r, 'reports', 'a'), { recursive: true });
        expect(await issueStatus(r, 'a', 'chat')).toBe('chat');
        await writeFile(join(r, 'reports', 'a', 'verdict.json'), JSON.stringify({ verdict: 'fixed' }));
        expect(await issueStatus(r, 'a', 'chat')).toBe('fixed');
        await writeFile(join(r, 'reports', 'a', 'verdict.json'), JSON.stringify({ verdict: 'needs_human' }));
        expect(await issueStatus(r, 'a', 'chat')).toBe('needs_human');
    });
});
