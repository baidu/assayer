// 系统通用沙箱:进程级可知性隔离 + 断网 + 受控 docker 的配置与包装。
// 与底座、topic、iter 都无关;配置(SandboxProfile)由宿主启动器给,不来自 iter,引擎和 runner 看不到具体路径。
import { homedir } from 'node:os';

export interface SandboxProfile {
  /** 盖住的根(目录盖空 tmpfs,文件盖 /dev/null);空 = 不隔离 */
  hide: string[];
  /** 盖住之后原样挂回的路径(本题工作区、底座安装目录、evo-docker 目录……) */
  keep: string[];
  /** 进程私有 HOME(会话记录 / plans / 历史都落在里面) */
  home?: string;
  /** 进程私有 /tmp */
  tmp?: string;
  /** 断网:agent 进程禁联网工具 + 代理黑洞(只放行网关);容器一律 --network none(evo-docker 强制) */
  netCut?: boolean;
  /** 受控 docker:命名空间前缀与允许绑定挂载的 scratch;设了就只能经 evo-docker 碰 docker */
  docker?: { ns: string; scratch: string; dir: string; broker?: string; realDocker?: string };
}

const list = (v: string | undefined): string[] => String(v ?? '').split(':').map((p) => p.trim()).filter((p) => p.startsWith('/'));
const on = (v: string | undefined): boolean => /^(1|true|on|yes)$/i.test(String(v ?? '').trim());

/** 兼容现有 harness(batch.sh / seedGraph.ts)的环境变量口径。宿主也可以直接构造 profile。 */
export function profileFromEnv(env: NodeJS.ProcessEnv = process.env): SandboxProfile {
  const docker = env.EVO_SBX_NS && env.EVO_SBX_SCRATCH && env.EVO_DOCKER_DIR
    ? { ns: env.EVO_SBX_NS, scratch: env.EVO_SBX_SCRATCH, dir: env.EVO_DOCKER_DIR,
        ...(env.EVO_DOCKER_BROKER ? { broker: env.EVO_DOCKER_BROKER } : {}), ...(env.EVO_REAL_DOCKER ? { realDocker: env.EVO_REAL_DOCKER } : {}) }
    : undefined;
  return {
    hide: list(env.EVO_AGENT_HIDE), keep: list(env.EVO_AGENT_KEEP),
    ...(env.EVO_AGENT_HOME?.startsWith('/') ? { home: env.EVO_AGENT_HOME } : {}),
    ...(env.EVO_AGENT_TMP?.startsWith('/') ? { tmp: env.EVO_AGENT_TMP } : {}),
    netCut: on(env.EVO_NO_NET),
    ...(docker ? { docker } : {}),
  };
}

/** 隔离是否开着(hide 非空)。 */
export const isolated = (p: SandboxProfile): boolean => p.hide.length > 0;
/** 进程 HOME:profile 给了私有 HOME 就用它。 */
export const sandboxHome = (p: SandboxProfile): string => p.home ?? homedir();

/** docker 守护进程与客户端在隔离命名空间里要盖住的路径(有 broker 时才盖:evo-docker 经 broker 出去,agent 摸不到真 docker)。 */
export const DOCKER_ESCAPE_PATHS = ['/var/run/docker.sock', '/run/docker.sock', '/usr/bin/docker', '/usr/local/bin/docker', '/usr/bin/dockerd', '/usr/bin/podman'];

/**
 * 挂载隔离脚本(从 r2 2dfc191 搬来):独立挂载命名空间里先把 keep 列表 rbind 到暂存点,再盖 hide 列表,最后把 keep 移回原位。
 * 挂载失败即整个调用失败(不静默降级成不隔离)。mount 一律带 -n:老 util-linux 在用户命名空间里写不了 utab。
 */
