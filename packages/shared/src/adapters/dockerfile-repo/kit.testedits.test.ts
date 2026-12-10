import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import type { DockerRunner } from './probe.js';

// 测试改动复核接入候选 apply(spec rework-reuse ):复核官换成 stub;拆分与 apply 是真的
const review = vi.fn();
vi.mock('./testEditReview.js', async (orig) => ({ ...(await orig<typeof import('./testEditReview.js')>()), reviewTestEdits: (...a: unknown[]) => review(...a) }));
const { makeDockerfileRepoKit } = await import('./kit.js');

let repoDir = '';
beforeEach(async () => {
  review.mockReset();
  repoDir = await mkdtemp(join(tmpdir(), 'kit-te-'));
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await mkdir(join(repoDir, 'test'), { recursive: true });
  await writeFile(join(repoDir, 'src/a.js'), 'module.exports = 1;\n');
  await writeFile(join(repoDir, 'test/old.test.js'), 'it("old", () => {});\n');
  await writeFile(join(repoDir, 'Dockerfile'), 'FROM busybox\n');
  const g = (args: string[]) => execa('git', ['-C', repoDir, ...args], { reject: false });
  await g(['init', '-q']); await g(['config', 'user.email', 'a@b.c']); await g(['config', 'user.name', 'a']);
  await g(['add', '-A']); await g(['commit', '-qm', 'base']);
  // 候选:改源码 + 新增测试文件(需求要求的)
  await writeFile(join(repoDir, 'src/a.js'), 'module.exports = 2;\n');
  await writeFile(join(repoDir, 'test/new.test.js'), 'it("register", () => {});\n');
});

function docker(): { d: DockerRunner; applied: string[] } {
  const applied: string[] = [];
  const d: DockerRunner = async (args, opts) => {
    const s = args.join(' ');
    if (s.includes('EVO_GIT_OK')) return { exitCode: 0, stdout: 'EVO_GIT_OK', stderr: '' };
    if (s.includes('git -c safe.directory=\'*\' apply -') && !s.includes('--check')) applied.push(opts?.input ?? '');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return { d, applied };
}
const kitWith = (d: DockerRunner) => makeDockerfileRepoKit({ slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1', testCmd: 'run-tests', docker: d });

describe('kit · 测试改动复核', () => {
  it('复核放行 → 新测试随候选一起打进容器;结果带 testEdits(applied=true)', async () => {
    review.mockResolvedValue({ verdict: 'allow', reason: '需求要求新增测试', issues: [] });
    const { d, applied } = docker();
    const r = await kitWith(d).selfTest({ requirement: '7. 新增测试' });
    expect(applied.at(-1)).toContain('test/new.test.js');
    expect(r.testEdits).toMatchObject({ verdict: 'allow', applied: true, files: [{ path: 'test/new.test.js', change: 'added' }] });
    expect((review.mock.calls[0]![0] as { requirement?: string }).requirement).toBe('7. 新增测试');
  });

  it('复核拦下 / 不可用 → 测试改动不进候选,源码改动照常;宿主工作区里的测试文件保留', async () => {
    review.mockResolvedValue({ verdict: 'deny', reason: '改了既有断言', issues: ['test/old.test.js:1 删了断言'] });
    const a = docker();
    const r = await kitWith(a.d).selfTest({});
    expect(a.applied.at(-1)).toContain('src/a.js');
    expect(a.applied.at(-1)).not.toContain('test/new.test.js');
    expect(r.testEdits).toMatchObject({ verdict: 'deny', applied: false, issues: ['test/old.test.js:1 删了断言'] });
    expect(await readFile(join(repoDir, 'test/new.test.js'), 'utf8')).toContain('register');
    review.mockResolvedValue(null);
    const b = docker();
    expect((await kitWith(b.d).selfTest({})).testEdits?.verdict).toBe('unreviewed');
    expect(b.applied.at(-1)).not.toContain('test/new.test.js');
  });

  it('没碰测试 → 不调复核,testEdits 为空', async () => {
    await execa('git', ['-C', repoDir, 'clean', '-fdq']);
    const { d } = docker();
    const r = await kitWith(d).selfTest({});
    expect(review).not.toHaveBeenCalled();
    expect(r.testEdits).toBeUndefined();
  });
});
