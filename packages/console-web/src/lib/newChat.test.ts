import { describe, expect, it } from 'vitest';
import { chatPath, dirGreeting, newChatEntries } from './newChat';

describe('newChatEntries', () => {
    it('Only the greeting when there is no pending message; the text varies by access level', () => {
        const w = newChatEntries('write', null);
        expect(w).toEqual([{ t: 'reply', at: 0, turn: 0, text: dirGreeting('write') }]);
        expect(newChatEntries('read', null)[0]).toMatchObject({ text: dirGreeting('read') });
        expect(dirGreeting('write')).not.toBe(dirGreeting('read'));
    });
    it('The first message being sent follows the greeting', () => {
        const e = newChatEntries('write', 'Help me look at the README');
        expect(e).toHaveLength(2);
        expect(e[1]).toMatchObject({ t: 'user', text: 'Help me look at the README' });
    });
});

describe('chatPath', () => {
    it('Goes to the session when a sid exists, otherwise to the issue; both encoded', () => {
        expect(chatPath('p 1', { issueId: 'ir/1', sid: 's1' })).toBe('/p/p%201/i/ir%2F1/s/s1');
        expect(chatPath('p1', { issueId: 'i1' })).toBe('/p/p1/i/i1');
    });
});
