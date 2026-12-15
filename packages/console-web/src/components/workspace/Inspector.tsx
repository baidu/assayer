// 右栏:loop 的中间产物、文件、运行状态。四个页签:运行 / 进度 / 文件 / Diff。
import { tr, translateLabel } from '../../i18n';
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, useAsync, usePoll } from '../../api/client';
import { decideApi, NEW_SID, useDecideStream } from '../../api/decide';
import type { IssueDetail, QueueEntry, QueueView, StageRow, TreeEntry, TreeRoot } from '../../api/types';
import { draftProgress } from '../../lib/draftProgress';
import { fmtDuration, fmtSize, fmtTime } from '../../lib/format';
import { phaseRows, progressLive, type SectionLive } from '../../lib/loop';
import { MOD_STAGES, badgeLabel, stageLabel, verdictText } from '../../lib/status';
import { LogView } from '../LogView';
import { DiffView } from '../DiffView';
import { ImageThumb, Lightbox } from '../ImagePreview';
import { PageDocThumb, PageViewer, isPageDoc } from '../PageDoc';
import type { IterSlot } from '../iter/useIterSlot';
import { Alert, Confirm, Empty, KV, Pill, Segmented, Skeleton, Spinner, type Tone } from '../ui';
import { UploadZone } from './Upload';
import { IconBack, IconChevron, IconClose, IconDownload } from '../icons';

/** root:归档根(文件树里的四个)或 browse(开跑前对话引用的源码检出,不进文件树)。
 *  pending:从进度页点开时那一行的状态 —— running 时文件还没落盘是正常的,预览显示"生成中"并等它出来 */
// Defer the workflow graphs and evolution reports until their tab is opened.
const IterTab = lazy(() => import('../iter/IterTab').then((m) => ({ default: m.IterTab })));

export interface InspectFile { root?: TreeRoot | 'browse' | 'dir'; path: string; fragment: string; pending?: 'running' | 'pending' }
export interface InspectState { tab: 'run' | 'progress' | 'files' | 'diff' | 'iter' | 'changes'; file: InspectFile | null }

const BASE_TABS = [{ id: 'run', label: 'Run' }, { id: 'progress', label: 'Progress' }, { id: 'files', label: 'Files' }, { id: 'diff', label: 'Diff' }];

/** iter:载入了 iter 时多出「迭代」页签(运行控制 + 进度 + 产物文件/Diff),卸载后页签消失。
 *  dirChat:目录对话多一个「改动」页签 */
export function Inspector({ issueId, sid, detail, state, setState, onClose, reload, iter, dirChat, pipelineRan, pipelineBacked }: {
    issueId: string; sid?: string; detail: IssueDetail | null; state: InspectState; setState: (s: InspectState) => void; onClose: () => void; reload: () => void;
    iter?: IterSlot;
    dirChat?: boolean;
    /** 目录对话里跑过默认代码 iter(有流水线产物)才显示 运行/进度/文件/Diff */
    pipelineRan?: boolean;
    /** 载入的 iter 就是交给 S1 流水线跑的默认代码 iter:右栏直接用原来那套 运行/进度/Diff,不另起「迭代」页签 */
    pipelineBacked?: boolean;
}): JSX.Element {
    const setTab = (tab: string): void => setState({ ...state, tab: tab as InspectState['tab'] });
    // 访问过的页签保持挂载(只隐藏),切回来时滚动位置、文件树展开状态都还在
    const [visited, setVisited] = useState<Set<InspectState['tab']>>(() => new Set([state.tab]));
    useEffect(() => { setVisited((v) => (v.has(state.tab) ? v : new Set(v).add(state.tab))); }, [state.tab]);
    const panel = (tab: InspectState['tab'], body: ReactNode): ReactNode => (visited.has(tab) || state.tab === tab ? (
        <div role="tabpanel" id={`insp-panel-${tab}`} aria-labelledby={`insp-tab-${tab}`} hidden={state.tab !== tab}>{body}</div>
    ) : null);
    const iterOn = !!iter?.id;
    // 右栏页签(B 方案:启动后页签只增不减、不强制跳):
    // - 载入 iter → 始终有「迭代」表单页;
    // - 流水线型 iter 开跑后(pipelineBacked)→ 追加它声明的面板(运行/进度/文件/Diff),当前页签不动;
    // - 没载入 iter → 原逻辑(目录对话跑过流水线才出 运行/进度/文件/Diff)。
    const PANEL_LABEL: Record<string, string> = { run: tr('Run'), progress: tr('Progress'), files: tr('Files'), diff: tr('Diff'), iter: tr('iter') };
    const pbPanels = pipelineBacked ? (iter?.show?.panels ?? ['run', 'progress', 'files', 'diff']) : [];
    // 目录对话始终有「文件」页:项目目录一层的文件(图片缩略图),跑过流水线再加 archive 树
    const dirTabs = dirChat ? [{ id: 'changes', label: tr('Changes') }, { id: 'files', label: tr('Files') }] : [];
    const itemsAll = iterOn
        ? [{ id: 'iter', label: tr('iter') }, ...pbPanels.map((p) => ({ id: p, label: PANEL_LABEL[p] ?? p })), ...dirTabs]
        : [...dirTabs, ...((dirChat && !pipelineRan) ? [] : BASE_TABS.map((tab) => ({ ...tab, label: translateLabel(tab.label) })))];
    const items = itemsAll.filter((x, i) => itemsAll.findIndex((y) => y.id === x.id) === i);
    const has = (t: InspectState['tab']): boolean => items.some((i) => i.id === t);
    return (
        <aside className="ws-panel" aria-label={tr('Artifacts and run status')}>
            <div className="panel-head">
                <Segmented label={tr('Right panel')} idPrefix="insp" active={state.tab} onChange={setTab} items={items} />
                {/* 宽屏下由 issue 头部的开合按钮收起;窄屏右栏浮在上面会盖住它,才显示这个 */}
                <button type="button" className="icon-btn panel-close" onClick={onClose} title={tr('Collapse right panel')} aria-label={tr('Collapse right panel')}><IconClose /></button>
            </div>
            <div className="panel-body">
                {!detail && state.tab !== 'files' && state.tab !== 'iter' && state.tab !== 'changes'
                    ? (detail === undefined ? <Skeleton /> : <Empty>{tr('No run data yet for this task. Start it from the chat; run artifacts will show up here.')}</Empty>)
                    : null}
                {/* 上次载入过 iter 的对话第一帧就停在「迭代」:槽位取回前先占位 */}
                {state.tab === 'iter' && !iterOn ? <Skeleton /> : null}
                {iterOn && has('iter') && iter ? panel('iter', (
                    <Suspense fallback={<Skeleton />}>
                        <IterTab iter={iter} pipelineBacked={pipelineBacked} issueId={issueId} />
                    </Suspense>
                )) : null}
                {dirChat ? panel('changes', <ChangesTab issueId={issueId} sid={sid} iter={iter} onOpenTab={(t) => setState({ ...state, tab: t })} />) : null}
                {detail && has('run') ? panel('run', <RunTab issueId={issueId} d={detail} reload={reload} />) : null}
                {detail && has('progress') ? panel('progress', <ProgressTab issueId={issueId} sid={sid} d={detail} visible={state.tab === 'progress'} onOpen={(f) => setState({ tab: 'files', file: f })} />) : null}
                {has('files') ? panel('files', <FilesTab issueId={issueId} file={state.file} dirChat={dirChat} onOpen={(f) => setState({ ...state, file: f })} />) : null}
                {detail && has('diff') ? panel('diff', <DiffTab d={detail} />) : null}
            </div>
        </aside>
    );
}

