import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import type { DockerRunner } from './probe.js';

// kit 命令接入时长检查(spec rework-reuse ):Resumer 是真模型调用,换成 stub;中止与计时是真的。
const check = vi.fn();
vi.mock('../../diagnose/stall.js', async (orig) => ({ ...(await orig<typeof import('../../diagnose/stall.js')>()), checkStall: (...a: unknown[]) => check(...a) }));
const { makeDockerfileRepoKit } = await import('./kit.js');

let repoDir = '';
beforeEach(async () => {
  process.env.EVO_STALL_CHECK_MS = '100';
  process.env.EVO_STALL_POLL_MS = '50';
  check.mockReset();
  repoDir = await mkdtemp(join(tmpdir(), 'kit-stall-'));
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 1;}\n');
  await writeFile(join(repoDir, 'Dockerfile'), 'FROM busybox\n');
  const g = (args: string[]) => execa('git', ['-C', repoDir, ...args], { reject: false });
  await g(['init', '-q']); await g(['config', 'user.email', 'a@b.c']); await g(['config', 'user.name', 'a']);
  await g(['add', '-A']); await g(['commit', '-qm', 'base']);
  await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
});
afterEach(() => { delete process.env.EVO_STALL_CHECK_MS; delete process.env.EVO_STALL_POLL_MS; });

/** 候选侧复现:等到被中止(挂住),或 slowMs 后正常结束 */
function docker(o: { slowMs?: number }): { d: DockerRunner; killed: () => boolean } {
  let runs = 0; let kill = false;
  const d: DockerRunner = async (args, opts) => {
    const s = args.join(' ');
    if (s.includes('EVO_GIT_OK')) return { exitCode: 0, stdout: 'EVO_GIT_OK', stderr: '' };
    if (s.includes('kill -9') && s.includes('EVO_RUN_TOKEN=')) { kill = true; return { exitCode: 0, stdout: '', stderr: '' }; }
    if (s.includes("sh -c sh '/tmp/evo-repro")) {
      runs += 1;
      if (runs === 1) return { exitCode: 1, stdout: 'Error: HTTP 404', stderr: '' };   // base:很快失败
      opts?.onOutput?.('Error: HTTP 404\n');
      if (o.slowMs !== undefined) { await new Promise((r) => setTimeout(r, o.slowMs)); return { exitCode: 0, stdout: 'ok', stderr: '' }; }
      await new Promise<void>((res) => opts?.signal?.addEventListener('abort', () => res()));
      return { exitCode: 124, stdout: 'Error: HTTP 404', stderr: '[evo] 命令被时长检查判定挂住,已中止' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return { d, killed: () => kill };
}
const kitWith = (d: DockerRunner) => makeDockerfileRepoKit({ slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1', docker: d });

describe('kit · 时长检查', () => {
  it('候选侧挂住 → Resumer 判 hung → 提前中止,结果带 stall 与返修建议,容器内清场', async () => {
    check.mockResolvedValue({ hung: true, elapsedMs: 120, reason: '404 后服务没关', advice: { fromStage: 'E', direction: '出错分支里 close 服务' } });
    const { d, killed } = docker({});
    const repro = join(repoDir, '..', 'repro-hang.sh'); await writeFile(repro, 'node -e x\n');
    const r = await kitWith(d).selfTest({ reproScript: repro });
    expect(r.repro?.cand.exitCode).toBe(124);
    expect(r.repro?.cand.stall).toMatchObject({ hung: true, advice: { fromStage: 'E' } });
    expect(killed()).toBe(true);
    const input = check.mock.calls[0]![0] as { tag: string; other?: { exitCode: number }; outputTail: string };
    expect(input.tag).toBe('repro-cand');
    expect(input.other?.exitCode).toBe(1);            // 对照 = 先跑完的 base 侧
    expect(input.outputTail).toContain('HTTP 404');
  });

  it('Resumer 判 slow → 不中止,命令照常跑完;诊断失败也不中止', async () => {
    check.mockResolvedValue({ hung: false, elapsedMs: 120, reason: '在编译' });
    const a = await kitWith(docker({ slowMs: 400 }).d).selfTest({ reproScript: join(repoDir, 'src/a.c') });
    expect(a.repro?.cand.exitCode).toBe(0);
    expect(a.repro?.cand.stall?.hung).toBe(false);
    check.mockReset(); check.mockResolvedValue(null);
    const b = await kitWith(docker({ slowMs: 400 }).d).selfTest({ reproScript: join(repoDir, 'src/a.c') });
    expect(b.repro?.cand.exitCode).toBe(0);
    expect(check).toHaveBeenCalledTimes(1);   // 诊断失败后不再查
  });
});
