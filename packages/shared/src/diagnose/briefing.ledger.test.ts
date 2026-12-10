import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBriefing } from './briefing.js';

describe('The evidence pack includes the review issue ledger', () => {
  it('One line per ledger entry with its status; unresolved blocking issues are given an id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brief-'));
    const dir = join(root, 'logs/i1/rounds/stages');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'review-ledger.json'), JSON.stringify({ rounds: [], issues: [
      { id: 'I1', source: 'ACR', severity: 8, file: 'lib/application.js', text: 'The cache key uses only the service name', blocking: true, firstRound: 1, lastRound: 3, status: 'open' },
      { id: 'I2', source: 'Root cause / trace', text: 'The trace is not self-consistent', blocking: true, firstRound: 2, lastRound: 2, status: 'fixed' },
      { id: 'I3', source: 'ACR', severity: 5, text: 'Naming', blocking: false, firstRound: 2, lastRound: 2, status: 'open' },
      { id: 'I4', source: 'ACR', severity: 8, text: 'handle rebuilds the context', blocking: true, firstRound: 1, lastRound: 4, status: 'regressed' },
    ] }));
    const b = await buildBriefing(root, 'i1');
    expect(b.reviewIssues?.[0]).toBe('I1 [ACR sev8 · lib/application.js · Rounds 1–3 · Open] The cache key uses only the service name');
    expect(b.reviewIssues?.[3]).toContain('Fixed, then broken again');
    expect(b.reviewIssues?.[2]).toContain('non-blocking');
    expect(b.openIssueIds).toEqual(['I1', 'I4']);
  });
  it('Resume suggestions: with the stated coverage; waived does not count as unresolved (rework-directive-ledger)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brief-'));
    const dir = join(root, 'logs/i1/rounds/stages');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'review-ledger.json'), JSON.stringify({ rounds: [], issues: [
      { id: 'I5', source: 'Resume advice', key: 'resumer:2:1', text: 'Split the container tests into test/app.container.js', blocking: true, firstRound: 0, lastRound: 0, status: 'open',
        coverage: { stage: 'D', status: 'done', how: 'Create test/app.container.js', round: 0 } },
      { id: 'I6', source: 'Resume advice', key: 'resumer:2:2', text: 'Move Container into lib/container.js', blocking: true, firstRound: 0, lastRound: 1, status: 'waived',
        coverage: { stage: 'D', status: 'skipped', reason: 'Inlining already satisfies acceptance', round: 0 } },
    ] }));
    const b = await buildBriefing(root, 'i1');
    expect(b.reviewIssues?.[0]).toContain('(D stated: done — Create test/app.container.js');
    expect(b.reviewIssues?.[0]).not.toContain('Round 0');
    expect(b.reviewIssues?.[1]).toContain('Not fixing (reason accepted)');
    expect(b.reviewIssues?.[1]).toContain('(D stated: not doing — Inlining already satisfies acceptance');
    expect(b.openIssueIds).toEqual(['I5']);
  });
  it('These two fields do not appear without a ledger', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brief-'));
    const b = await buildBriefing(root, 'i1');
    expect(b.reviewIssues).toBeUndefined();
    expect(b.openIssueIds).toBeUndefined();
  });
});
