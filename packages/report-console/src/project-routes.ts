// 项目接口:单页工作台左栏的「项目 → issue」两级目录,以及右栏的产物树。
import { loadEnv } from '@assayer/shared';
import { join } from 'node:path';
import type { ConsoleConfig } from './config.js';
import { json, route } from './router.js';
import { jsonBody, SAFE_ID } from './api.js';
import { cardOf, writeDraft } from './draft.js';
import { beginDraft, draftFromStopped, newDraft, startDraft } from './draft-flow.js';
import { CODING_AGENTS } from './config.js';
import {
    checkDir, cleanTitle, deleteProject, dirAllowed, issueStatus, MODEL_RE, issueTitle, issueTree, listProjects, nextDatedId, parseProject, readProject, saveProject, withProjectLock,
    type Project,
} from './projects.js';
import { getHub, guard, uploadInto } from './decide/routes.js';

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');


/** 侧栏用的粗粒度状态:只看草稿与产物(开源版没有作业队列 / 运行器) */
async function withStatus(cfg: ConsoleConfig, p: Project): Promise<Project & { issues: Array<Project['issues'][number] & { status: string }> }> {
    const issues = await Promise.all(p.issues.map(async (i) => ({ ...i, status: await issueStatus(cfg.archiveRoot, i.id, i.kind) })));
    return { ...p, issues };
}

function pidOf(m: RegExpExecArray): string | null {
    const id = decodeURIComponent(m[1]!);
    return SAFE_ID.test(id) ? id : null;
}