// ── 运行 ──

function RunTab({ issueId, d, reload }: { issueId: string; d: IssueDetail; reload: () => void }): JSX.Element {
    const logs = usePoll<{ text: string }>(() => api.logs('s1', issueId, 300), 5000, [issueId]);
    const running = d.busy?.runId === issueId;
    const queued = !!d.mod.summary.queuePos;
    const m = d.mod;
    return (
        <div className="stack">
            <KV rows={[
                [tr('Status'), running ? tr('Running · pid {0}', d.busy?.pid) : queued ? tr('Queued at position {0}', m.summary.queuePos) : d.verdict ? verdictText(d.verdict).title : tr('Not running')],
                // 进程表推断出来的作业 startedAt 是占位串,Date.parse 得 NaN → 退回报告里的开始时间
                [tr('Start time'), fmtTime((running && d.busy ? Date.parse(d.busy.startedAt) : NaN) || m.summary.startedAtMs)],
                [tr('Last updated'), fmtTime(m.summary.updatedAtMs)],
                [tr('② reached'), m.summary.reachedStage ? stageLabel(m.summary.reachedStage) : '—'],
            ]} />
            {d.verdict?.reason ? <code className="note" title={tr('Raw pipeline verdict')}>{d.verdict.reason}{d.verdict.cause ? ` · ${d.verdict.cause}` : ''}</code> : null}
            {m.summary.fail ? <Alert tone="err" title={tr('Failed to start · {0}', m.summary.fail.label)}>{m.summary.fail.detail}<div className="note">{tr('What to do:')} {m.summary.fail.hint}</div></Alert> : null}
            {m.failureAnalysis ? <Alert tone="info" title={tr('Failure analysis ({0})', m.failureAnalysis.failureClass)}>{m.failureAnalysis.basicJudgment}<div className="note">{m.failureAnalysis.reason}</div></Alert> : null}
            {m.reworkState ? <Alert tone="info" title={tr('Latest rework')}>{tr('Reworked from {0} (reached {1})', stageLabel(m.reworkState.fromStage), stageLabel(m.reworkState.reachedStage))}<div className="note">{m.reworkState.reason}</div></Alert> : null}
            {m.resumes?.length ? (
                <Alert tone="info" title={tr('Resume attempts after stalling · {0}', m.resumes.length)}>
                    <ol>{m.resumes.map((r) => (
                        <li key={r.n}>
                            <b>{r.by === 'human' ? tr('Human') : tr('Resumer')}</b>{r.fromStage ? tr(' · from {0}', stageLabel(r.fromStage)) : ''}{r.adopted ? '' : ' ' + tr('· not adopted')}: {r.direction || tr('(no direction)')}
                            {r.rejectReason ? <div className="note">{tr('Why it was not adopted:')} {r.rejectReason}</div> : null}
                            {r.decision ? <div className="note">{tr('Automatic decision:')} {r.decision.question} → {r.decision.chosen} ({r.decision.rationale})</div> : null}
                            {r.outcome ? <div className="note">{tr('After resuming:')} {r.outcome}</div> : null}
                        </li>
                    ))}</ol>
                </Alert>
            ) : null}
            {m.guidance.length ? <Alert tone="info" title={tr('Recorded human guidance')}><ul>{m.guidance.map((g, i) => <li key={i}>{g}</li>)}</ul></Alert> : null}
            {!running && !queued && !(d.draft && d.draft.state !== 'started') ? <ResumeForm issueId={issueId} onDone={reload} /> : null}
            <h4 className="panel-h">{tr('Console log')}</h4>
            {logs.data?.text?.trim() ? <LogView text={logs.data.text} maxHeight={320} /> : <Empty>{logs.data ? tr('No logs yet') : tr('Loading…')}</Empty>}
            {d.agentLog ? (
                <details>
                    <summary className="sum"><IconChevron size={12} className="chev" />{tr('Coding agent session')}</summary>
                    <LogView text={d.agentLog} maxHeight={320} />
                </details>
            ) : null}
        </div>
    );
}

