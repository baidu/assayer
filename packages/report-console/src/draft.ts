// chat-before-run:任务的"草稿"阶段 —— 提交描述后、流水线开跑前。
// 判断中(triage):底座读描述 + 代码库,判"任务明确可开跑"还是"还需要对话";
// 对话中(drafting):和分析智能体聊清楚,收敛成任务说明卡再启动;started:已交给流水线。
// 记录在 reports/<id>/draft.json;只在这一阶段使用,开跑后保留作溯源。
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { diagnose, intentTriage, provisionRepo, type CodingAgent } from '@assayer/shared';
import { readJsonSafe } from './artifacts.js';
import { withProjectLock } from './project-lock.js';

type DraftBrief = diagnose.DraftBrief;
type TaskCard = diagnose.TaskCard;

export type DraftState = 'triage' | 'drafting' | 'started';
export interface TriageResult {
    verdict: 'ready' | 'explore';
    kind: 'bug' | 'feature' | 'question';
    reason: string;
    missing: string[];
    at: string;
    /** 判断本身没做成(底座出错 / 超时 / 解析不了 / 检出失败)时的原因;此时按 ready 直接开跑 */
    error?: string;
}
export interface Draft {
    issueId: string;
    repoId: string;
    /** 用户原始描述 */
    text: string;
    state: DraftState;
    createdAt: string;
    updatedAt: string;
    triage?: TriageResult;
    /** 只读检出的代码目录(相对 ARCHIVE_ROOT),如 browse/<id>/<slug> */
    codeDir?: string;
    /** 最终交给流水线的描述与来源 */
    startedText?: string;
    startedAt?: string;
    startedBy?: 'triage' | 'card' | 'direct';
    /** 进入对话时服务端自动建的需求对话会话(页面据此切过去) */
    sessionSid?: string;
    /** 写 triage 的那次控制台进程;进程换了(重启)说明后台分诊已经没了,不再显示"判断中" */
    bootId?: string;
}

/** 本次控制台进程的标识 */
export const BOOT_ID = `${process.pid}-${Date.now().toString(36)}`;

/** 判断中超过这么久仍没结论(底座卡住)→ 按对话中显示,不自动入队 */
export const TRIAGE_STALE_MS = 10 * 60_000;

export const draftPath = (archiveRoot: string, issueId: string): string => join(archiveRoot, 'reports', issueId, 'draft.json');

export async function readDraft(archiveRoot: string, issueId: string): Promise<Draft | null> {
    const d = await readJsonSafe<Draft>(draftPath(archiveRoot, issueId));
    return d && d.issueId === issueId && typeof d.text === 'string' ? d : null;
}

/** tmp + rename:侧栏每几秒读一次状态,不能读到半截文件 */
export function writeDraft(archiveRoot: string, d: Draft): Draft {
    const dir = join(archiveRoot, 'reports', d.issueId);
    mkdirSync(dir, { recursive: true });
    const next = { ...d, updatedAt: new Date().toISOString() };
    const tmp = join(dir, '.draft.json.tmp');
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    renameSync(tmp, draftPath(archiveRoot, d.issueId));
    return next;
}

/** 草稿阶段的显示状态:triage 超时或控制台已重启(后台分诊没了)按 drafting;已开跑(started)交还给流水线状态 */
export function draftStatus(d: Draft | null, now = Date.now()): 'triage' | 'drafting' | null {
    if (!d || d.state === 'started') return null;
    if (d.state === 'triage') return triageAlive(d, now) ? 'triage' : 'drafting';
    return 'drafting';
}

/** 后台分诊是否还可能在跑:同一控制台进程写的、且没超时 */
export function triageAlive(d: Draft, now = Date.now()): boolean {
    return d.state === 'triage' && (!d.bootId || d.bootId === BOOT_ID) && now - Date.parse(d.updatedAt) < TRIAGE_STALE_MS;
}

/**
 * 在项目锁里改草稿:重读 → 当前状态在 expect 里才改 → 写回;否则返回 null(别人已经改过,比如人点了直接开跑)。
 * 不可在已持有项目锁的函数里调用(锁不可重入)。
 */
export async function updateDraft(archiveRoot: string, issueId: string, expect: DraftState[], patch: (d: Draft) => Partial<Draft>): Promise<Draft | null> {
    return withProjectLock(async () => {
        const d = await readDraft(archiveRoot, issueId);
        if (!d || !expect.includes(d.state)) return null;
        return writeDraft(archiveRoot, { ...d, ...patch(d) });
    });
}

/**
 * 对话用的只读代码检出:archive/browse/<id>/<slug>,每个任务一份。
 * 不复用流水线的 EVO_REPOS_ROOT/<slug>:那个目录每次 intake 都整目录重建,对话读到一半会被删。
 * 返回相对 ARCHIVE_ROOT 的路径(分析智能体的 cwd 是 ARCHIVE_ROOT)。
 */
export async function ensureCodeDir(archiveRoot: string, issueId: string, repo: { url: string; baseCommit?: string }): Promise<string> {
    const r = await provisionRepo({ repo: repo.url, ...(repo.baseCommit ? { baseCommit: repo.baseCommit } : {}) }, join(archiveRoot, 'browse', issueId));
    return relative(archiveRoot, r.repoDir);
}

