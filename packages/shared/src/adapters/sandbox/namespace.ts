// 命名空间回收与残留检查:每次运行(实验 × 题)一个前缀,结束后只删这个前缀下的容器 / 镜像。
import { spawnSync } from 'node:child_process';

export type DockerRun = (args: string[]) => { status: number | null; stdout: string };
const realRun = (docker: string): DockerRun => (args) => {
  const r = spawnSync(docker, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '' };
};

/** 命名空间名:只留字母数字下划线,截到 40 字符(与 r2 seedGraph 同口径)。 */
export function namespaceFor(...parts: string[]): string {
  return ('evo_sbx_' + parts.join('_').replace(/[^a-zA-Z0-9]/g, '_')).slice(0, 40);
}

/** 列出本命名空间的容器与镜像(严格 `ns` 或 `ns_` 前缀,防止 ns 是别的前缀的子串时串台)。 */
export function listNamespace(ns: string, run: DockerRun): { containers: string[]; images: string[] } {
  const own = (n: string): boolean => n === ns || n.startsWith(ns + '_');
  const containers = run(['ps', '-a', '--format', '{{.ID}} {{.Names}}']).stdout.split('\n').filter(Boolean)
    .map((l) => l.split(' ')).filter(([, n]) => n && own(n)).map(([id]) => id!);
  const images = run(['images', '--format', '{{.ID}} {{.Repository}}']).stdout.split('\n').filter(Boolean)
    .map((l) => l.split(' ')).filter(([, n]) => n && own(n)).map(([id]) => id!);
  return { containers, images };
}

/** 回收本命名空间;返回删掉的数量与删完后仍残留的数量(残留非 0 要报)。 */
export function reapNamespace(ns: string, o: { docker?: string; run?: DockerRun } = {}): { removed: { containers: number; images: number }; left: number } {
  const run = o.run ?? realRun(o.docker ?? '/usr/bin/docker');
  const got = listNamespace(ns, run);
  if (got.containers.length) run(['rm', '-f', ...got.containers]);
  if (got.images.length) run(['rmi', '-f', ...new Set(got.images)]);
  const after = listNamespace(ns, run);
  return { removed: { containers: got.containers.length, images: new Set(got.images).size }, left: after.containers.length + after.images.length };
}
