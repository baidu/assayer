import { describe, expect, it } from 'vitest';
import type { IssueDetail, StageRow } from '../api/types';
import { loopView, phaseRows, progressLive } from './loop';

/** Minimal IssueDetail: fill in only the fields loopView reads */
function detail(x: {
    input?: boolean; hasOpt?: boolean; failedStage?: string; reached?: string | null; inner?: string;
    test?: string | null; review?: string | null; verdict?: string | null;
}): IssueDetail {
    return {
        mod: {
            input: x.input ? {} : null,
            opt: x.hasOpt ? { failedStage: x.failedStage, ...(x.inner ? { innerLoopVerdict: x.inner } : {}) } : null,
            summary: { hasOpt: !!x.hasOpt, failedStage: x.failedStage ?? null, reachedStage: x.reached ?? null, diffLines: 12 },
        },
        test: { report: x.test ? {} : null, status: x.test ?? 'absent' },
        review: { report: x.review ? {} : null, status: x.review ?? 'absent' },
        verdict: x.verdict ? { verdict: x.verdict, reason: '', cause: null } : null,
    } as unknown as IssueDetail;
}
const states = (v: ReturnType<typeof loopView>): string => v.steps.map((s) => s.state[0]).join('');
const live = (stage: string | null) => ({ kind: 's1', stage, startedAt: new Date().toISOString() });

describe('loopView', () => {
    it('Just created: (1) running, the rest not started', () => {
        expect(states(loopView(detail({}), live(null)))).toBe('rpppp');
    });

    it('② running at "Plan": the first two stages are done, the current stage is highlighted, downstream old artifacts do not count', () => {
        const v = loopView(detail({ input: true, reached: 'B', test: 'failed' }), live('C'));
        expect(states(v)).toBe('drppp');
        expect(v.mod).toMatchObject({ done: 2, current: 'C', failed: null });
        expect(v.steps[1]!.note).toBe('Plan (C)');
    });

    it('② current stage follows the detail: must not fall back to the previous stage when the steer feed lags', () => {
        // Detail already at C (reached=B, next is C) while steer.live is still stuck at B
        const v = loopView(detail({ input: true, reached: 'B' }), live('B'));
        expect(v.mod.current).toBe('C');
        expect(v.mod.done).toBe(2);
    });

    it('02 written but a stale live stage exists: (2) counts as done; modify is no longer drawn as running', () => {
        const v = loopView(detail({ input: true, hasOpt: true, reached: 'B' }), live('C'));
        expect(states(v)).toBe('ddrpp');
        expect(v.mod).toMatchObject({ done: 7, current: null });
        expect(v.steps[1]!.state).toBe('done');
    });

    it('② broke at a stage and has wrapped up: Modify marked red, verdict handed to human', () => {
        const v = loopView(detail({ input: true, hasOpt: true, failedStage: 'E', reached: 'V', verdict: 'needsHuman' }), null);
        expect(states(v)).toBe('dfpps');
        expect(v.mod.failed).toBe('E');
        expect(v.steps[1]!.note).toBe('Broke at Write repro (E)');
    });

    it('③ failed and the line stopped', () => {
        expect(states(loopView(detail({ input: true, hasOpt: true, test: 'failed', verdict: 'needsHuman' }), null))).toBe('ddfps');
    });

    it('All passed and fixed', () => {
        const v = loopView(detail({ input: true, hasOpt: true, test: 'passed', review: 'ready', verdict: 'fixed' }), null);
        expect(states(v)).toBe('ddddd');
        expect(v.mod.done).toBe(7);
    });

    it('Fixed but the test is partial: the verdict is out, the top must not stay on test failed', () => {
        const v = loopView(detail({ input: true, hasOpt: true, test: 'partial', review: 'concerns', verdict: 'fixed' }), null);
        expect(states(v)).toBe('ddddd');
        expect(v.mod.done).toBe(7);
        expect(v.steps[2]!.note).toBe('Partial');
    });

    it('Interrupted (no verdict, not running): the step where it stopped is shown as not started', () => {
        expect(states(loopView(detail({ input: true }), null))).toBe('dpppp');
    });
    it('Modify handed to human but 02 has no failedStage: Modify drawn as failed, break point is the last stage reached, test not red', () => {
        const v = loopView(detail({ input: true, hasOpt: true, inner: 'needs_human', reached: 'F', verdict: 'needsHuman' }), null);
        expect(states(v)).toBe('dfpps');
        expect(v.mod.failed).toBe('F');
        expect(v.steps[1]!.note).toBe('Broke at Self-test (F)');
    });
    it('Pre-run chat: an old failed analysis does not count, all not started; normal once started', () => {
        const d = detail({ verdict: 'needsHuman' });
        expect(states(loopView({ ...d, draft: { state: 'drafting' } } as unknown as IssueDetail, null))).toBe('ppppp');
        expect(states(loopView({ ...d, draft: { state: 'started' } } as unknown as IssueDetail, null))).not.toBe('ppppp');
    });
});

