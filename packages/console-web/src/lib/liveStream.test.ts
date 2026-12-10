import { describe, expect, it } from 'vitest';
import { foldLive, hideStructBlocks } from './liveStream';

describe('foldLive', () => {
  it('Thinking deltas are concatenated and the start time is recorded; a new text block clears the old text', () => {
    let s = foldLive(null, { delta: { turn: 2, kind: 'thinking', text: '想', start: true } }, 100);
    s = foldLive(s, { delta: { turn: 2, kind: 'thinking', text: '一想' } }, 200);
    expect(s).toEqual({ turn: 2, thinking: '想一想', thinkingSince: 100, text: '' });
    s = foldLive(s, { delta: { turn: 2, kind: 'text', text: '答', start: true } });
    s = foldLive(s, { delta: { turn: 2, kind: 'text', text: '复' } });
    expect(s?.text).toBe('答复');
  });
  it('A complete entry clears its partial; turn_end / reply ends the stream; entries from other turns are ignored', () => {
    const s = { turn: 3, thinking: 't', thinkingSince: 1, text: 'x' };
    expect(foldLive(s, { entry: { t: 'event', at: 1, turn: 3, kind: 'reasoning', text: 't' } })).toEqual({ ...s, thinking: '', thinkingSince: null });
    expect(foldLive(s, { entry: { t: 'event', at: 1, turn: 3, kind: 'message', text: 'x' } })).toEqual({ ...s, text: '' });
    expect(foldLive(s, { entry: { t: 'event', at: 1, turn: 3, kind: 'tool', text: 'Read a' } })).toEqual({ turn: 3, thinking: '', thinkingSince: null, text: '' });
    expect(foldLive(s, { entry: { t: 'event', at: 1, turn: 2, kind: 'message', text: 'x' } })).toBe(s);
    expect(foldLive(s, { entry: { t: 'turn_end', at: 1, turn: 3, ok: true } })).toBeNull();
    expect(foldLive(null, { entry: { t: 'event', at: 1, turn: 3, kind: 'message', text: 'x' } })).toBeNull();
  });
  it('A delta from a new turn replaces the previous turn\'s', () => {
    const s = foldLive({ turn: 1, thinking: 'old', thinkingSince: 1, text: 'old' }, { delta: { turn: 2, kind: 'text', text: 'New' } });
    expect(s).toEqual({ turn: 2, thinking: '', thinkingSince: null, text: 'New' });
  });
});

describe('hideStructBlocks', () => {
    it('Hides complete and half-written structured blocks; ordinary code blocks are left alone', () => {
        expect(hideStructBlocks('Loading first.\n```iter\n{"id":"touchstone"}\n```\nTwo more points')).toBe('Loading first.\n\nTwo more points');
        expect(hideStructBlocks('Loading first.\n```iterinputs\n{"a":')).toBe('Loading first.\n');
        expect(hideStructBlocks('```bash\nls\n```')).toBe('```bash\nls\n```');
    });
});
