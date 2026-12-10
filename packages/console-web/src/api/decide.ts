import type { FsFileEntry } from './types';
import { req } from './client';
// 决策工位(交底书 6)前端数据层:会话 REST + SSE 订阅。
import { useEffect, useMemo, useState } from 'react';
import { getSessionSnap, putSessionEntries } from '../lib/sessionSnapshot';
import { foldLive, type DeltaMsg, type LiveStream } from '../lib/liveStream';
export type { LiveStream } from '../lib/liveStream';

export interface Choice { question: string; options: string[] }
export interface Proposal {
    rootCause: string;
    direction: string;
    evidence: string[];
    expectedFixes: string[];
    fromStage?: string;
    target?: 'relay' | 'modifier';
}
/** 开跑前对话收敛出的任务说明卡(与 shared diagnose/blocks.ts 同形) */
export interface TaskCard {
    title: string;
    kind?: 'bug' | 'feature';
    description: string;
    acceptance: string[];
    files: string[];
}
/** choice=点了智能体给的选项;guide=停线时在「指导流水线」里说的修复指导 */
export type UserVia = 'choice' | 'guide';
/** 附件元数据:只用来在对话里显示缩略图 / 文件名,文件本身在项目目录里 */
export interface AttMeta { name: string; kind: 'image' | 'file' }

/** 智能体在回答里推荐的 iter(```iter 块):load=直接载入;derive=以它为 base 改造后再迭代 */
export interface IterPick { id: string; mode: 'load' | 'derive' | 'seed'; why?: string; changes?: string[]; artifact?: string; goal?: string }
/** 智能体给已载入 iter 回填的字段(只含真正生效的键) */
export type IterInputValues = Record<string, string>;
export interface LiveInfo { kind: string; stage: string | null; startedAt: string }
export interface Briefing {
    issueId: string;
    stop: { module: 'modifier' | 'test' | 'review' | 'unknown'; stage: string | null; reason: string };
    live?: LiveInfo | null;
    failedDirections: string[];
    rejections: string[];
    judgeDisagreements?: string[];
    analysis: { rootCause: string; direction: string } | null;
    files: string[];
}
export interface SessionMeta {
    sid: string;
    issueId: string;
    agentKind: string;
    model?: string;
    /** 人在选择器里明确选的才是覆盖;否则用全局默认 */
    modelPicked?: boolean;
    conversationId?: string;
    createdAt: string;
    updatedAt: string;
    turns: number;
    briefing: Briefing;
    mode?: 'draft' | 'dir';
    /** dir 会话:目录 realpath 与权限档;baseline 是「改动」页签的基线 */
    dir?: string;
    access?: 'write' | 'read';
    baseline?: { commit: string; untracked: string[] } | null;
    /** 目录对话的命令执行权限档:ask=白名单外的命令等人批准(默认);auto=完全访问 */
    perm?: 'ask' | 'auto';
    permAllow?: string[];
}
/** 左栏会话列表项;title 是人说的第一句话,开场由智能体先说时为 null */
export interface SessionSummary { sid: string; createdAt: string; updatedAt: string; turns: number; title: string | null; running: boolean }
/** 路由里的 sid 占位:新对话(还没创建) */
export const NEW_SID = 'new';
export interface DecideModelInfo { id: string; vision: 'vision' | 'text' | 'unavailable' | 'unknown'; detail?: string }
/** 新建会话后通知左栏立刻刷新会话列表,不等轮询 */
export const SESSIONS_EVENT = 'assayer:sessions';
export type AgentKind = 'tool' | 'tool_output' | 'message' | 'reasoning' | 'error';
export type Entry =
    | { t: 'system'; at: number; text: string; detail?: string }
    | { t: 'user'; at: number; turn: number; text: string; via?: UserVia; atts?: AttMeta[] }
    | { t: 'event'; at: number; turn: number; kind: AgentKind; text: string }
    | { t: 'reply'; at: number; turn: number; text: string; choice?: Choice; proposal?: Proposal; task?: TaskCard; iter?: IterPick; inputs?: IterInputValues; errors?: string[] }
    | { t: 'turn_start'; at: number; turn: number }
    | { t: 'turn_end'; at: number; turn: number; ok: boolean; error?: string }
    | { t: 'approval'; at: number; turn: number; id: string; tool: string; command: string; description?: string; prefix: string; status: 'pending' | 'approved' | 'dismissed' }
    | { t: 'landed'; at: number; text: string };

