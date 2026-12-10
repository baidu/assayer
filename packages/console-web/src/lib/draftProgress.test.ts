import { describe, expect, it } from 'vitest';
import type { Entry } from '../api/decide';
import { draftProgress, toolLine } from './draftProgress';

const tool = (turn: number, text: string, at = 1): Entry => ({ t: 'event', at, turn, kind: 'tool', text });
const card = { title: 'res.links supports arrays', kind: 'feature' as const, description: 'd', acceptance: ['a1', 'a2'], files: [] };

describe('draftProgress', () => {
    it('toolLine: strips the bash -lc wrapper and escapes, truncates when too long', () => {
        expect(toolLine('/bin/bash -lc "sed -n \\"1,80p\\" lib/response.js"')).toBe('sed -n "1,80p" lib/response.js');
        expect(toolLine('ls   lib\n test')).toBe('ls lib test');
        expect(toolLine(`bash -lc 'rg ${'x'.repeat(300)}'`)).toHaveLength(161);
    });
    it('Empty session: turn 0, not answering, nothing yet', () => {
        expect(draftProgress([])).toEqual({ turn: 0, running: false, tools: [], toolCount: 0, totalTools: 0, lastText: '', lastReplyAt: null, error: null, task: null });
    });

    it('While answering: counts only the current turn\'s tool calls, lists at most 8, uses the latest streamed message', () => {
        const es: Entry[] = [
            { t: 'turn_start', at: 1, turn: 1 }, tool(1, 'ls'), { t: 'reply', at: 5, turn: 1, text: 'Opening' }, { t: 'turn_end', at: 6, turn: 1, ok: true },
            { t: 'user', at: 7, turn: 2, text: 'Go over everything' }, { t: 'turn_start', at: 8, turn: 2 },
            ...Array.from({ length: 10 }, (_, i) => tool(2, `sed -n ${i}p lib/response.js`, 9 + i)),
            { t: 'event', at: 30, turn: 2, kind: 'message', text: 'I\'ll quickly scan the runtime features, docs,\nand tests' },
        ];
        const p = draftProgress(es);
        expect(p).toMatchObject({ turn: 2, running: true, toolCount: 10, totalTools: 11, lastText: 'I\'ll quickly scan the runtime features, docs, and tests', lastReplyAt: 5 });
        expect(p.tools).toHaveLength(8);
        expect(p.tools[7]).toBe('sed -n 9p lib/response.js');
    });

    it('Answered with a task card: not answering, carries the latest card; an unfinished turn records its failure reason', () => {
        const done: Entry[] = [
            { t: 'turn_start', at: 1, turn: 1 }, tool(1, 'cat a'), { t: 'reply', at: 9, turn: 1, text: 'Ready to start', task: card }, { t: 'turn_end', at: 10, turn: 1, ok: true },
        ];
        expect(draftProgress(done)).toMatchObject({ turn: 1, running: false, lastText: 'Ready to start', lastReplyAt: 9, task: card, error: null });
        const failed: Entry[] = [...done, { t: 'turn_start', at: 11, turn: 2 }, { t: 'turn_end', at: 12, turn: 2, ok: false, error: 'Model unavailable' }];
        expect(draftProgress(failed)).toMatchObject({ turn: 2, running: false, error: 'Model unavailable', task: card });
    });
});
