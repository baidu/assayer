// chat-before-run 的流程编排:新建任务 → 分诊 → 进对话(→ 任务说明卡)。
// 与 draft.ts 分开:这里要用分析智能体(decide/routes.ts),而它们反过来要读草稿,放一起会循环引用。
// 本控制台不含流水线调度层(作业队列 / 运行器):草稿不能从控制台"开跑",
// startDraft 只做状态校验并明确拒绝;后台分诊据此把任务转入对话,人再决定怎么处理。
// 并发约定:草稿的每次状态变化都在项目锁里"重读 → 核状态 → 写回"(updateDraft),
// 后台分诊与人的操作同时发生时,先到者生效,后到者看到状态已变就放弃。
import { join } from 'node:path';
import type { diagnose } from '@assayer/shared';
import type { ConsoleConfig } from './config.js';
import { decideAgentChoice, decideAvailable, getHub } from './decide/routes.js';
import {
    BOOT_ID, briefOf, ensureCodeDir, readDraft, runTriage, updateDraft, writeDraft,
    type Draft, type DraftState, type TriageResult,
} from './draft.js';
import { projectOfIssue, withProjectLock, type ProjectRepo } from './projects.js';
import { readJsonSafe } from './artifacts.js';

type TaskCard = diagnose.TaskCard;
type Result = { code: number; body: { ok: boolean; message: string } };

const NO_PIPELINE = 'The open-source console does not include the pipeline scheduler or runner, so tasks cannot be started from here; handle it in the chat instead';

/**
 * 草稿 → 流水线。expect:允许从哪些状态启动(后台分诊只认 triage;人点的认 triage / drafting)。
 * 状态校验与原来一致(不能启动 → 409);能启动的在这里被明确拒绝(503),任务留在当前状态。
 */
export async function startDraft(cfg: ConsoleConfig, issueId: string, how: { card: TaskCard | null; by: NonNullable<Draft['startedBy']>; expect: DraftState[] }): Promise<Result> {
    return withProjectLock(async (): Promise<Result> => {
        const d = await readDraft(cfg.archiveRoot, issueId);
        if (!d || !how.expect.includes(d.state)) return { code: 409, body: { ok: false, message: d?.state === 'started' ? 'This task has already been started' : 'This task cannot be started right now' } };
        const p = await projectOfIssue(cfg.archiveRoot, issueId);
        if (!p?.repos.some((x) => x.id === d.repoId)) return { code: 404, body: { ok: false, message: 'Cannot find the project or repository that owns this task' } };
        return { code: 503, body: { ok: false, message: NO_PIPELINE } };
    });
}

/**
 * 进入对话:先建需求对话会话,再把草稿改成 drafting 并记下会话 id(页面看到 drafting 时会话已经在了)。
 * 只在草稿仍处于 expect 状态时生效;没有分析智能体时只改状态。
 */
async function toDrafting(cfg: ConsoleConfig, issueId: string, expect: DraftState[], patch: Partial<Draft>, prevStop?: string): Promise<boolean> {
    const cur = await readDraft(cfg.archiveRoot, issueId);
    if (!cur || !expect.includes(cur.state)) return false;
    const h = getHub(cfg);
    const meta = h ? await h.create(issueId, null, undefined, briefOf({ ...cur, ...patch }, prevStop)).catch(() => null) : null;
    return !!(await updateDraft(cfg.archiveRoot, issueId, expect, () => ({ ...patch, state: 'drafting', ...(meta ? { sessionSid: meta.sid } : {}) })));
}

const failTriage = (error: string, t?: TriageResult): TriageResult =>
    ({ ...(t ?? { verdict: 'ready', kind: 'question', reason: '', missing: [] }), at: new Date().toISOString(), error });

/**
 * 新建任务的后台流程:只读检出 → 分诊 → 进对话。
 * 分析智能体不可用时跳过分诊,直接按"开跑失败"转入对话(与能开跑时走同一条路)。
 * 开跑失败、分诊流程异常都停在对话中并写明原因,不让任务挂在"判断中";
 * 人在这期间点了直接开跑(状态已不是 triage)就什么都不做。
 */
