// 决策工位 · 对话栏:流式展示分析智能体输出、工具调用过程、证据引用与结构化选择块。
import { dirGreeting } from '../../lib/newChat';
import { tr, translateLabel } from '../../i18n';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { decideApi, type AttMeta, type Entry, type Proposal, type TaskCard, type UserVia, type LiveStream } from '../../api/decide';
import { getDraft, getSessionSnap, putDraft, putSessionScroll } from '../../lib/sessionSnapshot';
import { stageLabel } from '../../lib/status';
import { IconArrowDown, IconArrowUp, IconChevron, IconPaperclip, IconStop } from '../icons';
import { Markdown } from './Markdown';
import { Skeleton } from '../ui';
import { placeByTime } from '../../lib/runCards';
import { hideStructBlocks } from '../../lib/liveStream';
import { copyText } from '../../lib/clipboard';
import { withAttachments, type UploadOk } from '../../lib/upload';
import { droppedFiles } from '../workspace/Upload';

/** 悬停出现的「复制」:复制这条消息的原文(Markdown 原样) */
function CopyBtn({ text }: { text: string }): JSX.Element {
    const [st, setSt] = useState<'idle' | 'ok' | 'fail'>('idle');
    return (
        <button type="button" className="msg-act" aria-label={tr('Copy this message')} onClick={() => void copyText(text).then((ok) => { setSt(ok ? 'ok' : 'fail'); window.setTimeout(() => setSt('idle'), 1500); })}>
            {st === 'ok' ? tr('Copied') : st === 'fail' ? tr('Copy failed') : tr('Copy')}
        </button>
    );
}

interface Att { key: number; file: File; state: 'up' | 'ok' | 'err'; progress: number; name?: string; preview?: string; error?: string }

type TurnEvent = Extract<Entry, { t: 'event' }>;

/** 每秒刷新一次的「已过去多少秒」(on=false 时不跑定时器) */
function useSecondsSince(since: number | null): number {
    const [, tick] = useState(0);
    useEffect(() => {
        if (since === null) return undefined;
        const t = window.setInterval(() => tick((n) => n + 1), 1000);
        return () => window.clearInterval(t);
    }, [since]);
    return since === null ? 0 : Math.max(0, Math.floor((Date.now() - since) / 1000));
}

const WINDOW = 30;

/** 正在生成的思考(逐字出现,只露最后几行)与回复(逐字拼出) */
function LiveStreamView({ s, onCite, canOpen }: { s: LiveStream; onCite: (c: string) => void; canOpen: (c: string) => boolean }): JSX.Element | null {
    const secs = useSecondsSince(s.thinking ? s.thinkingSince : null);
    const text = hideStructBlocks(s.text);
    return (
        <>
            {s.thinking ? (
                <details className="chat-think" open>
                    <summary className="sum"><IconChevron size={12} className="chev" />{tr('Thinking')}{secs ? ` · ${secs}s` : ''}</summary>
                    <div className="chat-think-body">{s.thinking.length > 1200 ? `…${s.thinking.slice(-1200)}` : s.thinking}</div>
                </details>
            ) : null}
            {text.trim() ? <div className="chat-msg agent live streaming"><Markdown text={text} onCite={onCite} canOpen={canOpen} /></div> : null}
        </>
    );
}

function TurnActivity({ events, live, stream, onCite, canOpen }: { events: TurnEvent[]; live: boolean; stream?: LiveStream | null; onCite: (c: string) => void; canOpen: (c: string) => boolean }): JSX.Element | null {
    const tools = events.filter((e) => e.kind !== 'message');
    const lastMsg = [...events].reverse().find((e) => e.kind === 'message');
    const streaming = live && !!stream && (!!stream.thinking || !!stream.text);
    if (!tools.length && !(live && lastMsg) && !streaming) return live ? <div className="chat-thinking" role="status">{tr('Agent is thinking…')}</div> : null;
    const calls = tools.filter((e) => e.kind === 'tool').length;
    return (
        <>
            {tools.length ? (
                <details className="chat-tools" open={live || undefined}>
                    <summary className="sum"><IconChevron size={12} className="chev" />{live ? tr('Researching') : tr('Research steps')} · {calls} {tr('tool calls')}</summary>
                    {tools.map((e, i) => (
                        <div key={i} className={`chat-tool ${e.kind}`}>
                            <span className="chat-tool-kind">{e.kind === 'tool' ? tr('Call') : e.kind === 'tool_output' ? tr('Output') : e.kind === 'reasoning' ? tr('Reasoning') : tr('Error')}</span>
                            <pre>{e.text}</pre>
                        </div>
                    ))}
                </details>
            ) : null}
            {live && lastMsg && !stream?.text ? <div className="chat-msg agent live"><Markdown text={lastMsg.text} onCite={onCite} canOpen={canOpen} /></div> : null}
            {streaming ? <LiveStreamView s={stream!} onCite={onCite} canOpen={canOpen} /> : null}
            {live && !stream?.text ? <div className="chat-thinking" role="status">{stream?.thinking ? tr('Agent is thinking…') : tr('Agent is replying…')}</div> : null}
        </>
    );
}

