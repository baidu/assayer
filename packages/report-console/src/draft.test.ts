import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CodingAgent } from '@assayer/shared';
import type { ConsoleConfig } from './config.js';
import { archivePrevRun, BOOT_ID, dropCodeDir, ensureCodeDir, readDraft, runTriage, triageAlive, TRIAGE_STALE_MS, updateDraft, writeDraft } from './draft.js';

async function root(): Promise<{ root: string; cfg: ConsoleConfig }> {
    const r = await mkdtemp(join(tmpdir(), 'draft-'));
    const cfg = { archiveRoot: r, requestsRoot: join(r, 'requests'), repoRoot: r, codingAgent: 'codex' } as unknown as ConsoleConfig;
    return { root: r, cfg };
}
const base = { repoId: 'r', text: 'Take a look at this repository', createdAt: '2026-01-01T00:00:00Z', updatedAt: '' };

describe('Draft records', () => {
    it('Readable after writing; a mismatched id / missing fields count as absent', async () => {
        const { root: r } = await root();
        writeDraft(r, { ...base, issueId: 'd1', state: 'triage' });
        expect((await readDraft(r, 'd1'))?.state).toBe('triage');
        expect(await readDraft(r, 'nope')).toBeNull();
        await writeFile(join(r, 'reports', 'd1', 'draft.json'), '{"issueId":"other","text":"x"}');
        expect(await readDraft(r, 'd1')).toBeNull();
    });

    it('Archiving the previous run: the verdict is renamed, ① artifacts move into prev-<n>/, decision sessions and the draft are untouched; archiving again increments the number', async () => {
        const { root: r } = await root();
        const dir = join(r, 'reports', 'i1');
        await mkdir(join(dir, 'decision', 's'), { recursive: true });
        await mkdir(join(r, 'logs', 'i1', 'rounds'), { recursive: true });
        for (const f of ['verdict.json', '01-agent-session-a1.jsonl', 'review-s1-analysis-r2.json', '01-issue.md', 'console-run.log', 'relay-stop.json', '01-review.json', 'triage-agent.jsonl']) await writeFile(join(dir, f), '{}');
        writeDraft(r, { ...base, issueId: 'i1', state: 'drafting' });
        expect(await archivePrevRun(r, 'i1')).toBe(1);
        expect((await readdir(join(dir, 'prev-1'))).sort()).toEqual(['01-agent-session-a1.jsonl', '01-issue.md', '01-review.json', 'console-run.log', 'logs', 'relay-stop.json', 'review-s1-analysis-r2.json']);
        expect(existsSync(join(dir, 'verdict.prev-1.json'))).toBe(true);
        expect(existsSync(join(dir, 'verdict.json'))).toBe(false);
        expect(existsSync(join(dir, 'decision', 's'))).toBe(true);
        expect(existsSync(join(dir, 'draft.json'))).toBe(true);
        expect(existsSync(join(dir, 'triage-agent.jsonl'))).toBe(true);
        expect(existsSync(join(r, 'logs', 'i1'))).toBe(false);
        await writeFile(join(dir, 'verdict.json'), '{}');
        expect(await archivePrevRun(r, 'i1')).toBe(2);
    });

    it('updateDraft: does not write when the state is not in expect (the human already clicked run; background triage must not revert it)', async () => {
        const { root: r } = await root();
        writeDraft(r, { ...base, issueId: 'u1', state: 'started' });
        expect(await updateDraft(r, 'u1', ['triage'], () => ({ state: 'drafting' }))).toBeNull();
        expect((await readDraft(r, 'u1'))?.state).toBe('started');
        writeDraft(r, { ...base, issueId: 'u2', state: 'triage' });
        expect((await updateDraft(r, 'u2', ['triage'], () => ({ codeDir: 'browse/u2/x' })))?.codeDir).toBe('browse/u2/x');
    });

    it('Judging: written by another console process (after a restart) or timed out no longer counts as judging', () => {
        const now = new Date().toISOString();
        expect(triageAlive({ ...base, issueId: 'x', state: 'triage', updatedAt: now, bootId: BOOT_ID })).toBe(true);
        expect(triageAlive({ ...base, issueId: 'x', state: 'triage', updatedAt: now, bootId: 'other-boot' })).toBe(false);
        expect(triageAlive({ ...base, issueId: 'x', state: 'triage', updatedAt: new Date(Date.now() - TRIAGE_STALE_MS - 1).toISOString(), bootId: BOOT_ID })).toBe(false);
    });
});

describe('Read-only code checkout', () => {
    it('A local git repository is checked out to browse/<id>/<slug> and a relative path is returned; the directory is gone after cleanup; a non-git repository errors', async () => {
        const { root: r } = await root();
        const src = join(r, 'src-repo');
        await mkdir(src, { recursive: true });
        await writeFile(join(src, 'a.js'), 'module.exports = 1;\n');
        const git = (args: string[]) => execFileSync('git', ['-C', src, ...args], { stdio: 'ignore' });
        git(['init', '-q']); git(['add', '-A']); git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
        const rel = await ensureCodeDir(r, 'i9', { url: src });
        expect(rel).toMatch(/^browse\/i9\/[^/]+$/);
        expect(existsSync(join(r, rel, 'a.js'))).toBe(true);
        await dropCodeDir(r, 'i9');
        expect(existsSync(join(r, 'browse', 'i9'))).toBe(false);
        await expect(ensureCodeDir(r, 'i8', { url: join(r, 'not-a-repo') })).rejects.toThrow(/is not a git repo/);
    });
});

describe('Triage', () => {
    const d = { ...base, issueId: 'i5', state: 'triage' as const, codeDir: 'browse/i5/x' };
    const agent = (body: string, infra?: { kind: string }) => ({ model: 'm', make: () => ({ run: async () => ({ body, raw: body, ...(infra ? { infra } : {}) }) }) as unknown as CodingAgent });
    it('Valid replies are accepted; call failure / unparseable / no checkout → treated as ready with error recorded', async () => {
        const { root: r } = await root();
        expect(await runTriage(r, d, agent('```json\n{"verdict":"explore","kind":"question","reason":"Just asking","missing":["What do you want to do?"]}\n```'))).toMatchObject({ verdict: 'explore', missing: ['What do you want to do?'] });
        expect(await runTriage(r, d, agent('', { kind: 'timeout' }))).toMatchObject({ verdict: 'ready', error: expect.stringContaining('timeout') });
        expect(await runTriage(r, d, agent('Just chatting'))).toMatchObject({ verdict: 'ready', error: expect.stringContaining('parse') });
        expect(await runTriage(r, { ...d, codeDir: undefined }, agent(''))).toMatchObject({ verdict: 'ready', error: 'No code checkout' });
    });
});
