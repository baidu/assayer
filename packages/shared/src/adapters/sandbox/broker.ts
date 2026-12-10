// 受控 docker 的命名空间外代理。隔离开着时 agent 的挂载命名空间里没有 docker socket 与二进制,
// evo-docker 只能把 argv / stdio 转到这里;这里用宿主给的命名空间配置(不读客户端的 env)跑 evo-docker 本地模式。
// 因此 agent 即使拿到完整 Bash,也碰不到别的实验或宿主上的正常容器。
import { createServer, type Server } from 'node:net';
import { spawn } from 'node:child_process';
import { rm, symlink, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';

export interface BrokerOpts { socketPath: string; ns: string; scratch: string; dir: string; realDocker?: string; node?: string }
export interface Broker { socketPath: string; close(): Promise<void> }

/** unix socket 路径上限 108 字节(含结尾 NUL),超长时内核静默截断,截到已有目录名就 EADDRINUSE。
 *  超长就在 /dev/shm 放一个指向 socket 所在目录的短软链,经软链绑定;别的 agent 的命名空间里目标目录是盖住的,软链跟不过去。 */
async function shortSocketPath(p: string, aliasRoot = '/dev/shm'): Promise<{ path: string; alias?: string }> {
  if (Buffer.byteLength(p) <= 100) return { path: p };
  await mkdir(aliasRoot, { recursive: true });
  const alias = join(aliasRoot, 'evo-sock-' + createHash('sha256').update(p).digest('hex').slice(0, 12));
  await rm(alias, { force: true });
  await symlink(dirname(p), alias);
  return { path: join(alias, basename(p)), alias };
}

export async function startDockerBroker(o: BrokerOpts & { aliasRoot?: string }): Promise<Broker> {
  await rm(o.socketPath, { force: true });
  const sp = await shortSocketPath(o.socketPath, o.aliasRoot);
  const server: Server = createServer((sock) => {
    let buf = ''; let child: ReturnType<typeof spawn> | undefined;
    const send = (m: object): void => { if (!sock.destroyed) sock.write(JSON.stringify(m) + '\n'); };
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, k); buf = buf.slice(k + 1);
        if (!line) continue;
        let m: { t: string; argv?: unknown; d?: string; cwd?: unknown };
        try { m = JSON.parse(line); } catch { send({ t: 'x', code: 2 }); sock.end(); return; }
        if (m.t === 'argv' && !child) {
          const argv = Array.isArray(m.argv) ? m.argv.map(String) : [];
          child = spawn(o.node ?? process.execPath, [join(o.dir, 'evo-docker.mjs'), ...argv], {
            env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', EVO_SBX_NS: o.ns, EVO_SBX_SCRATCH: o.scratch,
              ...(o.realDocker ? { EVO_REAL_DOCKER: o.realDocker } : {}) },
            stdio: ['pipe', 'pipe', 'pipe'],
            // 相对路径(如 evo-docker cp ./x c:/y)按调用方的工作目录解析;目录不存在就退回 broker 自己的
            ...(typeof m.cwd === 'string' && m.cwd.startsWith('/') && existsSync(m.cwd) ? { cwd: m.cwd } : {}),
          });
          child.stdout!.on('data', (c: Buffer) => send({ t: 'o', d: c.toString('base64') }));
          child.stderr!.on('data', (c: Buffer) => send({ t: 'e', d: c.toString('base64') }));
          child.on('close', (code) => { send({ t: 'x', code: code ?? 1 }); sock.end(); });
          child.on('error', (e) => { send({ t: 'e', d: Buffer.from(String(e.message)).toString('base64') }); send({ t: 'x', code: 1 }); sock.end(); });
        } else if (m.t === 'i' && child) child.stdin!.write(Buffer.from(m.d ?? '', 'base64'));
        else if (m.t === 'ie' && child) child.stdin!.end();
      }
    });
    sock.on('close', () => { if (child && child.exitCode === null) child.kill('SIGTERM'); });
    sock.on('error', () => {});
  });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(sp.path, () => res()); });
  return {
    socketPath: sp.path,
    close: () => new Promise<void>((res) => server.close(() => {
      void rm(o.socketPath, { force: true }).then(() => (sp.alias ? rm(sp.alias, { force: true }) : undefined)).finally(res);
    })),
  };
}