/**
 * 续跑卡片:智能体判断信息够了时给出的 proposal。「按此续跑」直接带诊断入队返工,讨论内容自动带上;
 * 「调整后再续跑」把内容填进落地栏改完再提交。blocked 非空时按钮不可用并说明原因。
 */
function ProposalCard({ p, blocked, onResume }: {
    p: Proposal; blocked: string | null; onResume: (p: Proposal) => Promise<{ ok: boolean; message: string }>;
}): JSX.Element {
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
    const go = async (): Promise<void> => {
        if (busy || blocked) return;
        setBusy(true); setMsg(null);
        try { const r = await onResume(p); setMsg({ ok: r.ok, text: r.message }); } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); } finally { setBusy(false); }
    };
    const done = msg?.ok === true;
    return (
        <div className={`proposal-card${done ? ' done' : ''}`}>
            <h4>{tr('Ready to resume with this diagnosis')}</h4>
            <dl>
                <dt>{tr('Root cause')}</dt><dd>{p.rootCause}</dd>
                <dt>{tr('Fix direction')}</dt><dd>{p.direction}</dd>
                <dt>{tr('Where to start')}</dt><dd>{p.fromStage ? `② ${stageLabel(p.fromStage)}` : tr('Decided by the pipeline from the checkpoint')}</dd>
                <dt>{tr('Scope')}</dt><dd>{p.target === 'modifier' ? tr('Only ② Modify') : tr('Full loop: Modify → Test → Review')}</dd>
                {p.expectedFixes.length ? <><dt>{tr('Expected fixes')}</dt><dd>{p.expectedFixes.join(';')}</dd></> : null}
            </dl>
            <div className="proposal-actions">
                <button type="button" className="btn small" disabled={busy || done || !!blocked} onClick={() => void go()}>{busy ? tr('Submitting…') : done ? tr('Submitted') : tr('Resume with this')}</button>
                <span className={`note${msg && !msg.ok ? ' bad-text' : ''}`} role="status">{msg?.text ?? blocked ?? tr('The discussion is passed to the pipeline as a human suggestion; the outcome is still judged afresh by testing and review.')}</span>
            </div>
        </div>
    );
}

/**
 * 权限审批卡:agent 的命令被权限拦下时出现。「批准」把命令前缀记进本会话免审批名单并让 agent 重试;
 * 已处理(同 id 后面有 approved)的卡显示结果、不能再点。disabled 非空时按钮不可用并说明原因。
 */
function ApprovalCard({ a, status, disabled, onApprove }: {
    a: Extract<Entry, { t: 'approval' }>; status: 'pending' | 'approved' | 'dismissed'; disabled: string | null;
    onApprove: (id: string) => Promise<{ ok: boolean; message: string }>;
}): JSX.Element {
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
    const go = async (): Promise<void> => {
        if (busy || disabled) return;
        setBusy(true); setMsg(null);
        try { const r = await onApprove(a.id); setMsg({ ok: r.ok, text: r.message }); } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); } finally { setBusy(false); }
    };
    const settled = status !== 'pending';
    return (
        <div className={`approval-card${settled ? ' done' : ''}`}>
            <h4>{settled ? tr('Command approved') : tr('Approve this command to continue')}</h4>
            <pre className="approval-cmd">{a.command}</pre>
            {a.description ? <div className="note">{a.description}</div> : null}
            <div className="approval-actions">
                <button type="button" className="btn small" disabled={busy || settled || !!disabled} onClick={() => void go()}>{busy ? tr('Submitting…') : settled ? tr('Approved') : tr('Approve & continue')}</button>
                <span className={`note${msg && !msg.ok ? ' bad-text' : ''}`} role="status">
                    {msg?.text ?? (settled ? tr('Commands starting with {0} will no longer prompt in this session', a.prefix) : disabled ?? tr('Once approved, commands starting with {0} will no longer prompt in this session', a.prefix))}
                </span>
            </div>
        </div>
    );
}

/**
 * 任务说明卡:开跑前对话收敛出的 task 块。可以先改再启动;「按此启动流水线」把卡片交给流水线,
 * 验收标准会写进任务描述正文。blocked 非空时按钮不可用并说明原因。
 */
