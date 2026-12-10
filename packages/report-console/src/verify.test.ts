import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSourceAnchor, indexDetails, readCaseRecord } from './verify.js';

async function fixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'verify-'));
  await mkdir(join(dir, 'process'), { recursive: true });
  const lines = [
    JSON.stringify({ caseId: 'astropy__astropy-1', label: 'has_patch_unresolved', patchTouchesTests: false, events: [{ t: 'edit', file: 'a.py', state: 'ok' }, { t: 'retrieval', outLen: 100, state: 'executed', outHead: 'r1' }], finalTextHead: 'Fix completed' }),
    '',
    JSON.stringify({ caseId: 'django__django-2', label: 'empty_patch', events: [{ t: 'cmd', cmd: 'ls -al' }, { t: 'test', cmd: 'pytest -q', exitCode: 1, verdict: 'red', outTail: 'E ImportError' }] }),
    '{ 坏行不影响后面',
    JSON.stringify({ caseId: 'sympy__sympy-3', events: [] }),
  ];
  await writeFile(join(dir, 'process', 'details.jsonl'), lines.join('\n'), 'utf8');
  return dir;
}

describe('indexDetails', () => {
  it('Indexes by line number; empty / bad lines are skipped without disturbing line numbers', async () => {
    const idx = await indexDetails(await fixture());
    expect(idx.get('astropy__astropy-1')?.line).toBe(1);
    expect(idx.get('django__django-2')?.line).toBe(3);
    expect(idx.get('sympy__sympy-3')?.line).toBe(5);
    expect(idx.size).toBe(3);
  });

  it('Captures the last test event (command + verdict + exit + output tail) and the closing statement', async () => {
    const idx = await indexDetails(await fixture());
    const d = idx.get('django__django-2');
    expect(d?.lastTest).toContain('pytest -q');
    expect(d?.lastTest).toContain('verdict=red');
    expect(d?.lastTest).toContain('exit=1');
    expect(d?.lastTest).toContain('E ImportError');
    expect(d?.lastCmd).toBe('ls -al');
    expect(idx.get('astropy__astropy-1')?.lastTest).toBeUndefined();
    expect(idx.get('astropy__astropy-1')?.edits).toBe(1);
    expect(idx.get('astropy__astropy-1')?.finalTextHead).toBe('Fix completed');
  });

  it('Returns an empty index instead of throwing when details.jsonl is missing', async () => {
    const idx = await indexDetails('/definitely/not/exists');
    expect(idx.size).toBe(0);
  });
});

describe('readCaseRecord', () => {
  it('Fetches the record by line number and keeps the raw line', async () => {
    const rec = await readCaseRecord(await fixture(), 3);
    expect(rec?.caseId).toBe('django__django-2');
    expect(rec?.raw).toContain('empty_patch');
  });

  it('An out-of-range line number returns null', async () => {
    expect(await readCaseRecord(await fixture(), 99)).toBeNull();
    expect(await readCaseRecord(await fixture(), 0)).toBeNull();
  });
});

describe('checkSourceAnchor', () => {
  it('Snippet within ±3 lines of that line → ok', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anchor-'));
    await writeFile(join(dir, 'a.ts'), 'l1\nl2\nconst reminder = buildSystemReminder(ctx);\nl4\n', 'utf8');
    const r = await checkSourceAnchor(dir, join(dir, 'a.ts'), 3, 'const reminder = buildSystemReminder(ctx);');
    expect(r.ok).toBe(true);
    expect(r.actual).toContain('buildSystemReminder');
  });

  it('Snippet not nearby → flagged red (hallucination / line drift)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anchor-'));
    await writeFile(join(dir, 'a.ts'), Array.from({ length: 40 }, (_, i) => `line ${i + 1} filler content here`).join('\n'), 'utf8');
    const r = await checkSourceAnchor(dir, join(dir, 'a.ts'), 3, 'const truncateToolResult = (s) => s.slice(0, 8192);');
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/did not match near the target line/);
  });

  it('Line out of range / file missing → ok=false with a reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anchor-'));
    await writeFile(join(dir, 'a.ts'), 'only one line\n', 'utf8');
    expect((await checkSourceAnchor(dir, join(dir, 'a.ts'), 99, 'x')).reason).toMatch(/out of bounds/);
    expect((await checkSourceAnchor(dir, join(dir, 'nope.ts'), 1, 'x')).ok).toBe(false);
  });

  it('Files outside the repository are not read; missing fields degrade to cannot verify', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anchor-'));
    expect((await checkSourceAnchor(dir, '/etc/passwd', 1, 'root')).ok).toBeNull();
    expect((await checkSourceAnchor(dir, undefined, undefined, undefined)).ok).toBeNull();
  });
});
