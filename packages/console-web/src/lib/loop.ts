// issue 全局 loop 的进度:问题分析 → 修改(② 七个阶段)→ 测试 → 复核 → 结论。纯函数,便于单测。
import { tr } from '../i18n';
import type { LiveInfo } from '../api/decide';
import type { IssueDetail, PhaseProgress, StageRow } from '../api/types';
import { MOD_STAGES, REVIEW_STATUS, TEST_STATUS, stageLabel, statusOf } from './status';

/** stopped:被前面的失败连带停住(如结论),和真正的失败点区分开 */
export type StepState = 'done' | 'running' | 'failed' | 'stopped' | 'pending';
export type StepId = 'analysis' | 'modify' | 'test' | 'review' | 'result';
/** 小格:'' = 还没到 */
export interface LoopSeg { label: string; state: 'done' | 'running' | 'failed' | '' }
export interface LoopStep { id: StepId; label: string; state: StepState; note: string; segs?: LoopSeg[]; segTitle?: string }
export interface ModProgress { done: number; total: number; current: string | null; failed: string | null }

const REVIEW_OK = new Set(['ready', 'concerns']);
const REVIEW_BAD = new Set(['rework', 'escalate']);

export function loopView(d: IssueDetail, live: LiveInfo | null): { steps: LoopStep[]; mod: ModProgress } {
    // 开跑前(判断中 / 对话中):流水线这一轮还没开始,之前停在问题分析的旧结论也不算
    if (!live && d.draft && d.draft.state !== 'started') {
        const ids: Array<[StepId, string]> = [['analysis', tr('Analyze issue')], ['modify', tr('Modify')], ['test', tr('Test')], ['review', tr('Review')], ['result', tr('Verdict')]];
        return { steps: ids.map(([id, label]) => ({ id, label, state: 'pending' as const, note: '' })), mod: { done: 0, total: MOD_STAGES.length, current: null, failed: null } };
    }
    const s = d.mod.summary;
    // 修改没过:02 写了 failedStage,或内循环结论是 needs_human(部分出口不写 failedStage,如 F 判法被复核判误判)。
    // 后一种按"到过的最后一个阶段"标断点 —— 原先只看 failedStage,修改明明交人工了却画成绿勾、把红点挪到测试上
    const modNeedsHuman = (d.mod.opt?.innerLoopVerdict ?? d.mod.opt?.verdict) === 'needs_human';
    const failedStage = d.mod.opt?.failedStage ?? s.failedStage ?? (modNeedsHuman ? s.reachedStage : null) ?? null;
    const modFailed = !!failedStage || modNeedsHuman;
    const reached = s.reachedStage ? MOD_STAGES.indexOf(s.reachedStage as (typeof MOD_STAGES)[number]) + 1 : 0;
    // ② 是否正在跑:整条 run 在跑、① 已产出、且 02 还没落盘(02 落盘 = ② 收尾)。
    // 不再用 steer.live.stage 判断:那是另一条 5s 轮询,和详情/右栏不同步时会显示成上一个阶段。
    const modRunning = !!live && !!d.mod.input && !s.hasOpt;
    const raw: Array<{ id: StepId; label: string; state: StepState | null; note: string }> = [
        { id: 'analysis', label: tr('Analyze issue'), state: d.mod.input ? 'done' : null, note: '' },
        {
            id: 'modify', label: tr('Modify'),
            state: s.hasOpt ? (modFailed ? 'failed' : 'done') : null,
            note: modFailed && !modRunning ? (failedStage ? tr('Broke at {0}', stageLabel(failedStage)) : tr('Handed to human')) : s.diffLines ? tr('{0} lines changed', s.diffLines) : '',
        },
        {
            id: 'test', label: tr('Test'),
            // partial 是「有跳过/降级/消费」的告警,不是硬失败;按失败画会把它后面的复核/结论一起遮掉
            state: d.test.report ? (d.test.status === 'passed' || d.test.status === 'partial' ? 'done' : d.test.status === 'failed' ? 'failed' : null) : null,
            note: d.test.report ? statusOf(TEST_STATUS, d.test.status).label : '',
        },
        {
            id: 'review', label: tr('Review'),
            state: d.review.report ? (REVIEW_OK.has(d.review.status) ? 'done' : REVIEW_BAD.has(d.review.status) ? 'failed' : null) : null,
            note: d.review.report ? statusOf(REVIEW_STATUS, d.review.status).label : '',
        },
        {
            id: 'result', label: tr('Verdict'),
            state: d.verdict?.verdict === 'fixed' ? 'done' : d.verdict?.verdict ? 'failed' : null,
            note: d.verdict?.verdict === 'fixed' ? tr('Fixed') : d.verdict?.verdict ? tr('Handed to human') : '',
        },
    ];
    // 第一个没完成的步骤是「当前」:在跑就是 running;已收尾(有结论)就是停在这里;之后的产物是上一轮的,一律按未开始显示。
    // 例外:已修复说明整条 loop 收尾,后面的步骤都是本轮真实跑过的,不再遮掉。
    const verdict = d.verdict?.verdict ?? null;
    const open = raw.findIndex((x) => x.state !== 'done');
    const stopped = !live && !!verdict && verdict !== 'fixed';
    const steps: LoopStep[] = raw.map((x, i) => {
        if (verdict === 'fixed') return { ...x, state: 'done' as const };
        if (open < 0 || i < open) return { ...x, state: 'done' as const };
        if (i === open) {
            const state: StepState = live ? 'running' : x.state === 'failed' || stopped ? 'failed' : 'pending';
            return { ...x, state, note: state === 'running' ? '' : x.note };
        }
        return { ...x, state: 'pending' as const, note: '' };
    });
    // 停在中间时,结论跟着显示交人工,但只作连带标记,不再画成第二个失败点
    const result = steps[steps.length - 1]!;
    if (verdict !== 'fixed' && stopped && open >= 0 && open < steps.length - 1) Object.assign(result, { state: 'stopped', note: tr('Handed to human') });

    const modStep = steps[1]!;
    // ② 的当前阶段从详情里的 reachedStage 推(已产出的下一个),和右栏「进度」用同一份数据 ——
    // 之前用 steer.live.stage 是另一条 5s 轮询,会落后于详情,顶部阶段就"对不上"。
    // 有本轮日志的阶段事件就以它为准(产物文件会早于实跑结束写出:stage-F.json 写了,自测还在跑);
    // 没有(老日志)才退回"已产出的下一个"
    // null = 日志里 ② 已收尾;此时 ② 又在跑(大 loop 重入、还没到第一个阶段事件)→ 退回按产物推,不当成"在评审"
    const logCur = d.phases?.modifier?.current ?? undefined;
    const logIdx = logCur ? MOD_STAGES.indexOf(logCur as (typeof MOD_STAGES)[number]) : -1;
    const done = modStep.state === 'done' ? MOD_STAGES.length
      : logCur === 'review' ? MOD_STAGES.length : logIdx >= 0 ? logIdx : Math.min(reached, MOD_STAGES.length);
    const current = modStep.state !== 'running' ? null
      : logCur !== undefined ? (logIdx >= 0 ? MOD_STAGES[logIdx]! : null)
        : reached < MOD_STAGES.length ? MOD_STAGES[reached]! : null;
    if (current) modStep.note = stageLabel(current);
    const mod = { done, total: MOD_STAGES.length, current, failed: modStep.state === 'failed' ? failedStage : null };
    if (modStep.state !== 'pending') {
        modStep.segs = MOD_STAGES.map((k, j) => ({ label: stageLabel(k), state: k === mod.failed ? 'failed' as const : k === current ? 'running' as const : j < done ? 'done' as const : '' as const }));
        modStep.segTitle = tr('Modify: {0}/{1} stages done{2}{3}', done, MOD_STAGES.length, current ? tr(', currently {0}', stageLabel(current)) : '', mod.failed ? tr(', broke at {0}', stageLabel(mod.failed)) : '');
    }
    // ① ③ ④ 的小格来自服务端按本轮日志整理的 phases
    const byId: Partial<Record<StepId, PhaseProgress | null | undefined>> = { analysis: d.phases?.analysis, test: d.phases?.test, review: d.phases?.review };
    for (const st of steps) {
        const p = byId[st.id];
        if (p) applyPhase(st, p);
    }
    return { steps, mod };
}