function TaskCardView({ c, blocked, onStart }: {
    c: TaskCard; blocked: string | null; onStart?: (c: TaskCard) => Promise<{ ok: boolean; message: string }>;
}): JSX.Element {
    const [card, setCard] = useState<TaskCard>(c);
    const [editing, setEditing] = useState(false);
    // 列表字段编辑时保留原始文本(含空格与空行),只在启动 / 完成修改时再拆成条目,否则每敲一下都会被 trim 掉
    const [accText, setAccText] = useState(c.acceptance.join('\n'));
    const [filesText, setFilesText] = useState(c.files.join('\n'));
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
    const done = msg?.ok === true;
    const lines = (t: string) => t.split('\n').map((x) => x.trim()).filter(Boolean);
    const parsed = (): TaskCard => ({ ...card, title: card.title.trim(), description: card.description.trim(), acceptance: lines(accText), files: lines(filesText) });
    const finishEdit = (): void => { setCard(parsed()); setEditing(false); };
    const go = async (): Promise<void> => {
        const next = editing ? parsed() : card;
        if (!onStart || busy || blocked || !next.title || !next.description) return;
        setBusy(true); setMsg(null);
        try { const r = await onStart(next); setMsg({ ok: r.ok, text: r.message }); if (r.ok) { setCard(next); setEditing(false); } } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); } finally { setBusy(false); }
    };
    return (
        <div className={`proposal-card task-card${done ? ' done' : ''}`}>
            <h4>{tr('Task card')}{card.kind ? ` · ${card.kind === 'bug' ? tr('Bug fix') : tr('New feature')}` : ''}</h4>
            {editing ? (
                <div className="task-edit">
                    <label>{tr('Title')}<input value={card.title} onChange={(e) => setCard({ ...card, title: e.target.value })} /></label>
                    <label>{tr('Description')}<textarea rows={4} value={card.description} onChange={(e) => setCard({ ...card, description: e.target.value })} /></label>
                    <label>{tr('Acceptance criteria (one per line)')}<textarea rows={4} value={accText} onChange={(e) => setAccText(e.target.value)} /></label>
                    <label>{tr('Related files (one per line)')}<textarea rows={2} value={filesText} onChange={(e) => setFilesText(e.target.value)} /></label>
                </div>
            ) : (
                <dl>
                    <dt>{tr('Title')}</dt><dd>{card.title}</dd>
                    <dt>{tr('What to do')}</dt><dd className="pre-line">{card.description}</dd>
                    {card.acceptance.length ? <><dt>{tr('Acceptance criteria')}</dt><dd><ol>{card.acceptance.map((a, i) => <li key={i}>{a}</li>)}</ol></dd></> : null}
                    {card.files.length ? <><dt>{tr('Related files')}</dt><dd className="mono">{card.files.join(', ')}</dd></> : null}
                </dl>
            )}
            <div className="proposal-actions">
                {onStart ? <button type="button" className="btn small" disabled={busy || done || !!blocked} onClick={() => void go()}>{busy ? tr('Starting…') : done ? tr('Started') : tr('Start pipeline from this card')}</button> : null}
                <button type="button" className="btn ghost small" disabled={busy || done || !!blocked} onClick={() => (editing ? finishEdit() : setEditing(true))}>{editing ? tr('Done editing') : tr('Edit')}</button>
                <span className={`note${msg && !msg.ok ? ' bad-text' : ''}`} role="status">{msg?.text ?? blocked ?? (onStart ? tr('Acceptance criteria are written into the task description; the pipeline uses them to write tests and reviews.') : tr('To run this task, load an iter in the iter tab (for example the code seed) and fill in its inputs; the analysis agent can do that for you in this chat.'))}</span>
            </div>
        </div>
    );
}

/**
 * sid 为空 = 还没开诊断会话:直接发消息会开一个新会话并把这句话作为开场;空输入时给「开始对话」。
 * askUnavailable 有值 = 分析智能体不可用(如没配 ONEAPI_API_KEY),此时禁用发送并提示。
 * footer 渲染在输入框上方(落地栏)。
 * drafting = 开跑前的需求对话:回复里的任务说明卡可一键启动。
 */
