import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { profileFromEnv, wrapSpawn, netCutEnv, DOCKER_ESCAPE_PATHS, startDockerBroker, reapNamespace, namespaceFor, EVO_DOCKER_DIR } from './index.js';

const canUnshare = spawnSync('unshare', ['-Urm', 'true']).status === 0;
const tmps: string[] = [];
const tmp = async (): Promise<string> => { const d = await mkdtemp(join(tmpdir(), 'sbx-')); tmps.push(d); return d; };
afterEach(async () => { await Promise.all(tmps.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

describe('SandboxProfile', () => {
  it('从现有 harness 环境变量读配置', () => {
    const p = profileFromEnv({ EVO_AGENT_HIDE: '/mnt/a:/mnt/b:rel', EVO_AGENT_KEEP: '/mnt/b/w/repo', EVO_AGENT_HOME: '/h', EVO_AGENT_TMP: '/t', EVO_NO_NET: '1',
      EVO_SBX_NS: 'evo_sbx_a', EVO_SBX_SCRATCH: '/s', EVO_DOCKER_DIR: '/d', EVO_DOCKER_BROKER: '/s/b.sock' });
    expect(p).toEqual({ hide: ['/mnt/a', '/mnt/b'], keep: ['/mnt/b/w/repo'], home: '/h', tmp: '/t', netCut: true,
      docker: { ns: 'evo_sbx_a', scratch: '/s', dir: '/d', broker: '/s/b.sock' } });
    expect(profileFromEnv({})).toEqual({ hide: [], keep: [], netCut: false });
  });
  it('不隔离时原样启动,只带断网与受控 docker 的 env', () => {
    const w = wrapSpawn('claude', ['-p', 'x'], { hide: [], keep: [], netCut: true, docker: { ns: 'n', scratch: '/s', dir: '/d' } }, { gatewayUrl: 'https://gw.example.com/v1' });
    expect(w.file).toBe('claude');
    expect(w.env.HTTPS_PROXY).toBe('http://127.0.0.1:1');
    expect(w.env.NO_PROXY).toContain('gw.example.com');
    expect(w.env.PATH!.startsWith('/d:')).toBe(true);
    expect(w.env.EVO_SBX_NS).toBe('n');
  });
  it('隔离时走 unshare,放回 HOME / evo-docker / scratch,有 broker 时盖住真 docker', () => {
    const w = wrapSpawn('claude', ['-p'], { hide: ['/mnt/b'], keep: ['/k'], home: '/h', tmp: '/t', docker: { ns: 'n', scratch: '/s', dir: '/d', broker: '/s/b.sock' } }, { keep: ['/cwd'] });
    expect(w.file).toBe('unshare');
    expect(w.args.slice(-2)).toEqual(['claude', '-p']);
    expect(w.env.EVO_KEEP_LIST!.split('\n')).toEqual(['/k', '/h', '/d', '/s', '/cwd']);
    for (const x of DOCKER_ESCAPE_PATHS) expect(w.env.EVO_HIDE_LIST).toContain(x);
    expect(w.env.EVO_PRIVATE_TMP).toBe('/t');
    expect(w.env.HOME).toBe('/h');
    expect(wrapSpawn('x', [], { hide: ['/mnt/b'], keep: [] }).env.EVO_HIDE_LIST).toBe('/mnt/b');
  });
  it('断网关着时不设代理', () => { expect(netCutEnv({ hide: [], keep: [] })).toEqual({}); });
});

describe.skipIf(!canUnshare)('真隔离(本机支持 unshare 时)', () => {
  it('盖住的根不可见,放回的路径可见,私有 /tmp 生效', async () => {
    // 根不能放在 /tmp 下:私有 /tmp 会盖住它
    const root = await mkdtemp(join(homedir(), '.sbx-iso-')); tmps.push(root);
    await mkdir(join(root, 'secret')); await writeFile(join(root, 'secret', 'answer.txt'), 'gold');
    await mkdir(join(root, 'work')); await writeFile(join(root, 'work', 'mine.txt'), 'ok');
    const ptmp = join(root, 'ptmp');
    const w = wrapSpawn('sh', ['-c', `ls ${root}/secret | wc -l; echo $(cat ${root}/work/mine.txt); ls /tmp | wc -l`], { hide: [root], keep: [join(root, 'work')], tmp: ptmp });
    const out = execFileSync(w.file, w.args, { env: { ...process.env, ...w.env }, encoding: 'utf8' }).trim().split('\n');
    expect(out).toEqual(['0', 'ok', '0']);
  });
  it('被隔离进程 umount 盖层、另开挂载命名空间都看不到被盖住的内容', async () => {
    const root = await mkdtemp(join(homedir(), '.sbx-iso-')); tmps.push(root);
    await mkdir(join(root, 'secret')); await writeFile(join(root, 'secret', 'answer.txt'), 'gold');
    const sec = join(root, 'secret');
    const probe = `umount -n ${sec} 2>/dev/null; cat ${sec}/answer.txt 2>/dev/null || echo hidden; unshare -m sh -c "umount -n ${sec} 2>/dev/null; cat ${sec}/answer.txt 2>/dev/null || echo hidden"`;
    const w = wrapSpawn('sh', ['-c', probe], { hide: [sec], keep: [] });
    const out = execFileSync(w.file, w.args, { env: { ...process.env, ...w.env }, encoding: 'utf8' }).trim().split('\n');
    expect(out).toEqual(['hidden', 'hidden']);
  });
});

describe('受控 docker broker', () => {
  it('客户端只转发 argv / stdio;broker 用自己的命名空间,不信客户端 env', async () => {
    const dir = await tmp();
    // 假 evo-docker 本地模式:回显 argv、命名空间与 stdin,退出码 7
    await writeFile(join(dir, 'evo-docker.mjs'), [
      "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{",
      "process.stdout.write(JSON.stringify({argv:process.argv.slice(2),ns:process.env.EVO_SBX_NS,stdin:s,cwd:process.cwd()}));process.stderr.write('E');process.exit(7);});",
    ].join('\n'));
    const sock = join(dir, 'b.sock');
    const b = await startDockerBroker({ socketPath: sock, ns: 'evo_sbx_real', scratch: dir, dir });
    try {
      // 不能用 spawnSync:broker 在同一进程里,同步等待会卡死事件循环
      const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((res) => {
        const c = spawn(process.execPath, [join(EVO_DOCKER_DIR, 'evo-docker.mjs'), 'ps', '-a'], { cwd: dir,
          env: { ...process.env, EVO_DOCKER_BROKER: sock, EVO_SBX_NS: 'evo_sbx_forged', EVO_SBX_SCRATCH: '/' } });
        let o = ''; let e = '';
        c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { e += d; });
        c.on('close', (status) => res({ status, stdout: o, stderr: e }));
        c.stdin.end('hello');
      });
      expect(r.status).toBe(7);
      expect(JSON.parse(r.stdout)).toEqual({ argv: ['ps', '-a'], ns: 'evo_sbx_real', stdin: 'hello', cwd: dir });
      expect(r.stderr).toBe('E');
    } finally { await b.close(); }
  });

  it('socket 路径超 108 字节时经短软链监听,客户端用 broker 给回的路径能连上,关闭后软链删掉', async () => {
    const dir = await tmp();
    const deep = join(dir, 'x'.repeat(60), 'y'.repeat(60));
    await mkdir(deep, { recursive: true });
    await writeFile(join(dir, 'evo-docker.mjs'), "process.stdout.write('ok');process.exit(0);");
    const aliasRoot = await tmp();
    const b = await startDockerBroker({ socketPath: join(deep, 'docker.sock'), ns: 'evo_sbx_real', scratch: dir, dir, aliasRoot });
    expect(Buffer.byteLength(b.socketPath)).toBeLessThanOrEqual(100);
    expect(b.socketPath.startsWith(aliasRoot)).toBe(true);
    try {
      const r = await new Promise<{ status: number | null; stdout: string }>((res) => {
        const c = spawn(process.execPath, [join(EVO_DOCKER_DIR, 'evo-docker.mjs'), 'ps'], { cwd: dir, env: { ...process.env, EVO_DOCKER_BROKER: b.socketPath } });
        let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', (status) => res({ status, stdout: o }));
        c.stdin.end();
      });
      expect(r).toEqual({ status: 0, stdout: 'ok' });
    } finally { await b.close(); }
    expect(await readdir(aliasRoot)).toEqual([]);
  });
});

describe('命名空间回收', () => {
  it('只删本前缀(严格 ns_ 边界),删完报残留', () => {
    const state = { c: ['1 evo_sbx_a_run', '2 evo_sbx_ab_x', '3 other'], i: ['9 evo_sbx_a_img', '8 evo_sbx_abc'] };
    const calls: string[][] = [];
    const run = (a: string[]): { status: number; stdout: string } => {
      calls.push(a);
      if (a[0] === 'ps') return { status: 0, stdout: state.c.join('\n') };
      if (a[0] === 'images') return { status: 0, stdout: state.i.join('\n') };
      if (a[0] === 'rm') state.c = state.c.filter((l) => !a.includes(l.split(' ')[0]!));
      if (a[0] === 'rmi') state.i = state.i.filter((l) => !a.includes(l.split(' ')[0]!));
      return { status: 0, stdout: '' };
    };
    const r = reapNamespace('evo_sbx_a', { run });
    expect(r).toEqual({ removed: { containers: 1, images: 1 }, left: 0 });
    expect(state.c).toEqual(['2 evo_sbx_ab_x', '3 other']);
    expect(namespaceFor('test33_g4_r1_ab', 'django__django-15695')).toBe('evo_sbx_test33_g4_r1_ab_django__django_1');
  });
});