describe('loopView · sub-stage cells', () => {
    it('Right-panel phase rows: rows before done are complete, the current row is running with a note, the rest not produced; no rows when not running or without phases', () => {
        const p = { labels: ['Rules and fairness', 'Agent review', 'Write report'], done: 1, note: 'Agent review 1/2' };
        expect(phaseRows(p, true).map((r) => [r.name, r.state, r.note ?? ''])).toEqual([
            ['Rules and fairness', 'done', ''], ['Agent review', 'running', 'Agent review 1/2'], ['Write report', 'pending', ''],
        ]);
        expect(phaseRows(p, false)).toEqual([]);
        expect(phaseRows(null, true)).toEqual([]);
    });
    const segs = (s: { segs?: Array<{ state: string }> }) => (s.segs ?? []).map((g) => g.state[0] ?? '-').join('');
    const T = ['Discriminative power', 'Broad-spectrum construction 1/6', 'Broad-spectrum construction 2/6', 'Broad-spectrum construction 3/6', 'Broad-spectrum construction 4/6', 'Broad-spectrum construction 5/6', 'Broad-spectrum construction 6/6', 'Write report'];
    const with_ = (d: IssueDetail, phases: unknown) => ({ ...d, phases } as unknown as IssueDetail);

    it('(1) in progress: earlier cells green, current cell blue; the step note shows the current phase and the extra note', () => {
        // The extra note comes from the server (test supplies it); the production code passes it through unchanged
        const v = loopView(with_(detail({}), { analysis: { labels: ['Fetch description', 'Analysis', 'Review', 'Write report'], done: 1, note: 'attempt 2' } }), live(null));
        expect(segs(v.steps[0]!)).toBe('dr--');
        expect(v.steps[0]!.note).toBe('Analysis · attempt 2');
    });

    it('(3) built up to cell 3; (1) complete, all green; (2) still all green across the seven A–F cells', () => {
        const v = loopView(with_(detail({ input: true, hasOpt: true, reached: 'F' }), {
            analysis: { labels: ['a', 'b', 'c', 'd'], done: 2 }, test: { labels: T, done: 3 },
        }), live(null));
        expect(segs(v.steps[0]!)).toBe('dddd');
        expect(segs(v.steps[1]!)).toBe('ddddddd');
        expect(segs(v.steps[2]!)).toBe('dddr----');
        expect(v.steps[2]!.note).toBe('Broad-spectrum construction 3/6');
    });

    it('④ waiting for the second model: the note is not duplicated; when stopped at ③ the current cell is red and later steps are not drawn', () => {
        const r = loopView(with_(detail({ input: true, hasOpt: true, test: 'passed' }), { review: { labels: ['Rules and fairness', 'Agent review', 'Write report'], done: 1, note: 'Agent review 1/2' } }), live(null));
        expect(segs(r.steps[3]!)).toBe('dr-');
        expect(r.steps[3]!.note).toBe('Agent review 1/2');
        const f = loopView(with_(detail({ input: true, hasOpt: true, test: 'failed', verdict: 'needsHuman' }), { test: { labels: T, done: 7 }, review: { labels: ['a', 'b', 'c'], done: 3 } }), null);
        expect(segs(f.steps[2]!)).toBe('dddddddf');
        expect(f.steps[3]!.segs).toBeUndefined();
        // When (3) fails, the log still says "done" (server done = all cells): the red cell lands on the last one, must not be all green
        const g = loopView(with_(detail({ input: true, hasOpt: true, test: 'failed', verdict: 'needsHuman' }), { test: { labels: T, done: 8 } }), null);
        expect(segs(g.steps[2]!)).toBe('dddddddf');
    });

    it('No phases (old task / unreadable): (1) (3) (4) draw no cells, (2) as before', () => {
        const v = loopView(detail({ input: true, reached: 'B' }), live(null));
        expect(v.steps[0]!.segs).toBeUndefined();
        expect(segs(v.steps[1]!)).toBe('ddr----');
    });
});