export const HIDE_SCRIPT = [
  'set -e',
  'B=/dev/shm; { [ -d "$B" ] && [ -w "$B" ]; } || B=/tmp',
  'S=$(mktemp -d "$B/.evo-keep.XXXXXX")',
  'mount -n -t tmpfs -o size=4k evo-keep "$S"',
  "IFS='",
  "'",
  'n=0; KEPT=""',
  'for k in $EVO_KEEP_LIST; do [ -d "$k" ] || continue; n=$((n+1)); mkdir "$S/$n"; mount -n --rbind "$k" "$S/$n"; KEPT="$KEPT$n $k',
  '"; done',
  'if [ -n "$EVO_PRIVATE_TMP" ]; then mkdir -p "$EVO_PRIVATE_TMP"; mount -n --bind "$EVO_PRIVATE_TMP" /tmp; fi',
  'for h in $EVO_HIDE_LIST; do if [ -d "$h" ]; then mount -n -t tmpfs -o size=64k,mode=755 evo-hide "$h"; elif [ -e "$h" ]; then mount -n --bind /dev/null "$h"; fi; done',
  'for e in $KEPT; do m=${e%% *}; k=${e#* }; mkdir -p "$k"; mount -n --move "$S/$m" "$k"; done',
  'umount -n "$S"; rmdir "$S" 2>/dev/null || true',
  'unset IFS EVO_HIDE_LIST EVO_KEEP_LIST EVO_PRIVATE_TMP',
  // 再进一层用户命名空间才 exec:上面的挂载对被隔离进程成了锁定挂载,它 umount 不掉盖层(不嵌套时同一命名空间里的 root 能直接 umount 看到原目录)
  'exec unshare -Ur "$@"',
].join('\n');

export interface Wrapped { file: string; args: string[]; env: Record<string, string> }

/**
 * 把一次进程启动包进沙箱。隔离关着时原样返回(只带断网 / 受控 docker 的 env)。
 * o.keep:本次调用额外要放回的路径(cwd / extraDirs / 会话记录目录……);o.extraHide:本次额外要盖的路径。
 */
export function wrapSpawn(bin: string, args: readonly string[], p: SandboxProfile, o: { keep?: readonly string[]; extraHide?: readonly string[]; gatewayUrl?: string } = {}): Wrapped {
  const env: Record<string, string> = { ...netCutEnv(p, o.gatewayUrl), ...dockerEnv(p) };
  if (!isolated(p)) return { file: bin, args: [...args], env };
  const keep = [...p.keep, ...(p.home ? [p.home] : []), ...(p.docker ? [p.docker.dir, p.docker.scratch] : []), ...(o.keep ?? [])].filter((x) => x.startsWith('/'));
  const hide = [...p.hide, ...(o.extraHide ?? []), ...(p.docker?.broker ? DOCKER_ESCAPE_PATHS : [])];
  return {
    file: 'unshare', args: ['-Urm', '--propagation', 'private', 'sh', '-c', HIDE_SCRIPT, 'evo-hide', bin, ...args],
    env: { ...env, EVO_HIDE_LIST: hide.join('\n'), EVO_KEEP_LIST: [...new Set(keep)].join('\n'),
      ...(p.tmp ? { EVO_PRIVATE_TMP: p.tmp } : {}), ...(p.home ? { HOME: p.home } : {}) },
  };
}

/** 断网:代理黑洞,只放通模型网关与本机(NO_PROXY 白名单)。 */
export function netCutEnv(p: SandboxProfile, gatewayUrl?: string): Record<string, string> {
  if (!p.netCut) return {};
  let host = '';
  try { host = gatewayUrl ? new URL(gatewayUrl).hostname : ''; } catch { /* ignore */ }
  const noProxy = ['localhost', '127.0.0.1', '::1', 'host.docker.internal', host].filter(Boolean).join(',');
  const blackhole = 'http://127.0.0.1:1';
  return { HTTP_PROXY: blackhole, HTTPS_PROXY: blackhole, http_proxy: blackhole, https_proxy: blackhole, NO_PROXY: noProxy, no_proxy: noProxy };
}

/** 受控 docker 的 env:evo-docker 目录放 PATH 最前,命名空间 / scratch / broker 经 env 交给 evo-docker。 */
export function dockerEnv(p: SandboxProfile): Record<string, string> {
  const d = p.docker;
  if (!d) return {};
  return {
    PATH: `${d.dir}:${process.env.PATH ?? ''}`,
    EVO_SBX_NS: d.ns, EVO_SBX_SCRATCH: d.scratch,
    ...(d.broker ? { EVO_DOCKER_BROKER: d.broker } : {}),
    ...(d.realDocker ? { EVO_REAL_DOCKER: d.realDocker } : {}),
  };
}

/** 联网类工具名(claude-code):断网或 network=false 时禁掉。 */
export const NET_TOOLS = ['WebFetch', 'WebSearch'] as const;
