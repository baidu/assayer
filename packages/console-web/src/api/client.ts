import { tr } from '../i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FsFileEntry, IssueDetail, Project, ProjectsView, TreeEntry } from './types';
import type { Entry, SessionMeta, TaskCard } from './decide';

// 相对路径即可:生产由 report-console 同源托管(SPA 在 /,API 在 /api/);
// 开发时 Vite 把 /api 代理回控制台服务(见 vite.config.ts)。
const BASE = '/api';

/** 单次 API 请求的上限:超过就当连接被占满 / 服务没响应,抛错而不是永远挂着(模型探测冷启动要 1–2 分钟,给足余量) */
const REQ_TIMEOUT_MS = 300_000;
export async function req<T>(path: string, init?: RequestInit): Promise<T> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), REQ_TIMEOUT_MS);
    try {
    const res = await fetch(BASE + path, {
        headers: { 'content-type': 'application/json' },
        ...init,
        signal: init?.signal ?? ac.signal,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
        const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
        throw Object.assign(new Error(String(msg)), { status: res.status });
    }
    return data as T;
    } catch (e) {
        if (ac.signal.aborted) throw new Error(tr('No response from {0} after {1}s. The console may be busy or restarting. Try again later.', path.split('?')[0], REQ_TIMEOUT_MS / 1000));
        throw e;
    } finally { clearTimeout(timer); }
}

const post = <T>(path: string, body: unknown): Promise<T> => req<T>(path, { method: 'POST', body: JSON.stringify(body) });
const enc = encodeURIComponent;

/** 让工作台立刻重拉项目列表的全局事件(续跑等操作改变了 issue 状态时派发) */
export const REFRESH_EVENT = 'assayer:refresh';

export interface ActionResult { ok: boolean; message: string }

export const api = {
    projects: () => req<ProjectsView>('/projects'),
    createProject: (body: unknown) => post<{ ok: boolean; project: Project; exists?: boolean; message?: string }>('/projects', body),
    updateProject: (pid: string, body: unknown) => post<{ ok: boolean; project: Project }>(`/projects/${enc(pid)}`, body),
    deleteProject: (pid: string) => post<ActionResult>(`/projects/${enc(pid)}/delete`, {}),
    createIssue: (pid: string, body: { repoId: string; issueUrl: string }) => post<ActionResult & { issueId?: string }>(`/projects/${enc(pid)}/issues`, body),
    /** 目录项目:新建对话(第一句话与权限档一起发),返回 issueId + 会话 sid */
    /** 返回里带会话与当前记录(新服务端),前端据此先画好目标页再跳;决策工位不可用时只有 issueId + message */
    createChat: (pid: string, text?: string, access?: 'write' | 'read', model?: string, perm?: 'ask' | 'auto') =>
        post<{ ok: boolean; issueId: string; sid?: string; message?: string; session?: SessionMeta; entries?: Entry[] }>(`/projects/${enc(pid)}/chats`, { ...(text ? { text } : {}), ...(access ? { access } : {}), ...(model ? { model } : {}), ...(perm ? { perm } : {}) }),
    /** 删除目录对话 */
    /** 左栏改目录对话的标题(1–80 字) */
    renameChat: (pid: string, iid: string, title: string) => post<{ ok: boolean; title: string }>(`/projects/${enc(pid)}/chats/${enc(iid)}/rename`, { title }),
    deleteChat: (pid: string, iid: string) => post<ActionResult>(`/projects/${enc(pid)}/chats/${enc(iid)}/delete`, {}),
    /** Legacy-pipeline issue detail. This build has no such endpoint (repository tasks run through iters), so a 404 means "no legacy data". */
    issue: async (id: string): Promise<IssueDetail | null> => {
        try { return await req<IssueDetail>(`/issue/${enc(id)}`); }
        catch (e) { if ((e as { status?: number }).status === 404) return null; throw e; }
    },
    tree: (id: string) => req<{ entries: TreeEntry[]; truncated: boolean }>(`/issue/${enc(id)}/tree`),
    resume: (id: string, body: Record<string, unknown>) => post<ActionResult>(`/issue/${enc(id)}/resume`, body),
    /** 草稿 → 流水线:按任务说明卡启动,或用原始描述直接开跑 */
    startDraft: (id: string, body: { card: TaskCard } | { direct: true }) => post<ActionResult>(`/issue/${enc(id)}/start`, body),
    /** 停在问题分析的任务转成开跑前对话 */
    toDraft: (id: string) => post<ActionResult>(`/issue/${enc(id)}/draft`, {}),
    stop: (id: string) => post<ActionResult>(`/issue/${enc(id)}/stop`, {}),
    logs: (kind: string, id: string, tail = 400) => req<{ text: string }>(`/logs?kind=${enc(kind)}&id=${enc(id)}&tail=${tail}`),
    /** 目录选择弹窗(open-dir-project):列出服务器上可打开的目录 */
    fs: {
        roots: () => req<{ default: string }>('/fs/roots'),
        // opts.files:连普通文件一起列(目录对话右栏「项目目录」),条目标出哪些是图片
        list: (path: string, opts?: { files?: boolean }) => req<{ path: string; parent: string | null; dirs: { name: string; path: string }[]; files?: FsFileEntry[]; truncated: boolean }>(`/fs/list?path=${enc(path)}${opts?.files ? '&files=1' : ''}`),
    },
};

export interface AsyncState<T> {
    data: T | null;
    error: string | null;
    loading: boolean;
    reload: () => void;
}

/** 一次性拉取 + 手动 reload。 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): AsyncState<T> {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [nonce, setNonce] = useState(0);
    const fnRef = useRef(fn);
    fnRef.current = fn;

    useEffect(() => {
        let alive = true;
        setLoading(true);
        fnRef
            .current()
            .then((d) => alive && (setData(d), setError(null)))
            .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
            .finally(() => alive && setLoading(false));
        return () => {
            alive = false;
        };
    }, [...deps, nonce]);

    const reload = useCallback(() => setNonce((n) => n + 1), []);
    return { data, error, loading, reload };
}

/** 轮询拉取(默认 5s);页面切到后台时暂停,回来立即拉一次。 */
export function usePoll<T>(fn: () => Promise<T>, intervalMs = 5000, deps: unknown[] = []): AsyncState<T> {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [nonce, setNonce] = useState(0);
    const fnRef = useRef(fn);
    fnRef.current = fn;

    useEffect(() => {
        let alive = true;
        let timer: ReturnType<typeof setInterval> | null = null;
        const tick = (): void => {
            fnRef
                .current()
                .then((d) => {
                    if (!alive) return;
                    setData(d);
                    setError(null);
                })
                .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)))
                .finally(() => alive && setLoading(false));
        };
        const start = (): void => {
            if (timer) return;
            tick();
            timer = setInterval(tick, intervalMs);
        };
        const stop = (): void => {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
        };
        const onVis = (): void => (document.hidden ? stop() : start());
        start();
        document.addEventListener('visibilitychange', onVis);
        return () => {
            alive = false;
            stop();
            document.removeEventListener('visibilitychange', onVis);
        };
    }, [intervalMs, ...deps, nonce]);

    const reload = useCallback(() => setNonce((n) => n + 1), []);
    return { data, error, loading, reload };
}