/** Rows for (2): A–F all have old artifacts (previous round), plus rework / review / delivery */
function withRows(d: IssueDetail): IssueDetail {
    const rows: StageRow[] = ['A', 'B', 'C', 'D', 'V', 'E', 'F'].map((k) => ({ key: k, name: `${k}`, state: 'done' }));
    rows.push({ key: 'rework', name: 'Rework rounds', state: 'done', badgeText: '2 rounds' });
    rows.push({ key: 'review', name: 'Review', state: 'failed', badgeText: 'rejected · 1 concern' });
    rows.push({ key: 'deliver', name: 'Deliver 02', state: 'failed', badgeText: 'needs_human' });
    return { ...d, modRows: rows, test: { ...d.test, rows: [] } } as IssueDetail;
}
const mark = (p: ReturnType<typeof progressLive>): string => p.modRows.map((r) => `${r.key}:${r.state[0]}${r.badgeText === 'Previous round' ? '*' : ''}`).join(' ');

describe('progressLive', () => {
    it('Resume starts from E: E spins, F / review / delivery are from the previous round; earlier stages and rework rounds are unchanged', () => {
        const p = progressLive(withRows(detail({ input: true, reached: 'V' })), live(null));
        expect(mark(p)).toBe('A:d B:d C:d D:d V:d E:r F:p* rework:d review:p* deliver:p*');
        expect(p.test).toEqual({ running: false, stale: false });
    });

    it('A–F all reached and 02 not written: the inner-loop review is running', () => {
        const p = progressLive(withRows(detail({ input: true, reached: 'F' })), live(null));
        expect(p.modRows.find((r) => r.key === 'review')).toMatchObject({ state: 'running', badgeText: undefined });
        expect(p.modRows.find((r) => r.key === 'deliver')).toMatchObject({ state: 'pending', badgeText: 'Previous round' });
    });

    it('stage-F.json written but the log says self-test is still running: F spins with a note; review does not count as started', () => {
        const d = withRows(detail({ input: true, reached: 'F' }));
        const p = progressLive({ ...d, phases: { analysis: null, test: null, review: null, modifier: { current: 'F', since: Date.now() - 20 * 60000, note: 'Self-test · still running' } } }, live(null));
        expect(p.modRows.find((r) => r.key === 'F')).toMatchObject({ state: 'running' });
        expect(p.modRows.find((r) => r.key === 'F')!.note).toMatch(/^Self-test · still running · 20 min elapsed$/);
        expect(p.modRows.find((r) => r.key === 'review')).toMatchObject({ state: 'pending', badgeText: 'Previous round' });
    });

    it('(3) running with an old test report: (3) spins and is marked previous round; the old (4) report is marked previous round too', () => {
        const p = progressLive(withRows(detail({ input: true, hasOpt: true, test: 'failed', review: 'rework' })), live(null));
        expect(p.test).toEqual({ running: true, stale: true });
        expect(p.review).toEqual({ running: false, stale: true });
        expect(p.modRows.every((r) => r.badgeText !== 'Previous round')).toBe(true);
    });

    it('Not running: returned as is, no spinners', () => {
        const d = withRows(detail({ input: true, hasOpt: true, failedStage: 'E', reached: 'V', verdict: 'needsHuman' }));
        const p = progressLive(d, null);
        expect(p.modRows).toBe(d.modRows);
        expect(p.test.running || p.review.running).toBe(false);
    });
});
