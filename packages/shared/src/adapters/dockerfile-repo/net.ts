/**
 * 探测 / 测试容器的网络:`EVO_PROBE_NETWORK=none` 时不占 bridge 地址。
 * 共享评测服务 bridge 地址池只有 /25(126 个),被常驻探测容器占满后 `docker run` 报 no available IPv4 addresses。缺省不加(行为不变)。
 */
export const probeNetArgs = (): string[] => {
  const n = (process.env.EVO_PROBE_NETWORK ?? '').trim();
  return n ? ['--network', n] : [];
};

/**
 * `docker build` 的网络:默认不加(行为不变)。`EVO_BUILD_NETWORK=host` 时用宿主网络 —— 自动环境构建
 * 场景里,build 过程要从 pip/npm 镜像装依赖,默认 bridge 到不了,须走 host。
 */
export const buildNetArgs = (): string[] => {
  const n = (process.env.EVO_BUILD_NETWORK ?? '').trim();
  return n ? ['--network', n] : [];
};