function ResumeForm({ issueId, onDone }: { issueId: string; onDone: () => void }): JSX.Element {
    const [from, setFrom] = useState('');
    const [landing, setLanding] = useState('off');
    const [hint, setHint] = useState('');
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
    const submit = async (): Promise<void> => {
        setBusy(true); setMsg(null);
        const target = from === 'test' || from === 'review' ? from : 'relay';
        const fromStage = MOD_STAGES.includes(from as (typeof MOD_STAGES)[number]) ? from : '';
        try {
            const r = await api.resume(issueId, { target, fromStage, landing, hint });
            setMsg({ ok: r.ok, text: r.message }); onDone();
        } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); } finally { setBusy(false); }
    };
    return (
        <div className="resume-form">
            <h4 className="panel-h">{tr('Resume')}</h4>
            <div className="field">
                <label htmlFor="rs-from">{tr('Where to start')}</label>
                <select id="rs-from" value={from} onChange={(e) => setFrom(e.target.value)}>
                    <option value="">{tr('Auto (rerun from the ② locating step if analysis results exist, otherwise from the beginning)')}</option>
                    {MOD_STAGES.map((s) => <option key={s} value={s}>② {stageLabel(s)}</option>)}
                    <option value="test">{tr('③ Test (keep existing changes)')}</option>
                    <option value="review">{tr('④ Review (keep existing changes and tests)')}</option>
                </select>
            </div>
            <div className="field">
                <label htmlFor="rs-landing">{tr('After review passes')}</label>
                <select id="rs-landing" value={landing} onChange={(e) => setLanding(e.target.value)}>
                    <option value="off">{tr('No CR (default)')}</option>
                    <option value="dryrun">{tr('Dry-run CR (dryRun)')}</option>
                    <option value="real">{tr('Submit CR')}</option>
                </select>
            </div>
            <div className="field">
                <label htmlFor="rs-hint">{tr('Guidance for the pipeline (optional, injected verbatim)')}</label>
                <textarea id="rs-hint" value={hint} onChange={(e) => setHint(e.target.value)} rows={2} />
            </div>
            <div className="row">
                {landing === 'real'
                    ? <Confirm prompt={tr('You selected "Submit CR": a CR will actually be submitted once review passes.')} yes={tr('Continue')} onConfirm={submit} trigger={(arm) => <button type="button" className="btn small" disabled={busy} onClick={arm}>{busy ? tr('Submitting…') : tr('Resume run')}</button>} />
                    : <button type="button" className="btn small" disabled={busy} onClick={() => void submit()}>{busy ? tr('Submitting…') : tr('Resume run')}</button>}
                {msg ? <span className={`note ${msg.ok ? 'ok-text' : 'bad-text'}`}>{msg.text}</span> : null}
            </div>
        </div>
    );
}

// ── 进度 ──

/** 排队中:在等谁。流水线一次只跑一个任务,排队的任务没有进度,这里说清前面是谁、跑了多久、还有几个。 */
function QueueCard({ q }: { q: QueueView }): JSX.Element {
    const name = (e: QueueEntry): ReactNode => (e.projectId
        ? <Link to={`/p/${encodeURIComponent(e.projectId)}/i/${encodeURIComponent(e.runId)}`}>{e.title}</Link>
        : <span>{e.title}</span>);
    return (
        <div className="queue-card">
            <h4 className="panel-h">{tr('Queued · position')} {q.pos}</h4>
            <div className="note">{tr('The pipeline runs one task at a time; this one starts automatically when its turn comes.')}</div>
            {q.running ? (
                <div className="queue-sec">
                    <div className="queue-label">{tr('Running')}</div>
                    <div className="queue-item"><Spinner />{name(q.running)}</div>
                    <div className="note">
                        <code>{q.running.runId}</code>
                        {q.running.startedAtMs ? ' ' + tr('· running for {0}', fmtDuration(Date.now() - q.running.startedAtMs)) : ''}
                    </div>
                    {q.running.external ? <div className="note">{tr('This job was started from the command line, not from the console (start time unknown).')}</div> : null}
                </div>
            ) : <div className="note">{tr('The previous task just finished; this one is up next.')}</div>}
            {q.ahead.length ? (
                <div className="queue-sec">
                    <div className="queue-label">{q.ahead.length} {tr('items ahead of it')}</div>
                    <ol className="queue-list">
                        {q.ahead.map((e) => (
                            <li key={e.runId}>
                                {name(e)}
                                <div className="note"><code>{e.runId}</code>{e.enqueuedAtMs ? tr(' · enqueued {0}', fmtTime(e.enqueuedAtMs)) : ''}</div>
                            </li>
                        ))}
                    </ol>
                </div>
            ) : null}
        </div>
    );
}