/**
 * 一步的小格:已完成 → 全绿;进行中 → 前 done 格绿、下一格蓝(步骤名下写当前小阶段);未过 → 断点格红;未开始 → 不画。
 * 未过但服务端说这一步已走完(③ 判 fail、④ 打回时日志照样有"完成"),红的落在最后一格"出报告"上。
 */
function applyPhase(st: LoopStep, p: PhaseProgress): void {
    if (st.state === 'pending' || st.state === 'stopped' || !p.labels.length) return;
    const n = p.labels.length;
    const done = st.state === 'done' ? n : st.state === 'failed' ? Math.min(p.done, n - 1) : Math.min(p.done, n);
    const cur = done < n ? done : -1;
    st.segs = p.labels.map((label, j) => ({
        label,
        state: j < done ? 'done' as const : j === cur && st.state === 'running' ? 'running' as const : j === cur && st.state === 'failed' ? 'failed' as const : '' as const,
    }));
    const curLabel = cur >= 0 ? p.labels[cur]! : '';
    const curText = p.note && st.state === 'running' ? (p.note.startsWith(curLabel) ? p.note : `${curLabel} · ${p.note}`) : curLabel;
    const position = curLabel && st.state !== 'done'
        ? st.state === 'failed' ? tr(', broke at {0}', curText) : tr(', currently {0}', curText)
        : '';
    st.segTitle = tr('{0} done {1}/{2}{3}', st.label, done, n, position);
    if (st.state === 'running' && curLabel) st.note = curText;
}

