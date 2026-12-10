import { describe, expect, it } from 'vitest';
import { parseBlocks, toIterPick } from './blocks.js';

describe('iter block (iter-workbench)', () => {
    it('load blocks are stripped from the text and parsed', () => {
        const p = parseBlocks('This is an iter request to fix a bug.\n```iter\n{"id": "code-fix", "mode": "load", "why": "Code fix"}\n```');
        expect(p.text).toBe('This is an iter request to fix a bug.');
        expect(p.iter).toEqual({ id: 'code-fix', mode: 'load', why: 'Code fix' });
        expect(p.errors).toEqual([]);
    });
    it('derive carries change points; an unknown mode is treated as load', () => {
        expect(toIterPick({ id: 'gepa', mode: 'derive', changes: ['set minibatch to 5'] })).toEqual({ id: 'gepa', mode: 'derive', changes: ['set minibatch to 5'] });
        expect(toIterPick({ id: 'dgm', mode: 'x' })?.mode).toBe('load');
    });
    it('An invalid id is rejected, left in the text as is and recorded as an error', () => {
        const p = parseBlocks('```iter\n{"id": "../etc"}\n```');
        expect(p.iter).toBeUndefined();
        expect(p.errors).toEqual(['iter block lacks a valid id']);
        expect(p.text).toContain('```iter');
    });
    it('seed mode: artifact + goal are required, id defaults to <artifact>-seed; missing goal / bad artifact is rejected', () => {
        expect(toIterPick({ mode: 'seed', artifact: 'ppt', goal: 'Make slides for a tech talk' })).toEqual({ id: 'ppt-seed', mode: 'seed', artifact: 'ppt', goal: 'Make slides for a tech talk' });
        expect(toIterPick({ mode: 'seed', id: 'deck-seed', artifact: 'ppt', goal: 'g', why: 'No ready-made iter' })).toEqual({ id: 'deck-seed', mode: 'seed', artifact: 'ppt', goal: 'g', why: 'No ready-made iter' });
        expect(toIterPick({ mode: 'seed', artifact: 'ppt' })).toBeNull();
        expect(toIterPick({ mode: 'seed', artifact: 'PPT Deck', goal: 'g' })).toBeNull();
        expect(toIterPick({ mode: 'seed', artifact: 'ppt', goal: 'g', id: '../x' })).toBeNull();
        const p = parseBlocks('There is no ready-made iter.\n```iter\n{"mode": "seed", "artifact": "ppt", "goal": "Make a deck"}\n```');
        expect(p.iter?.mode).toBe('seed');
        expect(p.text).toBe('There is no ready-made iter.');
    });
});

describe('iterinputs block (open-dir-project)', () => {
    it('Accepts string / number values for valid keys, drops invalid keys and empty values; can appear together with an iter block', () => {
        const p = parseBlocks('Detected\n```iterinputs\n{"testCmd": "make check", "maxMetricCalls": 6, "../x": "y", "empty": " "}\n```\n```iter\n{"id":"gepa"}\n```');
        expect(p.inputs).toEqual({ testCmd: 'make check', maxMetricCalls: '6' });
        expect(p.iter?.id).toBe('gepa');
        expect(p.text).toBe('Detected');
    });
    it('No valid fields → kept as is and recorded as an error', () => {
        const p = parseBlocks('```iterinputs\n{"../x": "y"}\n```');
        expect(p.inputs).toBeUndefined();
        expect(p.errors).toEqual(['iterinputs block has no valid fields']);
    });
});