const STATE_TONE: Record<string, Tone> = { done: 'ok', running: 'run', failed: 'bad', pending: 'mut', skipped: 'mut', unknown: 'warn' };
const STATE_LABEL: Record<string, string> = { done: 'Done', running: 'In progress', failed: 'Failed', pending: 'Not produced', skipped: 'Skipped', unknown: 'Unknown' };
/** 后端允许 artifactRel 是示意路径(通配、目录、带说明括号、<占位>);这些点开必然"文件不存在",不给链接 */
const openable = (p?: string): p is string => !!p && !/[*<>()]|\/$/.test(p);

function RowList({ rows, onOpen, stale }: { rows: StageRow[]; onOpen?: (f: InspectFile) => void; stale?: boolean }): JSX.Element {
    return (
        <ul className={`row-list${stale ? ' stale' : ''}`}>
            {rows.map((r, i) => (
                <li key={r.key ?? i} className={r.state}>
                    <div className="row-list-top">
                        <span className="row-list-name">{r.state === 'running' ? <Spinner /> : null}{r.name}</span>
                        <Pill tone={(r.badgeCls as Tone | undefined) ?? STATE_TONE[r.state] ?? 'mut'}>{badgeLabel(r.badgeText) ?? translateLabel(STATE_LABEL[r.state] ?? r.state)}</Pill>
                        {openable(r.artifactRel) && onOpen ? (
                            <button type="button" className="link-btn" onClick={() => onOpen({ path: r.artifactRel!, fragment: '', ...(r.state === 'running' || r.state === 'pending' ? { pending: r.state } : {}) })}>{tr('Artifact')}</button>
                        ) : <span />}
                    </div>
                    {r.note ? <div className="note">{r.note}</div> : null}
                </li>
            ))}
        </ul>
    );
}

/**
 * 开跑前对话的进度:分诊结论、当前会话在做什么(轮次 / 工具调用 / 最新一段话)、任务说明卡。
 * 会话取路由里的那个,没有就取最新一个;只在页签可见时订阅会话流。
 */
