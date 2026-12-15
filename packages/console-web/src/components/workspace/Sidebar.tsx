// 左栏:项目(一级)→ issue/对话(二级)。代码仓项目的 issue 下还有「分析会话」三级;目录项目的对话本身就是一段会话,不再展开三级。
// 项目行可折叠,悬停出「新建」「设置」;顶部搜索(按标题过滤所有项目);对话按 今天 / 昨天 / 7 天内 / 更早 分组;
// 对话行悬停出「重命名」「删除」;左栏可整栏收起成窄边;底部是流水线占用与主题切换。
import { tr, setLanguage, translateLabel, useLanguage } from '../../i18n';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { api, usePoll, REFRESH_EVENT } from '../../api/client';
import { decideApi, NEW_SID, SESSIONS_EVENT } from '../../api/decide';
import type { ProjectsView } from '../../api/types';
import { fmtTime, relTime } from '../../lib/format';
import { groupByTime, matchTitle } from '../../lib/sidebar';
import { ISSUE_STATUS, statusOf } from '../../lib/status';
import { THEME_LABEL, useTheme } from '../../theme';
import { Confirm } from '../ui';
import { IconAuto, IconChevron, IconClose, IconEdit, IconMoon, IconPlus, IconSearch, IconSettings, IconSidebarLeft, IconSun } from '../icons';

function LanguageSwitch({ compact = false }: { compact?: boolean }): JSX.Element {
    const language = useLanguage();
    if (compact) {
        const toEnglish = language === 'zh-CN';
        const label = toEnglish ? 'Switch to English' : '切换至中文';
        return (
            <button type="button" className="icon-btn lang-toggle" title={label} aria-label={label}
                lang={toEnglish ? 'en' : 'zh-CN'} onClick={() => setLanguage(toEnglish ? 'en' : 'zh-CN')}>
                {toEnglish ? 'EN' : '中'}
            </button>
        );
    }
    return (
        <div className="lang-switch" role="group" aria-label={tr('Language')}>
            <button type="button" lang="zh-CN" aria-pressed={language === 'zh-CN'} onClick={() => setLanguage('zh-CN')}>中文</button>
            <button type="button" lang="en" aria-pressed={language === 'en'} onClick={() => setLanguage('en')}>English</button>
        </div>
    );
}

const FOLD_KEY = 'assayer-folded-projects';

function readFolded(): string[] {
    try { return JSON.parse(localStorage.getItem(FOLD_KEY) ?? '[]') as string[]; } catch { return []; }
}

/** 行内改标题:回车 / 失焦保存,Esc 取消;保存失败把原因放在输入框下面 */
function RenameInput({ initial, onSave, onDone }: { initial: string; onSave: (t: string) => Promise<void>; onDone: () => void }): JSX.Element {
    const [v, setV] = useState(initial);
    const [err, setErr] = useState<string | null>(null);
    const busy = useRef(false);
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
    const save = async (): Promise<void> => {
        if (busy.current) return;
        const t = v.trim();
        if (!t || t === initial) { onDone(); return; }
        busy.current = true;
        try { await onSave(t); onDone(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); busy.current = false; }
    };
    return (
        <span className="side-rename">
            <input ref={ref} value={v} maxLength={80} aria-label={tr('New title')} onChange={(e) => setV(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } else if (e.key === 'Escape') { e.preventDefault(); onDone(); } }}
                onBlur={() => void save()} />
            {err ? <span className="confirm-err" role="alert">{err}</span> : null}
        </span>
    );
}

/**
 * 第三级:当前 issue 下与分析智能体的会话(新的在前)。路由没带 sid 时中间显示的是最新一个,这里也高亮它。
 * 决策工位不可用(没配底座 / 暴露在网络上被禁用)时整块不显示。
 */
