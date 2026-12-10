import { describe, it, expect } from 'vitest';
import { classifyInfra, retryableInfra } from './infraFailure.js';

describe('classifyInfra', () => {
  it('认出 G11 实测的三类基础设施故障', () => {
    expect(classifyInfra("docker: Error response from daemon: no available IPv4 addresses on this network's address pools: bridge")?.kind).toBe('docker-ip');
    expect(classifyInfra('ssh: connect to host 10.0.0.1 port 22: Connection refused')?.kind).toBe('docker-daemon');
    expect(classifyInfra('lib_inst.sh: line 63: cannot create temp file for here-document: No space left on device')?.kind).toBe('host-disk');
    expect(classifyInfra('[infra:docker-ip] 探测容器起不来')?.kind).toBe('docker-ip');
  });
  it('评测服务分不出内存 cgroup 起不来容器算基础设施故障,可重试(11-10 实测)', () => {
    const t = 'docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: unable to apply cgroup configuration: mkdir /sys/fs/cgroup/memory/docker-limit/e805: cannot allocate memory: unknown.';
    expect(classifyInfra(t)?.kind).toBe('docker-cgroup');
    expect(retryableInfra('docker-cgroup')).toBe(true);
    expect(classifyInfra('[infra:docker-cgroup] x')?.kind).toBe('docker-cgroup');
  });
  it('普通失败不算;磁盘满不重试', () => {
    expect(classifyInfra('TypeError: x is not a function')).toBeNull();
    expect(classifyInfra('FAIL test_parse.py::test_xml')).toBeNull();
    expect(retryableInfra('host-disk')).toBe(false);
    expect(retryableInfra('docker-ip')).toBe(true);
  });
});
