// 在项目下新建任务:代码仓项目填 issue 链接或描述起流水线;目录项目(open-dir-project)直接开始一段目录内对话。
import { tr } from '../../i18n';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, REFRESH_EVENT } from '../../api/client';
import type { Project } from '../../api/types';
import { Chat } from '../decide/Chat';
import { ModelPicker, useModelList } from '../decide/ModelPicker';
import { PermPicker } from '../decide/PermPicker';
import { handoffEntries, putSessionEntries, putSessionMeta } from '../../lib/sessionSnapshot';
import { shortRepo } from '../../lib/format';
import { chatPath, newChatEntries } from '../../lib/newChat';
import { uploadFile } from '../../lib/upload';
import { Alert } from '../ui';

const noop = (): void => undefined;
const never = (): boolean => false;
const noResume = async (): Promise<{ ok: boolean; message: string }> => ({ ok: false, message: '' });

/**
 * 目录项目「+ 新对话」:点开即是能打字的对话框,不发任何请求;第一句话发出时才建对话(空对话不再堆在左栏)。
 * 建好后等左栏项目列表里出现这条对话再跳过去,避免新路由先闪一下「项目里没有这个任务」。
 */
function NewChat({ project }: { project: Project }): JSX.Element {
    const nav = useNavigate();
    const [access, setAccess] = useState<'write' | 'read'>('write');
    const [pending, setPending] = useState<string | null>(null);
    const [starting, setStarting] = useState(false);
    const [created, setCreated] = useState<{ issueId: string; sid?: string } | null>(null);
    const [model, setModel] = useState('');
    const [perm, setPerm] = useState<'ask' | 'auto'>('ask');
    const { list } = useModelList(project.id);
    const entries = useMemo(() => newChatEntries(access, pending), [access, pending]);
    const upload = useCallback((f: File, onP: (x: number) => void) => uploadFile({ projectId: project.id }, f, onP), [project.id]);

    useEffect(() => {
        if (created && project.issues.some((i) => i.id === created.issueId)) nav(chatPath(project.id, created), { replace: true });
    }, [created, project, nav]);

    const start = async (first?: { text: string }): Promise<void> => {
        setStarting(true);
        setPending(first?.text ?? null);
        try {
            const r = await api.createChat(project.id, first?.text, access, model || undefined, access === 'write' ? perm : undefined);
            // 交接:会话与记录先写进页面内快照(补上这句话和「思考中」),跳过去的第一帧和现在看到的一样
            if (r.session && r.entries) {
                putSessionMeta(r.session);
                putSessionEntries(r.issueId, r.session.sid, handoffEntries(r.entries, first?.text ?? null));
            }
            setCreated({ issueId: r.issueId, ...(r.sid ? { sid: r.sid } : {}) });
            window.dispatchEvent(new Event(REFRESH_EVENT));
        } catch (e) {
            setPending(null);
            setStarting(false);
            throw e;   // Chat 保留输入框文字并行内报错
        }
    };

    const dirName = project.dir?.split('/').filter(Boolean).pop() ?? project.name;
    return (
        <div className="issue-view">
            <header className="iv-head">
                <div className="iv-title">
                    <h1>{tr('New chat')}</h1>
                    <div className="iv-sub">
                        <code title={project.dir}>{project.dir ?? dirName}</code>
                        <span>{project.codingAgent}{project.model ? ` / ${project.model}` : ''}</span>
                    </div>
                </div>
            </header>
            <section className="iv-chat" aria-label={tr('Chat agent')}>
                <div className="iv-chat-head">
                    <span>{tr('Chat agent')}{list?.agentKind ? ` · ${list.agentKind}` : ''}</span>
                    <button type="button" className="btn ghost xs" disabled={starting} onClick={() => setAccess(access === 'read' ? 'write' : 'read')}
                        title={access === 'read' ? tr('Currently read-only: the agent can only read code and run read-only commands; click to grant write access') : tr('Currently writable: the agent can edit files in this directory directly; click to switch to read-only')}>
                        {access === 'read' ? tr('Read-only') : tr('Writable')}
                    </button>
                </div>
                <Chat
                    issueId={`new:${project.id}`} sid={null} entries={entries} replayed running={false}
                    onCite={noop} canOpen={never} onResume={noResume} pipelineLive={false}
                    onStart={start} starting={starting} askUnavailable={null} upload={upload}
                    composerRight={<>
                        {access === 'write' && (list?.agentKind ?? 'claude-code') === 'claude-code'
                            ? <PermPicker issueId={project.id} session={null} readonly={starting} draft={{ value: perm, onChange: setPerm }} />
                            : null}
                        <ModelPicker issueId={project.id} session={null} readonly={access === 'read' || starting} draft={{ value: model, onChange: setModel }} />
                    </>}
                />
            </section>
        </div>
    );
}

