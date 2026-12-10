// Resumer 取证能力(v6):给提议节点一个受控 docker 命名空间,里面挂上训练题的 base 镜像,
// 让 Resumer 在提议前能把候选补丁 / gold 补丁打进 base 容器、跑仓库已有测试,实测一个判据能不能分开对错补丁。
// 只给能力和环境事实(工作区根目录 TRAIN_IMAGES.md),不给策略;镜像来自本次进化自己的评测(prep 预烤的
// evo_assayer_<题>__<实验>:base),评测前还没有就先不列,每次起会话前补一遍。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from '@assayer/shared';

export interface DockerRun { (args: string[]): { status: number | null; stdout: string } }
const realRun = (bin: string): DockerRun => (args) => {
  const r = spawnSync(bin, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '' };
};

/** 命名空间内的镜像名:docker 仓库名只允许小写与 [._-]。 */
export function nsImageName(ns: string, id: string): string {
  return `${ns}_${id.toLowerCase().replace(/[^a-z0-9_.-]/g, '_')}:base`;
}

/** 在本机镜像里给一道题挑 base 镜像:优先本次进化自己评测预烤的(实验名以 runId 开头),其次任意同题预烤镜像。 */
export function pickBaseImage(images: readonly string[], id: string, runId: string): string | undefined {
  const pre = `evo_assayer_${id}__`;
  const mine = images.filter((x) => x.startsWith(pre) && x.endsWith(':base'));
  const own = mine.filter((x) => x.slice(pre.length).startsWith(runId.toLowerCase().replace(/[^a-z0-9_.-]/g, '_')));
  return [...own].sort().pop() ?? [...mine].sort().pop();
}

export interface Forensics {
  docker: NonNullable<sandbox.SandboxProfile['docker']>;
  /** 起会话前调用:把新出现的训练题 base 镜像挂进命名空间,重写 TRAIN_IMAGES.md;返回已挂上的题数 */
  refresh(): number;
  close(): Promise<void>;
}

export async function startForensics(o: { root: string; runId: string; ids: readonly string[]; realDocker?: string; run?: DockerRun; broker?: boolean }): Promise<Forensics> {
  const real = o.realDocker ?? (process.env.EVO_REAL_DOCKER || '/usr/bin/docker');
  const run = o.run ?? realRun(real);
  const ns = sandbox.namespaceFor(createHash('sha256').update(o.root).digest('hex').slice(0, 8), 'resumer');
  const scratch = join(o.root, 'sbx');
  mkdirSync(scratch, { recursive: true });
  const tagged = new Map<string, string>();
  const refresh = (): number => {
    const images = run(['images', '--format', '{{.Repository}}:{{.Tag}}']).stdout.split('\n').filter(Boolean);
    for (const id of o.ids) {
      if (tagged.has(id)) continue;
      const src = pickBaseImage(images, id, o.runId);
      if (!src) continue;
      const dst = nsImageName(ns, id);
      if (run(['tag', src, dst]).status === 0) tagged.set(id, dst);
    }
    const missing = o.ids.filter((id) => !tagged.has(id));
    writeFileSync(join(o.root, 'TRAIN_IMAGES.md'), [
      '# 训练题 base 镜像(evo-docker 可用)', '',
      `scratch(唯一可挂载的宿主目录,容器内挂为 /work):${scratch}`, '',
      ...o.ids.filter((id) => tagged.has(id)).map((id) => `- ${id} → \`${tagged.get(id)}\``),
      ...(missing.length ? ['', `还没有 base 镜像(该题还没评测过):${missing.join(', ')}`] : []), '',
    ].join('\n'));
    return tagged.size;
  };
  const useBroker = o.broker ?? (sandbox.isolated(sandbox.profileFromEnv()) && process.env.EVO_DOCKER_BROKER_ON !== '0');
  const broker = useBroker ? await sandbox.startDockerBroker({ socketPath: join(scratch, 'docker.sock'), ns, scratch, dir: sandbox.EVO_DOCKER_DIR, realDocker: real }) : undefined;
  return {
    docker: { ns, scratch, dir: sandbox.EVO_DOCKER_DIR, realDocker: real, ...(broker ? { broker: broker.socketPath } : {}) },
    refresh,
    close: async () => {
      await broker?.close().catch(() => undefined);
      const cs = run(['ps', '-aq', '--filter', `name=${ns}`]).stdout.split('\n').filter(Boolean);
      if (cs.length) run(['rm', '-f', ...cs]);
      // 只去掉本命名空间的标签(源镜像是评测缓存,不动)
      const ims = run(['images', '--format', '{{.Repository}}:{{.Tag}}']).stdout.split('\n').filter((x) => x === ns || x.startsWith(ns + '_'));
      if (ims.length) run(['rmi', ...ims]);
    },
  };
}