function DraftProgressView({ issueId, sid, d, visible }: { issueId: string; sid?: string; d: IssueDetail; visible: boolean }): JSX.Element {
    const routeSid = sid && sid !== NEW_SID ? sid : undefined;
    // 轮询会话元数据:判断中 → 对话中时服务端会新建会话,人也可能新开 / 删掉会话
    const sess = usePoll(() => decideApi.get(issueId, routeSid), 5000, [issueId, routeSid]);
    const session = sess.data?.session ?? null;
    const { entries } = useDecideStream(issueId, visible ? session?.sid ?? null : null);
    const p = draftProgress(entries);
    const t = d.draft?.triage;
    const triaging = d.draft?.state === 'triage' && !t;
    return (
        <div className="stack">
            <h4 className="panel-h">{triaging || p.running ? <Spinner /> : null}{tr('Analysis chat')}</h4>
            <ul className="row-list">
                <li className={triaging ? 'running' : 'done'}>
                    <div className="row-list-top">
                        <span className="row-list-name">{triaging ? <Spinner /> : null}{tr('Checking whether the task is clear')}</span>
                        {triaging ? <Pill tone="run">{tr('Assessing')}</Pill>
                            : t?.error ? <Pill tone="warn">{tr('Undetermined')}</Pill>
                                : <Pill tone={t?.verdict === 'ready' ? 'ok' : 'info'}>{t?.verdict === 'ready' ? tr('Ready to start') : tr('Chat first')}</Pill>}
                        <span />
                    </div>
                    <div className="note">{triaging ? tr('Reads the description and codebase; starts right away if the task is clear, otherwise opens a chat first.') : t?.error ?? t?.reason ?? ''}</div>
                    {t?.missing.length ? <ul className="note-list">{t.missing.map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
                </li>
                <li className={p.running ? 'running' : 'done'}>
                    <div className="row-list-top">
                        <span className="row-list-name">
                            {p.running ? <Spinner /> : null}
                            {!session ? tr('Analysis session') : p.running ? tr('Turn {0} · researching · {1} tool calls', p.turn, p.toolCount) : p.turn ? tr('Turn {0} answered · {1} tool calls in total', p.turn, p.totalTools) : tr('Analysis session')}
                        </span>
                        {!session ? <Pill tone="mut">{tr('Not started')}</Pill> : p.running ? <Pill tone="run">{tr('Answering')}</Pill> : p.error ? <Pill tone="bad">{tr('Turn incomplete')}</Pill> : <Pill tone="mut">{tr('Answered')}</Pill>}
                        <span />
                    </div>
                    {!session ? <div className="note">{tr('No chat has started yet.')}</div> : null}
                    {p.tools.length && p.running ? <ol className="tool-list" aria-label={tr('Recent tool calls')}>{p.tools.map((x, i) => <li key={i} title={x}>{x}</li>)}</ol> : null}
                    {p.lastText ? <div className="note">{p.lastText}</div> : null}
                    {p.error ? <div className="note bad-text">{p.error}</div> : null}
                    {!p.running && p.lastReplyAt ? <div className="note">{tr('Last reply at')} {fmtTime(p.lastReplyAt)}</div> : null}
                </li>
                <li className={p.task ? 'done' : 'pending'}>
                    <div className="row-list-top">
                        <span className="row-list-name">{tr('Task card')}</span>
                        {p.task ? <Pill tone="ok">{tr('Provided')}</Pill> : <Pill tone="mut">{tr('Not yet')}</Pill>}
                        <span />
                    </div>
                    <div className="note">
                        {p.task
                            ? tr('{0}{1} · {2} acceptance criteria. Confirm them in the chat (you can edit first), then start the pipeline.', p.task.title, p.task.kind ? `(${p.task.kind === 'bug' ? tr('Bug fix') : tr('New feature')})` : '', p.task.acceptance.length)
                            : tr('Provided once the agent considers the task clear enough.')}
                    </div>
                </li>
            </ul>
            <h4 className="panel-h">{tr('Pipeline')}</h4>
            <span className="note">{tr('No run yet. Load an iter in the iter tab and start it; run progress will appear here.')}</span>
        </div>
    );
}

/** 段标题:这一段正在生成时带转圈;在跑但还没轮到 / 正在重跑时,说明下面是上一轮的结果 */
function SectionHead({ title, live, empty, phase = [] }: { title: string; live: SectionLive; empty: boolean; phase?: StageRow[] }): JSX.Element {
    return (
        <>
            <h4 className="panel-h">{live.running ? <Spinner /> : null}{title}</h4>
            {/* 在跑时按小阶段列行(与顶部小格同一份 phases);拿不到小阶段才只写"正在生成…" */}
            {phase.length ? <RowList rows={phase} /> : live.running && empty ? <span className="note">{tr('Generating…')}</span> : null}
            {live.stale ? <span className="note">{live.running ? tr('Rerunning; the results below are from the previous round.') : tr('This round has not reached this stage yet; the results below are from the previous round.')}</span> : null}
        </>
    );
}

function ProgressTab({ issueId, sid, d, onOpen, visible }: { issueId: string; sid?: string; d: IssueDetail; onOpen: (f: InspectFile) => void; visible: boolean }): JSX.Element {
    const { review } = d;
    // 「在不在跑」与顶部进度条同一来源(详情里的 busy),当前行不会和顶部对不上
    const live = d.busy?.runId === issueId ? { kind: d.busy.kind ?? 's1', stage: null, startedAt: d.busy.startedAt } : null;
    // 开跑前(判断中 / 对话中):流水线这一轮还没开始,显示对话分析本身的进度
    if (!live && d.draft && d.draft.state !== 'started') return <DraftProgressView issueId={issueId} sid={sid} d={d} visible={visible} />;
    const p = progressLive(d, live);
    const modRunning = p.modRows.some((r) => r.state === 'running');
    return (
        <div className="stack">
            {d.queueView ? <QueueCard q={d.queueView} /> : null}
            {d.analysisRows?.length ? (
                <>
                    <h4 className="panel-h">{d.analysisRows.some((r) => r.state === 'running') ? <Spinner /> : null}{tr('① Analyze issue')}</h4>
                    <RowList rows={d.analysisRows} onOpen={onOpen} />
                    {d.analysisGate?.fromLog ? <div className="note">{tr('This run did not record rejection reasons per item (only field names); see the logs in the "Run" tab.')}</div> : null}
                </>
            ) : null}
            <h4 className="panel-h">{modRunning ? <Spinner /> : null}{tr('② Modify · inner loop')}</h4>
            {p.modRows.length ? <RowList rows={p.modRows} onOpen={onOpen} /> : <span className="note">{tr('No stage artifacts yet.')}</span>}
            <SectionHead title={tr('③ Test')} live={p.test} empty={!d.test.rows.length} phase={phaseRows(d.phases?.test, p.test.running)} />
            {d.test.rows.length ? <RowList rows={d.test.rows} stale={p.test.stale} /> : p.test.running ? null : <span className="note">{tr('No test report yet.')}</span>}
            {d.test.triage ? <div className="note">{tr('Attribution')} {d.test.triage.owner ?? '—'}: {d.test.triage.reason ?? ''}</div> : null}
            <SectionHead title={tr('④ Review')} live={p.review} empty={!review.report} phase={phaseRows(d.phases?.review, p.review.running)} />
            {review.report ? (
                <div className={p.review.stale ? 'stale' : undefined}>
                    <ul className="row-list">
                        {([[tr('Rule checks'), review.rule], [tr('Agent review'), review.cross], [tr('Test fairness'), review.fairness]] as const).map(([n, v]) => (
                            <li key={n}>
                                <div className="row-list-top"><span className="row-list-name">{n}</span><Pill tone={v.verdict === 'pass' ? 'ok' : v.verdict === 'na' ? 'mut' : 'bad'}>{badgeLabel(v.label)}</Pill><span /></div>
                                {v.reason ? <div className="note">{v.reason}</div> : null}
                            </li>
                        ))}
                    </ul>
                    <div className="note">{tr('Implementation:')} {review.landing.label}</div>
                    {review.findings.length ? (
                        <>
                            <h4 className="panel-h">{tr('Review comments (')}{review.findings.length})</h4>
                            <ul className="row-list">
                                {review.findings.map((f, i) => (
                                    <li key={i}>
                                        <div className="row-list-top"><span className="row-list-name">{f.dimension ?? '—'} <span className="note">· {f.ownerLabel}</span></span><Pill tone={(f.severity ?? 0) >= 3 ? 'bad' : 'mut'}>{tr('Severity')} {f.severity ?? '—'}</Pill><span /></div>
                                        <div>{f.issue ?? f.evidence ?? '—'}</div>
                                        {f.suggestion ? <div className="note">{f.suggestion}</div> : null}
                                    </li>
                                ))}
                            </ul>
                        </>
                    ) : null}
                </div>
            ) : p.review.running ? null : <span className="note">{tr('No review report yet.')}</span>}
        </div>
    );
}

// ── 文件 ──

interface Dir { dirs: Map<string, Dir>; files: TreeEntry[] }

function buildTree(entries: TreeEntry[]): Map<TreeRoot, Dir> {
    const roots = new Map<TreeRoot, Dir>();
    for (const e of entries) {
        let dir: Dir = roots.get(e.root) ?? { dirs: new Map(), files: [] };
        roots.set(e.root, dir);
        for (const p of e.path.split('/').slice(0, -1)) {
            const next: Dir = dir.dirs.get(p) ?? { dirs: new Map(), files: [] };
            dir.dirs.set(p, next);
            dir = next;
        }
        dir.files.push(e);
    }
    return roots;
}

function DirView({ dir, onOpen }: { dir: Dir; onOpen: (e: TreeEntry) => void }): JSX.Element {
    return (
        <ul className="tree">
            {[...dir.dirs.entries()].map(([name, sub]) => (
                <li key={name}>
                    <details>
                        <summary className="sum"><IconChevron size={12} className="chev" />{name}/</summary>
                        <DirView dir={sub} onOpen={onOpen} />
                    </details>
                </li>
            ))}
            {dir.files.map((f) => (
                <li key={f.path}>
                    <button type="button" className="tree-file" onClick={() => onOpen(f)} title={`${f.root}/${f.path}`}>
                        <span>{f.path.split('/').pop()}</span>
                        <span className="note">{fmtSize(f.size)}</span>
                    </button>
                </li>
            ))}
        </ul>
    );
}

const ROOT_NOTE: Record<TreeRoot, string> = { reports: 'Reports and sessions', logs: 'Stage artifacts and evidence', diffs: 'Changes per round', tests: 'Test artifacts' };

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** 目录对话:项目目录逐层浏览(子目录可点进去,顶部面包屑回上层)。图片 / 多页文档走缩略图(点开 FilePreview,root=dir),其余按文件行。
 *  看到哪一层按对话记在页面内,点开文件再「返回」仍停在那一层 */
const dirSubOf = new Map<string, string>();
function DirFiles({ issueId, onOpen }: { issueId: string; onOpen: (f: InspectFile) => void }): JSX.Element | null {
    const [sub, setSubState] = useState(() => dirSubOf.get(issueId) ?? '');
    const setSub = (s: string): void => { dirSubOf.set(issueId, s); setSubState(s); };
    const l = usePoll(() => decideApi.dirFiles(issueId, sub), 10_000, [issueId, sub]);
    // 换层时先留着上一层的内容(别闪骨架),新的一层到了再换
    const data = l.data && (l.data.sub ?? '') === sub ? l.data : null;
    const shown = data ?? l.data;
    if (l.error) return <Alert tone="err">{l.error}{sub ? <button type="button" className="link-btn" onClick={() => setSub('')}>{tr('Back to project directory')}</button> : null}</Alert>;
    if (!shown) return <Skeleton />;
    const url = (rel: string, extra: string): string => `/api/file?kind=issue&id=${encodeURIComponent(issueId)}&root=dir&path=${encodeURIComponent(rel)}${extra}`;
    const relOf = (f: { name: string; rel?: string }): string => f.rel ?? f.name;
    const imgs = shown.files.filter((f) => f.image);
    // 多页文档(pptx / docx / xlsx / pdf)也是卡片:第 1 页缩略图 + 页数角标,点开进右栏查看器
    const docs = shown.files.filter((f) => !f.image && isPageDoc(f.name));
    const rest = shown.files.filter((f) => !f.image && !isPageDoc(f.name));
    const dirs = shown.dirs ?? [];
    const crumbs = sub ? sub.split('/') : [];
    const open = (f: { name: string; rel?: string }): void => onOpen({ root: 'dir', path: relOf(f), fragment: '' });
    return (
        <UploadZone target={{ issueId }} onUploaded={l.reload}>
            <div className={`stack${data ? '' : ' dir-loading'}`}>
                <nav className="dir-crumbs note" aria-label={tr('Current directory')}>
                    <button type="button" className="link-btn" onClick={() => setSub('')} disabled={!sub}>{tr('Project directory')}</button>
                    {crumbs.map((c, i) => <span key={i}> / <button type="button" className="link-btn" onClick={() => setSub(crumbs.slice(0, i + 1).join('/'))} disabled={i === crumbs.length - 1}>{c}</button></span>)}
                    {sub ? <span className="note">{tr('(uploaded files are placed at the top level of the project directory)')}</span> : null}
                </nav>
                {!shown.files.length && !dirs.length ? <Empty>{sub ? tr('This directory is empty.') : tr('There are no files in the project directory.')}</Empty> : null}
                {dirs.length ? (
                    <ul className="tree">
                        {dirs.map((d) => <li key={d.rel}><button type="button" className="tree-file dir-row" onClick={() => setSub(d.rel)} title={d.rel}><span>{d.name}/</span><span className="note">›</span></button></li>)}
                    </ul>
                ) : null}
                {(imgs.length || docs.length) ? (
                    <div className="thumb-grid">
                        {imgs.map((f) => <ImageThumb key={relOf(f)} src={url(relOf(f), '&raw=1')} alt={f.name} caption={`${f.name} · ${fmtSize(f.size)}`} onClick={() => open(f)} download={url(relOf(f), '&download=1')} />)}
                        {docs.map((f) => <PageDocThumb key={relOf(f)} pagesUrl={url(relOf(f), '&pages=1')} name={f.name} caption={`${f.name} · ${fmtSize(f.size)}`} onClick={() => open(f)} download={url(relOf(f), '&download=1')} />)}
                    </div>
                ) : null}
                {rest.length ? (
                    <ul className="tree">
                        {rest.map((f) => (
                            <li key={relOf(f)}><button type="button" className="tree-file" onClick={() => open(f)} title={f.path}><span>{f.name}</span><span className="note">{fmtSize(f.size)}</span></button></li>
                        ))}
                    </ul>
                ) : null}
                {shown.truncated ? <span className="note">{tr('Too many items at this level; only the first 500 are listed.')}</span> : null}
            </div>
        </UploadZone>
    );
}

function FilesTab({ issueId, file, dirChat, onOpen }: { issueId: string; file: InspectFile | null; dirChat?: boolean; onOpen: (f: InspectFile | null) => void }): JSX.Element {
    const tree = usePoll(() => api.tree(issueId), 10_000, [issueId]);
    const roots = useMemo(() => buildTree(tree.data?.entries ?? []), [tree.data]);
    if (file) {
        return (
            <div className="stack">
                <button type="button" className="link-btn with-ic" onClick={() => onOpen(null)}><IconBack size={14} />{tr('All files')}</button>
                <FilePreview issueId={issueId} file={file} />
            </div>
        );
    }
    if (dirChat && !roots.size && !tree.error) return <DirFiles issueId={issueId} onOpen={(f) => onOpen(f)} />;
    if (tree.error) return <Alert tone="err">{tree.error}</Alert>;
    if (!tree.data) return <Skeleton />;
    if (!roots.size) return <Empty>{tr('No artifacts yet.')}</Empty>;
    return (
        <div className="stack">
            {dirChat ? <DirFiles issueId={issueId} onOpen={(f) => onOpen(f)} /> : null}
            {[...roots.entries()].map(([root, dir]) => (
                <details key={root} open>
                    <summary className="sum"><IconChevron size={12} className="chev" /><b className="mono">{root}/</b><span className="note">{translateLabel(ROOT_NOTE[root])}</span></summary>
                    <DirView dir={dir} onOpen={(e) => onOpen({ root: e.root, path: e.path, fragment: '' })} />
                </details>
            ))}
            {tree.data.truncated ? <span className="note">{tr('Too many files; only the first 3000 are listed.')}</span> : null}
        </div>
    );
}

/**
 * 预览一个产物。从进度页点开的行带着 pending:那一行正在生成(running)时文件还没落盘是正常的 ——
 * 显示转圈并每 4 秒重取,生成出来就自动显示;还没跑到(pending)只说明还没有产物;其余找不到才报"文件不存在"。
 */
function FilePreview({ issueId, file }: { issueId: string; file: InspectFile }): JSX.Element {
    const q = `kind=issue&id=${encodeURIComponent(issueId)}&path=${encodeURIComponent(file.path)}${file.root ? `&root=${file.root}` : ''}`;
    // 图片:不拉文本,直接 <img>(raw=1);点开放大。多页文档:右栏查看器按页翻
    const isImg = IMAGE_RE.test(file.path);
    const isDoc = isPageDoc(file.path);
    const [big, setBig] = useState(false);
    const [imgErr, setImgErr] = useState(false);
    const f = useAsync(async (): Promise<{ text?: string; truncated?: boolean; missing?: boolean }> => {
        if (isImg || isDoc) return {};
        // 读一个产物文件本该秒回;超过 20s 多半是连接被占满 / 服务重启中,别让人对着「加载中」等
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 20_000);
        try {
            const r = await fetch(`/api/file?${q}`, { signal: ac.signal, cache: 'no-store' });
            const j = (await r.json()) as { text?: string; truncated?: boolean; error?: string };
            if (r.status === 404) return { missing: true };
            if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
            return j;
        } catch (e) {
            if (ac.signal.aborted) throw new Error(tr('Load timed out (no response after 20s): the console may be restarting. Click "Retry" or refresh the page.'));
            throw e;
        } finally { clearTimeout(timer); }
    }, [q]);
    const missing = !!f.data?.missing;
    const waiting = missing && file.pending === 'running';
    const reload = f.reload;
    useEffect(() => {
        if (!waiting) return undefined;
        const t = setInterval(reload, 4000);
        return () => clearInterval(t);
    }, [waiting, reload]);
    useEffect(() => { document.querySelector('.file-preview mark')?.scrollIntoView({ block: 'center', inline: 'nearest' }); }, [f.data, file.fragment]);
    // 大文件分段:服务端每次给 256KB(截在行尾),next 是下一段的起点;「继续加载」接着读、拼在后面
    const [more, setMore] = useState<{ q: string; text: string; next: number | null } | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    const extra = more && more.q === q ? more : null;
    const next = extra ? extra.next : (f.data as { next?: number | null } | undefined)?.next ?? null;
    const loadMore = async (): Promise<void> => {
        if (next == null || loadingMore) return;
        setLoadingMore(true);
        try {
            const r = await fetch(`/api/file?${q}&offset=${next}`, { cache: 'no-store' });
            const j = (await r.json()) as { text?: string; next?: number | null };
            setMore({ q, text: (extra?.text ?? '') + (j.text ?? ''), next: j.next ?? null });
        } finally { setLoadingMore(false); }
    };
    const size = (f.data as { size?: number } | undefined)?.size;
    const text = (f.data?.text ?? '') + (extra?.text ?? '');
    const at = file.fragment ? text.indexOf(file.fragment) : -1;
    const imgBody = imgErr ? <Alert tone="err">{tr('Image cannot be previewed:')} {file.path}</Alert>
        : <img className="fit" src={`/api/file?${q}&raw=1`} alt={file.path} onClick={() => setBig(true)} onError={() => setImgErr(true)} />;
    const docBody = <PageViewer pagesUrl={`/api/file?${q}&pages=1`} name={file.path.split('/').pop() ?? file.path} sub={file.path} download={`/api/file?${q}&download=1`}
        renderFallback={<div className="stack"><Alert tone="err">{tr('This document cannot be previewed page by page (the rendering environment may be missing or the file may be corrupt).')}</Alert><a className="link-btn" href={`/api/file?${q}&download=1`}>{tr('Download original file')}</a></div>} />;
    const body = isDoc ? docBody : isImg ? imgBody : waiting ? <Empty><Spinner /> {tr('Generating; it will appear automatically once ready.')}</Empty>
        : missing && file.pending === 'pending' ? <Empty>{tr('This stage has not run yet, so there is no artifact.')}</Empty>
            : missing ? <Alert tone="err">{tr('File does not exist:')} {file.path}</Alert>
                : f.loading && !f.data ? <Skeleton lines={8} />
                    : f.error ? <Alert tone="err">{f.error}<button type="button" className="link-btn" onClick={f.reload}>{tr('Retry')}</button></Alert>
                        : <>
                            <pre>{at < 0 ? text : <>{text.slice(0, at)}<mark>{file.fragment}</mark>{text.slice(at + file.fragment.length)}</>}</pre>
                            {next != null ? (
                                <button type="button" className="btn ghost small file-more" onClick={() => void loadMore()} disabled={loadingMore}>
                                    {loadingMore ? tr('Loading…') : tr('Load more (showing {0}{1})', fmtSize(next), size ? ` / ${fmtSize(size)}` : '')}
                                </button>
                            ) : null}
                        </>;
    return (
        <div className="file-preview">
            <div className="row">
                <span className="mono note">{file.root ? `${file.root}/` : ''}{file.path}{f.data?.truncated && next != null ? tr('(only the first part is shown)') : ''}</span>
                <span className="spacer" />
                {missing ? null : <a className="icon-btn" href={`/api/file?${q}&download=1`} title={tr('Download')} aria-label={tr('Download')}><IconDownload /></a>}
            </div>
            {file.fragment && f.data && !missing && at < 0 ? <div className="note">{tr('Fragment not found: "')}{file.fragment}"</div> : null}
            {body}
            {big ? <Lightbox src={`/api/file?${q}&raw=1`} alt={file.path.split('/').pop() ?? file.path} sub={`${file.root ? `${file.root}/` : ''}${file.path}`} onClose={() => setBig(false)} /> : null}
        </div>
    );
}

// ── Diff ──

function DiffTab({ d }: { d: IssueDetail }): JSX.Element {
    if (d.review.crDiffs.length) {
        return (
            <div className="stack">
                {d.review.crDiffs.map((c, i) => (
                    <div key={i}>
                        <div className="note">{tr('Delivered ·')} {c.subrepo} · {c.kind} → {c.branch}</div>
                        <DiffView text={c.diff} />
                    </div>
                ))}
            </div>
        );
    }
    return d.mod.diff ? <DiffView text={d.mod.diff} /> : <Empty>{tr('No diff yet.')}</Empty>;
}


// ── 改动(目录对话) ──

function ChangesTab({ issueId, sid, iter, onOpenTab }: { issueId: string; sid?: string; iter?: IterSlot; onOpenTab: (t: InspectState['tab']) => void }): JSX.Element {
    const c = usePoll(() => decideApi.changes(issueId, sid), 10_000, [issueId, sid]);
    // 跑着 / 跑过 iter:产物与 iter 改动在「文件」「迭代」页,这里只指路;下面列的是目录里人 / agent 的改动
    const run = iter?.runId ? (
        <div className="note run-hint">
            {iter.evolve ? <>{tr('Evolve run')} <code>{iter.runId}</code>{tr(': see the generation details on the iter tab for the changes made to iter in each generation')}</> : <>{tr('Run')} <code>{iter.runId}</code> {tr('artifacts are on the "Files" tab (archive/iter-runs/')}{iter.runId}/artifact/)</>}
            {onOpenTab ? <> · <button type="button" className="link-btn" onClick={() => onOpenTab(iter.evolve ? 'iter' : 'files')}>{tr('View')}</button></> : null}
        </div>
    ) : null;
    if (c.error) return <Alert tone="err">{c.error}</Alert>;
    if (!c.data) return <Skeleton />;
    if (!c.data.git) return <>{run}<Empty>{tr('Not a git repository, so changes in the directory cannot be tracked.')}</Empty></>;
    if (!c.data.files.length) return <>{run}<Empty>{run ? tr('No other changes in the directory.') : tr('No changes in this chat yet.')}</Empty></>;
    return (
        <div className="stack">
            {run}
            <div className="note">{tr('Since the chat started (')}{c.data.baseline?.slice(0, 8) ?? '…'}), {c.data.files.length} {tr('files changed in the directory')}</div>
            <ul className="row-list">
                {c.data.files.map((f) => (
                    <li key={f.path}><span className="mono">{f.status === 'A' ? '+' : f.status === 'D' ? '-' : 'M'} {f.path}</span></li>
                ))}
            </ul>
            {c.data.truncated ? <div className="note">{tr('Too many changes; the list has been truncated.')}</div> : null}
            <DiffView text={c.data.diff} />
        </div>
    );
}
