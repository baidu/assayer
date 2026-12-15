// 中间栏 · issue 视图:标题 + 全局 loop 进度(顶部)+ 决策工位对话(问分析智能体 / 指导流水线 / 落地栏)。
import { tr, iterTitle, useLanguage } from '../../i18n';
import { useCallback, useEffect, useState, useMemo } from 'react';
import { iterHint } from '../../lib/iterHint';
import { useNavigate } from 'react-router-dom';
import { api, REFRESH_EVENT, useAsync, type AsyncState } from '../../api/client';
import { uploadFile } from '../../lib/upload';
import { runCardEvents } from '../../lib/runCards';
import { RunCard } from '../iter/RunCard';
import type { RunSummary } from '../../api/iter';
import { dropSession, getSessionSnap, latestSid, putSessionMeta } from '../../lib/sessionSnapshot';
import { citeToFile, decideApi, NEW_SID, SESSIONS_EVENT, useDecideStream, type Entry, type LiveInfo, type Proposal, type UserVia } from '../../api/decide';
import { iterApi } from '../../api/iter';
import type { IssueDetail, Project, ProjectIssue, ProjectRepo } from '../../api/types';
import { fmtDuration, shortRepo } from '../../lib/format';
import { loopView } from '../../lib/loop';
import { ISSUE_STATUS, statusOf, verdictText } from '../../lib/status';
import { Chat } from '../decide/Chat';
import { ModelPicker } from '../decide/ModelPicker';
import { PermPicker } from '../decide/PermPicker';
import { liveText, useSteers } from '../decide/steer';
import { Alert, Confirm, ConnLost, Pill, Spinner } from '../ui';
import { LoopStrip } from './LoopStrip';
import { IconSidebarRight, IconStop } from '../icons';
import type { InspectState } from './Inspector';
import { IterStrip } from '../iter/IterStrip';
import { IterOptions } from '../iter/IterOptions';
import type { IterSlot } from '../iter/useIterSlot';

