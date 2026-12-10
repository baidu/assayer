import { describe, expect, it } from 'vitest';
import { parseTriage, triageQuery } from './triage.js';

const reply = (o: unknown) => `reason...\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;

describe('triage', () => {
  it('parsing: takes the last json block; an unknown kind becomes question; missing drops empty and non-string items', () => {
    expect(parseTriage(reply({ verdict: 'explore', kind: 'weird', reason: 'just asking', missing: ['What do you want to do?', '', 1] })))
      .toEqual({ verdict: 'explore', kind: 'question', reason: 'just asking', missing: ['What do you want to do?'] });
    expect(parseTriage(`\`\`\`json\n{"verdict":"explore"}\n\`\`\`\n${reply({ verdict: 'ready', kind: 'bug', reason: 'r' })}`)?.verdict).toBe('ready');
  });
  it('invalid verdict / no json → null (caller treats it as ready)', () => {
    expect(parseTriage(reply({ verdict: 'maybe' }))).toBeNull();
    expect(parseTriage('no json here')).toBeNull();
  });
  it('the prompt carries the user description and the criteria', () => {
    const q = triageQuery('你能帮我分析一下这个仓库有什么功能是明显缺失的吗');
    expect(q).toContain('明显缺失');
    expect(q).toContain('When in doubt choose explore');
  });
});
