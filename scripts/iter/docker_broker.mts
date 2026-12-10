// 受控 docker 的 broker 启动器:常驻进程,代理命名空间外的 docker 调用。
// 由【未隔离】的宿主进程(如 run_one_full.sh)启动,这样它能看到真 docker;agent 的挂载命名空间里
// 盖住了原生 docker 二进制 / socket,evo-docker 只能经这里转发(见 adapters/sandbox/broker.ts)。
// socket 路径可能超过 108 字节而被改经短软链监听,因此实际监听路径必须写进 --ready 文件,
// 调用方(宿主脚本)读这个文件取 EVO_DOCKER_BROKER 的值,不能假定等于 --socket。
// 用法: tsx scripts/iter/docker_broker.mts --socket <路径> --ready <就绪文件路径>
//       --ns <命名空间> --scratch <允许绑定挂载的根> [--dir <evo-docker 目录>]
//       [--real-docker /usr/bin/docker] [--node <node 可执行文件>] [--alias-root /dev/shm]
import { writeFile, rm } from 'node:fs/promises';
import { startDockerBroker } from '../../packages/shared/src/adapters/sandbox/broker.js';
import { EVO_DOCKER_DIR } from '../../packages/shared/src/adapters/sandbox/index.js';

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1]! : d; };
const req = (k: string) => arg(k) ?? (() => { throw new Error(`Missing --${k}`); })();

const socketPath = req('socket');
const readyPath = req('ready');
const ns = req('ns');
const scratch = req('scratch');
const dir = arg('dir', EVO_DOCKER_DIR)!;
const realDocker = arg('real-docker');
const node = arg('node');
const aliasRoot = arg('alias-root');

const broker = await startDockerBroker({
  socketPath, ns, scratch, dir,
  ...(realDocker ? { realDocker } : {}),
  ...(node ? { node } : {}),
  ...(aliasRoot ? { aliasRoot } : {}),
});
await writeFile(readyPath, broker.socketPath + '\n', 'utf8');
process.stderr.write(`[docker_broker] listening ns=${ns} scratch=${scratch} socket=${broker.socketPath}\n`);

let closing = false;
const shutdown = async (signal: string): Promise<void> => {
  if (closing) return;
  closing = true;
  process.stderr.write(`[docker_broker] ${signal} → closing\n`);
  await broker.close();
  await rm(readyPath, { force: true });
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