export interface SteerItem {
    id: string;
    at: number;
    text: string;
    sid?: string;
    status: 'pending' | 'delivered' | 'withdrawn';
    ack?: { at: number; via: 'prompt' | 'stdin'; tag?: string; agent: string; model?: string };
}

export interface LandBody {
    sid: string;
    rootCause: string;
    direction: string;
    evidence: string[];
    expectedFixes: string[];
    note: string;
    fromStage: string;
    target: 'relay' | 'modifier';
    landing: 'off' | 'dryrun';
}

async function call<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`/api/decide/${path}`, body === undefined
        ? undefined
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => null)) as (T & { message?: string; error?: string }) | null;
    if (!res.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
    return data as T;
}

const enc = encodeURIComponent;
export const decideApi = {
    /** sid 为空取最新一个会话 */
    get: (id: string, sid?: string) => call<{ session: SessionMeta | null; running: boolean }>(`${enc(id)}${sid ? `?sid=${enc(sid)}` : ''}`),
    sessions: (id: string) => call<{ sessions: SessionSummary[] }>(`${enc(id)}/sessions`),
    /** 左栏改分析会话的标题(1–80 字) */
    renameSession: (id: string, sid: string, title: string) => call<{ ok: boolean; title: string }>(`${enc(id)}/session/rename`, { sid, title }),
    /** first:还没开会话时人直接发的第一句话,和证据包一起作为开场轮 */
    create: (id: string, first?: { text: string; via?: UserVia }) => call<{ ok: boolean; session: SessionMeta }>(`${enc(id)}/session`, first ?? {}),
    send: (id: string, sid: string, text: string, via?: UserVia, atts?: AttMeta[]) => call<{ ok: boolean }>(`${enc(id)}/messages`, { sid, text, via, ...(atts?.length ? { atts } : {}) }),
    /** 附件原图 / 原文件地址(目录对话;服务端限定在项目目录第一层) */
    rawUrl: (id: string, name: string) => `/api/decide/${enc(id)}/raw?name=${encodeURIComponent(name)}`,
    /** 这个会话的决策工位换模型(空串 = 回到默认),下一轮生效 */
    setModel: (id: string, sid: string, model: string) => call<{ ok: boolean; model: string | null; message?: string }>(`${enc(id)}/session/model`, { sid, model }),
    /** 可选模型清单(含能否读图);探测冷启动时 models 为空且 probing=true,稍后再拉 */
    // 路径不在 /api/decide/ 下(会被通用的会话详情路由吞掉),所以不走 call 而走 req
    models: () => req<{ agentKind: string; default: string; models: DecideModelInfo[]; probing: boolean }>('/decide-models'),
    /** 目录对话切换可写 / 只读,下一轮生效 */
    access: (id: string, sid: string, access: 'write' | 'read') => call<{ ok: boolean; message: string }>(`${enc(id)}/access`, { sid, access }),
    /** 目录对话切换命令执行权限档(ask=需要审批 / auto=完全访问),下一轮生效 */
    setPerm: (id: string, sid: string, perm: 'ask' | 'auto') => call<{ ok: boolean; perm: string; message?: string }>(`${enc(id)}/perm`, { sid, perm }),
    /** 审批卡点「批准」:记下命令前缀并起下一轮重试被拦的命令 */
    approve: (id: string, sid: string, approvalId: string) => call<{ ok: boolean; prefix?: string; message?: string }>(`${enc(id)}/approval`, { sid, approvalId }),
    /** 「改动」页签:目录对话从会话开始到现在目录里改了什么 */
    changes: (id: string, sid?: string) => call<DirChanges>(`${enc(id)}/changes${sid ? `?sid=${enc(sid)}` : ''}`),
    /** 目录对话项目目录一层的文件(image 的走缩略图) */
    /** sub:子目录(相对项目目录);dirs / rel 新服务端才有 */
    dirFiles: (id: string, sub = '') => call<{ path: string; sub?: string; dirs?: Array<{ name: string; rel: string }>; files: Array<FsFileEntry & { rel?: string }>; truncated: boolean }>(`${enc(id)}/files${sub ? `?sub=${enc(sub)}` : ''}`),
    cancel: (id: string, sid: string) => call<{ ok: boolean }>(`${enc(id)}/cancel`, { sid }),
    /** 删除会话(服务端移入归档目录,不再显示) */
    remove: (id: string, sid: string) => call<{ ok: boolean; message: string }>(`${enc(id)}/session/delete`, { sid }),
    land: (id: string, body: LandBody) => call<{ ok: boolean; message: string }>(`${enc(id)}/land`, body),
    /** 流水线运行状态(live);steers 仅遗留字段,插话入口已下线 */
    steers: (id: string) => call<{ steers: SteerItem[]; live: LiveInfo | null }>(`${enc(id)}/steer`),
};

