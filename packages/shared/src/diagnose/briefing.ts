// 决策工位开场证据包(交底书 6 S2/S3):停线时把散落在 reports/logs/reviews 下的产物拼成
// ① 给页面证据栏的结构化摘要;② 给分析智能体开场轮的 prompt。只读,任何文件缺失都降级为空。
// 从 report-console 下沉到 shared:console 的分析智能体与 loop 内的 Resumer 共用同一份证据包与口径。
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { measuredGreen, readCandidateSummaries, readLatestMeasure, type CandidateSummary } from './candidates.js';

/** 修改内的七个阶段与页面上的动作名(console 进度条用同一份) */
export const MOD_STAGES = ['A', 'B', 'C', 'D', 'V', 'E', 'F'] as const;
export type ModStage = typeof MOD_STAGES[number];
export const MOD_STAGE_LABEL: Record<ModStage, string> = {
    A: 'Locate', B: 'Assess impact', C: 'Plan', D: 'Edit code + build', V: 'Verify changes', E: 'Write repro', F: 'Self-test',
};
/** Resumer 可选的续跑起点:修改内的七个阶段,加上"带建议重做问题分析"和"沿用改动、只重做测试 → 复核" */
export const RESUME_POINTS = [...MOD_STAGES, 'analysis', 'test'] as const;
export type ResumePoint = typeof RESUME_POINTS[number];
const POINT_LABEL: Record<string, string> = { analysis: 'Analyze issue', test: 'Test (keep changes)' };

async function readJsonSafe<T = unknown>(path: string): Promise<T | null> {
    try { return JSON.parse(await readFile(path, 'utf8')) as T; } catch { return null; }
}

/** 页面进度条上的五步叫法:问题分析 → 修改 → 测试 → 复核 → 结论。证据包和智能体回答都只用这套名字,不用 ①–④ 编号。 */
export const MODULE_NAME: Record<StopInfo['module'], string> = { intake: 'Prepare', analysis: 'Analyze issue', modifier: 'Modify', test: 'Test', review: 'Review', unknown: 'Unknown' };
/** 修改内的阶段代号 → 动作名(与页面一致);未知代号原样返回 */
export const stageName = (s: unknown): string => {
    const raw = String(s ?? '');
    return POINT_LABEL[raw.toLowerCase()] ?? MOD_STAGE_LABEL[raw.toUpperCase() as ModStage] ?? (raw || '?');
};

export interface StopInfo {
    /** 停在哪个模块(intake = 开跑前准备:拉代码 / 识别构建与测试命令) */
    module: 'intake' | 'analysis' | 'modifier' | 'test' | 'review' | 'unknown';
    stage: string | null;
    reason: string;
}

export interface LiveInfo {
    /** 作业类型(fullloop / modifier / test / review …) */
    kind: string;
    /** ② 正在跑的阶段代号(按已落盘产物推断);不在 ② 或推断不出为 null */
    stage: string | null;
    startedAt: string;
}

export interface Briefing {
    issueId: string;
    stop: StopInfo;
    /** 开会话时流水线还在跑这个 issue:stop 是历史停线记录(可能为空),以 live 为准 */
    live?: LiveInfo | null;
    /** 已经试过且失败的方向(去重、截断) */
    failedDirections: string[];
    /** ③/④/② 复核的打回原因 */
    rejections: string[];
    /** 自测判法与智能复核给的返修去向不一致的记录(最近 3 份):判法本身可能判错的信号 */
    judgeDisagreements?: string[];
    /** 修改内循环历次复核指出的问题与当前状态(问题台账,每条一行) */
    reviewIssues?: string[];
    /** 台账里仍未解决的 blocking 问题 id:Resumer 的方向必须交代 */
    openIssueIds?: string[];
    /** ① 的分析结论 */
    analysis: { rootCause: string; direction: string } | null;
    /** 对 agent 可读、且确实存在的产物(相对 ARCHIVE_ROOT) */
    files: string[];
    /** 历次 F 实跑登记的候选(EVO_KEEP_VERIFIED=1 时才有) */
    candidates?: CandidateSummary[];
    /** 最近一轮 F 的框架实测是否全绿(没有 F 实测时不给) */
    measure?: { green: boolean; why: string };
}

