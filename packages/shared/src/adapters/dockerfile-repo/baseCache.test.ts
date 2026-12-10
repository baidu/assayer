import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';

// base 镜像必须是【基态】镜像,且一个 workCommit 只建一次。
// 不缓存的后果(jq#3458 真机实测):大 loop 第二圈重建时构建上下文带着上一圈的候选改动,
// base 被候选代码污染 → 判别力失真,且这次还因改动编译不过而整轮误判 env。
const calls: Array<{ fn: string; args: unknown[] }> = [];
let labelValue = '';
let labelByKey: Record<string, string> | null = null;   // 按 label 名分别返回(预置镜像场景)

vi.mock('./index.js', async (orig) => {
  const real = await orig<typeof import('./index.js')>();
  return {
    ...real,
    hasDockerfile: vi.fn(async () => true),
    checkImageGit: vi.fn(async () => ({ ok: true, status: 'checked', problems: [] as string[] })),
    imageLabel: vi.fn(async (image: string, key: string) => { calls.push({ fn: 'imageLabel', args: [image, key] }); return labelByKey ? (labelByKey[key] ?? '') : labelValue; }),
    buildRepoImage: vi.fn(async (repoDir: string, tag: string, df: string, labels?: Record<string, string>) => {
      calls.push({ fn: 'buildRepoImage', args: [tag, labels] });
      // 记录构建那一刻的工作区内容,用来断言"构建上下文是基态"
      const body = await readFile(join(repoDir, 'src/a.c'), 'utf8').catch(() => '');
      calls.push({ fn: 'contextSnapshot', args: [body] });
      return { ok: true, image: tag, log: 'built' };
    }),
  };
});

const { makeDockerfileRepoKit } = await import('./kit.js');

// DockerRunner 是个函数(args, opts) => ExecResult,不是 { exec }
const fakeDocker = async (args: string[]) => ({
  exitCode: 0, stdout: args.join(' ').includes('EVO_GIT_OK') ? 'EVO_GIT_OK' : '', stderr: '',
});

let repoDir = '';
let workCommit = '';
beforeEach(async () => {
  calls.length = 0; labelValue = ''; labelByKey = null;
  repoDir = await mkdtemp(join(tmpdir(), 'base-cache-'));
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 1;}\n');
  await writeFile(join(repoDir, 'Dockerfile'), 'FROM busybox\n');
  const g = (args: string[]) => execa('git', ['-C', repoDir, ...args], { reject: false });
  await g(['init', '-q']);
  await g(['config', 'user.email', 'a@b.c']);
  await g(['config', 'user.name', 'a']);
  await g(['add', '-A']);
  await g(['commit', '-qm', 'base']);
  workCommit = (await execa('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { reject: false })).stdout.trim();
});

const kit = () => makeDockerfileRepoKit({
  slug: 'x', repoDir, cwdInContainer: '/repo', workCommit, issueId: 'i1',
  testCmd: 'run-tests', docker: fakeDocker as never,
});

describe('buildBase · base state and cache', () => {
  it('cache key in the label matches → build skipped (second lap of the big loop does not rebuild)', async () => {
    await kit().build.buildBase();
    const key = (calls.find((c) => c.fn === 'buildRepoImage')!.args[1] as Record<string, string>)['evo.cacheKey']!;
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    calls.length = 0; labelValue = key;
    const r = await kit().build.buildBase();
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.fn === 'buildRepoImage')).toBe(false);
    expect(r.log).toContain('base image cache hit');
    expect(kit().facts.buildFacts?.()).toContain('no build command configured');
  });

  it('cache key covers Dockerfile content and the build command (review-evidence-fit R3): any change misses', async () => {
    await kit().build.buildBase();
    const keyOf = () => (calls.filter((c) => c.fn === 'buildRepoImage').pop()!.args[1] as Record<string, string>)['evo.cacheKey']!;
    const k1 = keyOf();
    // 同一提交、构建命令不同 → key 变
    await makeDockerfileRepoKit({ slug: 'x', repoDir, cwdInContainer: '/repo', workCommit, issueId: 'i1', testCmd: 'run-tests', buildCmd: 'make', docker: fakeDocker as never }).build.buildBase();
    expect(keyOf()).not.toBe(k1);
    // 只看工作区里改了 Dockerfile(没提交)→ key 取提交里的版本,不变
    await writeFile(join(repoDir, 'Dockerfile'), 'FROM alpine\n');
    await kit().build.buildBase();
    expect(keyOf()).toBe(k1);
  });

  it('label mismatch → build, and workCommit is written into the label (so next time hits)', async () => {
    labelValue = 'other-commit';
    const r = await kit().build.buildBase();
    expect(r.ok).toBe(true);
    const b = calls.find((c) => c.fn === 'buildRepoImage');
    expect(b).toBeTruthy();
    expect((b!.args[1] as Record<string, string>)['evo.workCommit']).toBe(workCommit);
  });

  it('leftover workspace changes are reset before building: the build context must be the base state, changes are restored afterwards', async () => {
    labelValue = '';                                       // 无缓存 → 走构建
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}  // candidate change from the previous lap\n');
    const r = await kit().build.buildBase();
    expect(r.ok).toBe(true);
    const snap = calls.find((c) => c.fn === 'contextSnapshot');
    expect(snap!.args[0]).toBe('int f(){return 1;}\n');     // 构建看到的是基态,不是候选改动
    // 构建后贴回,人工/② 续跑不丢状态
    expect(await readFile(join(repoDir, 'src/a.c'), 'utf8')).toContain('candidate change from the previous lap');
  });

  it('an externally pre-baked base (evo.prebaked=1 + evo.workCommit, no cacheKey) with a matching base commit → treated as a hit, not rebuilt', async () => {
    labelByKey = { 'evo.workCommit': workCommit, 'evo.prebaked': '1' };
    const r = await kit().build.buildBase();
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.fn === 'buildRepoImage')).toBe(false);
    labelByKey = { 'evo.workCommit': 'other-commit', 'evo.prebaked': '1' };
    calls.length = 0;
    await kit().build.buildBase();
    expect(calls.some((c) => c.fn === 'buildRepoImage')).toBe(true);
  });

  it('an image with only evo.workCommit (built by an older kit) is not pre-baked → rebuilt; counted as a hit only with EVO_BASE_TRUST_PREBAKED=1', async () => {
    labelByKey = { 'evo.workCommit': workCommit };
    await kit().build.buildBase();
    expect(calls.some((c) => c.fn === 'buildRepoImage')).toBe(true);
    calls.length = 0;
    process.env.EVO_BASE_TRUST_PREBAKED = '1';
    try {
      await kit().build.buildBase();
      expect(calls.some((c) => c.fn === 'buildRepoImage')).toBe(false);
    } finally { delete process.env.EVO_BASE_TRUST_PREBAKED; }
  });
});
