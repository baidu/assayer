// 单页工作台。左栏:项目 → issue 两级目录;中间:按路由显示项目表单 / 新建 issue / issue 视图;
// issue 视图下右栏可开合,看 loop 的中间产物、文件、运行状态。
import { tr, useLanguage } from '../i18n';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { iterHint, setIterHint } from '../lib/iterHint';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, REFRESH_EVENT, usePoll } from '../api/client';
import type { IssueDetail, Project, ProjectsView } from '../api/types';
import { Alert, Empty, Spinner } from '../components/ui';
import { IconPlus } from '../components/icons';
import { Sidebar } from '../components/workspace/Sidebar';
import { ProjectForm } from '../components/workspace/ProjectForm';
import { NewIssue } from '../components/workspace/NewIssue';
import { IssueView } from '../components/workspace/IssueView';
import { Inspector, type InspectState } from '../components/workspace/Inspector';
import { useIterSlot } from '../components/iter/useIterSlot';
import { shortcutOf } from '../lib/sidebar';
import { ITER_OPEN_EVENT } from '../lib/iterNav';

export type View = 'home' | 'new-project' | 'settings' | 'new-issue' | 'issue';

const PANEL_KEY = 'assayer-panel-open';
/** 与 tokens.css 的 --t-panel 一致:收起时滑出动画的时长 */
const PANEL_MS = 300;
/** 与 panel.css 的断点一致:窄屏下右栏浮在内容上方 */
const NARROW = '(max-width: 1200px)';
const isNarrow = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.(NARROW).matches;

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

function readWidth(key: string, initial: number, min: number, max: number): number {
    try {
        const v = Number(localStorage.getItem(key));
        return Number.isFinite(v) && v > 0 ? clamp(v, min, max) : initial;
    } catch {
        return initial;
    }
}

type DragHandlers = {
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
};

/**
 * 可拖动分栏宽度:localStorage 持久化,拖动/方向键都夹在 [min,max]。
 * direction=1 拖右变宽(左栏);direction=-1 拖左变宽(右栏)。
 */
function useDragWidth(key: string, initial: number, min: number, max: number, direction: 1 | -1): { width: number; handlers: DragHandlers } {
    const [width, setWidth] = useState(() => readWidth(key, initial, min, max));
    const drag = useRef<{ x: number; w: number } | null>(null);
    const latest = useRef(width);
    const save = (w: number): void => { try { localStorage.setItem(key, String(w)); } catch { /* ignore */ } };
    const finish = (): void => {
        drag.current = null;
        save(latest.current);
        document.body.classList.remove('is-resizing');
    };
    const handlers: DragHandlers = {
        onPointerDown: (e) => {
            drag.current = { x: e.clientX, w: width };
            latest.current = width;
            e.currentTarget.setPointerCapture(e.pointerId);
            document.body.classList.add('is-resizing');
            e.preventDefault();
        },
        onPointerMove: (e) => {
            const d = drag.current;
            if (!d) return;
            const next = clamp(d.w + direction * (e.clientX - d.x), min, max);
            latest.current = next;
            setWidth(next);
        },
        onPointerUp: (e) => {
            if (!drag.current) return;
            finish();
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
        },
        onPointerCancel: () => { if (drag.current) finish(); },
        onKeyDown: (e) => {
            const step = e.shiftKey ? 48 : 16;
            const delta = e.key === 'ArrowLeft' ? -direction * step : e.key === 'ArrowRight' ? direction * step : 0;
            if (!delta) return;
            e.preventDefault();
            const next = clamp(width + delta, min, max);
            latest.current = next;
            setWidth(next);
            save(next);
        },
    };
    return { width, handlers };
}

/** 分栏拖拽把手(窄屏隐藏,右栏浮层时不能拖) */
function Resizer({ label, handlers }: { label: string; handlers: DragHandlers }): JSX.Element {
    return (
        <div
            className="ws-resizer" role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0}
            {...handlers}
        />
    );
}

/**
 * 开合的挂载节奏:打开时先以收起态挂载,下一帧再切到展开态,CSS transition 才有起点可滑;
 * 收起时内容多留一个过渡时长再卸载,滑出动画有东西可滑,卸载后右栏的轮询也随之停掉。
 */