/**
 * 订阅会话 SSE。服务端每次连接先发 reset 再全量重放:重放的条目先进缓冲区,停顿 50ms 后一次性替换,
 * 断线重连时界面不会先闪成空白、再逐条重播。replayed=首轮重放已经落地(之后到的才算新消息)。
 * 页面内有这个会话的快照(看过 / 新对话交接写入)时先用快照当首屏,不再先清空;重放到了整体替换。
 * 状态带着它所属的 sid:同一个组件里 sid 变了,旧会话的条目不会被当成新会话的画出来或写进快照。
 */
export function useDecideStream(issueId: string, sid: string | null): { entries: Entry[]; running: boolean; connected: boolean; dropped: boolean; replayed: boolean; live: LiveStream | null } {
    const initial = (): { key: string; entries: Entry[]; replayed: boolean } => {
        const snap = getSessionSnap(issueId, sid)?.entries;
        return { key: `${issueId}\u0000${sid ?? ''}`, entries: snap ?? [], replayed: !!snap };
    };
    const [st, setSt] = useState(initial);
    const key = `${issueId}\u0000${sid ?? ''}`;
    const cur = st.key === key ? st : initial();
    const entries = cur.entries;
    const replayed = cur.replayed;
    const [connected, setConnected] = useState(false);
    // dropped:连上过又断开(EventSource 会自己重连);首次连接还没成功不算
    const [dropped, setDropped] = useState(false);
    const [live, setLive] = useState<{ key: string; v: LiveStream | null }>({ key, v: null });
    useEffect(() => {
        setSt(initial());
        setDropped(false);
        setLive({ key, v: null });
        if (!sid) return undefined;
        const mine = (f: (x: Entry[]) => Entry[], done?: boolean) => setSt((s) => (s.key === key ? { key, entries: f(s.entries), replayed: done ?? s.replayed } : s));
        let buf: Entry[] | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cap: ReturnType<typeof setTimeout> | undefined;
        const flush = (): void => {
            clearTimeout(timer);
            clearTimeout(cap);
            if (!buf) return;
            const all = buf;
            buf = null;
            mine(() => all, true);
        };
        let ever = false;
        // 页面在后台超过 5s 就先断开(重新可见时重连,服务端会整段重放):浏览器对同一主机只给 6 条连接,
        // 开着几个控制台标签页时,每页常驻的这条流会把连接占满,新请求全部排队(12-07 无头浏览器实测卡死)
        let es: EventSource | null = null;
        let idle: ReturnType<typeof setTimeout> | undefined;
        const open = (): void => {
            if (es) return;
            const src = new EventSource(`/api/decide/${enc(issueId)}/stream?sid=${enc(sid)}`);
            es = src;
            wire(src);
        };
        const close = (): void => { es?.close(); es = null; };
        const onVis = (): void => {
            clearTimeout(idle);
            if (document.hidden) idle = setTimeout(close, 5_000);
            else open();
        };
        function wire(es: EventSource): void {
            es.addEventListener('reset', () => {
                ever = true;
                buf = [];
                setConnected(true);
                setDropped(false);
                clearTimeout(timer);
                clearTimeout(cap);
                timer = setTimeout(flush, 50);
                // 重放后紧跟着持续的流式事件时,最多等 400ms 也要先落地
                cap = setTimeout(flush, 400);
            });
            es.onmessage = (ev) => {
                let e: Entry;
                try { e = JSON.parse(ev.data as string) as Entry; } catch { return; /* 忽略坏帧 */ }
                if (buf) {
                    buf.push(e);
                    clearTimeout(timer);
                    timer = setTimeout(flush, 50);
                } else {
                    mine((xs) => [...xs, e]);
                }
                setLive((l) => (l.key === key && l.v ? { key, v: foldLive(l.v, { entry: e }) } : l));
            };
            es.addEventListener('delta', (ev) => {
                let d: DeltaMsg;
                try { d = JSON.parse((ev as MessageEvent).data as string) as DeltaMsg; } catch { return; }
                setLive((l) => ({ key, v: foldLive(l.key === key ? l.v : null, { delta: d }) }));
            });
            es.onerror = () => { setConnected(false); if (ever) setDropped(true); };
        }
        open();
        if (document.hidden) idle = setTimeout(close, 5_000);   // 后台打开的标签页一开始就是 hidden,不会有 visibilitychange
        document.addEventListener('visibilitychange', onVis);
        return () => { clearTimeout(timer); clearTimeout(cap); clearTimeout(idle); document.removeEventListener('visibilitychange', onVis); close(); };
    }, [issueId, sid]);
    // 重放落地后的记录写回快照(下次切回来先画它)
    useEffect(() => {
        if (sid && st.key === key && st.replayed) putSessionEntries(issueId, sid, st.entries);
    }, [st, key, issueId, sid]);
    const running = useMemo(() => {
        let open = false;
        for (const e of entries) {
            if (e.t === 'turn_start') open = true;
            else if (e.t === 'turn_end') open = false;
        }
        return open;
    }, [entries]);
    return { entries, running, connected, dropped, replayed, live: live.key === key && running ? live.v : null };
}