export interface SectionLive { running: boolean; stale: boolean }

/**
 * 右栏「进度」里 ③ ④ 在跑时的小阶段行(与顶部小格同一份 phases):前 done 行完成,当前行进行中(带补充说明),其余未产出。
 * running=false(没在跑)时不出行,由调用方显示已有报告。
 */
export function phaseRows(p: PhaseProgress | null | undefined, running: boolean): StageRow[] {
    if (!p || !running) return [];
    const done = Math.min(p.done, p.labels.length);
    return p.labels.map((name, j): StageRow => ({
        key: `phase-${j}`, name,
        state: j < done ? 'done' : j === done ? 'running' : 'pending',
        ...(j === done && p.note ? { note: p.note } : {}),
    }));
}
export interface ProgressLive { modRows: StageRow[]; test: SectionLive; review: SectionLive }

/**
 * 右栏「进度」跟顶部进度条用同一个判据(loopView):正在生成的那一行标 running(页面转圈);
 * 它后面本轮还没跑到的行是上一轮留下的产物,标成「上一轮」,不再显示成完成 / 待人工。
 * ② 里所有 A–F 都到过、02 还没落盘时,在跑的是内循环评审。
 */
export function progressLive(d: IssueDetail, live: LiveInfo | null): ProgressLive {
    const v = loopView(d, live);
    const section = (i: number, has: boolean): SectionLive => ({
        running: !!live && v.steps[i]!.state === 'running',
        stale: !!live && has && v.steps[i]!.state !== 'done',
    });
    const test = section(2, !!d.test.report);
    const review = section(3, !!d.review.report);
    const step = v.steps[1]!;
    if (!live || step.state === 'done') return { modRows: d.modRows, test, review };
    // ② 还没轮到(① 在跑)时 at=null,整段都是上一轮的
    const at = step.state === 'running' ? (v.mod.current ?? 'review') : null;
    // 当前这一行的补充说明:实跑了多久、时长检查的结论(服务端按日志给)
    const ml = d.phases?.modifier;
    const liveNote = ml && ml.current === at
      ? [ml.note, ml.since ? tr('{0} min elapsed', Math.max(1, Math.round((Date.now() - ml.since) / 60000))) : ''].filter(Boolean).join(' · ') : '';
    let after = at === null;
    const modRows = d.modRows.map((r): StageRow => {
        if (r.key === 'rework') return r;
        if (r.key === at) {
            after = true;
            return { ...r, state: 'running', badgeText: undefined, badgeCls: undefined, ...(liveNote ? { note: `${liveNote}${r.note ? ` — ${r.note}` : ''}` } : {}) };
        }
        if (!after || r.state === 'pending') return r;
        return { ...r, state: 'pending', badgeText: tr('Previous round'), badgeCls: 'mut' };
    });
    return { modRows, test, review };
}