export function IssueView({ project, issue, repo, issueId, sid, detail, panelOpen, onTogglePanel, onOpenFile, onOpenTab, iter }: {
    project: Project; issue: ProjectIssue; repo: ProjectRepo | null; issueId: string; sid: string | undefined; detail: AsyncState<IssueDetail | null>;
    panelOpen: boolean; onTogglePanel: () => void;
    onOpenFile: (f: NonNullable<InspectState['file']>) => void; onOpenTab: (t: InspectState['tab']) => void;
    iter: IterSlot;
}): JSX.Element {
    const steer = useSteers(issueId);
    const d = detail.data;
    // 「在不在跑」以 issue 详情这一路轮询为准(steer 那路只补当前阶段),两路不同步时进度条不会来回跳
    const live = d?.busy?.runId === issueId
        ? steer.live ?? { kind: d.busy.kind ?? 's1', stage: null, startedAt: d.busy.startedAt }
        : null;
    const [stopping, setStopping] = useState(false);
    const [stopErr, setStopErr] = useState<string | null>(null);
    // 看着这条 loop 在跑时才能停;停止后已产出的阶段会保留,可再用「续跑…」接着来
    const stopRun = async (): Promise<void> => {
        setStopping(true); setStopErr(null);
        try {
            const r = await api.stop(issueId);
            if (!r.ok) setStopErr(r.message);
            detail.reload(); steer.reload();
            window.dispatchEvent(new Event(REFRESH_EVENT));
        } catch (e) {
            setStopErr(e instanceof Error ? e.message : String(e));
        } finally {
            setStopping(false);
        }
    };
    // 左栏的项目列表另一路轮询,刚点了续跑时会慢几秒;头部状态以详情里的 busy 为准,和进度条保持一致
    // 开跑前(判断中 / 对话中)同理以详情里的草稿为准:点了「直接开跑」后不等左栏刷新
    const phase = !live && d?.draft && d.draft.state !== 'started' ? (issue.status === 'drafting' || d.draft.state === 'drafting' ? 'drafting' : 'triage') : null;
    const status = live ? 'running' : phase ?? (issue.status === 'triage' || issue.status === 'drafting' ? 'queued' : issue.status);
    const st = statusOf(ISSUE_STATUS, status);
    const idle = status !== 'running' && status !== 'queued' && !phase;
    const [starting, setStarting] = useState(false);
    const [startErr, setStartErr] = useState<string | null>(null);
    const refresh = (): void => { detail.reload(); window.dispatchEvent(new Event(REFRESH_EVENT)); };
    const act = async (fn: () => Promise<{ ok: boolean; message: string }>): Promise<void> => {
        setStarting(true); setStartErr(null);
        try { const r = await fn(); if (!r.ok) setStartErr(r.message); refresh(); } catch (e) { setStartErr(e instanceof Error ? e.message : String(e)); } finally { setStarting(false); }
    };
    const toDraft = (): void => { void act(() => api.toDraft(issueId)); };

    // 目录对话:载入了任何 iter 就只看 iter 卡(IterStrip 画它自己的节点条与运行态;旧的流水线进度卡画的是旧流水线的
    // 五个阶段,对制品种子是错的,对流水线型 iter 又和 iter 卡重复——多半还是上一轮留下的「已中断」);
    // 没载入 iter 时沿用原逻辑:跑过 / 正在跑流水线才显示
    const legacyHidden = issue.kind === 'chat' && (!!iter.id || !(d?.verdict || live));
    return (
        <div className="issue-view">
            <header className="iv-head">
                <div className="iv-title">
                    <h1 title={issue.title}>{issue.title}</h1>
                    <div className="iv-sub">
                        <code title={project.dir ?? repo?.url}>{project.dir ?? shortRepo(repo?.url)}</code>
                        <code>{issueId}</code>
                        <span>{project.codingAgent}{project.model ? ` / ${project.model}` : ''}</span>
                    </div>
                </div>
                <div className="iv-actions">
                    <Pill tone={st.tone}>{st.label}</Pill>
                    {d?.mod.summary.reworkRounds ? <Pill tone="mut">{tr('Rework')} {d.mod.summary.reworkRounds} {tr('rounds')}</Pill> : null}
                    {live ? (
                        <Confirm prompt={tr('Stop this round? Stages that have already produced output are kept, and you can resume later.')} yes={tr('Stop')} danger onConfirm={stopRun} trigger={(arm) => (
                            <button
                                type="button" className="btn ghost danger small" disabled={stopping}
                                onClick={arm} title={tr('Stop this loop round; stages that have already produced output are kept, and you can resume later')}
                            >
                                <IconStop size={12} />{stopping ? tr('Stopping…') : tr('Stop')}
                            </button>
                        )} />
                    ) : null}
                    {idle && !legacyHidden && !(issue.kind === 'chat' && !(d?.mod.input || d?.verdict)) ? <button type="button" className="btn ghost small" onClick={() => onOpenTab('run')}>{tr('Resume…')}</button> : null}
                    <button
                        type="button" className={`icon-btn panel-toggle${panelOpen ? ' on' : ''}`} onClick={onTogglePanel}
                        title={panelOpen ? tr('Collapse right panel') : tr('Expand right panel: artifacts, files, and run status')} aria-label={panelOpen ? tr('Collapse right panel') : tr('Expand right panel')} aria-pressed={panelOpen}
                    >
                        <IconSidebarRight open={panelOpen} size={18} />
                    </button>
                </div>
            </header>

            {stopErr ? <Alert tone="err" title={tr('Failed to stop')}>{stopErr}</Alert> : null}
            {startErr ? <Alert tone="err" title={tr('Failed to start')}>{startErr}</Alert> : null}

            {/* 载入了非流水线型 iter(如制品种子)时,旧的流水线进度卡(多半是上一轮留下的「已中断」)不再显示,只看 iter 卡 */}
            {/* detail.data === null: this build has no legacy-pipeline endpoint (repository tasks run through iters) — nothing to show */}
            {legacyHidden || detail.data === null ? null : d ? (
                <section className="iv-progress">
                    <LoopStrip steps={loopView(d, live).steps} />
                    <StatusLine d={d} status={status} live={live} phase={phase} onOpenTab={onOpenTab} onToDraft={toDraft} busy={starting} chatNoRun={issue.kind === 'chat' && !(d.mod.input || d.verdict)} />
                </section>
            ) : detail.error ? <Alert tone="err" title={tr('Failed to load task')}>{detail.error}</Alert> : <div className="iv-progress loading"><Spinner /></div>}

            {/* 上次载入着 iter、槽位还没取回:先占一条同高的位置,条带到了替换它,对话不被往下推 */}
            {!iter.id && !iter.slotLoaded && iterHint(issueId) ? <div className="iter-strip iter-strip-ph" aria-hidden="true"><div className="iter-strip-head"><span className="skel-line" style={{ width: '45%' }} /></div></div> : null}
            <IterStrip iter={iter} pipelineBacked={!!iter.id && iter.runId === issueId} />

            <Conversation projectId={project.id} issueId={issueId} sidParam={sid} detail={d} reload={detail.reload} steer={steer} pipelineRunning={!!live} onOpenFile={onOpenFile}
                drafting={phase === 'drafting'} iter={iter} />
        </div>
    );
}