function usePresence(open: boolean, ms: number): { mounted: boolean; shown: boolean } {
    const [mounted, setMounted] = useState(open);
    const [shown, setShown] = useState(open);
    useEffect(() => {
        if (!open) {
            setShown(false);
            const t = setTimeout(() => setMounted(false), ms);
            return () => clearTimeout(t);
        }
        setMounted(true);
        let inner = 0;
        const outer = requestAnimationFrame(() => { inner = requestAnimationFrame(() => setShown(true)); });
        return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner); };
    }, [open, ms]);
    return { mounted: mounted || open, shown: open && shown };
}


function usePanelOpen(initialClosed = false, iterLoaded = false): [boolean, () => void] {
    // 窄屏下右栏会盖住标题,默认收起;initialClosed(纯目录对话)也默认收起——除非上次在这个对话里载入过 iter:
    // 那样右栏会在槽位取回后自动展开,中间栏在已画好之后整体变窄(实测布局位移 0.24),所以第一帧就按展开画;其余宽屏按上次的选择
    const [open, setOpen] = useState(() => {
        if (isNarrow()) return false;
        if (iterLoaded) return true;
        if (initialClosed) return false;
        try { return localStorage.getItem(PANEL_KEY) !== '0'; } catch { return true; }
    });
    const toggle = useCallback(() => setOpen((o) => {
        try { localStorage.setItem(PANEL_KEY, o ? '0' : '1'); } catch { /* ignore */ }
        return !o;
    }), []);
    return [open, toggle];
}

const SIDE_COLLAPSED_KEY = 'assayer-side-collapsed';

export function Workspace({ view }: { view: View }): JSX.Element {
    const language = useLanguage();
    useEffect(() => {
        document.documentElement.lang = language;
        document.title = tr('Assayer Console');
    }, [language]);
    const { pid = '', iid = '', sid } = useParams();
    const nav = useNavigate();
    const pv = usePoll<ProjectsView>(() => api.projects(), 5000);
    // 页面里有操作改变了 issue 状态(如续跑)时立刻刷新左栏,不等下一次轮询
    const reloadProjects = pv.reload;
    useEffect(() => {
        window.addEventListener(REFRESH_EVENT, reloadProjects);
        return () => window.removeEventListener(REFRESH_EVENT, reloadProjects);
    }, [reloadProjects]);
    const project = pv.data?.projects.find((p) => p.id === pid) ?? null;
    const side = useDragWidth('assayer-side-width', 272, 216, 480, 1);
    // 左栏可整栏收起(状态存 localStorage);快捷键与 ChatGPT 网页版一致
    const [desktopCollapsed, setSideCollapsed] = useState(() => { try { return localStorage.getItem(SIDE_COLLAPSED_KEY) === '1'; } catch { return false; } });
    // A narrow viewport gets its own temporary drawer. Keep the desktop preference intact.
    const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 680px)').matches);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const sideCollapsed = mobile ? !drawerOpen : desktopCollapsed;
    useEffect(() => {
        const media = window.matchMedia('(max-width: 680px)');
        const onChange = (): void => setMobile(media.matches);
        media.addEventListener('change', onChange);
        return () => media.removeEventListener('change', onChange);
    }, []);
    useEffect(() => setDrawerOpen(false), [mobile, view, pid, iid, sid]);
    const toggleSide = useCallback(() => {
        if (mobile) setDrawerOpen((open) => !open);
        else setSideCollapsed((c) => {
            try { localStorage.setItem(SIDE_COLLAPSED_KEY, c ? '0' : '1'); } catch { /* ignore */ }
            return !c;
        });
    }, [mobile]);
    const searchRef = useRef<HTMLInputElement>(null);
    const focusSearch = useRef(false);
    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (mobile && !sideCollapsed && e.key === 'Escape') { setDrawerOpen(false); return; }
            const k = shortcutOf(e);
            if (!k) return;
            e.preventDefault();
            if (k === 'toggle') toggleSide();
            else if (k === 'new') nav(pid ? `/p/${encodeURIComponent(pid)}/new` : '/new');
            else if (sideCollapsed) { focusSearch.current = true; toggleSide(); }
            else searchRef.current?.focus();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [toggleSide, nav, pid, sideCollapsed, mobile]);
    useEffect(() => { if (!sideCollapsed && focusSearch.current) { focusSearch.current = false; searchRef.current?.focus(); } }, [sideCollapsed]);
    const sideProps = { data: pv.data, activePid: pid, activeIid: iid, width: side.width, collapsed: sideCollapsed, onToggle: toggleSide, searchRef };

    const sidebar = (
        <>
            <Sidebar {...sideProps} activeSid={sid} />
            {mobile && drawerOpen ? <div className="side-backdrop" onClick={toggleSide} aria-hidden="true" /> : null}
            {sideCollapsed || mobile ? null : <Resizer label={tr('Resize left sidebar')} handlers={side.handlers} />}
        </>
    );

    let center: JSX.Element;
    if (!pv.data) {
        center = pv.error ? <div className="ws-pad"><Alert tone="err" title={tr('Failed to load project')}>{pv.error}</Alert></div> : <div className="ws-pad"><Spinner /></div>;
    } else if (view === 'new-project') {
        center = <ProjectForm meta={pv.data} onSaved={(p) => { pv.reload(); nav(`/p/${encodeURIComponent(p.id)}/new`); }} />;
    } else if (view !== 'home' && !project) {
        center = <div className="ws-pad"><Empty>{tr('Project not found.')}<Link to="/">{tr('Back')}</Link></Empty></div>;
    } else if (view === 'settings') {
        center = <ProjectForm key={project!.id} meta={pv.data} project={project!} onSaved={() => pv.reload()} onDeleted={() => { pv.reload(); nav('/'); }} />;
    } else if (view === 'new-issue') {
        center = <NewIssue key={project!.id} project={project!} onCreated={(id) => { pv.reload(); nav(`/p/${encodeURIComponent(project!.id)}/i/${encodeURIComponent(id)}`); }} />;
    } else if (view === 'issue') {
        return (
            <div className="ws">
                {sidebar}
                <IssueWorkspace key={iid} project={project!} issueId={iid} sid={sid} />
            </div>
        );
    } else {
        center = <Home data={pv.data} />;
    }
    return (
        <div className="ws">
            {sidebar}
            <main className="ws-center">{center}</main>
        </div>
    );
}