export function Chat({ issueId, sid, sessionPending = false, entries, replayed, running, live = null, upload, extras, onCite, canOpen, onResume, pipelineLive, onStart, starting, askUnavailable, footer, composerRight, drafting = false, onStartTask }: {
    issueId: string; sid: string | null; entries: Entry[]; replayed: boolean; running: boolean;
    /** 会话元数据还没取回(还不知道有没有会话):这时也先不画运行卡片 */
    sessionPending?: boolean;
    /** 正在生成的思考 / 回复(逐字);不给 = 只按完整事件显示 */
    live?: LiveStream | null;
    /** 按时间插进对话的额外卡片(如 iter 运行卡片):不在对话记录里,只显示 */
    extras?: Array<{ key: string; at: number; node: ReactNode }>;
    /** 给了就能粘贴 / 拖入附件:先传到目录,发送时附上文件名(目录对话才有) */
    upload?: (file: File, onProgress: (frac: number) => void) => Promise<UploadOk>;
    onCite: (cite: string) => void; canOpen: (cite: string) => boolean;
    onResume: (p: Proposal) => Promise<{ ok: boolean; message: string }>;
    pipelineLive: boolean;
    onStart: (first?: { text: string; via?: UserVia }) => Promise<void>; starting: boolean; askUnavailable: string | null; footer?: ReactNode; composerRight?: ReactNode;
    drafting?: boolean; onStartTask?: (c: TaskCard) => Promise<{ ok: boolean; message: string }>;
}): JSX.Element {
    // 草稿按会话存在页面内存里:切到别的对话再切回来还在,发出去后清掉
    const draftKey = `${issueId}\u0000${sid ?? 'new'}`;
    const [text, setTextRaw] = useState(() => getDraft(draftKey));
    const setText = (v: string): void => { setTextRaw(v); putDraft(draftKey, v); };
    const [err, setErr] = useState<string | null>(null);
    const [sending, setSending] = useState(false);
    const [pending, setPending] = useState<{ text: string; via?: UserVia; atts?: AttMeta[] } | null>(null);
    const pendingBase = useRef(0);
    // 点「停止」到服务端写出 turn_end 之间可能有数秒(等底座进程退出),这段时间按钮给出「停止中」反馈
    const [stopping, setStopping] = useState(false);
    useEffect(() => { if (!running) setStopping(false); }, [running]);
    const logRef = useRef<HTMLDivElement>(null);
    const [shownTurns, setShownTurns] = useState(WINDOW);
    useEffect(() => { setShownTurns(WINDOW); }, [issueId, sid]);
    // 放出更早的轮时保持视口不跳:记下放之前离底部的距离,渲染后按它回填 scrollTop
    const keepFromBottom = useRef<number | null>(null);
    const showEarlier = (): void => { const l = logRef.current; keepFromBottom.current = l ? l.scrollHeight - l.scrollTop : null; setShownTurns((n) => n + WINDOW); };
    useLayoutEffect(() => { const l = logRef.current; if (l && keepFromBottom.current != null) { l.scrollTop = l.scrollHeight - keepFromBottom.current; keepFromBottom.current = null; } }, [shownTurns]);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const composing = useRef(false);

    // 输入框随内容长高(上限由 CSS max-height 控制);宽度变了(右栏开合)也重新量
    const fit = (): void => {
        const el = inputRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${el.scrollHeight}px`;
    };
    useLayoutEffect(fit, [text]);
    useEffect(() => {
        const el = inputRef.current;
        if (!el) return undefined;
        let w = el.clientWidth;
        const ro = new ResizeObserver(() => { if (el.clientWidth !== w) { w = el.clientWidth; fit(); } });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    // 只有本次打开之后新到的条目才播入场:对话按重放落地时的条数分界
    const baseline = useRef<number | null>(null);
    if (replayed && baseline.current === null) baseline.current = entries.length;
    if (!sid && baseline.current === null) baseline.current = 0;
    const isNewEntry = (i: number): boolean => baseline.current !== null && i >= baseline.current;

    // 贴底跟随:用户往上翻过就不再强拉到底,改为浮出「新消息」胶囊
    const pinned = useRef(true);
    const seen = useRef(0);
    const [unseen, setUnseen] = useState(0);
    const total = entries.length;
    const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const toBottom = (smooth: boolean): void => {
        const el = logRef.current;
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reduceMotion ? 'smooth' : 'auto' });
        pinned.current = true;
        setUnseen(0);
    };
    // 布局阶段就滚:用 useEffect 的话整段对话先在顶部画一帧,再跳到底部(打开长对话时能看见一闪)
    useLayoutEffect(() => {
        const prev = seen.current;
        seen.current = total;
        if (total <= prev) return;
        if (prev === 0) {
            // 切回看过的会话:上次没贴底就回到原来的位置,贴底的仍贴底
            const saved = sid ? getSessionSnap(issueId, sid)?.scroll : undefined;
            const el = logRef.current;
            if (saved && !saved.atBottom && el) { el.scrollTop = saved.top; pinned.current = false; return; }
            toBottom(false);
        }
        else if (pinned.current) toBottom(true);
        else setUnseen((n) => n + (total - prev));
    }, [total]);
    // 逐字生成时条目数不变:贴底时跟着内容长度往下走
    const liveLen = (live?.thinking.length ?? 0) + (live?.text.length ?? 0);
    useEffect(() => {
        if (!liveLen || !pinned.current) return;
        const el = logRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [liveLen]);
    const onScroll = (): void => {
        const el = logRef.current;
        if (!el) return;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
        if (pinned.current && unseen) setUnseen(0);
        if (sid) putSessionScroll(issueId, sid, { top: el.scrollTop, atBottom: pinned.current });
    };

    // SSE 回流真实 user 条目后撤掉本地"发送中"占位(发送守卫保证同一时刻至多一条待发)
    const userCount = entries.filter((e) => e.t === 'user').length;
    useEffect(() => { if (pending && userCount > pendingBase.current) setPending(null); }, [userCount, pending]);

    const done = (): void => { setText(''); toBottom(true); requestAnimationFrame(() => inputRef.current?.focus()); };
    /** keep=true:不动输入框(重试时人可能已经写了一半下一句);restore:发送失败时放回输入框的字(默认就是 msg);返回是否发出去了 */
    const send = async (msg: string, via?: UserVia, keep = false, restore?: string, attsMeta?: AttMeta[]): Promise<boolean> => {
        const t = msg.trim();
        if (!t || running || sending || starting) return false;
        setSending(true); setErr(null);
        if (sid) {
            // 已有会话:先本地回显这条,再后台发;等 SSE 回流真实 user 条目接管
            pendingBase.current = userCount;
            setPending({ text: t, ...(via ? { via } : {}), ...(attsMeta?.length ? { atts: attsMeta } : {}) });
            if (via !== 'choice' && !keep) done(); else toBottom(true);
            try {
                await decideApi.send(issueId, sid, t, via, attsMeta);
                return true;
            } catch (e) {
                setPending(null);
                if (via !== 'choice' && !keep) setText(restore ?? t);
                setErr(e instanceof Error ? e.message : String(e));
                return false;
            } finally { setSending(false); }
        }
        // 还没开会话:这句话直接作为开场一起发出去(走 onStart,会切 sid 重挂,不做本地回显)
        try {
            await onStart({ text: t, ...(via ? { via } : {}) });
            if (via !== 'choice') done();
            return true;
        } catch (e) { setErr(e instanceof Error ? e.message : String(e)); return false; } finally { setSending(false); }
    };

    // 附件:粘贴图片 / 拖入文件先传到目录,发送时在这句话末尾附上文件名(移除只是不提,文件已在目录里)
    const [atts, setAtts] = useState<Att[]>([]);
    const fileRef = useRef<HTMLInputElement>(null);
    const attSeq = useRef(0);
    useEffect(() => () => { for (const a of attsRef.current) if (a.preview) URL.revokeObjectURL(a.preview); }, []);
    const attsRef = useRef(atts);
    attsRef.current = atts;
    const addFiles = (files: File[]): void => {
        if (!upload || !files.length) return;
        for (const f of files) {
            const key = ++attSeq.current;
            const preview = f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined;
            setAtts((xs) => [...xs, { key, file: f, state: 'up', progress: 0, ...(preview ? { preview } : {}) }]);
            void upload(f, (p) => setAtts((xs) => xs.map((a) => (a.key === key ? { ...a, progress: p } : a))))
                .then((r) => setAtts((xs) => xs.map((a) => (a.key === key ? { ...a, state: 'ok', name: r.name, progress: 1 } : a))))
                .catch((e: unknown) => setAtts((xs) => xs.map((a) => (a.key === key ? { ...a, state: 'err', error: e instanceof Error ? e.message : String(e) } : a))));
        }
    };
    const dropAtt = (key: number): void => setAtts((xs) => xs.filter((a) => { if (a.key === key && a.preview) URL.revokeObjectURL(a.preview); return a.key !== key; }));
    const attUploading = atts.some((a) => a.state === 'up');
    const attNames = atts.filter((a) => a.state === 'ok' && a.name).map((a) => a.name!);
    const clearAtts = (): void => { for (const a of atts) if (a.preview) URL.revokeObjectURL(a.preview); setAtts([]); };
    const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
        const files = [...(e.clipboardData?.files ?? [])];
        if (!upload || !files.length) return;
        e.preventDefault();
        addFiles(files);
    };
    const [dragOver, setDragOver] = useState(false);
    const dropProps = upload ? {
        onDragOver: (e: DragEvent) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); setDragOver(true); } },
        onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false); },
        onDrop: (e: DragEvent) => {
            if (!e.dataTransfer?.types.includes('Files')) return;
            e.preventDefault(); setDragOver(false);
            const { files, folders } = droppedFiles(e);
            if (folders) setErr(tr('Only files are supported; dropping folders is not supported'));
            addFiles(files);
        },
    } : {};

    // 智能体回答中不能发(send 里拦掉),要插话先停止这一轮
    const submit = (): void => {
        if (attUploading) return;
        const raw = text;
        const meta = atts.filter((a) => a.state === 'ok' && a.name)
            .map((a) => ({ name: a.name!, kind: a.file.type.startsWith('image/') ? 'image' as const : 'file' as const }));
        void send(withAttachments(raw, attNames), undefined, false, raw, meta).then((ok) => { if (ok) clearAtts(); });
    };
    const stop = async (): Promise<void> => {
        if (!sid || stopping) return;
        setStopping(true);
        try {
            // ok:false = 服务端已没有在跑的轮,running 会随 SSE 自然翻 false
            if (!(await decideApi.cancel(issueId, sid)).ok) setStopping(false);
        } catch (e) {
            setStopping(false);
            setErr(e instanceof Error ? e.message : String(e));
        }
    };
    const askLocked = !!askUnavailable;

    // 只有最新一张续跑卡片可用;它之后已经提交过返工、流水线在跑、智能体在回答时都不可用
    const lastProposalIdx = entries.reduce((n, e, i) => (e.t === 'reply' && e.proposal ? i : n), -1);
    const landedAfter = lastProposalIdx >= 0 && entries.slice(lastProposalIdx + 1).some((e) => e.t === 'landed');
    const blockedOf = (i: number): string | null => (i !== lastProposalIdx ? tr('A newer proposal is available') : landedAfter ? tr('This proposal has already been submitted for rework')
        : pipelineLive ? tr('The pipeline is running; wait for it to stop before resuming') : running ? tr('The analysis agent is still replying') : null);
    // 任务说明卡同理:只有最新一张可启动;已经不在对话中(启动过 / 直接开跑了)就都不可用
    const lastTaskIdx = entries.reduce((n, e, i) => (e.t === 'reply' && e.task ? i : n), -1);
    const taskBlockedOf = (i: number): string | null => (!drafting ? tr('The pipeline has already started') : i !== lastTaskIdx ? tr('A newer task card is available') : running ? tr('The analysis agent is still replying') : null);
    // 输入法选词时回车不发送。Safari 在 keydown 前就结束了 composition,isComposing 已是 false,
    // 所以另记一个标志(compositionend 后下一拍才清)并兼看 keyCode 229
    const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (e.key !== 'Enter' || e.shiftKey) return;
        if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return;
        e.preventDefault();
        submit();
    };

    // 长对话只画最近 WINDOW 轮(200 轮的记录一次全画,4 核机器上主线程卡 0.5 秒、6 倍降速下 2.6 秒);上面按钮每次多放 WINDOW 轮
    const userIdx = entries.reduce<number[]>((a, e, i) => (e.t === 'user' ? (a.push(i), a) : a), []);
    const hiddenTurns = Math.max(0, userIdx.length - shownTurns);
    const startIdx = hiddenTurns ? userIdx[hiddenTurns]! : 0;
    const timeline = entries.map((e, i) => ({ entry: e, i })).filter((x) => x.i >= startIdx);
    const placed = placeByTime(entries, extras ?? []);

    const byTurn = new Map<number, TurnEvent[]>();
    for (const e of entries) if (e.t === 'event') byTurn.set(e.turn, [...(byTurn.get(e.turn) ?? []), e]);
    const replied = new Set(entries.filter((e) => e.t === 'reply').map((e) => (e as { turn: number }).turn));
    const ended = new Set(entries.filter((e) => e.t === 'turn_end').map((e) => (e as { turn: number }).turn));
    const lastReplyIdx = entries.map((e) => e.t).lastIndexOf('reply');
    const answeredAfter = entries.slice(lastReplyIdx + 1).some((e) => e.t === 'user');

    // 附件缩略图 / 文件名:和网页版对话一样贴在消息上方(图片按原图显示,点击新窗口打开)
    const attsView = (list?: AttMeta[]): ReactNode => !list?.length ? null : (
        <div className="chat-atts">
            {list.map((a) => a.kind === 'image' ? (
                <a key={a.name} className="chat-att-img" href={decideApi.rawUrl(issueId, a.name)} target="_blank" rel="noreferrer" title={a.name}>
                    <img src={decideApi.rawUrl(issueId, a.name)} alt={a.name} loading="lazy" />
                </a>
            ) : (
                <a key={a.name} className="chat-att-chip" href={decideApi.rawUrl(issueId, a.name)} target="_blank" rel="noreferrer" title={a.name}>{a.name}</a>
            ))}
        </div>
    );

    // 有缩略图时不再重复显示「附件:xxx」那行(它是给模型的路径提示,不是给人看的)
    const textOf = (txt: string, list?: AttMeta[]): string => list?.length ? txt.replace(/\n+(?:Attachments|附件):[^\n]*\s*$/, '').trim() : txt;

    const renderEntry = (e: Entry, i: number): ReactNode => {
        switch (e.t) {
            case 'system':
                return (
                    <div key={i} className={`chat-system${isNewEntry(i) ? ' is-new' : ''}`}>
                        {e.text}
                        {e.detail ? <details><summary className="sum"><IconChevron size={12} className="chev" />{tr('View the evidence pack sent to the agent')}</summary><pre>{e.detail}</pre></details> : null}
                    </div>
                );
            case 'user':
                return (
                    <div key={i} className={`chat-msg human${e.via === 'guide' ? ' guide' : ''}${isNewEntry(i) ? ' is-new' : ''}`}>
                        {e.via ? <span className="chat-via">{e.via === 'choice' ? tr('Choice') : tr('Guidance')}</span> : null}
                        {attsView(e.atts)}
                        <div className="rich-text">{textOf(e.text, e.atts)}</div>
                        <div className="msg-acts"><CopyBtn text={e.text} /></div>
                    </div>
                );
            case 'turn_start':
                return <Fragment key={i}><TurnActivity events={byTurn.get(e.turn) ?? []} live={!replied.has(e.turn) && !ended.has(e.turn)} stream={live?.turn === e.turn ? live : null} onCite={onCite} canOpen={canOpen} /></Fragment>;
            case 'reply': {
                // Only translate the built-in welcome message. Preserve model output verbatim.
                const reply = e.turn === 0 && (e.text === dirGreeting('write') || e.text === dirGreeting('read'))
                    ? translateLabel(e.text) : e.text;
                return (
                    <div key={i} className={`chat-msg agent${isNewEntry(i) ? ' is-new' : ''}`}>
                        <Markdown text={reply} onCite={onCite} canOpen={canOpen} />
                        <div className="msg-acts"><CopyBtn text={reply} /></div>
                        {e.inputs ? <div className="note">{tr('Iter fields filled in:')} {Object.entries(e.inputs).map(([k, v]) => `${k} = ${v}`).join(';')}</div> : null}
                        {e.errors?.length ? <div className="note">{tr('Failed to parse structured blocks:')} {e.errors.join(';')}</div> : null}
                        {e.proposal ? <ProposalCard p={e.proposal} blocked={blockedOf(i)} onResume={onResume} /> : null}
                        {e.task ? <TaskCardView c={e.task} blocked={taskBlockedOf(i)} onStart={onStartTask} /> : null}
                        {e.choice ? (
                            <div className="choice-block" role="group" aria-label={e.choice.question}>
                                <div className="choice-q">{e.choice.question}</div>
                                <div className="choice-opts">
                                    {e.choice.options.map((o) => (
                                        <button key={o} type="button" className="btn ghost small" disabled={i !== lastReplyIdx || answeredAfter || running || sending} onClick={() => void send(o, 'choice')}>{o}</button>
                                    ))}
                                </div>
                            </div>
                        ) : null}
                    </div>
                );
            }
            case 'turn_end': {
                if (e.ok) return null;
                // 已有更新的轮次:这是历史记录,降成灰色小字,不再当"当前错误"红着
                const later = entries.some((x) => x.t === 'user' && x.at > e.at);
                if (later) return <div key={i} className="chat-system">{tr('Turn')} {e.turn} {tr('did not finish:')} {e.error ?? tr('Unknown reason')}</div>;
                // 最新一轮失败:可以把这一轮人说的话原样再发一次
                const said = entries.find((x): x is Extract<Entry, { t: 'user' }> => x.t === 'user' && x.turn === e.turn);
                return (
                    <div key={i} className={`chat-error${isNewEntry(i) ? ' is-new' : ''}`}>
                        {tr('This round is unfinished:')} {e.error ?? tr('Unknown reason')}
                        {said && sid ? <button type="button" className="btn ghost xs chat-retry" disabled={running || sending || !!askUnavailable} onClick={() => void send(said.text, said.via, true)}>{tr('Retry')}</button> : null}
                    </div>
                );
            }
            case 'approval': {
                // 只追加的记录里同 id 会有 pending / approved 两条:只在第一条的位置画卡,状态取最新一条
                if (entries.findIndex((x) => x.t === 'approval' && x.id === e.id) !== i) return null;
                const latest = [...entries].reverse().find((x): x is Extract<Entry, { t: 'approval' }> => x.t === 'approval' && x.id === e.id) ?? e;
                const stale = e.turn !== Math.max(...entries.filter((x) => x.t === 'turn_start').map((x) => (x as { turn: number }).turn), 0);
                const why = running ? tr('The previous turn is still running; wait for it to finish') : stale ? tr('This command is from an earlier turn; ask the agent to run it again') : null;
                return (
                    <div key={i} className={isNewEntry(i) ? 'is-new' : undefined}>
                        <ApprovalCard a={e} status={latest.status} disabled={sid ? why : tr('Session not created yet')} onApprove={async (aid) => {
                            const r = await decideApi.approve(issueId, sid!, aid);
                            return { ok: r.ok, message: r.message ?? (r.ok ? tr('Approved') : tr('Failed')) };
                        }} />
                    </div>
                );
            }
            case 'landed':
                return <div key={i} className={`chat-system landed${isNewEntry(i) ? ' is-new' : ''}`}>{e.text}</div>;
            default:
                return null;
        }
    };
    return (
        <div className="chat">
            <div className="chat-log" ref={logRef} onScroll={onScroll} role="log" aria-live="polite" aria-relevant="additions" aria-busy={!!sid && !replayed} aria-label={tr('Chat with the analysis agent')}>
                {!entries.length && sid && !replayed ? <Skeleton lines={5} label={tr('Loading chat')} /> : !entries.length ? (
                    drafting ? (
                        <div className="chat-empty">
                            <p>{tr('The pipeline has not started yet. Start by chatting with the analysis agent: it has read-only access to this repository and helps you understand the relevant code and pin down what needs to be done.')}</p>
                            <p>{tr('Once the task is clear, it produces a task card. To run the task, load an iter in the iter tab (for example the code seed) and fill in its inputs; the analysis agent can do that for you in this chat.')}</p>
                        </div>
                    ) : (
                        <div className="chat-empty">
                            <p>{tr('Chat with the analysis agent: it reads this task\'s analysis, stage artifacts, test and review reports, and run logs, helping you follow progress and diagnose why the pipeline stalled; it can also load / modify the pipeline (iter).')}</p>
                        </div>
                    )
                ) : null}
                {hiddenTurns ? (
                    <button type="button" className="link-btn chat-more" onClick={showEarlier}>{tr('Show {0} earlier rounds ({1} more)', Math.min(WINDOW, hiddenTurns), hiddenTurns)}</button>
                ) : null}
                {timeline.map(({ entry, i }) => {
                    const e = entry;
                    const pre = placed.before.get(i);
                    const el = renderEntry(e, i);
                    return pre ? <Fragment key={`x-${i}`}>{pre.map((x) => <Fragment key={x.key}>{x.node}</Fragment>)}{el}</Fragment> : el;
                })}
                {/* 对话还在重放时先不画运行卡片:否则先只露几张卡片、半秒后整段对话到了再整体跳到底部(实测位移 0.13) */}
                {!entries.length && (sessionPending || (sid && !replayed)) ? null : placed.tail.map((x) => <Fragment key={x.key}>{x.node}</Fragment>)}
                {pending ? (
                    <>
                        <div className="chat-msg human sending">
                            {pending.via ? <span className="chat-via">{pending.via === 'choice' ? tr('Choice') : tr('Guidance')}</span> : null}
                            {attsView(pending.atts)}
                            <div className="rich-text">{textOf(pending.text, pending.atts)}</div>
                        </div>
                        {!running ? <div className="chat-thinking" role="status">{tr('Analysis agent is thinking…')}</div> : null}
                    </>
                ) : null}
            </div>
            {unseen ? (
                <button type="button" className="chat-jump" onClick={() => toBottom(true)}>
                    {unseen} {tr('new message(s)')}<IconArrowDown size={14} />
                </button>
            ) : null}
            {footer}
            <div className={`chat-input${dragOver ? ' drag-over' : ''}`} {...dropProps}>
                {atts.length ? (
                    <ul className="chat-atts" aria-label={tr('Attachments')}>
                        {atts.map((a) => (
                            <li key={a.key} className={`chat-att ${a.state}`} title={a.error ?? a.name ?? a.file.name}>
                                {a.preview ? <img src={a.preview} alt="" /> : <span className="chat-att-ext">{(a.file.name.split('.').pop() ?? '').slice(0, 4) || tr('File')}</span>}
                                <span className="chat-att-name">{a.state === 'err' ? tr('Failed: {0}', a.error) : a.name ?? a.file.name}</span>
                                {a.state === 'up' ? <progress max={1} value={a.progress} aria-label={tr('Upload progress')} /> : null}
                                <button type="button" className="chat-att-x" aria-label={tr('Remove {0}', a.file.name)} onClick={() => dropAtt(a.key)}>×</button>
                            </li>
                        ))}
                    </ul>
                ) : null}
                <label htmlFor="decide-input" className="sr-only">{tr('Message to the analysis agent')}</label>
                <textarea
                    id="decide-input" ref={inputRef} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} onPaste={onPaste}
                    onCompositionStart={() => { composing.current = true; }}
                    onCompositionEnd={() => { setTimeout(() => { composing.current = false; }, 0); }}
                    placeholder={drafting
                        ? (!sid ? tr('Tell me what you want to do, or ask about this repository') : running ? tr('Agent is replying — stop it before sending another message') : tr('Add context, ask about the code, or have it draft a task card'))
                        : !sid ? tr('Ask directly, or click "Start chat" to let the agent summarize progress first') : running ? tr('Agent is replying — stop it before sending another message') : tr('Follow up, challenge, or add domain knowledge')}
                    readOnly={sending} aria-busy={sending} disabled={askLocked}
                />
                <div className="chat-input-bar">
                    <span className="spacer" />
                    {upload ? (
                        <>
                            <input ref={fileRef} type="file" multiple hidden
                                onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
                            <button type="button" className="send-btn ghost" onClick={() => fileRef.current?.click()}
                                disabled={sending || attUploading} title={tr('Attach files (you can also drop or paste them)')} aria-label={tr('Attach files')}>
                                <IconPaperclip />
                            </button>
                        </>
                    ) : null}
                    {composerRight}
                    {err ? <span className="note chat-err" role="alert" title={err}>{err}</span> : null}
                    {running ? (
                        <>
                            {stopping ? <span className="note" role="status">{tr('Stopping…')}</span> : null}
                            <button
                                type="button" className="send-btn ghost" onClick={() => void stop()} disabled={stopping} aria-busy={stopping}
                                title={stopping ? tr('Stopping…') : tr('Stop')} aria-label={stopping ? tr('Stopping…') : tr('Stop')}
                            >
                                <IconStop />
                            </button>
                        </>
                    ) : null}
                    {!sid && !text.trim() && !attNames.length ? (
                        <button type="button" className="btn small" disabled={starting || !!askUnavailable} onClick={() => void onStart().catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))}>{starting ? tr('Starting…') : tr('Start chat')}</button>
                    ) : (
                        <button
                            type="button" className="send-btn" disabled={running || sending || starting || attUploading || (!text.trim() && !attNames.length)} onClick={submit}
                            title={attUploading ? tr('Attachments are still uploading') : tr('Send (Enter)')} aria-label={tr('Send')}
                        >
                            <IconArrowUp />
                        </button>
                    )}
                </div>
            </div>
            <div className="chat-hint">
                {askUnavailable ? <span className="bad-text">{askUnavailable}</span>
                    : drafting ? tr('Read-only Q&A to understand the code and scope the task · Enter to send, Shift+Enter for a new line')
                    : upload ? tr('Chat with the analysis agent · Enter to send, Shift+Enter for a new line · paste, drop or attach files') : tr('Chat with the analysis agent · Enter to send, Shift+Enter for a new line')}
            </div>
        </div>
    );
}
