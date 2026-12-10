//:SWE 种子 runner(经 ports.exec)与宿主处理器
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { iterV3 } from '@assayer/shared';
import { registerSeedRunners, scriptNodeResult, renderUpstream, changedFiles } from './runners.js';
import { makeSeedExec, probe } from './host.js';

beforeAll(() => registerSeedRunners());
const tmps: string[] = [];
afterEach(async () => { await Promise.all(tmps.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

describe('pure functions (verbatim match with r2)', () => {
  it('script result: last-line facts, exitCode, stderr tail, timeout', () => {
    expect(scriptNodeResult({ stdout: 'changed 2 files\n{"facts":{"changed":2}}\n', stderr: '', exitCode: 0, timedOut: false }))
      .toEqual({ status: 'ok', changed: 2, exitCode: 0, conclusion: 'changed 2 files' });
    expect(scriptNodeResult({ stdout: '', stderr: 'boom', exitCode: 3, timedOut: false })).toEqual({ status: 'ok', exitCode: 3, conclusion: '[stderr]\nboom' });
    expect(scriptNodeResult({ stdout: 'x', stderr: '', exitCode: null, timedOut: true })).toMatchObject({ exitCode: -1, timedOut: true, conclusion: 'x\n[killed on timeout]' });
  });
  it('upstream conclusion block: skips nodes that never ran, truncates over-long text', () => {
    expect(renderUpstream([{ from: 'verify', conclusion: undefined }])).toBe('');
    expect(renderUpstream([{ from: 'verify', conclusion: 'fail: one branch missing' }, { from: 'landed', conclusion: '' }]))
      .toBe('# 本次运行中上游节点的结论\n\n## 节点 "verify" 最近一次的结论\nfail: one branch missing');
    expect(renderUpstream([{ from: 'v', conclusion: 'a'.repeat(9000) }])).toContain('…(truncated)');
  });
  it('changed files exclude .evo_ process files', () => {
    const d = 'diff --git a/.evo_base_image b/.evo_base_image\nx\ndiff --git a/src/a.py b/src/a.py\ny\n';
    expect(changedFiles(d)).toEqual(['src/a.py']);
  });
});

describe('runners via ports.exec (run on the graph)', () => {
  const g = (nodes: unknown[], entry: string) => ({ entry, nodes } as unknown as iterV3.V3Graph);
  it('workspace-diff / seed-gate / verify-verdict / upstream-notes', async () => {
    const calls: string[] = [];
    const exec = async (kind: string): Promise<unknown> => {
      calls.push(kind);
      if (kind === 'workspace.diff') return { diff: 'diff --git a/.evo_base_image b/.evo_base_image\n+img\n' };
      if (kind === 'verify.verdict') return { text: 'PASS\nreason…' };
      throw new Error(kind);
    };
    const graph = g([
      { id: 'd', kind: 'run', category: 'exec', impl: 'registry://run/workspace-diff', next: { to: 'gate' } },
      { id: 'gate', kind: 'run', category: 'exec', impl: 'registry://run/seed-gate', next: { to: 'vv' } },
      { id: 'vv', kind: 'run', category: 'exec', impl: 'registry://run/verify-verdict', next: { to: 'up' } },
      { id: 'up', kind: 'run', category: 'operator', impl: 'registry://run/upstream-notes', inputs: { vv: 'vv.verdict', none: 'nothere.body' }, config: { from: ['vv', 'none'] }, next: 'done' },
    ], 'd');
    const r = await iterV3.runGraph3({ graph, mode: 'live', live: { exec } });
    expect(r.exit.kind).toBe('done');
    expect(r.vars.d).toMatchObject({ changed: 0, nonEmpty: true });
    expect((r.vars.gate as { verdict: string }).verdict).toBe('pass');   // r2 口径:.evo_base_image 也算非空
    expect((r.vars.vv as { verdict: string }).verdict).toBe('pass');
    expect((r.vars.up as { block: string }).block).toBe('# 本次运行中上游节点的结论\n\n## 节点 "vv" 最近一次的结论\npass');
    expect(calls).toEqual(['workspace.diff', 'workspace.diff', 'verify.verdict']);
  });
  it('exec-script: script comes from config, result is normalised into facts', async () => {
    const exec = async (kind: string, req: unknown): Promise<unknown> => {
      expect(kind).toBe('sandbox.script');
      expect((req as { script: string }).script).toBe('echo hi');
      return { stdout: 'hi\n{"facts":{"changed":1}}', stderr: '', exitCode: 0, timedOut: false };
    };
    const r = await iterV3.runGraph3({ graph: g([{ id: 's', kind: 'run', category: 'exec', impl: 'registry://run/exec-script', config: { script: 'echo hi' }, next: 'done' }], 's'), mode: 'live', live: { exec } });
    expect(r.vars.s).toEqual({ status: 'ok', changed: 1, exitCode: 0, conclusion: 'hi' });
  });
});

describe('host handlers', () => {
  it('verify.verdict reads the workspace file; unknown kind throws', async () => {
    const repo = await mkdtemp(join(homedir(), '.seedhost-')); tmps.push(repo);
    await writeFile(join(repo, '.evo_verify_verdict'), 'fail\n');
    const ex = makeSeedExec({ repoDir: repo, kit: { workspace: { diff: async () => '' } }, profile: { hide: [], keep: [] } });
    expect(await ex('verify.verdict', {})).toEqual({ text: 'fail\n' });
    await expect(ex('nope', {})).rejects.toThrow('SWE seed host has no exec handler: nope');
  });
  it.skipIf(spawnSync('unshare', ['-Urm', 'true']).status !== 0)('probe: leaks reported when a must-hide path is visible inside the sandbox', async () => {
    const root = await mkdtemp(join(homedir(), '.seedprobe-')); tmps.push(root);
    await mkdir(join(root, 'dataset')); await writeFile(join(root, 'dataset', 'gold.json'), '{}');
    await mkdir(join(root, 'repo'));
    const must = [join(root, 'dataset', 'gold.json')];
    const bad = await probe({ profile: { hide: [], keep: [] }, mustHide: must, repoDir: join(root, 'repo') });
    expect(bad).toEqual({ isolated: false, netCut: true, leaks: must });
    const good = await probe({ profile: { hide: [root], keep: [join(root, 'repo')], netCut: true }, mustHide: must, repoDir: join(root, 'repo') });
    expect(good).toEqual({ isolated: true, netCut: true, leaks: [] });
  });
});