/** 状态行两行:第一行说现在怎样(人话),第二行说为什么、下一步做什么。原始结论只放在悬停提示里 */
function StatusLine({ d, status, live, phase, onOpenTab, onToDraft, busy, chatNoRun }: {
    d: IssueDetail; status: string; live: LiveInfo | null; phase: 'triage' | 'drafting' | null; onOpenTab: (t: InspectState['tab']) => void;
    onToDraft: () => void; busy: boolean; chatNoRun?: boolean;
}): JSX.Element {
    let title: string;
    let next: string;
    const t = d.draft?.triage;
    // 停在问题分析(描述不够流水线定位 / 写验收标准)→ 可以转成开跑前对话,把要做的事先聊清楚
    const canDraft = !live && !phase && d.verdict?.cause === 'analysis-failed';
    if (phase === 'triage') {
        title = tr('Checking whether the task is clear');
        next = tr('The analysis agent is reading the description and codebase. It helps you pin the task down in a chat first; when the task is clear it writes a task card.');
    } else if (phase === 'drafting') {
        title = tr('In chat · Clarify with the analysis agent what needs to be done');
        next = t?.error ? tr('Could not determine this automatically ({0}); clarify it in the chat below before starting.', t.error)
            : `${t?.reason || tr('The description is not yet enough for the pipeline to start')}${t?.missing.length ? tr('. Still missing: {0}', t.missing.join(';')) : ''}`;
    } else if (live) {
        // ① 还没产出时在问题分析(读描述、定位代码、写验收标准,一般 5–10 分钟),别显示成修改里的某个阶段
        title = tr('Running · {0}', d.mod.input ? liveText(live) : tr('Problem analysis'));
        const ms = Date.now() - Date.parse(live.startedAt);
        next = tr('{0}You can ask the analysis agent about progress in the chat below at any time.', Number.isFinite(ms) ? tr('Ran for {0}.', fmtDuration(ms)) : '');
    } else if (status === 'queued') {
        title = tr('Queued{0}', d.mod.summary.queuePos ? tr(' · position {0}', d.mod.summary.queuePos) : '');
        next = tr('The pipeline runs one task at a time; this one starts automatically when its turn comes.');
    } else if (d.verdict?.verdict) {
        ({ title, next } = verdictText(d.verdict));
    } else if (d.mod.summary.fail) {
        title = tr('Failed to start · {0}', d.mod.summary.fail.label);
        next = d.mod.summary.fail.hint;
    } else {
        title = tr('Interrupted');
        next = tr('The pipeline process is no longer running; you can resume it from the "Run" tab in the right panel.');
    }
    // 问题分析没过门禁:把最后一次被打回的原因直接列出来(原先只有通用提示,看不出卡在哪)
    const gateLast = !live && !phase && d.verdict?.cause === 'analysis-failed' ? d.analysisGate?.attempts.slice(-1)[0] : undefined;
    // 交人工前 Resumer 诊断过:把它的结论带出来("判不了"的原因 / 判需要人的理由)
    const resumerNote = !live && !phase && d.verdict?.verdict === 'needsHuman' ? /Resumer (?:第 \d+ 次|attempt \d+)[\s\S]*$/.exec(d.verdict.reason ?? '')?.[0] : undefined;
    return (
        <div className="iv-status">
            <div className="iv-status-text" title={d.verdict?.reason || undefined}>
                <div className="iv-status-title">{phase === 'triage' ? <Spinner /> : null}{title}</div>
                <div className="iv-status-detail">{gateLast ? tr('Problem analysis was attempted {0} times without passing the gate.', d.analysisGate!.attempts.length) : next}</div>
                {gateLast ? (
                    <ul className="iv-status-list">
                        {gateLast.problems.slice(0, 5).map((p, i) => <li key={i}><code>{p.field}</code>{p.why ? `:${p.why}` : ''}</li>)}
                        {gateLast.problems.length > 5 ? <li className="note">{gateLast.problems.length - 5} {tr('more; see "Progress" in the right panel')}</li> : null}
                    </ul>
                ) : null}
                {resumerNote ? <div className="iv-status-detail">{resumerNote}</div> : null}
            </div>
            {canDraft ? <button type="button" className="btn ghost small" disabled={busy} onClick={onToDraft} title={tr('The description is not yet enough for the pipeline to start: explore the code with the analysis agent and clarify what needs to be done, then start from the task card')}>{tr('Chat first to clarify the requirement')}</button> : null}
            {phase || chatNoRun ? null : <button type="button" className="link-btn" onClick={() => onOpenTab('run')}>{tr('Run log')}</button>}
        </div>
    );
}

