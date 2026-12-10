import { describe, expect, it } from 'vitest';
import { groupByTime, matchTitle, shortcutOf, timeGroupOf } from './sidebar';

describe('matchTitle', () => {
  it('Matches only when every term appears, case-insensitive; an empty query matches everything', () => {
    expect(matchTitle('Fix JQ parsing bug', 'jq bug')).toBe(true);
    expect(matchTitle('Fix JQ parsing bug', 'jq test')).toBe(false);
    expect(matchTitle('Anything', '  ')).toBe(true);
  });
});

describe('groupByTime', () => {
  const now = new Date(2026, 11, 3, 15, 0).getTime();
  const at = (d: number, h = 10): number => new Date(2026, 11, d, h).getTime();
  it('Today / Yesterday / Last 7 days / Earlier; empty groups omitted, order kept within a group', () => {
    const items = [{ id: 'a', t: at(3, 14) }, { id: 'b', t: at(3, 1) }, { id: 'c', t: at(2) }, { id: 'd', t: new Date(2026, 10, 29).getTime() }, { id: 'e', t: new Date(2026, 9, 1).getTime() }];
    expect(groupByTime(items, (x) => x.t, now).map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([['Today', ['a', 'b']], ['Yesterday', ['c']], ['Last 7 days', ['d']], ['Earlier', ['e']]]);
    expect(groupByTime([items[4]!], (x) => x.t, now).map((g) => g.label)).toEqual(['Earlier']);
  });
  it('Boundary: midnight today counts as today; midnight 7 days ago counts as last 7 days', () => {
    expect(timeGroupOf(new Date(2026, 11, 3, 0, 0).getTime(), now)).toBe('Today');
    expect(timeGroupOf(new Date(2026, 11, 2, 0, 0).getTime(), now)).toBe('Yesterday');
    expect(timeGroupOf(new Date(2026, 10, 26, 0, 0).getTime(), now)).toBe('Last 7 days');
    expect(timeGroupOf(new Date(2026, 10, 25, 23, 0).getTime(), now)).toBe('Earlier');
  });
});

describe('shortcutOf', () => {
  const k = (key: string, o: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o });
  it('⌘/Ctrl+Shift+O new chat, +S collapse, ⌘/Ctrl+K search; no modifier does not count', () => {
    expect(shortcutOf(k('O', { metaKey: true, shiftKey: true }))).toBe('new');
    expect(shortcutOf(k('s', { ctrlKey: true, shiftKey: true }))).toBe('toggle');
    expect(shortcutOf(k('k', { ctrlKey: true }))).toBe('search');
    expect(shortcutOf(k('k'))).toBeNull();
    expect(shortcutOf(k('k', { ctrlKey: true, altKey: true }))).toBeNull();
  });
});