const CLIP = 300;
const MAX_ITEMS = 12;
const clip = (v: unknown, n = CLIP): string => {
    const t = (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v)).replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
};
function uniq(xs: string[]): string[] {
    const seen = new Set<string>();
    return xs.filter((x) => x && !seen.has(x) && (seen.add(x), true)).slice(0, MAX_ITEMS);
}
/** 去重后保留最近的 MAX_ITEMS 条(顺序不变):返工记录多时,最早的几轮最不相关 */
function uniqLatest(xs: string[]): string[] {
    const seen = new Set<string>();
    return xs.filter((x) => x && !seen.has(x) && (seen.add(x), true)).slice(-MAX_ITEMS);
}

/** logs/<id>/rounds/stages/gate-disagreement-*.json → 每份一行(按修改时间取最近 3 份) */
async function readDisagreements(archiveRoot: string, issueId: string): Promise<string[]> {
    const rel = `logs/${issueId}/rounds/stages`;
    const names = await readdir(join(archiveRoot, rel)).catch(() => [] as string[]);
    const withTime = await Promise.all(names.filter((n) => /^gate-disagreement-.*\.json$/.test(n)).map(async (n) => ({
        n, t: (await stat(join(archiveRoot, rel, n)).catch(() => null))?.mtimeMs ?? 0,
    })));
    const out: string[] = [];
    for (const { n } of withTime.sort((a, b) => a.t - b.t).slice(-3)) {
        const j = obj(await readJsonSafe<J>(join(archiveRoot, rel, n)));
        const rv = obj(j.review);
        out.push(`${stageName(j.stage)}: judge sent it back to ${stageName(j.codeRoute)} (${clip(j.codeReason, 200)}); LLM review sent it back to ${stageName(j.reviewRoute)}${rv.verdict ? ` (${String(rv.verdict)})` : ''}: ${clip(rv.reason, 200)}; recorded [[${rel}/${n}]]`);
    }
    return out;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function deriveStop(p: { relayStop: J | null; review: J | null; test: J | null; opt: J | null }): StopInfo {
    if (p.relayStop?.stoppedModule) {
        const m = String(p.relayStop.stoppedModule);
        return { module: m === 'test' || m === 'review' ? m : 'modifier', stage: p.opt?.failedStage ? String(p.opt.failedStage) : null, reason: clip(p.relayStop.reason) };
    }
    const rv = p.review?.verdict ? String(p.review.verdict) : '';
    if (rv === 'rework' || rv === 'escalate_human') {
        const rr = obj(p.review?.reworkReport);
        return { module: 'review', stage: null, reason: clip(p.review?.honestCaveat || rr.reason || p.review?.reason || `Review verdict ${rv}`) };
    }
    const tri = obj(p.test?._triage);
    if (tri.owner) return { module: 'test', stage: null, reason: clip(`Test attribution ${String(tri.owner)}: ${String(tri.reason ?? '')}`) };
    if (p.opt && p.opt.verdict !== 'deployable') {
        const concerns = arr(obj(p.opt.review).concerns).map((c) => clip(c, 160));
        return {
            module: 'modifier',
            stage: p.opt.failedStage ? String(p.opt.failedStage) : null,
            reason: clip(p.opt.reason || concerns[0] || `Modify ${String(p.opt.innerLoopVerdict ?? p.opt.verdict ?? 'needs_human')}`),
        };
    }
    return { module: 'unknown', stage: null, reason: 'No stall record found' };
}

export async function buildBriefing(archiveRoot: string, issueId: string, live: LiveInfo | null = null): Promise<Briefing> {
    const rep = (f: string) => join(archiveRoot, 'reports', issueId, f);
    const [a01, opt, test, review, relayStop, hg, fa, rounds, traj, gate01] = await Promise.all([
        readJsonSafe<J>(rep('01-data-analysis.json')),
        readJsonSafe<J>(rep('02-optimization.json')),
        readJsonSafe<J>(rep('03-test.json')),
        readJsonSafe<J>(rep('04-review.json')),
        readJsonSafe<J>(rep('relay-stop.json')),
        readJsonSafe<J>(rep('human-guidance.json')),
        readJsonSafe<J>(rep('failure-analysis.json')),
        readJsonSafe<unknown>(join(archiveRoot, 'logs', issueId, 'rounds', 'index.json')),
        readJsonSafe<J>(join(archiveRoot, 'reviews', issueId, 'rework-trajectory.json')),
        readJsonSafe<J>(rep('01-gate.json')),
    ]);
    const resumes = await readJsonSafe<J>(join(archiveRoot, 'resumes', issueId, 'resume-trajectory.json'));
    const judgeDisagreements = await readDisagreements(archiveRoot, issueId);
    const ledger = await readLedger(archiveRoot, issueId);

    const failed: string[] = [];
    for (const h of arr(hg?.hints)) {
        if (obj(h).source === 'resumer') continue;   // Resumer 的建议在下面的尝试记录里,带着结果
        const t = clip(obj(h).text);
        if (t) failed.push(`A human suggested: ${t}`);
    }
    for (const r of arr(rounds)) {
        const e = obj(r);
        if (e.result === 'pass' || (!e.backTo && !e.reason)) continue;
        failed.push(`Modify · ${stageName(e.stage)}${e.backTo ? ` back to ${stageName(e.backTo)}` : ''}: ${clip(e.reason, 200)}`);
    }
    for (const r of arr(traj?.runs)) {
        const e = obj(r);
        if (e.verdict) failed.push(`Review #${String(e.attempt ?? '?')} ruling: ${String(e.verdict)}${e.reworkTarget ? ` → ${String(e.reworkTarget)}` : ''}`);
    }
    // Resumer / 人工带诊断续跑的尝试记录:建议了什么方向、续跑后停在哪
    for (const r of arr(resumes?.runs)) {
        const e = obj(r);
        if (!e.direction) continue;
        const oc = obj(e.outcome);
        const res = e.adopted === false ? `Not adopted: ${clip(e.rejectReason, 120)}` : oc.reason ? `After resuming it still stalled at ${String(obj(oc.stoppedAt).module ?? '?')}: ${clip(oc.reason, 160)}` : '';
        failed.push(`${e.by === 'human' ? 'Human' : 'Resumer'} suggestion ${String(e.n ?? '?')} (from ${stageName(e.fromStage)}): ${clip(e.direction, 200)}${res ? ` → ${res}` : ''}`);
    }
    for (const r of arr(fa?.entries)) {
        const e = obj(r);
        if (e.basicJudgment) failed.push(`Failure review (${String(e.failureClass ?? '?')}): ${clip(e.basicJudgment, 200)}`);
    }

    const rejections: string[] = [];
    // 问题分析没过门禁:只列最后一次(前几次的原因已经回灌给分析者重试过)
    // 分析报告比打回记录新 = 后来某次已经过了门禁,这些打回已不是当前问题(报告是上一次运行留下的旧文件时照常列出)
    const [gateAt, a01At] = await Promise.all([rep('01-gate.json'), rep('01-data-analysis.json')].map((f) => stat(f).then((st) => st.mtimeMs, () => 0)));
    const lastGate = a01 && a01At! >= gateAt! ? {} : obj(arr(gate01?.attempts).slice(-1)[0]);
    for (const pb of arr(lastGate.problems)) rejections.push(`Problem analysis gate (attempt ${String(lastGate.attempt ?? '?')}): ${String(obj(pb).field ?? '')}: ${clip(obj(pb).why, 240)}`);
    for (const [dim, v] of Object.entries(obj(test?.verdicts))) {
        const o = obj(v);
        if (o.verdict === 'fail') rejections.push(`Test · ${dim}: ${clip(o.reason, 200)}`);
    }
    const rr = obj(review?.reworkReport);
    if (rr.reason) rejections.push(`Review sent back ${String(rr.target ?? '')}: ${clip(rr.reason, 200)}`);
    for (const c of arr(rr.failedChecks)) rejections.push(`Review check not passed: ${clip(c, 160)}`);
    for (const f of arr(obj(review?.agentCross).findings)) {
        const o = obj(f);
        const t = clip(o.issue || o.evidence, 200);
        if (t) rejections.push(`Review · ${String(o.dimension ?? 'finding')}: ${t}`);
    }
    for (const c of arr(obj(opt?.review).concerns)) rejections.push(`Self-review inside Modify: ${clip(c, 200)}`);

    const rc = obj(a01?.rootCause);
    const fh = obj(a01?.fixHints);
    const analysis = a01 ? { rootCause: clip(rc.description || rc.mechanism, 400), direction: clip(fh.direction, 400) } : null;

    const candidates = [
        `reports/${issueId}/01-issue.md`, `reports/${issueId}/01-gate.json`,
        `reports/${issueId}/01-data-analysis.json`, `reports/${issueId}/02-optimization.json`,
        `reports/${issueId}/03-test.json`, `reports/${issueId}/04-review.json`,
        `reports/${issueId}/relay-stop.json`, `reports/${issueId}/failure-analysis.json`,
        `reports/${issueId}/console-run.log`, `reports/${issueId}/steer.jsonl`,
        `logs/${issueId}/rounds/index.json`, `logs/${issueId}/rounds/stages`,
        `reports/${issueId}/03-construct`,
        `diffs/${issueId}`, `tests/${issueId}`, `resumes/${issueId}`, `candidates/${issueId}`,
    ];
    const cands = await readCandidateSummaries(archiveRoot, issueId);
    const fm = await readLatestMeasure(archiveRoot, issueId);
    const files = (await Promise.all(candidates.map(async (f) => ((await stat(join(archiveRoot, f)).catch(() => null)) ? f : null))))
        .filter((f): f is string => !!f);

    return {
        issueId,
        stop: deriveStop({ relayStop, review, test, opt }),
        ...(live ? { live } : {}),
        failedDirections: uniqLatest(failed),
        rejections: uniq(rejections),
        ...(judgeDisagreements.length ? { judgeDisagreements } : {}),
        ...(ledger.lines.length ? { reviewIssues: ledger.lines, openIssueIds: ledger.openIds } : {}),
        analysis,
        files,
        ...(cands.length ? { candidates: cands } : {}),
        ...(fm ? { measure: measuredGreen(fm) } : {}),
    };
}

/**
 * 修改内循环的复核问题台账(review-ledger.json):每条一行带状态,
 * 另给仍未解决的 blocking 问题 id。这里按落盘格式直接读。
 */
async function readLedger(archiveRoot: string, issueId: string): Promise<{ lines: string[]; openIds: string[] }> {
    const l = obj(await readJsonSafe<J>(join(archiveRoot, 'logs', issueId, 'rounds', 'stages', 'review-ledger.json')));
    const CN: Record<string, string> = { open: 'Open', fixed: 'Fixed', regressed: 'Fixed, then broken again', waived: 'Not fixing (reason accepted)' };
    const lines: string[] = []; const openIds: string[] = [];
    for (const x of arr(l.issues)) {
        const i = obj(x);
        const id = String(i.id ?? ''); if (!id) continue;
        const st = String(i.status ?? 'open');
        const rounds = !Number(i.lastRound) ? '' : i.firstRound === i.lastRound ? `Round ${String(i.firstRound)}` : `Rounds ${String(i.firstRound)}–${String(i.lastRound)}`;
        const src = i.source === 'ACR' && i.severity ? `ACR sev${String(i.severity)}` : String(i.source ?? '');
        // 返工阶段的交代(rework-directive-ledger):谁说做了、谁说不做及理由
        const c = obj(i.coverage);
        const cov = c.status === 'done' ? `(${String(c.stage ?? '')} stated: done — ${clip(c.how, 160)})`
            : c.status === 'skipped' ? `(${String(c.stage ?? '')} stated: not doing — ${clip(c.reason, 160)})` : '';
        lines.push(`${id} [${[src, i.file ? String(i.file) : '', rounds, CN[st] ?? st, i.blocking ? '' : 'non-blocking'].filter(Boolean).join(' · ')}] ${clip(i.text, 300)}${cov}${i.note ? `(review note: ${clip(i.note, 120)})` : ''}`);
        if (i.blocking && st !== 'fixed' && st !== 'waived') openIds.push(id);
    }
    return { lines: lines.slice(-30), openIds };
}

export const SYSTEM_PROMPT = [
    'You are the [analysis agent] of the Assayer automated repair pipeline, diagnosing problems together with a human engineer: either after the pipeline has stalled, or while it is still running.',
    'Hard constraints:',
    '1. You are not the modifier: do not modify any files and do not commit code; you may only read artifacts and source code and run read-only commands. Your replies are not fed into the pipeline automatically; to influence a running pipeline, the only way is for the human to send "live guidance" from the UI.',
    '2. You do not make verdicts: whether a change is accepted is decided only by the test module and the independent reviewer; do not say things like "can be accepted / has passed".',
    '3. Cite evidence for every claim, in the format [[relative/path]] or [[relative/path#fragment]], with paths relative to the current working directory (ARCHIVE_ROOT).',
    '4. Do not re-propose a direction that has already failed as is; when proposing a new hypothesis, explain how it differs from the failed directions.',
    '5. When the human needs to make a choice, output one choice block at the end of your reply (exactly one):',
    '```choice\n{"question":"…","options":["…","…"]}\n```',
    '6. When the pipeline is stalled, once the root cause, fix direction and start stage are clear enough (you and the human agree, or the human has given a clear direction via [Human guidance]), take the initiative to output a proposal block at the end of your reply without waiting to be asked.'
    + 'The UI shows it as a card; with one click the human resumes the pipeline with this diagnosis, so write the fields in words the pipeline can execute directly. If there is not enough information yet, do not force it; first state what is missing.'
    + 'target defaults to relay (the whole closed loop: Modify → Test → Review); fill in modifier only when the human explicitly says to run only Modify. If the human specifies a start point, put it into fromStage as given:',
    '```proposal\n{"rootCause":"…","direction":"…","evidence":["[[…]]"],"expectedFixes":["the specific failed items that should turn green after rework, e.g. the discriminatingPower dimension of Test"],"fromStage":"A|B|C|D|V|E|F","target":"relay|modifier"}\n```',
    '7. Answer in English, concisely.',
    '8. When referring to the steps of the pipeline, use only the five names shown on the page: Analyze issue, Modify, Test, Review, Verdict.'
    + 'Refer to the stages inside Modify by their action names: Locate, Assess impact, Plan, Edit code + build, Verify changes, Write repro, Self-test (A/B/C/D/V/E/F in artifacts and logs correspond to them in that order); write a test dimension as "the xxx dimension of Test".'
    + 'Do not refer to steps by numbers such as ①②③④ or by bare stage letters; convert those notations from artifacts and logs into the names above before telling them to the human. Use 1. 2. 3. for lists, not circled numbers.'
    + 'This also applies to the text inside choice and proposal blocks; only the fromStage field of a proposal still takes stage letters.',
].join('\n');

export function openingPrompt(b: Briefing): string {
    const sec = (title: string, xs: string[]) => `## ${title}\n${xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- (none)'}`;
    const stopAt = `${MODULE_NAME[b.stop.module]}${b.stop.stage ? ` · ${stageName(b.stop.stage)}` : ''}`;
    const common = [
        b.analysis ? `## Problem analysis conclusion\n- Root cause: ${b.analysis.rootCause || '(empty)'}\n- Fix direction: ${b.analysis.direction || '(empty)'}` : '## Problem analysis conclusion\n- (none)',
        sec('Directions already tried and failed', b.failedDirections),
        sec('Reasons Test / Review sent it back', b.rejections),
        ...(b.judgeDisagreements?.length ? [sec('Disagreements between the judge and the review (the judge itself may be wrong; check the actual output first before deciding which side to trust)', b.judgeDisagreements)] : []),
        sec('Readable artifacts (relative to the current working directory)', b.files),
    ];
    if (b.live) {
        return [
            `The pipeline is running on issue ${b.issueId} (job ${b.live.kind}${b.live.stage ? ` · currently around Modify · ${stageName(b.live.stage)}` : ''}, started ${b.live.startedAt}). Below is the evidence pack compiled by the framework; artifacts keep updating as the run progresses, so re-read them when needed.`,
            b.stop.module !== 'unknown' ? `## Previous stall (history, may be out of date)\n- Stopped at: ${stopAt}\n- Reason: ${b.stop.reason}` : '',
            ...common,
            'For live progress, look at the end of reports/<id>/console-run.log and the latest stage-*.json under logs/<id>/rounds/stages/.',
            'First read the necessary artifacts, then: 1. In two or three sentences, say where the pipeline is now and what it is doing; 2. Point out any risks you see or signs of repeating a failed direction (say so if there are none); 3. If you think it is worth the human sending a piece of live guidance to the pipeline, give a suggested sentence that can be sent as is. Do not output choice or proposal blocks unless the human explicitly asks.',
        ].filter(Boolean).join('\n\n');
    }
    return [
        `The pipeline has stalled on issue ${b.issueId}. Below is the evidence pack compiled by the framework.`,
        `## Stall\n- Stopped at: ${stopAt}\n- Reason: ${b.stop.reason}`,
        ...common,
        'First read the necessary artifacts on your own, then: 1. Summarize the reason for the stall in two or three sentences; 2. List the directions that have already failed; 3. Propose 2–3 candidate hypotheses and mark how strong the evidence is for each, with at least one different from the failed directions and from the problem analysis conclusion; 4. Use one choice block to ask the human to choose or add to them.',
    ].join('\n\n');
}

// ── chat-before-run:开跑前的需求对话 ──

/** 开跑前对话的系统规则:帮人了解代码库、把要做的事问清楚,收敛成一张任务说明卡(task 块) */
export const DRAFT_SYSTEM_PROMPT = [
    'You are the [analysis agent] of Assayer. The pipeline has not started yet: the human wants to change a code repository but has not yet pinned down what to do. Your job is to help the human understand the codebase and clarify the requirements.',
    'Hard constraints:',
    '1. Read-only: do not modify any files, do not commit code and do not start the pipeline; you may only read source code and run read-only commands.',
    '2. When you mention code, cite evidence in the format [[relative/path]] or [[relative/path#fragment]]; write source paths relative to the root of the code repository (e.g. [[lib/response.js#res.links]]), and the UI will open them inside the code directory given below.',
    '3. In each turn, first answer the human\'s question, then ask at most 1–3 of the most critical clarifying questions; do not throw out a long list of questions at once. You can use a choice block to offer the human a few options:',
    '```choice\n{"question":"…","options":["…","…"]}\n```',
    '4. When what to change and what counts as done are clear enough (the human has agreed with your understanding), output a task block at the end of your reply. The UI shows it as a task card, and once the human confirms it the pipeline starts from it, so write it in words the pipeline can execute directly:',
    '```task\n{"title":"One-sentence title","kind":"bug|feature","description":"Task description for the pipeline: the symptom or the behavior to add, the expectation, and the background","acceptance":["Verifiable acceptance criteria, written as concrete inputs and expected outputs"],"files":["Paths of the relevant files (relative to the root of the code repository)"]}\n```',
    '   If there is not enough information yet, do not force it; ask first. Do not output a proposal block (that is for resuming after a stall).',
    '5. Answer in English, concisely.',
].join('\n');

export interface DraftBrief {
    issueId: string;
    text: string;
    /** 只读代码检出,相对 ARCHIVE_ROOT */
    codeDir?: string;
    triage?: { reason: string; missing: string[]; error?: string };
    /** 这个任务之前已经跑过、停在问题分析:停线原因(可选) */
    prevStop?: string;
}

export function draftOpening(d: DraftBrief): string {
    return [
        `The human has just submitted a description for task ${d.issueId}; the pipeline has not started yet. Below are the original description and the code location.`,
        `## Original description\n${d.text.slice(0, 8000)}`,
        d.codeDir ? `## Code directory\n- ${d.codeDir} (under the current working directory; read-only)` : '## Code directory\n- (checkout failed; the discussion can only be based on the description)',
        d.triage ? `## Triage result\n- Why it cannot start yet: ${d.triage.reason || '(not stated)'}${d.triage.missing.length ? `\n- Missing information:\n${d.triage.missing.map((m) => `  - ${m}`).join('\n')}` : ''}` : '',
        d.prevStop ? `## Previous run\n- ${d.prevStop}\n- Do not analyze why that run stalled; the goal is to pin down, together with the human, what should be done.` : '',
        'First read the parts of the code directory that are relevant to the description, then: 1. In two or three sentences, state your understanding of the requirement and the relevant places in the codebase (with citations); 2. Ask the 1–3 most critical questions. Do not output a task block in this turn.',
    ].filter(Boolean).join('\n\n');
}

// ── 目录对话(open-dir-project):打开一个目录后的通用 coding agent ──

export const DIR_SYSTEM_PROMPT = [
    'You are the coding agent in Assayer, and your working directory is the directory the human has opened (the current working directory). The human will ask you to do things here the way they would with Codex / Claude Code: read code, edit files, run commands and answer questions.',
    'Rules:',
    '1. In writable mode, go ahead and get the task done; when finished, state clearly which files you changed, which commands you ran and what the results were. In read-only mode, do not modify any files; you may only read and run read-only commands.',
    '2. Ask the human before dangerous operations: deleting many files, rewriting git history, pushing, installing system-level dependencies, or touching files outside the working directory.',
    '3. When you mention a file, use [[relative/path]] or [[relative/path#fragment]] (relative to the working directory); the UI can open it in the right pane.',
    '4. If the requirement is unclear, ask first, with at most 1–3 key questions; you can use a choice block to offer options:',
    '```choice\n{"question":"…","options":["…","…"]}\n```',
    '5. When a message from the human contains a [Loaded iter] section, it means that a pipeline has been loaded in the UI; the section lists the fields it needs and their current values. First probe the fields you can probe on your own (read the Makefile / package.json / test config, run git rev-parse, etc.) and ask the human about the ones you cannot detect; fill in the values you are confident about in an iterinputs block at the end of your reply (only the ones you are confident about):',
    '```iterinputs\n{"testCmd": "make check"}\n```',
    '6. Do not output proposal or task blocks (those are for stall diagnosis of the code repair pipeline / the chat before a run starts).',
    '7. Answer in English, concisely.',
].join('\n');

export interface DirBrief {
    /** 目录 realpath */
    dir: string;
    /** 顶层文件 / 目录名(截前 50 个) */
    topFiles: string[];
    /** 是否 git 仓库 */
    git: boolean;
    access: 'write' | 'read';
}

export function dirOpening(d: DirBrief): string {
    return [
        `The human has opened the directory ${d.dir} (this is your current working directory), currently in ${d.access === 'write' ? 'writable' : 'read-only'} mode.`,
        d.git ? 'This is a git repository.' : 'This is not a git repository: your changes are not under version control, so be extra careful before editing.',
        `Top-level contents: ${d.topFiles.length ? d.topFiles.join('  ') : '(empty directory)'}`,
        'First respond briefly to what the human said; when the human has not yet said what to do, a single sentence on what you can do in this directory is enough — do not launch into a lengthy analysis on your own.',
    ].join('\n');
}

/** 目录对话空开场的本地问候(等价于原模型样板,免一次模型调用 + 冷启动等待)。console-web/src/lib/newChat.ts 有同文案副本,改时同步 */
export function dirGreeting(access: 'write' | 'read'): string {
    return access === 'write'
        ? 'I\'m the coding agent for this repository, currently in writable mode. You can ask me to read code, edit files, run tests, fix bugs, add features, or answer questions. Just tell me what you need.'
        : 'I\'m the coding agent for this repository, currently in read-only mode (I can only read code and run read-only commands). To let me edit files, switch to writable mode above.';
}