function SessionList({ issueId, issuePath, activeSid }: { issueId: string; issuePath: string; activeSid?: string }): JSX.Element | null {
    const ss = usePoll(() => decideApi.sessions(issueId), 5000, [issueId]);
    const reload = ss.reload;
    const nav = useNavigate();
    const [editing, setEditing] = useState<string | null>(null);
    useEffect(() => {
        window.addEventListener(SESSIONS_EVENT, reload);
        return () => window.removeEventListener(SESSIONS_EVENT, reload);
    }, [reload]);
    if (!ss.data) return null;
    const list = ss.data.sessions;
    const enc = encodeURIComponent;
    const remove = async (sid: string, on: boolean): Promise<void> => {
        await decideApi.remove(issueId, sid);
        window.dispatchEvent(new Event(SESSIONS_EVENT));
        // 删的是正在看的那个:回到任务页,中间改显示剩下最新的一个会话
        if (on) nav(issuePath);
    };
    return (
        <ul className="side-sessions" aria-label={tr('Chats with the analysis agent')}>
            {list.map((s, idx) => {
                const on = activeSid ? activeSid === s.sid : idx === 0;
                const label = s.title ?? tr('Analysis · {0}', fmtTime(Date.parse(s.createdAt)).slice(5));
                if (editing === s.sid) {
                    return (
                        <li key={s.sid} className="side-sess-row editing">
                            <RenameInput initial={label} onDone={() => setEditing(null)} onSave={async (t) => { await decideApi.renameSession(issueId, s.sid, t); reload(); }} />
                        </li>
                    );
                }
                return (
                    <li key={s.sid} className={`side-sess-row${on ? ' on' : ''}`}>
                        <Link
                            to={`${issuePath}/s/${enc(s.sid)}`} className={`side-sess${on ? ' on' : ''}`} aria-current={on ? 'page' : undefined}
                            title={`${label}\n${tr('{0} started · {1} turns{2}', fmtTime(Date.parse(s.createdAt)), s.turns, s.running ? ' ' + tr('· Answering') : '')}`}
                        >
                            <span className="side-ititle">{label}</span>
                            {s.running ? <i className="dot run" aria-label={tr('Answering')} /> : <span className="side-time">{relTime(Date.parse(s.updatedAt))}</span>}
                        </Link>
                        <span className="side-row-acts">
                            <button type="button" className="icon-btn hover-only" title={tr('Rename')} aria-label={tr('Rename chat {0}', label)} onClick={() => setEditing(s.sid)}><IconEdit size={12} /></button>
                            <Confirm className="side-del-confirm" yes={tr('Delete')} danger onConfirm={() => remove(s.sid, on)} trigger={(arm) => (
                                <button
                                    type="button" className="icon-btn hover-only" disabled={s.running}
                                    title={s.running ? tr('A chat that is answering cannot be deleted; stop it first') : tr('Delete this chat (the record is moved to the archive directory)')} aria-label={tr('Delete chat {0}', label)}
                                    onClick={arm}
                                >
                                    <IconClose size={12} />
                                </button>
                            )} />
                        </span>
                    </li>
                );
            })}
            <li>
                <Link to={`${issuePath}/s/${NEW_SID}`} className={`side-sess new${activeSid === NEW_SID ? ' on' : ''}`}>
                    <IconPlus size={12} /><span className="side-ititle">{tr('New chat')}</span>
                </Link>
            </li>
        </ul>
    );
}

/** 项目下的对话列表:始终挂载,收起时 inert(里面的链接不进 Tab 顺序,读屏也不读) */
function SideCollapse({ open, children }: { open: boolean; children: ReactNode }): JSX.Element {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => { const el = ref.current as (HTMLDivElement & { inert: boolean }) | null; if (el) el.inert = !open; }, [open]);
    return <div ref={ref} className="side-collapse" aria-hidden={!open}>{children}</div>;
}

const THEME_ICON = { system: IconAuto, light: IconSun, dark: IconMoon } as const;