/** 载入 iter 后回注给 agent 的回执:请它确认适配、用 iterinputs 建议字段、说下一步怎么跑。label 用 iter 的名字(非 id) */
const LOAD_ACK_MSG = (label: string, mode: 'load' | 'derive' | 'seed'): string =>
    `I have loaded \`${label}\`${mode === 'derive' ? '(as a template)' : mode === 'seed' ? '(an artifact seed initialized from the evolution goal)' : ''}. Based on the contents of the current directory: 1) confirm that it fits the current goal; 2) for fields you can determine, give suggested values in an iterinputs block (for an artifact seed, this is the requirement of the current task); for unknown ones, say what is still missing and where to look; 3) briefly describe how to run next after loading.`;

/**
 * sidParam:路由里的会话。undefined = 最新一个会话;NEW_SID = 新对话(还没创建,发第一句话时才建);其余 = 指定会话。
 * 指导流水线是 issue 级的收件箱,不分会话:切到哪个会话都穿插显示同一份指导。
 */
function Conversation({ projectId, issueId, sidParam, detail, reload, steer, pipelineRunning, onOpenFile, drafting, iter }: {
    projectId: string; issueId: string; sidParam: string | undefined; detail: IssueDetail | null; reload: () => void; steer: ReturnType<typeof useSteers>;
    pipelineRunning: boolean; onOpenFile: (f: NonNullable<InspectState['file']>) => void;
    drafting: boolean;
    iter: IterSlot;
}): JSX.Element {
    const nav = useNavigate();
    const isNew = sidParam === NEW_SID;
    // 服务端为对话自动建的会话(sessionSid)出现或变化时重取:判断中 → 对话中时要切过去
    const autoSid = detail?.draft?.sessionSid ?? null;
    const sess = useAsync(() => (isNew ? Promise.resolve({ session: null, running: false }) : decideApi.get(issueId, sidParam)), [issueId, sidParam, drafting, autoSid]);
    // 左栏删了会话(包括默认路由下正在看的那个)也要重取,否则删掉的会话还留在屏幕上
    const reloadSess = sess.reload;
    useEffect(() => {
        window.addEventListener(SESSIONS_EVENT, reloadSess);
        return () => window.removeEventListener(SESSIONS_EVENT, reloadSess);
    }, [reloadSess]);
    // 会话请求回来前先用页面内快照(看过的会话 / 新对话交接写入):Chat 的 key 一开始就是真 sid,底部栏不会先空一下再整块重挂
    const wantSid = isNew ? null : sidParam ?? null;
    const fetched = sess.data?.session ?? null;
    const fetchedFits = !!sess.data && (!wantSid || fetched?.sid === wantSid);
    const snapMeta = isNew ? null : getSessionSnap(issueId, wantSid ?? latestSid(issueId))?.meta ?? null;
    const session = isNew ? null : fetchedFits ? fetched : snapMeta ?? fetched;
    useEffect(() => { if (fetched) putSessionMeta(fetched); }, [fetched]);
    useEffect(() => { if (wantSid && sess.error) dropSession(issueId, wantSid); }, [wantSid, sess.error, issueId]);
    const { entries, running, replayed, dropped, live } = useDecideStream(issueId, session?.sid ?? null);
    const [starting, setStarting] = useState(false);
    const [startErr, setStartErr] = useState<string | null>(null);
    const issuePath = `/p/${encodeURIComponent(projectId)}/i/${encodeURIComponent(issueId)}`;


    // 开跑前对话里的源码引用相对代码仓根目录,按只读检出打开(流水线开跑后检出的工作树仍保留,旧对话的链接照样能点)
    const codeDir = detail?.draft?.codeDir;
    // 目录对话:相对工作目录的源码引用按 root=dir 打开
    const dirRoot = session?.mode === 'dir' ? session.dir ?? '' : undefined;
    const openCite = useCallback((cite: string) => {
        const f = citeToFile(issueId, cite, codeDir, dirRoot || undefined);
        if (f) onOpenFile(f);
    }, [issueId, codeDir, dirRoot, onOpenFile]);
    const canOpen = useCallback((cite: string) => !!citeToFile(issueId, cite, codeDir, dirRoot || undefined), [issueId, codeDir, dirRoot]);
    const setAccess = useCallback(async (next: 'write' | 'read'): Promise<void> => {
        if (!session) return;
        try { await decideApi.access(issueId, session.sid, next); sess.reload(); } catch { /* SSE 里的 system 行会说明 */ }
    }, [session, issueId, sess]);
    // 目录对话:输入框可粘贴截图 / 拖入文件,先传到项目目录
    const upload = useCallback((f: File, onP: (x: number) => void) => uploadFile({ issueId }, f, onP), [issueId]);
    // 这个对话跑过的 iter 运行:开始 / 结束各一张卡片,按时间插进对话
    const language = useLanguage();
    const runName = (r: RunSummary): string => (iter.show && iter.runs.at(-1)?.runId === r.runId ? iterTitle(iter.show) : r.iter.split('/').pop()!.replace(/\.inst$/, '').replace(/\.iter\.json$/, ''));
    const extras = useMemo(() => runCardEvents(iter.runs).map((ev) => ({ key: ev.key, at: ev.at, node: <RunCard ev={ev} name={runName(ev.run)} /> })),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [iter.runs, iter.show, language]);

    // 人点「载入 X」后回注一条会话消息,触发一轮 agent 确认并建议字段。无会话或正在跑则跳过;发送失败静默吞掉(回执是增益动作)
    // 回执里用 iter 的名字(如 Touchstone v1)而非 id(touchstone):查一下 show 拿名字,拿不到回退 id
    const notifyLoaded = useCallback((id: string, mode: 'load' | 'derive' | 'seed'): void => {
        if (!session || running) return;
        const sid = session.sid;
        const ack = (label: string): void => { void decideApi.send(issueId, sid, LOAD_ACK_MSG(label, mode), 'choice').catch(() => undefined); };
        void iterApi.show(id).then((info) => ack(info?.name ?? id), () => ack(id));
    }, [session, running, issueId]);

    /** 建会话并切过去(左栏列表随之刷新)。first:人直接发的第一句话;出错抛给调用方显示 */
    const start = async (first?: { text: string; via?: UserVia }): Promise<void> => {
        setStarting(true); setStartErr(null);
        try {
            const r = await decideApi.create(issueId, first);
            window.dispatchEvent(new Event(SESSIONS_EVENT));
            if (r.session.sid !== sidParam) nav(`${issuePath}/s/${encodeURIComponent(r.session.sid)}`);
            else sess.reload();
        } finally { setStarting(false); }
    };

    // 续跑卡片「按此续跑」:方案 + 这段对话里人说过的话(优先「指导」)直接走带诊断返工,不必再去落地栏填一遍
    const resume = useCallback(async (p: Proposal): Promise<{ ok: boolean; message: string }> => {
        if (!session) return { ok: false, message: tr('No session') };
        const said = entries.filter((e): e is Extract<Entry, { t: 'user' }> => e.t === 'user' && e.via !== 'choice');
        const guides = said.filter((e) => e.via === 'guide');
        const note = (guides.length ? guides : said).map((e) => e.text).join('\n').slice(0, 2000);
        const r = await decideApi.land(issueId, {
            sid: session.sid, rootCause: p.rootCause, direction: p.direction, evidence: p.evidence, expectedFixes: p.expectedFixes,
            note, fromStage: p.fromStage ?? '', target: p.target ?? 'relay', landing: 'off',
        });
        // 详情、指导、左栏项目列表都立刻刷新一次,不等各自 5s 的轮询
        if (r.ok) { reload(); steer.reload(); window.dispatchEvent(new Event(REFRESH_EVENT)); }
        return r;
    }, [session, entries, issueId, reload, steer]);

    return (
        <section className="iv-chat" aria-label={tr('Chat agent')}>
            <div className="iv-chat-head">
                <span>{tr('Chat agent')}{session ? ` · ${session.agentKind}` : ''}</span>
                {session?.mode === 'dir' ? (
                    <button type="button" className="btn ghost xs" onClick={() => void setAccess(session.access === 'read' ? 'write' : 'read')}
                        title={session.access === 'read' ? tr('Currently read-only: the agent can only read code and run read-only commands; click to grant write access') : tr('Currently writable: the agent can edit files in this directory directly; click to switch to read-only')}>
                        {session.access === 'read' ? tr('Read-only') : tr('Writable')}
                    </button>
                ) : null}
                {session ? <button type="button" className="btn ghost xs" disabled={running || starting} onClick={() => nav(`${issuePath}/s/${NEW_SID}`)}>{tr('New chat')}</button> : null}
            </div>
            <ConnLost dropped={dropped} what={tr('Connection to the agent')} />
            {startErr ? <Alert tone="err">{startErr}</Alert> : null}
            {sidParam && !isNew && sess.error ? <Alert tone="err" title={tr('Failed to open session')}>{sess.error}</Alert> : null}
            <Chat
                key={session?.sid ?? (isNew ? NEW_SID : 'none')}
                issueId={issueId} sid={session?.sid ?? null} sessionPending={!session && !sess.data && !sess.error} entries={entries} replayed={replayed} running={running} live={live} extras={extras} {...(session?.mode === 'dir' ? { upload } : {})}
                onCite={openCite} canOpen={canOpen} onResume={resume}
                pipelineLive={pipelineRunning}
                onStart={start} starting={starting}
                askUnavailable={sess.error}
                footer={<><IterOptions iter={iter} entries={entries} ready={replayed} dir={dirRoot} onLoaded={notifyLoaded} /></>}
                composerRight={session ? (
                    <>
                        {session.mode === 'dir' && session.agentKind === 'claude-code' && session.access !== 'read'
                            ? <PermPicker issueId={issueId} session={session} onPicked={() => void sess.reload()} />
                            : null}
                        <ModelPicker issueId={issueId} session={session} readonly={session.access === 'read'} onPicked={() => void sess.reload()} />
                    </>
                ) : null}
                drafting={drafting}
            />
        </section>
    );
}