export async function beginDraft(cfg: ConsoleConfig, d: Draft, repo: ProjectRepo): Promise<void> {
    const id = d.issueId;
    const log = (msg: string) => console.log(`[draft ${id}] ${msg}`);
    const go = async (t?: TriageResult): Promise<void> => {
        const r = await startDraft(cfg, id, { card: null, by: 'triage', expect: ['triage'] });
        if (r.body.ok || r.code === 409) return;
        log(`Failed to start: ${r.body.message}`);
        await toDrafting(cfg, id, ['triage'], { triage: failTriage(`Failed to start: ${r.body.message}`, t) });
    };
    try {
        const agent = decideAvailable(cfg) ? decideAgentChoice(cfg) : null;
        if (!agent) { log('Analysis agent unavailable; starting directly'); await go(); return; }
        let codeDir: string;
        try {
            codeDir = await ensureCodeDir(cfg.archiveRoot, id, repo);
        } catch (e) {
            const error = `Code checkout failed: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`;
            if (!(await updateDraft(cfg.archiveRoot, id, ['triage'], () => ({ triage: failTriage(error) })))) return;
            log(`${error}; starting directly`);
            await go();
            return;
        }
        const cur = await updateDraft(cfg.archiveRoot, id, ['triage'], () => ({ codeDir }));
        if (!cur) return;
        const triage = await runTriage(cfg.archiveRoot, cur, { make: agent.make, model: agent.model });
        if (!(await updateDraft(cfg.archiveRoot, id, ['triage'], () => ({ triage })))) return;
        log(`Triage: ${triage.verdict}${triage.error ? `(${triage.error})` : ''} ${triage.reason}`);
        if (triage.verdict === 'explore') await toDrafting(cfg, id, ['triage'], {});
        else await go(triage);
    } catch (e) {
        log(`Draft flow error: ${String(e)}`);
        await toDrafting(cfg, id, ['triage'], { triage: failTriage(`Triage flow error: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`) }).catch(() => {});
    }
}

/** 新建草稿(判断中);bootId 记下本次控制台进程,重启后不再显示"判断中" */
export function newDraft(issueId: string, repoId: string, text: string): Draft {
    const now = new Date().toISOString();
    return { issueId, repoId, text, state: 'triage', createdAt: now, updatedAt: now, bootId: BOOT_ID };
}

/** 已经停在问题分析的任务转成对话(s1_1105_02 这类:提问式描述直接开跑,① 判不出交了人工) */
export async function draftFromStopped(cfg: ConsoleConfig, issueId: string): Promise<Result> {
    if (!decideAvailable(cfg)) return { code: 503, body: { ok: false, message: 'Analysis agent unavailable; cannot enter the chat' } };
    const prep = await withProjectLock(async (): Promise<Result | { d: Draft; repo: ProjectRepo; prevStop?: string }> => {
        const existing = await readDraft(cfg.archiveRoot, issueId);
        if (existing && existing.state !== 'started') return { code: 409, body: { ok: false, message: 'This task is already in a chat' } };
        const req = await readJsonSafe<{ issueUrl?: string }>(join(cfg.requestsRoot, `${issueId}.json`));
        const p = await projectOfIssue(cfg.archiveRoot, issueId);
        const pi = p?.issues.find((i) => i.id === issueId);
        const repo = p?.repos.find((x) => x.id === pi?.repoId);
        if (!req?.issueUrl || !p || !pi || !repo) return { code: 404, body: { ok: false, message: 'Cannot find the original description or repository for this task' } };
        const v = await readJsonSafe<{ verdict?: string; cause?: string; reason?: string }>(join(cfg.archiveRoot, 'reports', issueId, 'verdict.json'));
        const hasAnalysis = (await readJsonSafe(join(cfg.archiveRoot, 'reports', issueId, '01-data-analysis.json'))) !== null;
        if (!(v?.cause === 'analysis-failed' || (!hasAnalysis && v?.verdict))) return { code: 409, body: { ok: false, message: 'Only tasks stopped at problem analysis can be turned into a chat' } };
        // 先占住状态(对话中),两次并发点击只有一次能过
        const d = writeDraft(cfg.archiveRoot, {
            ...newDraft(issueId, repo.id, req.issueUrl), state: 'drafting',
            triage: { verdict: 'explore', kind: 'question', reason: 'Problem analysis produced no usable report: the description is not enough for the pipeline to locate the issue and write acceptance criteria', missing: [], at: new Date().toISOString() },
        });
        return { d, repo, ...(v?.reason ? { prevStop: `The previous run stopped at problem analysis: ${v.reason.slice(0, 300)}` } : {}) };
    });
    if ('code' in prep) return prep;
    const codeDir = await ensureCodeDir(cfg.archiveRoot, issueId, prep.repo).catch(() => null);   // 没有检出也能按描述聊
    if (codeDir) await updateDraft(cfg.archiveRoot, issueId, ['drafting'], () => ({ codeDir }));
    const cur = (await readDraft(cfg.archiveRoot, issueId)) ?? prep.d;
    const h = getHub(cfg);
    const meta = h ? await h.create(issueId, null, undefined, briefOf(cur, prep.prevStop)).catch(() => null) : null;
    if (meta) await updateDraft(cfg.archiveRoot, issueId, ['drafting'], () => ({ sessionSid: meta.sid }));
    return { code: 200, body: { ok: true, message: 'Moved to chat' } };
}