export function registerProjectRoutes(): void {
    route('GET', /^\/api\/projects$/, async (_req, res, cfg) => {
        const projects = await Promise.all((await listProjects(cfg.archiveRoot)).map((p) => withStatus(cfg, p)));
        json(res, {
            projects,
            codingAgents: CODING_AGENTS,
            defaults: { codingAgent: cfg.codingAgent, model: loadEnv().MAIN_MODEL },
        });
    });

    route('POST', /^\/api\/projects$/, async (req, res, cfg) => {
        const b = await jsonBody(req);
        // 目录项目:打开目录。校验 + 暴露限制 + 去重(同一目录已有项目就直接跳过去)
        if (str(b.dir)) {
            const c = checkDir(str(b.dir));
            if (c.error || !c.dir) { json(res, { ok: false, message: c.error ?? 'Invalid directory' }, 400); return; }
            const denied = dirAllowed(c.dir, cfg.exposed);
            if (denied) { json(res, { ok: false, message: denied }, 403); return; }
            const same = (await listProjects(cfg.archiveRoot)).find((p) => p.dir === c.dir);
            if (same) { json(res, { ok: true, project: same, exists: true, message: `This directory is already open (project ${same.name})` }); return; }
        }
        const { project, errors } = parseProject(b);
        if (!project) { json(res, { ok: false, message: errors.join('; ') }, 400); return; }
        saveProject(cfg.archiveRoot, project);
        json(res, { ok: true, project });
    });

    route('POST', /^\/api\/projects\/([^/?]+)$/, async (req, res, cfg, m) => {
        const pid = pidOf(m);
        if (!pid) { json(res, { ok: false, message: 'Invalid project id' }, 400); return; }
        const b = await jsonBody(req);
        const out = await withProjectLock(async () => {
            const cur = await readProject(cfg.archiveRoot, pid);
            if (!cur) return { code: 404, body: { ok: false, message: 'Project not found' } };
            const { project, errors } = parseProject(b, cur);
            if (!project) return { code: 400, body: { ok: false, message: errors.join('; ') } };
            saveProject(cfg.archiveRoot, project);
            return { code: 200, body: { ok: true, project } };
        });
        json(res, out.body, out.code);
    });

    route('POST', /^\/api\/projects\/([^/?]+)\/delete$/, async (_req, res, cfg, m) => {
        const pid = pidOf(m);
        if (!pid) { json(res, { ok: false, message: 'Invalid project id' }, 400); return; }
        const out = await withProjectLock(async () => {
            const cur = await readProject(cfg.archiveRoot, pid);
            if (!cur) return { code: 404, body: { ok: false, message: 'Project not found' } };
            deleteProject(cfg.archiveRoot, pid);
            return { code: 200, body: { ok: true, message: `Deleted project ${cur.name} (task artifacts are kept under archive/reports)` } };
        });
        json(res, out.body, out.code);
    });

    // 在项目的某个仓下新建 issue:按项目设置起一条 S1 run
    route('POST', /^\/api\/projects\/([^/?]+)\/issues$/, async (req, res, cfg, m) => {
        const pid = pidOf(m);
        if (!pid) { json(res, { ok: false, message: 'Invalid project id' }, 400); return; }
        const b = await jsonBody(req);
        // 从 JSON 复制来的描述常带字面量 \n(没有真换行):还原,否则标题与正文都是一整行转义串
        const raw = str(b.issueUrl);
        const issueUrl = !raw.includes('\n') && /\\n/.test(raw) ? raw.replace(/\\r\\n|\\n/g, '\n') : raw;
        if (!issueUrl) { json(res, { ok: false, message: 'Enter an issue link or a problem / feature description' }, 400); return; }
        if (issueUrl.length > 20_000) { json(res, { ok: false, message: 'Description too long (20000 characters max)' }, 400); return; }
        const out = await withProjectLock(async () => {
            const p = await readProject(cfg.archiveRoot, pid);
            if (!p) return { code: 404, body: { ok: false, message: 'Project not found' } };
            const repo = p.repos.find((x) => x.id === str(b.repoId)) ?? (p.repos.length === 1 ? p.repos[0] : undefined);
            if (!repo) return { code: 400, body: { ok: false, message: 'Select a repository' } };
            // chat-before-run:先分配 id 并挂进项目(侧栏马上可见),后台分诊决定直接开跑还是先对话
            const issueId = nextDatedId(join(cfg.archiveRoot, 'reports'), 's1');
            const now = new Date().toISOString();
            const d = writeDraft(cfg.archiveRoot, newDraft(issueId, repo.id, issueUrl));
            saveProject(cfg.archiveRoot, { ...p, issues: [...p.issues, { id: issueId, repoId: repo.id, title: issueTitle(issueUrl), createdAt: now }], updatedAt: now });
            return { code: 200, body: { ok: true, issueId, message: `${issueId} created; assessing whether the task is clear` }, d, repo };
        });
        // 不能在项目锁里等:开跑(startDraft)自己也要拿这把锁
        if ('d' in out && out.d && out.repo) void beginDraft(cfg, out.d, out.repo);
        json(res, out.body, out.code);
    });

    // 目录项目下新建对话:登记对话(kind=chat)+ 开 dir 模式会话(第一句话一起发);不做分诊、不自动开跑
    route('POST', /^\/api\/projects\/([^/?]+)\/chats$/, async (req, res, cfg, m) => {
        const pid = pidOf(m);
        if (!pid) { json(res, { ok: false, message: 'Invalid project id' }, 400); return; }
        const b = await jsonBody(req);
        const raw = str(b.text).replace(/\\n/g, '\n');
        if (raw.length > 8000) { json(res, { ok: false, message: 'Message too long (8000 characters max)' }, 400); return; }
        const model = str(b.model);
        if (model && !MODEL_RE.test(model)) { json(res, { ok: false, message: 'Model name may only contain letters, digits, spaces and . _ : / -' }, 400); return; }
        const out = await withProjectLock(async () => {
            const p = await readProject(cfg.archiveRoot, pid);
            if (!p) return { code: 404, body: { ok: false, message: 'Project not found' } };
            if (!p.dir) return { code: 409, body: { ok: false, message: 'This is not a directory project; create a task under the project instead' } };
            const denied = dirAllowed(p.dir, cfg.exposed);
            if (denied) return { code: 403, body: { ok: false, message: denied } };
            const issueId = nextDatedId(join(cfg.archiveRoot, 'reports'), 's1');
            const now = new Date().toISOString();
            saveProject(cfg.archiveRoot, { ...p, issues: [...p.issues, { id: issueId, repoId: '', title: raw ? issueTitle(raw).slice(0, 40) : 'New chat', createdAt: now, kind: 'chat' }], updatedAt: now });
            return { code: 200, body: { ok: true, issueId } };
        });
        if (out.code !== 200) { json(res, out.body, out.code); return; }
        const issueId = (out.body as { issueId: string }).issueId;
        const h = getHub(cfg);
        if (!h) { json(res, { ok: true, issueId, message: 'Chat created, but the chat agent is unavailable (ONEAPI_API_KEY is not set or the exposure guard blocked it); the agent cannot respond' }); return; }
        const { dirStartOf } = await import('./dirchat.js');
        const dirStart = await dirStartOf(cfg, issueId, b.access === 'read' ? 'read' : 'write');
        const perm = b.perm === 'auto' ? 'auto' : b.perm === 'ask' ? 'ask' : undefined;
        const meta = await h.create(issueId, null, raw ? { text: raw } : undefined, undefined, dirStart ?? undefined, model || undefined, perm);
        // 带回会话与当前记录:前端据此先画好目标页再跳,不用等会话请求和对话流重放(第一轮是异步起的,user / turn_start 可能还没落盘)
        json(res, { ok: true, issueId, sid: meta.sid, session: meta, running: h.isRunning(meta.sid), entries: await h.transcript(issueId, meta.sid) });
    });

    // 目录项目上传文件(新对话页还没建会话时用):和 /api/decide/<id>/upload 同一个写文件函数
    route('POST', /^\/api\/projects\/([^/?]+)\/upload$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const pid = pidOf(m);
        if (!pid) { req.resume(); json(res, { ok: false, message: 'Invalid project id' }, 400); return; }
        const p = await readProject(cfg.archiveRoot, pid);
        if (!p?.dir) { req.resume(); json(res, { ok: false, message: p ? 'This is not a directory project' : 'Project not found' }, p ? 409 : 404); return; }
        await uploadInto(req, res, cfg, p.dir);
    });

    // 左栏改目录对话的标题
    route('POST', /^\/api\/projects\/([^/?]+)\/chats\/([^/?]+)\/rename$/, async (req, res, cfg, m) => {
        const pid = pidOf(m);
        const iid = decodeURIComponent(m[2]!);
        if (!pid || !SAFE_ID.test(iid)) { json(res, { ok: false, message: 'Invalid id' }, 400); return; }
        const title = cleanTitle((await jsonBody(req)).title);
        if (!title) { json(res, { ok: false, message: 'Title must be 1–80 characters' }, 400); return; }
        const out = await withProjectLock(async () => {
            const p = await readProject(cfg.archiveRoot, pid);
            if (!p) return { code: 404, body: { ok: false, message: 'Project not found' } };
            if (!p.issues.some((i) => i.id === iid && i.kind === 'chat')) return { code: 400, body: { ok: false, message: 'This is not a directory chat' } };
            saveProject(cfg.archiveRoot, { ...p, issues: p.issues.map((i) => (i.id === iid ? { ...i, title } : i)), updatedAt: new Date().toISOString() });
            return { code: 200, body: { ok: true, title } };
        });
        json(res, out.body, out.code);
    });

    // 删除目录对话:把 kind=chat 的对话从项目移除(产物目录保留在 archive/reports 下,和删项目一致)
    route('POST', /^\/api\/projects\/([^/?]+)\/chats\/([^/?]+)\/delete$/, async (_req, res, cfg, m) => {
        const pid = pidOf(m);
        const iid = decodeURIComponent(m[2]!);
        if (!pid || !SAFE_ID.test(iid)) { json(res, { ok: false, message: 'Invalid id' }, 400); return; }
        const out = await withProjectLock(async () => {
            const p = await readProject(cfg.archiveRoot, pid);
            if (!p) return { code: 404, body: { ok: false, message: 'Project not found' } };
            const issue = p.issues.find((i) => i.id === iid);
            if (!issue || issue.kind !== 'chat') return { code: 400, body: { ok: false, message: 'This is not a directory chat' } };
            saveProject(cfg.archiveRoot, { ...p, issues: p.issues.filter((i) => i.id !== iid), updatedAt: new Date().toISOString() });
            return { code: 200, body: { ok: true, message: 'Chat deleted (artifacts are kept under archive/reports)' } };
        });
        json(res, out.body, out.code);
    });

    // 草稿 → 流水线:{card} 按任务说明卡启动;{direct:true} 用原始描述直接开跑
    route('POST', /^\/api\/issue\/([^/?]+)\/start$/, async (req, res, cfg, m) => {
        const id = pidOf(m);
        if (!id) { json(res, { ok: false, message: 'Invalid id' }, 400); return; }
        const b = await jsonBody(req);
        const card = b.card === undefined ? null : cardOf(b.card);
        if (b.card !== undefined && !card) { json(res, { ok: false, message: 'The task card is missing a title or description' }, 400); return; }
        if (!card && b.direct !== true) { json(res, { ok: false, message: 'Provide a task card, or pass direct=true to start directly' }, 400); return; }
        const r = await startDraft(cfg, id, { card, by: card ? 'card' : 'direct', expect: ['triage', 'drafting'] });
        json(res, r.body, r.code);
    });

    // 停在问题分析的任务转成对话
    route('POST', /^\/api\/issue\/([^/?]+)\/draft$/, async (_req, res, cfg, m) => {
        const id = pidOf(m);
        if (!id) { json(res, { ok: false, message: 'Invalid id' }, 400); return; }
        const r = await draftFromStopped(cfg, id);
        json(res, r.body, r.code);
    });

    route('GET', /^\/api\/issue\/([^/?]+)\/tree$/, async (_req, res, cfg, m) => {
        const id = pidOf(m);
        if (!id) { json(res, { error: 'Invalid id' }, 400); return; }
        json(res, await issueTree(cfg.archiveRoot, id));
    });
}