/** 流水线开跑后回收检出(含 .mirrors);失败不影响开跑 */
export async function dropCodeDir(archiveRoot: string, issueId: string): Promise<void> {
    await rm(join(archiveRoot, 'browse', issueId), { recursive: true, force: true }).catch(() => {});
}

/** 开跑时只回收 mirror(完整 git 历史,体积大头);工作树保留,对话里引用的源码链接仍能打开 */
export async function dropCodeMirror(archiveRoot: string, issueId: string): Promise<void> {
    await rm(join(archiveRoot, 'browse', issueId, '.mirrors'), { recursive: true, force: true }).catch(() => {});
}

/**
 * 分诊:底座在只读检出里读描述 + 代码,判直接开跑(ready)还是先对话(explore)。
 * 判断本身没做成(出错 / 超时 / 解析不了)→ 记 error、按 ready,保持"提交即开跑"的原有行为,不让分诊变成新的卡点。
 */
export async function runTriage(archiveRoot: string, d: Draft, agent: { make: () => CodingAgent; model: string }, timeoutMs = 4 * 60_000): Promise<TriageResult> {
    const at = (): string => new Date().toISOString();
    if (!d.codeDir) return { verdict: 'ready', kind: 'question', reason: '', missing: [], at: at(), error: 'No code checkout' };
    const cwd = join(archiveRoot, d.codeDir);
    // make() 同步抛错也走下面的 catch(放进 then 里),不让它冲出分诊流程
    const out = await Promise.resolve().then(() => agent.make().run({
        query: intentTriage.triageQuery(d.text), cwd, readOnly: true, model: agent.model,
        timeoutMs, tag: 'triage', eventLogPath: join(archiveRoot, 'reports', d.issueId, 'triage-agent.jsonl'),
    })).catch((e: unknown) => ({ body: '', raw: '', infra: { kind: 'error', detail: String(e) } }));
    if (out.infra) return { verdict: 'ready', kind: 'question', reason: '', missing: [], at: at(), error: `Triage call failed (${out.infra.kind})` };
    const t = intentTriage.parseTriage(String(out.body || out.raw || ''));
    return t ? { ...t, at: at() } : { verdict: 'ready', kind: 'question', reason: '', missing: [], at: at(), error: 'Cannot parse the triage reply' };
}

/** 草稿 → 需求对话开场用的摘要 */
export function briefOf(d: Draft, prevStop?: string): DraftBrief {
    return {
        issueId: d.issueId, text: d.text, ...(d.codeDir ? { codeDir: d.codeDir } : {}),
        ...(d.triage ? { triage: { reason: d.triage.reason, missing: d.triage.missing, ...(d.triage.error ? { error: d.triage.error } : {}) } } : {}),
        ...(prevStop ? { prevStop } : {}),
    };
}

/**
 * 任务说明卡 → 交给流水线的最终描述。验收标准写进正文:① 的验收依据要逐字引原文(新功能的 basis 必须引描述)。
 * 原始描述附在末尾,保留人最初的说法。
 */
export function composeTaskText(original: string, card: TaskCard | null): string {
    if (!card) return original;
    return [
        card.title,
        card.description,
        card.acceptance.length ? `Acceptance criteria:\n${card.acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n')}` : '',
        card.files.length ? `Related files: ${card.files.join(', ')}` : '',
        `(Original description)\n${original}`,
    ].filter(Boolean).join('\n\n');
}

/** 对话收敛出的卡片(人可能改过)→ 校验后的 TaskCard;不合法返回 null */
export function cardOf(v: unknown): TaskCard | null {
    return diagnose.toTaskCard(v);
}

/** 重新开跑时留在原地的:草稿本身、决策会话、分诊记录、历次归档 */
const KEEP_ON_REPLACE = /^(draft\.json|\.draft\.json\.tmp|decision|triage-agent\.jsonl|prev-\d+|verdict\.prev-\d+\.json)$/;

/**
 * 停在问题分析的任务转成对话后重新开跑:verdict.json → verdict.prev-<n>.json;上一轮其余产物(① 的报告与会话、
 * relay-stop、控制台日志……)与 logs/<id> 一起移入 reports/<id>/prev-<n>/,不混进新一轮的证据(如被当成续跑断点)。
 * n 取已有 prev-* 的最大值 + 1。草稿、决策会话、分诊记录不动。
 */
export async function archivePrevRun(archiveRoot: string, issueId: string): Promise<number> {
    const dir = join(archiveRoot, 'reports', issueId);
    const names = await readdir(dir).catch(() => [] as string[]);
    const n = Math.max(0, ...names.map((x) => Number(/^prev-(\d+)$/.exec(x)?.[1] ?? /^verdict\.prev-(\d+)\.json$/.exec(x)?.[1] ?? 0))) + 1;
    const prev = join(dir, `prev-${n}`);
    await mkdir(prev, { recursive: true });
    if (names.includes('verdict.json')) await rename(join(dir, 'verdict.json'), join(dir, `verdict.prev-${n}.json`));
    for (const x of names) if (x !== 'verdict.json' && !KEEP_ON_REPLACE.test(x)) await rename(join(dir, x), join(prev, x));
    const logs = join(archiveRoot, 'logs', issueId);
    if (await stat(logs).then((s) => s.isDirectory()).catch(() => false)) await rename(logs, join(prev, 'logs'));
    return n;
}
