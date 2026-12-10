// 项目设置:名称、执行 agent、模型、代码仓(地址 / 基线 / 构建 / 测试 / 全量回归)。新建与编辑共用。
import { useState } from 'react';
import { api } from '../../api/client';
import type { Project, ProjectRepo, ProjectsView } from '../../api/types';
import { Alert, Confirm } from '../ui';
import { IconPlus } from '../icons';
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
            setMsg({ ok: true, text: !project && 'exists' in r && r.exists ? 'This directory has already been opened; opening it directly' : 'Saved' });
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
            <h1>{project ? 'Project settings' : 'Open directory'}</h1>

            {!project || project.dir ? (
                <>
                    {project?.dir ? (
                        <div className="field">
                            <label>Directory (cannot be changed after opening)</label>
                            <code className="mono">{project.dir}</code>
                        </div>
                    ) : (
                        <div className="field">
                            <label htmlFor="pf-dir">Directory (absolute path on the server) *</label>
                            <div className="row" style={{ display: 'flex', gap: 8 }}>
                                <input id="pf-dir" style={{ flex: 1 }} value={dir} onChange={(e) => setDir(e.target.value)} placeholder="e.g. /path/to/projects/..." />
                                <button type="button" className="btn ghost" onClick={() => setPickOpen(true)}>Browse…</button>
                            </div>
                            {pickOpen ? (
                                <DirPicker
                                    onPick={(d) => { setDir(d); setPickOpen(false); }}
                                    onClose={() => setPickOpen(false)}
                                />
                            ) : null}
                            <span className="hint-text">Once open, you can chat in this directory. Agent access defaults to <b>Writable</b>, so it can edit files and run commands directly (just like using Codex / Claude Code locally). A git repository is recommended so changes can be reviewed.</span>
                        </div>
                    )}

                    <div className="field">
                        <label htmlFor="pf-name">Project name{project?.dir ? '' : ' (leave blank to use the directory name)'}</label>
                        <input id="pf-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={project?.dir ? undefined : 'Leave blank to use the directory name'} />
                    </div>

                    <details className="field">
                        <summary className="sum">Advanced: coding agent and model</summary>
                        <div className="field">
                            <label>Coding agent</label>
                            <div className="choice-cards">
                                {meta.codingAgents.map((a) => (
                                    <label key={a.id} className={`choice-card${agent === a.id ? ' on' : ''}`}>
                                        <input type="radio" name="pf-agent" value={a.id} checked={agent === a.id} onChange={() => setAgent(a.id)} />
                                        <b>{a.label}</b>
                                        <span className="note">{a.note}</span>
                                    </label>
                                ))}
                            </div>
                        </div>
                        <div className="field">
                            <label htmlFor="pf-model">Model</label>
                            <input id="pf-model" value={model} onChange={(e) => setModel(e.target.value)} placeholder={`Leave blank for the default ${meta.defaults.model}`} />
                        </div>
                    </details>

                    {msg ? <Alert tone={msg.ok ? 'good' : 'err'}>{msg.text}</Alert> : null}
                    <div className="form-actions">
                        {project ? <Confirm prompt={`Delete project "${project?.name ?? ''}"? Only the project record is deleted; artifacts are kept under archive/reports.`} yes="Delete" danger onConfirm={remove} trigger={(arm) => <button type="button" className="btn ghost danger" onClick={arm}>Delete project</button>} /> : null}
                        <span className="spacer" />
                        <button type="button" className="btn" disabled={busy || (!project && !dir.trim())} onClick={() => void save()}>{busy ? 'Opening…' : project ? 'Save' : 'Open directory'}</button>
                    </div>
                </>
            ) : (
                <>
                    <p className="note">Every task in this project runs with these settings. Changes apply to tasks created or resumed afterwards.</p>

                    <div className="field">
                        <label htmlFor="pf-name">Project name *</label>
                        <input id="pf-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. jq" />
                    </div>

            <div className="field">
                <label>Coding agent *</label>
                <div className="choice-cards">
                    {meta.codingAgents.map((a) => (
                        <label key={a.id} className={`choice-card${agent === a.id ? ' on' : ''}`}>
                            <input type="radio" name="pf-agent" value={a.id} checked={agent === a.id} onChange={() => setAgent(a.id)} />
                            <b>{a.label}</b>
                            <span className="note">{a.note}</span>
                        </label>
                    ))}
                </div>
            </div>

            <div className="field">
                <label htmlFor="pf-model">Model</label>
                <input id="pf-model" value={model} onChange={(e) => setModel(e.target.value)} placeholder={`Leave blank for the default ${meta.defaults.model}`} />
                <span className="hint-text">The pipeline's main model (MAIN_MODEL), called through OneAPI.</span>
            </div>

            <div className="field">
                <label>Repository *</label>
                <span className="hint-text">The repository must include a Dockerfile; builds and tests run inside the image it produces. If the test command is left blank, it is detected by convention.</span>
            </div>
            {repos.map((r, i) => (
                <section key={r.id || `new-${i}`} className="repo-sec" aria-label={`Repository ${i + 1}`}>
                    <div className="repo-sec-head">
                        <h3>Repository {i + 1}</h3>
                        {repos.length > 1 ? (
                            <button type="button" className="btn ghost xs" disabled={usedRepos.has(r.id)} title={usedRepos.has(r.id) ? 'This repository already has tasks and cannot be removed' : undefined}
                                onClick={() => setRepos((rs) => rs.filter((_, j) => j !== i))}>Remove</button>
                        ) : null}
                    </div>
                    <div className="field">
                        <label htmlFor={`pf-url-${i}`}>URL *</label>
                        <input id={`pf-url-${i}`} value={r.url} onChange={(e) => setRepo(i, 'url', e.target.value)} placeholder="https://github.com/jqlang/jq.git or a local path" />
                    </div>
                    <div className="grid2">
                        <div className="field">
                            <label htmlFor={`pf-base-${i}`}>Baseline (branch or commit)</label>
                            <input id={`pf-base-${i}`} value={r.baseCommit} onChange={(e) => setRepo(i, 'baseCommit', e.target.value)} placeholder="Leave blank for the latest commit on the default branch" />
                        </div>
                        <div className="field">
                            <label htmlFor={`pf-build-${i}`}>Build command</label>
                            <input id={`pf-build-${i}`} value={r.buildCmd} onChange={(e) => setRepo(i, 'buildCmd', e.target.value)} placeholder="e.g. make -j4; leave blank to skip the build" />
                        </div>
                        <div className="field">
                            <label htmlFor={`pf-test-${i}`}>Test command</label>
                            <input id={`pf-test-${i}`} value={r.testCmd} onChange={(e) => setRepo(i, 'testCmd', e.target.value)} placeholder="e.g. make check" />
                        </div>
                        <div className="field">
                            <label htmlFor={`pf-reg-${i}`}>Full regression command</label>
                            <input id={`pf-reg-${i}`} value={r.regressionCmd} onChange={(e) => setRepo(i, 'regressionCmd', e.target.value)} placeholder="Leave blank to use the test command" />
                        </div>
                    </div>
                </section>
            ))}
            <button type="button" className="btn ghost small" onClick={() => setRepos((rs) => [...rs, blankRepo()])}><IconPlus size={14} />Add repository</button>

                    {msg ? <Alert tone={msg.ok ? 'good' : 'err'}>{msg.text}</Alert> : null}
                    <div className="form-actions">
                        <Confirm prompt={`Delete project "${project?.name ?? ''}"? Only the project record is deleted; artifacts are kept under archive/reports.`} yes="Delete" danger onConfirm={remove} trigger={(arm) => <button type="button" className="btn ghost danger" onClick={arm}>Delete project</button>} />
                        <span className="spacer" />
                        <button type="button" className="btn" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
                    </div>
                </>
            )}
        </div>
    );
}