/** 引用能打开的归档根目录(与 /api/file 的 root 参数一致);browse = 开跑前对话用的只读代码检出 */
export type CiteRoot = 'reports' | 'logs' | 'diffs' | 'tests' | 'browse' | 'dir';
const CITE_ROOTS: CiteRoot[] = ['reports', 'logs', 'diffs', 'tests', 'browse'];

/**
 * [[reports|logs|diffs|tests|browse/<id>/x#片段]] → 右栏可预览的 { root, path };别的路径(如目标仓源码 src/x.c)返回 null,
 * 页面上不渲染成可点的蓝字。codeDir(开跑前对话的只读检出,如 browse/<id>/<slug>)给了时,
 * 相对代码仓根目录的源码引用([[lib/response.js]])按它打开。
 */
export function citeToFile(issueId: string, cite: string, codeDir?: string, dirRoot?: string): { root: CiteRoot; path: string; fragment: string } | null {
    const [raw = '', fragment = ''] = cite.split('#', 2);
    const p = raw.trim().replace(/^\.?\//, '');
    for (const root of CITE_ROOTS) {
        const prefix = `${root}/${issueId}/`;
        if (p.startsWith(prefix) && p.length > prefix.length) return { root, path: p.slice(prefix.length), fragment: fragment.trim() };
    }
    const browse = `browse/${issueId}/`;
    if (codeDir?.startsWith(browse) && p && !p.split('/').includes('..') && !/\/$/.test(p)) {
        return { root: 'browse', path: `${codeDir.slice(browse.length)}/${p}`, fragment: fragment.trim() };
    }
    // 目录对话:相对工作目录的源码引用按 root=dir 打开;绝对路径(智能体引用仓库 iters/ 或运行产物时常这么写)原样交给服务端,
    // 服务端只放行项目目录、仓库 iters/、archive/iter-runs/ 之下的文件
    if (dirRoot && p && !p.split('/').includes('..') && !/\/$/.test(p)) {
        const abs = raw.trim().startsWith('/');
        return { root: 'dir', path: abs ? raw.trim() : p, fragment: fragment.trim() };
    }
    return null;
}

export interface DirChange { status: string; path: string }
export interface DirChanges { git: boolean; baseline: string | null; files: DirChange[]; diff: string; truncated: boolean }
