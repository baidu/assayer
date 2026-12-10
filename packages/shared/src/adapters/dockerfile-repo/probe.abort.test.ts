import { describe, it, expect } from 'vitest';
import { ProbeContainer, type DockerRunner } from './probe.js';

describe('ProbeContainer.sh · 中止', () => {
  it('signal 中止 → 结果按超时口径返回,并在容器里杀掉残留进程', async () => {
    const calls: string[][] = [];
    const docker: DockerRunner = async (args, opts) => {
      calls.push(args);
      if (args.some((x) => x.includes('sleep 999'))) {
        // 模拟挂住的命令:等到被中止
        await new Promise<void>((res) => opts?.signal?.addEventListener('abort', () => res()));
        return { exitCode: 124, stdout: 'Error: HTTP 404', stderr: '[evo] 命令被时长检查判定挂住,已中止' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const p = new ProbeContainer({ image: 'img', container: 'c1', workdir: '/app', docker });
    const ac = new AbortController();
    let seen = '';
    const run = p.sh('sleep 999', undefined, { signal: ac.signal, onOutput: (c) => { seen += c; } });
    setTimeout(() => ac.abort(), 10);
    const r = await run;
    expect(r.exitCode).toBe(124);
    const run1 = calls.find((a) => a.join(' ').includes('sleep 999'))!.join(' ');
    const token = /EVO_RUN_TOKEN=(\S+)/.exec(run1)![1]!;
    // 只杀带本次标记的进程,不杀 PID 1 / 其他进程
    expect(calls.some((a) => a.join(' ').includes(`EVO_RUN_TOKEN=${token}`) && a.join(' ').includes('kill -9'))).toBe(true);
    expect(calls.some((a) => a.join(' ').includes('kill -9 -1'))).toBe(false);
    expect(seen).toBe('');   // stub 不回调输出;真实 runner 才流式给
  });

  it('未中止不清场', async () => {
    const calls: string[][] = [];
    const docker: DockerRunner = async (args) => { calls.push(args); return { exitCode: 0, stdout: 'ok', stderr: '' }; };
    const p = new ProbeContainer({ image: 'img', container: 'c1', workdir: '/app', docker });
    await p.sh('true', undefined, { signal: new AbortController().signal });
    expect(calls.some((a) => a.join(' ').includes('kill -9'))).toBe(false);
  });
});

describe('ProbeContainer.start · 基础设施故障重试', () => {
  const ipFull = { exitCode: 125, stdout: '', stderr: "docker: Error response from daemon: no available IPv4 addresses on this network's address pools: bridge" };
  it('网桥 IP 不够:等一等重试,池子空出来就起得来;一直不行带 [infra:docker-ip] 标记', async () => {
    process.env.EVO_INFRA_RETRY_MS = '0';
    let fails = 2;
    const docker: DockerRunner = async (args) => (args[0] === 'run' && args.includes('sleep infinity') && fails-- > 0 ? ipFull : { exitCode: 0, stdout: 'EVO_DIR_OK EVO_GIT_OK', stderr: '' });
    expect((await new ProbeContainer({ image: 'img', container: 'c1', workdir: '/app', docker }).start()).ok).toBe(true);
    const never: DockerRunner = async (args) => (args[0] === 'run' && args.includes('sleep infinity') ? ipFull : { exitCode: 0, stdout: 'EVO_DIR_OK', stderr: '' });
    const r = await new ProbeContainer({ image: 'img', container: 'c2', workdir: '/app', docker: never }).start();
    expect(r.ok).toBe(false);
    expect(r.log).toContain('[infra:docker-ip]');
    delete process.env.EVO_INFRA_RETRY_MS;
  });
});
