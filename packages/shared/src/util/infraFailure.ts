// 基础设施故障识别:评测服务网桥 IP 不够、docker 守护进程 / 远端 ssh 断开、宿主机磁盘写满。
// 这类失败改代码解决不了:kit 层先按 infra 重试,仍失败就带 [infra:<kind>] 标记交出去,编排层据此直接停,不进 Resumer、不算修复失败。
// 实测:IP 不够时流水线报 needs_human,Resumer 还要调一次模型才诊断出「交人工第 2 条」;评测服务 sshd 停掉后运行照跑、判分全是 error。
export type InfraKind = 'docker-ip' | 'docker-daemon' | 'docker-cgroup' | 'host-disk';
export interface InfraFailure { kind: InfraKind; why: string }

const RULES: Array<{ kind: InfraKind; re: RegExp }> = [
  { kind: 'docker-ip', re: /no available IPv4 addresses on this network's address pools|could not find an available, non-overlapping IPv4 address pool/i },
  { kind: 'docker-daemon', re: /Cannot connect to the Docker daemon|error during connect|ssh: connect to host \S+ port \d+: (?:Connection refused|Connection timed out|No route to host)|docker: error during connect/i },
  // 评测服务内核分不出内存 cgroup(cgroup v1 下死掉的 memcg 堆积等):起容器报 cannot allocate memory,等一会通常能起(11-10 实测 4 题 prep 因此失败)
  { kind: 'docker-cgroup', re: /unable to apply cgroup configuration[^\n]*cannot allocate memory|mkdir \/sys\/fs\/cgroup\/[^\n]*cannot allocate memory/i },
  { kind: 'host-disk', re: /No space left on device|cannot create temp file for here-document/i },
];

/** 文本里命中的基础设施故障;没有返回 null。已带 [infra:<kind>] 标记的直接认 */
export function classifyInfra(text: string): InfraFailure | null {
  const t = String(text ?? '');
  const tagged = /\[infra:(docker-ip|docker-daemon|docker-cgroup|host-disk)\]/.exec(t);
  if (tagged) return { kind: tagged[1] as InfraKind, why: t.slice(tagged.index, tagged.index + 300) };
  for (const r of RULES) {
    const m = r.re.exec(t);
    if (m) return { kind: r.kind, why: t.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80).replace(/\s+/g, ' ').trim() };
  }
  return null;
}

/** 可以等一等再试的(IP 池被别人释放、守护进程恢复);磁盘满不重试 */
export const retryableInfra = (k: InfraKind): boolean => k !== 'host-disk';
