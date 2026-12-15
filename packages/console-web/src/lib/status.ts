// 状态 → 胶囊文案与色调。集中一处,避免每个组件各写一份会漂。
import { tr, translateLabel } from '../i18n';
import type { Tone } from '../components/ui';

export interface StatusStyle { tone: Tone; label: string }

/** ② 修改器内循环阶段:字母是产物/日志/fromStage 里的代号,页面显示动作名。与 report-console modules/modifier.ts 同一份。 */
export const MOD_STAGES = ['A', 'B', 'C', 'D', 'V', 'E', 'F'] as const;
export const MOD_STAGE_LABEL: Record<string, string> = {
    A: 'Locate', B: 'Assess impact', C: 'Plan', D: 'Edit code + build', V: 'Verify changes', E: 'Write repro', F: 'Self-test',
};
/** 「定位(A)」;未知代号原样回退为「Stage X」 */
export function stageLabel(s: string | null | undefined): string {
    if (!s) return '—';
    // Resumer 的两个非修改内起点
    if (s.toLowerCase() === 'analysis') return tr('Analyze issue (redo)');
    if (s.toLowerCase() === 'test') return tr('Test (keep changes)');
    const k = s.toUpperCase();
    return translateLabel(MOD_STAGE_LABEL[k]) ? `${translateLabel(MOD_STAGE_LABEL[k])} (${k})` : tr('Stage {0}', s);
}

/** 左栏 issue 状态(后端 projects.ts issueStatus) */
export const ISSUE_STATUS: Record<string, StatusStyle> = {
    running: { tone: 'run', label: 'Running' },
    queued: { tone: 'mut', label: 'Queued' },
    triage: { tone: 'run', label: 'Triaging' },
    drafting: { tone: 'info', label: 'Chatting' },
    fixed: { tone: 'ok', label: 'Fixed' },
    needs_human: { tone: 'warn', label: 'Needs human' },
    interrupted: { tone: 'mut', label: 'Interrupted' },
    chat: { tone: 'mut', label: 'Chat' },
};

export const TEST_STATUS: Record<string, StatusStyle> = {
    absent: { tone: 'mut', label: 'Not started' },
    blocked_upstream: { tone: 'mut', label: 'Upstream not ready' },
    passed: { tone: 'ok', label: 'Passed' },
    failed: { tone: 'bad', label: 'Failed' },
    partial: { tone: 'warn', label: 'Partial' },
    interrupted: { tone: 'warn', label: 'Interrupted' },
};

export const REVIEW_STATUS: Record<string, StatusStyle> = {
    blocked_upstream: { tone: 'mut', label: 'Upstream not ready' },
    absent: { tone: 'mut', label: 'Not started' },
    ready: { tone: 'ok', label: 'Ready to ship' },
    concerns: { tone: 'warn', label: 'Ship with concerns' },
    rework: { tone: 'bad', label: 'Needs rework' },
    escalate: { tone: 'bad', label: 'Handed to human' },
};

export function statusOf(map: Record<string, StatusStyle>, key: string | null | undefined): StatusStyle {
    if (!key) return { tone: 'mut', label: '—' };
    const entry = map[key];
    return entry ? { ...entry, label: translateLabel(entry.label) } : { tone: 'mut', label: key };
}

// ── 结论 / 枚举 → 人话 ──

const VERDICT_TEXT: Record<string, string> = {
    escalate_human: 'Review escalated to human', rework: 'Review requested rework', ready_for_canary: 'Review approved', submit_with_concerns: 'Approved with concerns',
    already_fixed: 'Already fixed upstream', needs_human: 'Needs human', deployable: 'Deployable', blocked: 'Blocked',
};

const CAUSE_TEXT: Record<string, { title: string; next: string }> = {
    crossReject: { title: 'Review rejected; escalated to human', next: 'The review found the root cause or the fix unconvincing. Go through the review comments with the analysis agent below, then rework with the confirmed diagnosis.' },
    exhausted: { title: 'Rework rounds exhausted', next: 'Several rework rounds failed to pass tests or review. Check the directions that have already failed with the analysis agent, then rework with a new approach and diagnosis.' },
    early_exit: { title: 'Already fixed upstream', next: 'The issue no longer reproduces on the baseline. No further changes are needed.' },
    'no-dockerfile': { title: 'Target repo has no Dockerfile', next: 'Builds and tests run inside the image built from the repo\'s own Dockerfile. Add a Dockerfile to the repo, then resume.' },
    'no-test-cmd': { title: 'Test command could not be determined', next: 'Fill in the test command for this repo in project settings, then resume.' },
    'bad-test-cmd': { title: 'Test command failed validation', next: 'The test command swallows failures (e.g. || true). Fix it in project settings, then resume.' },
    'analysis-failed': { title: 'Issue analysis produced no usable report', next: 'Check that the link is reachable and the issue or request is described clearly, then resume.' },
    'resume-no-candidate': { title: 'Resume could not load the previous round\'s changes', next: 'Resume from "Edit code + build" or an earlier stage instead.' },
};

/** S1 结论 → 状态行两行文案。原始 reason 只放在 title 里给人悬停查看 */
export function verdictText(v: { verdict: string | null; reason: string; cause: string | null }): { title: string; next: string } {
    if (v.verdict === 'fixed') return { title: tr('Fixed'), next: tr('Tests and review both passed. See the changes in the Diff panel on the right.') };
    const known = v.cause ? CAUSE_TEXT[v.cause] : undefined;
    if (known) return { title: translateLabel(known.title), next: translateLabel(known.next) };
    const raw = /verdict=([a-z_]+)/.exec(v.reason)?.[1];
    // 前置检查类原因(reason 本身就是中文说明)直接用;④ 的枚举翻成中文
    const title = raw ? tr('Stalled · {0}', translateLabel(VERDICT_TEXT[raw] ?? raw)) : v.reason && !/[=()]/.test(v.reason) ? v.reason : tr('Stalled; needs human attention');
    return { title, next: tr('Diagnose with the analysis agent below, then rework once the direction is confirmed.') };
}

/** 后端阶段行的徽标里有英文枚举(approved · 2 concern、needs_human…),页面统一显示中文 */
export function badgeLabel(text: string | undefined): string | undefined {
    if (!text) return text;
    const m = /^(approved|rejected) · (\d+) concerns?$/.exec(text);
    if (m) return `${m[1] === 'approved' ? tr('Approved') : tr('Rejected')}${m[2] !== '0' ? ' ' + tr('· {0} concerns', m[2]) : ''}`;
    return translateLabel(VERDICT_TEXT[text] ?? text);
}