function Home({ data }: { data: ProjectsView }): JSX.Element {
    return (
        <div className="ws-home">
            <h1>Assayer</h1>
            <p className="note">
                {data.projects.length
                    ? tr('Choose a chat or task in the sidebar, or open another project.')
                    : tr('Open a folder to start a project. You can explore the code, chat with an agent, or run a workflow.')}
            </p>
            <Link className="btn" to="/new"><IconPlus size={18} />{tr('New project')}</Link>
        </div>
    );
}

function IssueWorkspace({ project, issueId, sid }: { project: Project; issueId: string; sid: string | undefined }): JSX.Element {
    const detail = usePoll<IssueDetail | null>(() => api.issue(issueId), 5000, [issueId]);
    // 目录项目(project.dir)就是对话工作台:用 project.dir 判,而不是等 issue 回灌进列表
    // —— 新建对话那一刻 issue 还没进 project.issues,用 kind 判会漏成 false、右栏错误默认到流水线「运行」页
    const isChat = !!project.dir || project.issues.find((i) => i.id === issueId)?.kind === 'chat';
    const [panelOpen, togglePanel] = usePanelOpen(isChat, iterHint(issueId));
    const right = useDragWidth('assayer-panel-width', 460, 320, 720, -1);
    // 上次载入过 iter:第一帧就停在「迭代」页签(否则先画「改动」再跳过去)
    const [inspect, setInspect] = useState<InspectState>(() => ({ tab: iterHint(issueId) ? 'iter' : isChat ? 'changes' : 'run', file: null }));
    const presence = usePresence(panelOpen, PANEL_MS);
    const issue = project.issues.find((i) => i.id === issueId) ?? null;
    const repo = project.repos.find((r) => r.id === issue?.repoId) ?? null;
    const wrapRef = useRef<HTMLDivElement>(null);
    const iter = useIterSlot(issueId);
    // 纯目录对话:像 Codex 一样只有对话,右栏不默认展开、不显示流水线页签;跑过默认代码 iter 后才出现
    const pipelineRan = !!(detail.data && (detail.data.mod.input || detail.data.verdict));
    // 载入的 iter 就是交给 S1 流水线跑的默认代码 iter(runId=issueId):右栏直接用原来那套运行/进度/Diff
    const pipelineBacked = !!iter.id && iter.runId === issueId;

    // 载入 iter 时右栏自动展开并切到「迭代」;卸载后若还停在「迭代」就退回(目录对话回「改动」,报告任务回「运行」)
    const loadedId = iter.id;
    const slotLoaded = iter.slotLoaded;
    useEffect(() => {
        // 槽位还没取回时 id = null 只是「还不知道」:这时别清记号、别退页签(否则第一帧的占位刚画上就被撤掉)
        if (!slotLoaded) return;
        setIterHint(issueId, !!loadedId);
        if (loadedId) {
            setInspect((s) => ({ ...s, tab: 'iter' }));
            // 窄屏上右栏是盖住对话的浮层:打开对话时只是恢复槽位就别自动盖上去,人刚点「载入」才展开
            if (!panelOpen && !(iter.restored && isNarrow())) togglePanel();
        } else {
            setInspect((s) => (s.tab === 'iter' ? { ...s, tab: isChat ? 'changes' : 'run' } : s));
        }
        // 只在载入/卸载那一刻联动,之后人手动切页签、收右栏不再被拉回来
    }, [loadedId, slotLoaded]);

    // 收起后整块 inert:滑出的那 300ms 里内容还挂着,不能被 Tab 到,读屏也不读
    useEffect(() => {
        const el = wrapRef.current as (HTMLDivElement & { inert: boolean }) | null;
        if (el) el.inert = !panelOpen;
    }, [panelOpen, issue]);
    // 窄屏浮层打开时把焦点移进去;关掉时如果焦点在面板里,还给头部的开合按钮
    useEffect(() => {
        if (panelOpen && isNarrow()) requestAnimationFrame(() => wrapRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus());
    }, [panelOpen]);
    const closePanel = useCallback(() => {
        if (!panelOpen) return;
        const inside = !!wrapRef.current?.contains(document.activeElement);
        togglePanel();
        if (inside) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.panel-toggle')?.focus());
    }, [panelOpen, togglePanel]);
    useEffect(() => {
        if (!panelOpen) return undefined;
        const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape' && isNarrow()) closePanel(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [panelOpen, closePanel]);

    const openFile = useCallback((file: NonNullable<InspectState['file']>) => {
        setInspect({ tab: 'files', file });
        if (!panelOpen) togglePanel();
    }, [panelOpen, togglePanel]);
    const openTab = useCallback((tab: InspectState['tab']) => {
        setInspect((s) => ({ ...s, tab }));
        if (!panelOpen) togglePanel();
    }, [panelOpen, togglePanel]);
    // 对话里的运行卡片「查看结果 / 过程」:打开右栏并切到迭代页(具体哪一段由迭代页自己取)
    useEffect(() => {
        const on = (): void => openTab('iter');
        window.addEventListener(ITER_OPEN_EVENT, on);
        return () => window.removeEventListener(ITER_OPEN_EVENT, on);
    }, [openTab]);

    return (
        <>
            <main className="ws-center">
                {issue ? (
                    <IssueView
                        project={project} issue={issue} repo={repo} issueId={issueId} sid={sid} detail={detail}
                        panelOpen={panelOpen} onTogglePanel={togglePanel} onOpenFile={openFile} onOpenTab={openTab} iter={iter}
                    />
                ) : <div className="ws-pad"><Empty>{tr('Task not found in this project.')}</Empty></div>}
            </main>
            {issue ? (
                <>
                    <div className={`ws-scrim${panelOpen ? ' on' : ''}`} onClick={closePanel} aria-hidden="true" />
                    {panelOpen ? <Resizer label={tr('Resize right panel')} handlers={right.handlers} /> : null}
                    <div
                        ref={wrapRef} className={`ws-panel-wrap${presence.shown ? ' open' : ''}`}
                        style={{ '--panel-w': `${right.width}px` } as CSSProperties}
                    >
                        {presence.mounted ? <Inspector issueId={issueId} sid={sid} detail={detail.data} state={inspect} setState={setInspect} onClose={closePanel} reload={detail.reload} iter={iter} dirChat={isChat} pipelineRan={pipelineRan} pipelineBacked={pipelineBacked} /> : null}
                    </div>
                </>
            ) : null}
        </>
    );
}