export function NewIssue({ project, onCreated }: { project: Project; onCreated: (issueId: string) => void }): JSX.Element {
    const [repoId, setRepoId] = useState(project.repos[0]?.id ?? '');
    if (project.dir) return <NewChat project={project} />;
    const [text, setText] = useState('');
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);

    const submit = async (): Promise<void> => {
        if (!text.trim() || busy) return;
        setBusy(true); setErr(null);
        try {
            const r = await api.createIssue(project.id, { repoId, issueUrl: text });
            if (r.issueId) onCreated(r.issueId);
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally { setBusy(false); }
    };

    return (
        <div className="ws-form">
            <h1>{tr('New task')}</h1>
            <p className="note">{tr('It can be a bug to fix or a new feature to build.')}</p>
            <p className="note">
                {tr('Project')} <b>{project.name}</b> {tr('· coding agent')} {project.codingAgent}{project.model ? ` / ${project.model}` : ''} · <Link to={`/p/${encodeURIComponent(project.id)}/settings`}>{tr('Edit settings')}</Link>
            </p>
            {project.repos.length > 1 ? (
                <div className="field">
                    <label>{tr('Repository *')}</label>
                    <div className="choice-cards">
                        {project.repos.map((r) => (
                            <label key={r.id} className={`choice-card${repoId === r.id ? ' on' : ''}`} title={r.url}>
                                <input type="radio" name="ni-repo" value={r.id} checked={repoId === r.id} onChange={() => setRepoId(r.id)} />
                                <b className="mono">{shortRepo(r.url)}</b>
                                <span className="note">{r.baseCommit ? tr('Baseline {0}', r.baseCommit) : tr('Latest on default branch')}{r.testCmd ? ' ' + tr('· Test {0}', r.testCmd) : ''}</span>
                            </label>
                        ))}
                    </div>
                </div>
            ) : (
                <p className="note">{tr('Repository')} <code title={project.repos[0]?.url}>{shortRepo(project.repos[0]?.url)}</code></p>
            )}
            <div className="field">
                <label htmlFor="ni-text">{tr('Issue link, or a description of the problem / feature request *')}</label>
                <textarea
                    id="ni-text" className="big" value={text} onChange={(e) => setText(e.target.value)}
                    placeholder={tr('https://github.com/jqlang/jq/issues/3458\nOr describe it directly (the first line becomes the title):\n· Bug fix: symptoms, steps to reproduce, expected behavior\n· New feature: the desired behavior, and which existing behavior must stay unchanged')}
                    onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit(); }}
                />
            </div>
            {err ? <Alert tone="err">{err}</Alert> : null}
            <div className="form-actions">
                <span className="note">{tr('Flow: Problem analysis → Modify (locate … self-test) → Test → Review → Conclusion. The pipeline runs one task at a time; tasks queue when it is busy.')}</span>
                <span className="spacer" />
                <button type="button" className="btn" disabled={busy || !text.trim() || !repoId} onClick={() => void submit()}>{busy ? tr('Submitting…') : tr('Start')}</button>
            </div>
        </div>
    );
}
