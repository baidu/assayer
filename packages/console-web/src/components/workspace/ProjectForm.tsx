// 项目设置:名称、执行 agent、模型、代码仓(地址 / 基线 / 构建 / 测试 / 全量回归)。新建与编辑共用。
import { tr, translateLabel } from '../../i18n';
import { useState } from 'react';
import { api } from '../../api/client';
import type { Project, ProjectRepo, ProjectsView } from '../../api/types';
import { Alert, Confirm } from '../ui';
import { IconChevron, IconPlus } from '../icons';
import { DirPicker } from './DirPicker';

type RepoDraft = Required<Omit<ProjectRepo, 'id'>> & { id: string };

const blankRepo = (): RepoDraft => ({ id: '', url: '', baseCommit: '', buildCmd: '', testCmd: '', regressionCmd: '' });
const toDraft = (r: ProjectRepo): RepoDraft => ({ ...blankRepo(), ...r });

export function ProjectForm({ meta, project, onSaved, onDeleted }: {
    meta: ProjectsView; project?: Project; onSaved: (p: Project) => void; onDeleted?: () => void;
}): JSX.Element {
    const [name, setName] = useState(project?.name ?? '');
    const [agent, setAgent] = useState(project?.codingAgent ?? meta.defaults.codingAgent);
    const [model, setModel] = useState(project?.model ?? '');
    const [dir, setDir] = useState('');
    const [pickOpen, setPickOpen] = useState(false);
    const [repos, setRepos] = useState<RepoDraft[]>(project && !project.dir ? project.repos.map(toDraft) : [blankRepo()]);
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
    const usedRepos = new Set(project?.issues.map((i) => i.repoId) ?? []);

    const setRepo = (i: number, k: keyof RepoDraft, v: string): void => setRepos((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));

    const save = async (): Promise<void> => {
        setBusy(true); setMsg(null);
        // 新建 = 打开目录(open-dir-project):只要一个目录;agent / 模型放高级项
        const body = project?.dir || (!project && dir.trim())
            ? { dir: project?.dir ?? dir.trim(), name: name.trim() || undefined, codingAgent: agent, model }
            : { name, codingAgent: agent, model, repos };
        try {
            const r = project ? await api.updateProject(project.id, body) : await api.createProject(body as Record<string, unknown>);
            setMsg({ ok: true, text: !project && 'exists' in r && r.exists ? tr('This directory has already been opened; opening it directly') : tr('Saved') });
            onSaved(r.project);
        } catch (e) {
            setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
        } finally { setBusy(false); }
    };
    const remove = async (): Promise<void> => {
        if (!project) return;
        await api.deleteProject(project.id); onDeleted?.();
    };

    return (
        <div className="ws-form">
            <h1>{project ? tr('Project settings') : tr('Open directory')}</h1>

            {!project || project.dir ? (
                <>
                    {project?.dir ? (
                        <div className="field">
                            <label>{tr('Directory (cannot be changed after opening)')}</label>
                            <code className="mono dir-path">{project.dir}</code>
                        </div>
                    ) : (
                        <div className="field">
                            <label htmlFor="pf-dir">{tr('Directory (absolute path on the server) *')}</label>
                            <div className="dir-row">
                                <input id="pf-dir" required aria-describedby="pf-dir-hint" value={dir} onChange={(e) => setDir(e.target.value)} placeholder={tr('e.g. /path/to/projects/...')} />
                                <button type="button" className="btn ghost" onClick={() => setPickOpen(true)}>{tr('Browse…')}</button>
                            </div>
                            {pickOpen ? (
                                <DirPicker
                                    onPick={(d) => { setDir(d); setPickOpen(false); }}
                                    onClose={() => setPickOpen(false)}
                                />
                            ) : null}
                            <span id="pf-dir-hint" className="hint-text">{tr('Once open, you can chat in this directory. Agent access defaults to')} <b>{tr('Writable')}</b>{tr(', so it can edit files and run commands directly (just like using Codex / Claude Code locally). A git repository is recommended so changes can be reviewed.')}</span>
                        </div>
                    )}

                    <div className="field">
                        <label htmlFor="pf-name">{tr('Project name')}</label>
                        <input id="pf-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={project?.dir ? undefined : tr('Leave blank to use the directory name')} />
                    </div>

                    <details className="field project-advanced">
                        <summary className="sum"><IconChevron size={16} className="chev" />{tr('Advanced: coding agent and model')}</summary>
                        <div className="field">
                            <label>{tr('Coding agent')}</label>
                            <div className="choice-cards">
                                {meta.codingAgents.map((a) => (
                                    <label key={a.id} className={`choice-card${agent === a.id ? ' on' : ''}`}>
                                        <input type="radio" name="pf-agent" value={a.id} checked={agent === a.id} onChange={() => setAgent(a.id)} />
                                        <b>{a.label}</b>
                                        <span className="note">{translateLabel(a.note)}</span>
                                    </label>
                                ))}
                            </div>
                        </div>
                        <div className="field">
                            <label htmlFor="pf-model">{tr('Model')}</label>
                            <input id="pf-model" value={model} onChange={(e) => setModel(e.target.value)} placeholder={meta.defaults.model ? tr('Leave blank for the default {0}', meta.defaults.model) : tr('Leave blank for the default model')} />
                        </div>
                    </details>

                    {msg ? <Alert tone={msg.ok ? 'good' : 'err'}>{msg.text}</Alert> : null}
                    <div className="form-actions">
                        {project ? <Confirm prompt={tr('Delete project "{0}"? Only the project record is deleted; artifacts are kept under archive/reports.', project?.name ?? '')} yes={tr('Delete')} danger onConfirm={remove} trigger={(arm) => <button type="button" className="btn ghost danger" onClick={arm}>{tr('Delete project')}</button>} /> : null}
                        <span className="spacer" />
                        <button type="button" className="btn" disabled={busy || (!project && !dir.trim())} onClick={() => void save()}>{busy ? tr('Opening…') : project ? tr('Save') : tr('Open directory')}</button>
                    </div>
                </>
            ) : (
                <>
                    <p className="note">{tr('Every task in this project runs with these settings. Changes apply to tasks created or resumed afterwards.')}</p>

                    <div className="field">
                        <label htmlFor="pf-name">{tr('Project name *')}</label>
                        <input id="pf-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={tr('e.g. jq')} />
                    </div>

            <div className="field">
                <label>{tr('Coding agent *')}</label>
                <div className="choice-cards">
                    {meta.codingAgents.map((a) => (
                        <label key={a.id} className={`choice-card${agent === a.id ? ' on' : ''}`}>
                            <input type="radio" name="pf-agent" value={a.id} checked={agent === a.id} onChange={() => setAgent(a.id)} />
                            <b>{a.label}</b>
                            <span className="note">{translateLabel(a.note)}</span>
                        </label>
                    ))}
                </div>
            </div>

            <div className="field">
                <label htmlFor="pf-model">{tr('Model')}</label>
                <input id="pf-model" value={model} onChange={(e) => setModel(e.target.value)} placeholder={meta.defaults.model ? tr('Leave blank for the default {0}', meta.defaults.model) : tr('Leave blank for the default model')} />
                <span className="hint-text">{tr('The pipeline\'s main model (MAIN_MODEL), called through OneAPI.')}</span>
            </div>

            <div className="field">
                <label>{tr('Repository *')}</label>
                <span className="hint-text">{tr('The repository must include a Dockerfile; builds and tests run inside the image it produces. If the test command is left blank, it is detected by convention.')}</span>
            </div>
            {repos.map((r, i) => (
                <section key={r.id || `new-${i}`} className="repo-sec" aria-label={tr('Repository {0}', i + 1)}>
                    <div className="repo-sec-head">
                        <h3>{tr('Repository')} {i + 1}</h3>
                        {repos.length > 1 ? (
                            <button type="button" className="btn ghost xs" disabled={usedRepos.has(r.id)} title={usedRepos.has(r.id) ? tr('This repository already has tasks and cannot be removed') : undefined}
                                onClick={() => setRepos((rs) => rs.filter((_, j) => j !== i))}>{tr('Remove')}</button>
                        ) : null}
                    </div>
                    <div className="field">
                        <label htmlFor={`pf-url-${i}`}>{tr('URL *')}</label>
                        <input id={`pf-url-${i}`} value={r.url} onChange={(e) => setRepo(i, 'url', e.target.value)} placeholder={tr('https://github.com/jqlang/jq.git or a local path')} />
                    </div>
                    <div className="grid2">
                        <div className="field">
                            <label htmlFor={`pf-base-${i}`}>{tr('Baseline (branch or commit)')}</label>
                            <input id={`pf-base-${i}`} value={r.baseCommit} onChange={(e) => setRepo(i, 'baseCommit', e.target.value)} placeholder={tr('Leave blank for the latest commit on the default branch')} />
                        </div>
                        <div className="field">
                            <label htmlFor={`pf-build-${i}`}>{tr('Build command')}</label>
                            <input id={`pf-build-${i}`} value={r.buildCmd} onChange={(e) => setRepo(i, 'buildCmd', e.target.value)} placeholder={tr('e.g. make -j4; leave blank to skip the build')} />
                        </div>
                        <div className="field">
                            <label htmlFor={`pf-test-${i}`}>{tr('Test command')}</label>
                            <input id={`pf-test-${i}`} value={r.testCmd} onChange={(e) => setRepo(i, 'testCmd', e.target.value)} placeholder={tr('e.g. make check')} />
                        </div>
                        <div className="field">
                            <label htmlFor={`pf-reg-${i}`}>{tr('Full regression command')}</label>
                            <input id={`pf-reg-${i}`} value={r.regressionCmd} onChange={(e) => setRepo(i, 'regressionCmd', e.target.value)} placeholder={tr('Leave blank to use the test command')} />
                        </div>
                    </div>
                </section>
            ))}
            <button type="button" className="btn ghost small" onClick={() => setRepos((rs) => [...rs, blankRepo()])}><IconPlus size={14} />{tr('Add repository')}</button>

                    {msg ? <Alert tone={msg.ok ? 'good' : 'err'}>{msg.text}</Alert> : null}
                    <div className="form-actions">
                        <Confirm prompt={tr('Delete project "{0}"? Only the project record is deleted; artifacts are kept under archive/reports.', project?.name ?? '')} yes={tr('Delete')} danger onConfirm={remove} trigger={(arm) => <button type="button" className="btn ghost danger" onClick={arm}>{tr('Delete project')}</button>} />
                        <span className="spacer" />
                        <button type="button" className="btn" disabled={busy} onClick={() => void save()}>{busy ? tr('Saving…') : tr('Save')}</button>
                    </div>
                </>
            )}
        </div>
    );
}
