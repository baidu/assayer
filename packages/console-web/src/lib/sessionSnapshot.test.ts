import { describe, expect, it } from 'vitest';
import type { Entry, SessionMeta } from '../api/decide';
import { dropSession, getDraft, getSessionSnap, handoffEntries, latestSid, putDraft, putSessionEntries, putSessionMeta, putSessionScroll } from './sessionSnapshot';

const meta = (issueId: string, sid: string): SessionMeta => ({ sid, issueId, agentKind: 'claude-code', createdAt: '', updatedAt: '', turns: 0 } as unknown as SessionMeta);

describe('sessionSnapshot', () => {
  it('Session info, entries and scroll position are stored together; remembers the most recently opened sid per issue', () => {
    putSessionMeta(meta('i1', 's1'));
    putSessionEntries('i1', 's1', [{ t: 'system', at: 1, text: 'x' }]);
    putSessionScroll('i1', 's1', { top: 120, atBottom: false });
    expect(getSessionSnap('i1', 's1')).toMatchObject({ meta: { sid: 's1' }, entries: [{ t: 'system' }], scroll: { top: 120, atBottom: false } });
    expect(latestSid('i1')).toBe('s1');
    expect(getSessionSnap('i1', null)).toBeNull();
    dropSession('i1', 's1');
    expect(getSessionSnap('i1', 's1')).toBeNull();
    expect(latestSid('i1')).toBeNull();
  });

  it('Sessions over the cap drop the earliest written one', () => {
    for (let i = 0; i < 60; i++) putSessionEntries('cap', `s${i}`, []);
    expect(getSessionSnap('cap', 's0')).toBeNull();
    expect(getSessionSnap('cap', 's59')).not.toBeNull();
  });

  it('Draft: an empty string deletes it', () => {
    putDraft('k', 'Half written');
    expect(getDraft('k')).toBe('Half written');
    putDraft('k', '');
    expect(getDraft('k')).toBe('');
  });
});

describe('handoffEntries', () => {
  const sys: Entry = { t: 'system', at: 1, text: 'Directory opened' };
  it('Adds the line and turn_start when the record has neither yet (turn 1)', () => {
    expect(handoffEntries([sys], 'Hello', 5)).toEqual([sys, { t: 'user', at: 5, turn: 1, text: 'Hello' }, { t: 'turn_start', at: 5, turn: 1 }]);
  });
  it('Does not add again what is already persisted', () => {
    const es: Entry[] = [sys, { t: 'user', at: 2, turn: 1, text: 'Hello' }, { t: 'turn_start', at: 3, turn: 1 }];
    expect(handoffEntries(es, 'Hello', 5)).toEqual(es);
  });
  it('No first message (empty opening) returns the entries unchanged', () => {
    expect(handoffEntries([sys], null)).toEqual([sys]);
  });
});
