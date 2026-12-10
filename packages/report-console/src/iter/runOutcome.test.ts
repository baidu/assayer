import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConsoleConfig } from '../config.js';
import { effective, outcomeFromOutDir } from './routes.js';

// When a console restart loses the close callback, backfill the final status from the artifact directory

let root = '';
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

const W = (p: string, v: unknown): void => { writeFileSync(p, JSON.stringify(v)); };
const at = (p: string, iso: string): void => { const t = new Date(iso); utimesSync(p, t, t); };
const DEAD_PID = 2 ** 22 + 12345;   // above the default pid_max, so kill(pid, 0) always fails

function setup(rec: Record<string, unknown>, files: Record<string, unknown> = {}, mtime?: string): { cfg: ConsoleConfig; outDir: string; runId: string } {
  root = mkdtempSync(join(tmpdir(), 'run-outcome-'));
  const runId = 'ir-t1-1';
  const outDir = join(root, 'archive', 'iter-runs', runId);
  mkdirSync(outDir, { recursive: true });
  for (const [f, v] of Object.entries(files)) { W(join(outDir, f), v); if (mtime) at(join(outDir, f), mtime); }
  const recDir = join(root, 'archive', 'iter-runs', '_console', runId);
  mkdirSync(recDir, { recursive: true });
  W(join(recDir, 'run.json'), { iter: 'image-seed', args: [], live: true, allowUngoverned: false, runId, outDir, startedAt: '2026-12-03T07:50:00.000Z', ...rec });
  return { cfg: { repoRoot: root } as ConsoleConfig, outDir, runId };
}

describe('outcomeFromOutDir', () => {
  it('result.json released=true → done, detail carries the artifact path and self-score', () => {
    const { outDir } = setup({}, { 'result.json': { released: true, artifactDir: '/a/artifact', selfScore: 0.72 } });
    const o = outcomeFromOutDir(outDir);
    expect(o?.status).toBe('done');
    expect(String(o?.result.detail)).toContain('/a/artifact');
    expect(String(o?.result.detail)).toContain('self-score 0.72');
  });
  it('result.json released=false → failed, detail carries the reason it was not released', () => {
    const { outDir } = setup({}, { 'result.json': { released: false, blockedReason: 'Graph not released: exhausted scoreGate', selfScore: 0.4 } });
    const o = outcomeFromOutDir(outDir);
    expect(o?.status).toBe('failed');
    expect(String(o?.result.detail)).toContain('Graph not released');
  });
  it('Corrupt result.json / neither present → null', () => {
    const { outDir } = setup({});
    expect(outcomeFromOutDir(outDir)).toBeNull();
    writeFileSync(join(outDir, 'result.json'), '{"released": tr');
    expect(outcomeFromOutDir(outDir)).toBeNull();
    expect(outcomeFromOutDir(undefined)).toBeNull();
  });
  it('progress.json phase=done → done (evolver), unfinished phase → null', () => {
    const { outDir } = setup({}, { 'progress.json': { phase: 'done', final: 'gen-1' } });
    expect(outcomeFromOutDir(outDir)?.result.detail).toContain('Evolution finished; final pick gen-1');
    W(join(outDir, 'progress.json'), { phase: 'eval' });
    expect(outcomeFromOutDir(outDir)).toBeNull();
  });
  it('Time window: a final status written outside the window is not recognized', () => {
    const { outDir } = setup({}, { 'result.json': { released: true } }, '2026-12-03T08:00:00.000Z');
    const t = Date.parse('2026-12-03T08:00:00.000Z');
    expect(outcomeFromOutDir(outDir, { since: t + 1000 })).toBeNull();
    expect(outcomeFromOutDir(outDir, { until: t - 1000 })).toBeNull();
    expect(outcomeFromOutDir(outDir, { since: t - 1000, until: t + 1000 })?.status).toBe('done');
  });
});

describe('effective: backfills from the artifact directory when the process is gone', () => {
  it('running + pid dead + result.json → done and persisted', () => {
    const { cfg, runId } = setup({ status: 'running', pid: DEAD_PID }, { 'result.json': { released: true, selfScore: 0.72 } }, '2026-12-03T08:57:00.000Z');
    const rec = effective(cfg, runId);
    expect(rec?.status).toBe('done');
    expect(String((rec?.result as { detail: string }).detail)).toContain('backfilled');
    const disk = JSON.parse(readFileSync(join(root, 'archive', 'iter-runs', '_console', runId, 'run.json'), 'utf8'));
    expect(disk.status).toBe('done');
  });
  it('Mistakenly marked interrupted (console restart) with the final status written before that judgment → changed to done (the ir-mx798vqm-1 case)', () => {
    const { cfg, runId } = setup({ status: 'interrupted', endedAt: '2026-12-03T08:59:02.795Z', result: { status: 'interrupted', detail: 'The console was restarted or the process was lost; this run did not finish.' } },
      { 'result.json': { released: true } }, '2026-12-03T08:57:00.000Z');
    expect(effective(cfg, runId)?.status).toBe('done');
  });
  it('A manually stopped interrupted run is not backfilled', () => {
    const { cfg, runId } = setup({ status: 'interrupted', endedAt: '2026-12-03T08:59:00.000Z', result: { status: 'interrupted', detail: 'Stopped manually' } },
      { 'result.json': { released: true } }, '2026-12-03T08:57:00.000Z');
    expect(effective(cfg, runId)?.status).toBe('interrupted');
  });
  it('A final status written by a resumed run after interrupted does not count for the old record', () => {
    const { cfg, runId } = setup({ status: 'interrupted', endedAt: '2026-12-03T08:00:00.000Z', result: { status: 'interrupted', detail: 'Console restarted or process lost' } },
      { 'result.json': { released: true } }, '2026-12-03T09:30:00.000Z');
    expect(effective(cfg, runId)?.status).toBe('interrupted');
  });
  it('running + pid dead + an old result.json left before the run (same directory on resume) → still judged interrupted', () => {
    const { cfg, runId } = setup({ status: 'running', pid: DEAD_PID }, { 'result.json': { released: false } }, '2026-12-03T07:00:00.000Z');
    expect(effective(cfg, runId)?.status).toBe('interrupted');
  });
  it('running + pid dead + no final status → interrupted (original logic)', () => {
    const { cfg, runId } = setup({ status: 'running', pid: DEAD_PID });
    expect(effective(cfg, runId)?.status).toBe('interrupted');
  });
});