export function Sidebar({ data, activePid, activeIid, activeSid, width, collapsed = false, onToggle, searchRef }: {
    data: ProjectsView | null; activePid: string; activeIid: string; activeSid?: string; width?: number;
    collapsed?: boolean; onToggle?: () => void; searchRef?: RefObject<HTMLInputElement>;
}): JSX.Element {
    const navTo = useNavigate();
    const [folded, setFolded] = useState<string[]>(readFolded);
    const [q, setQ] = useState('');
    const [editing, setEditing] = useState<string | null>(null);
    const { mode, cycle } = useTheme();
    const flip = (pid: string): void => setFolded((f) => {
        const next = f.includes(pid) ? f.filter((x) => x !== pid) : [...f, pid];
        try { localStorage.setItem(FOLD_KEY, JSON.stringify(next)); } catch { /* ignore */ }
        return next;
    });
    // 进到某个项目的 issue 时,如果它是收起的就自动展开;之后仍可手动收起
    useEffect(() => {
        if (activePid && folded.includes(activePid)) flip(activePid);
    }, [activePid]);
    const enc = encodeURIComponent;
    const ThemeIc = THEME_ICON[mode];
    const themeBtn = (
        <button type="button" className="icon-btn" onClick={cycle} title={tr('Theme: {0} (click to switch)', translateLabel(THEME_LABEL[mode]))} aria-label={tr('Theme: {0}, click to switch', translateLabel(THEME_LABEL[mode]))}><ThemeIc /></button>
    );
    const newHref = activePid ? `/p/${enc(activePid)}/new` : '/new';

    if (collapsed) {
        return (
            <nav className="ws-side rail" aria-label={tr('Projects and tasks (collapsed)')}>
                <button type="button" className="icon-btn" onClick={onToggle} title={tr('Expand left panel (⌘/Ctrl+Shift+S)')} aria-label={tr('Expand left panel')}><IconSidebarLeft /></button>
                <Link to={newHref} className="icon-btn" title={activePid ? tr('New chat (⌘/Ctrl+Shift+O)') : tr('New project')} aria-label={activePid ? tr('New chat') : tr('New project')}><IconPlus /></Link>
                <span className="spacer" />
                <LanguageSwitch compact />
                {themeBtn}
            </nav>
        );
    }

    const searching = !!q.trim();
    const projects = (data?.projects ?? []).map((p) => {
        const nameHit = searching && matchTitle(p.name, q);
        const issues = [...p.issues].reverse().filter((i) => !searching || nameHit || matchTitle(i.title, q));
        return { p, issues, show: !searching || nameHit || issues.length > 0 };
    }).filter((x) => x.show);

    return (
        <nav className="ws-side" aria-label={tr('Projects and tasks')} style={width ? { width } : undefined}>
            <div className="side-head">
                <Link to="/" className="side-brand">Assayer</Link>
                <Link to="/new" className="icon-btn" title={tr('New project')} aria-label={tr('New project')}><IconPlus /></Link>
                {onToggle ? <button type="button" className="icon-btn" onClick={onToggle} title={tr('Collapse left panel (⌘/Ctrl+Shift+S)')} aria-label={tr('Collapse left panel')}><IconSidebarLeft /></button> : null}
            </div>
            <div className="side-search">
                <IconSearch size={16} />
                <input ref={searchRef} type="search" value={q} placeholder={tr('Search chats')} aria-label={tr('Search chats by title')}
                    onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { setQ(''); e.currentTarget.blur(); } }} />
                {!q ? <kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd> : null}
            </div>
            <div className="side-list">
                {!searching && data?.projects.length === 0 ? <div className="side-empty">{tr('No projects yet')}</div> : null}
                {searching && !projects.length ? <div className="side-empty">{tr('No chats found for “{0}”', q.trim())}</div> : null}
                {projects.map(({ p, issues }) => {
                    const open = searching || !folded.includes(p.id);
                    const groups = groupByTime(issues, (i) => Date.parse(i.createdAt));
                    const showHeads = groups.length > 1;
                    return (
                        <div key={p.id} className={`side-project${open ? ' open' : ''}`}>
                            <div className={`side-prow${p.id === activePid && !activeIid ? ' on' : ''}`}>
                                <button type="button" className="side-fold" aria-expanded={open} onClick={() => flip(p.id)} disabled={searching}>
                                    <IconChevron size={12} className="chev" />
                                    <span className="side-pname" title={p.name}>{p.name}</span>
                                </button>
                                <Link to={`/p/${enc(p.id)}/new`} className="icon-btn hover-only" title={p.dir ? tr('New chat') : tr('New task')} aria-label={tr('{0} under {1}', p.dir ? tr('Start a new chat') : tr('Create a new task'), p.name)}><IconPlus size={14} /></Link>
                                <Link to={`/p/${enc(p.id)}/settings`} className="icon-btn hover-only" title={tr('Project settings')} aria-label={tr('Settings for {0}', p.name)}><IconSettings size={14} /></Link>
                            </div>
                            {/* 始终挂载,靠 grid 行高 0fr↔1fr 做展开收起动画;收起时里面的链接不进 Tab 顺序 */}
                            <SideCollapse open={open}>
                                <ul className="side-issues">
                                    {p.issues.length === 0 ? <li className="side-empty"><Link to={`/p/${enc(p.id)}/new`}>{p.dir ? tr('Start the first chat') : tr('New task')}</Link></li> : null}
                                    {groups.map((g) => [
                                        showHeads ? <li key={`h-${g.label}`} className="side-group" aria-hidden="true">{tr(g.label)}</li> : null,
                                        ...g.items.map((i) => {
                                            const st = statusOf(ISSUE_STATUS, i.status);
                                            const path = `/p/${enc(p.id)}/i/${enc(i.id)}`;
                                            const delChat = async (): Promise<void> => {
                                                await api.deleteChat(p.id, i.id);
                                                window.dispatchEvent(new Event(REFRESH_EVENT));
                                                if (i.id === activeIid) navTo('/');
                                            };
                                            if (editing === i.id) {
                                                return (
                                                    <li key={i.id} className="side-issue-row editing">
                                                        <RenameInput initial={i.title} onDone={() => setEditing(null)}
                                                            onSave={async (t) => { await api.renameChat(p.id, i.id, t); window.dispatchEvent(new Event(REFRESH_EVENT)); }} />
                                                    </li>
                                                );
                                            }
                                            return (
                                                <li key={i.id} className="side-issue-row">
                                                    <NavLink to={path} className={({ isActive }) => `side-issue${isActive ? ' on' : ''}`} title={`${i.title}\n${i.id} · ${st.label}`}>
                                                        <i className={`dot ${st.tone}`} aria-hidden="true" /><span className="sr-only">{st.label}:</span>
                                                        <span className="side-ititle">{i.title}</span>
                                                        <span className="side-time">{relTime(Date.parse(i.createdAt))}</span>
                                                    </NavLink>
                                                    {/* 目录对话:两级(项目 → 对话),可重命名、行内两步确认删除;代码仓 issue 才展开三级分析会话 */}
                                                    {i.kind === 'chat'
                                                        ? (
                                                            <span className="side-row-acts">
                                                                <button type="button" className="icon-btn hover-only" title={tr('Rename')} aria-label={tr('Rename chat {0}', i.title)} onClick={() => setEditing(i.id)}><IconEdit size={12} /></button>
                                                                <Confirm className="side-del-confirm" yes={tr('Delete')} danger onConfirm={delChat} trigger={(arm) => <button type="button" className="icon-btn hover-only" title={tr('Delete this chat')} aria-label={tr('Delete chat {0}', i.title)} onClick={arm}><IconClose size={12} /></button>} />
                                                            </span>
                                                        )
                                                        : (i.id === activeIid ? <SessionList issueId={i.id} issuePath={path} activeSid={activeSid} /> : null)}
                                                </li>
                                            );
                                        }),
                                    ])}
                                </ul>
                            </SideCollapse>
                        </div>
                    );
                })}
            </div>
            <div className="side-foot">
                <LanguageSwitch />
                {themeBtn}
            </div>
        </nav>
    );
}
