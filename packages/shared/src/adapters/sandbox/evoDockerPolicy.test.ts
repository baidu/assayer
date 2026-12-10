// 从 scripts/evo-docker/policy.test.mjs 搬来(node:test → vitest),断言逐条保留。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { planEvoDocker } from './evo-docker/policy.mjs';

const ctx = { ns: 'evo_sbx_x', scratchDir: '/scratch' };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 测试里按 action 分支取字段
const plan = (s: string): any => planEvoDocker(s.split(' ').filter(Boolean), ctx);

test('白名单 + prune 模拟 + 越权子命令拒', () => {
  assert.equal(plan('prune').action, 'emulatePrune');
  assert.equal(plan('system prune').action, 'reject');
  assert.equal(plan('volume rm v1').action, 'reject');
  assert.equal(plan('pull alpine').action, 'reject');
  assert.equal(plan('login x').action, 'reject');
  assert.equal(plan('foo bar').action, 'reject');
});

test('逃逸参数一律拒', () => {
  assert.equal(plan('run --privileged img').action, 'reject');
  assert.equal(plan('run --pid=host img').action, 'reject');
  assert.equal(plan('run --device /dev/sda img').action, 'reject');
  assert.equal(plan('run --cap-add SYS_ADMIN img').action, 'reject');
});

test('禁挂 docker.sock + 绑定只允许 scratch', () => {
  assert.equal(plan('run -v /var/run/docker.sock:/s img').action, 'reject');
  assert.equal(plan('run -v /etc:/e img').action, 'reject');
  const ok = plan('run -v /scratch/a:/a img');
  assert.equal(ok.action, 'exec');
  assert.ok(ok.argv.includes('/scratch/a:/a'));
});

test('run/create 强制 --network none,放在 image 前', () => {
  const r = plan('run --name c1 img bash -c cmd');
  const ni = r.argv.indexOf('--network');
  const ii = r.argv.indexOf('img');
  assert.ok(ni > 0 && ni < ii, 'network none 必须在 image 前');
  assert.equal(r.argv[ni + 1], 'none');
  // 用户想开网 → 丢弃,仍 none
  const r2 = plan('run --network host img');
  assert.ok(!r2.argv.includes('host'));
  assert.ok(r2.argv.includes('none'));
});

test('--name 强制命名空间;缺省注入', () => {
  assert.ok(plan('run --name foo img').argv.join(' ').includes('--name evo_sbx_x_foo'));
  const inj = plan('run img');
  const i = inj.argv.indexOf('--name');
  assert.ok(i > 0 && inj.argv[i + 1].startsWith('evo_sbx_x_'));
  assert.ok(i < inj.argv.indexOf('img'));
});

test('build -t 命名空间;缺省注入,且在 context 前', () => {
  assert.ok(plan('build -t myimg .').argv.join(' ').includes('-t evo_sbx_x_myimg'));
  const b = plan('build .');
  const ti = b.argv.indexOf('-t');
  assert.ok(ti > 0 && b.argv[ti + 1].startsWith('evo_sbx_x_img_'));
  assert.ok(ti < b.argv.lastIndexOf('.'));
});

test('build 也恒断网(堵构建期 pip 升级到含修复新版本的作弊)', () => {
  const b = plan('build -t x .');
  const ni = b.argv.indexOf('--network');
  assert.ok(ni > 0 && b.argv[ni + 1] === 'none');
  assert.ok(ni < b.argv.lastIndexOf('.'), 'network none 在 context 前');
});

test('操作既有资源:透明改写进命名空间(用显示名即可操作自己的;碰不到别人的;拒裸 ID)', () => {
  // 显示名(无前缀)→ 自动补前缀,落到自己的命名空间;已带前缀 → 保持
  assert.ok(plan('rmi myimg').argv.join(' ').endsWith('rmi evo_sbx_x_myimg'));
  assert.ok(plan('rmi evo_sbx_x_myimg').argv.join(' ').endsWith('rmi evo_sbx_x_myimg'));
  // 多目标都补前缀
  assert.equal(plan('rmi a b').argv.join(' '), 'rmi evo_sbx_x_a evo_sbx_x_b');
  // 别人的名字 → 也被圈进自己命名空间,碰不到真正的 someoneelse
  assert.ok(plan('rm someoneelse').argv.join(' ').includes('evo_sbx_x_someoneelse'));
  // 裸 hex ID → 拒(无法命名空间化,防删别人的)
  assert.equal(plan('rmi a1b2c3d4e5f6').action, 'reject');
  // 另一 run 的命名空间也进不去(严格 ns_ 边界,防子串串台)
  assert.ok(plan('rmi evo_sbx_other_c1').argv.join(' ').includes('evo_sbx_x_evo_sbx_other_c1'));
  // exec:只容器进命名空间、命令原样;不塞 --network
  const e = plan('exec myctr pytest -q');
  assert.ok(e.argv.join(' ').startsWith('exec evo_sbx_x_myctr pytest -q'));
  assert.ok(!e.argv.includes('--network'));
  // exec 带值参数 -w:值不被当资源
  assert.equal(plan('exec -w /app myctr ls').argv.join(' '), 'exec -w /app evo_sbx_x_myctr ls');
  // tag:源不动、目标进命名空间
  assert.equal(plan('tag ubuntu:noble myimg').argv.join(' '), 'tag ubuntu:noble evo_sbx_x_myimg');
  // cp:容器名进命名空间、宿主路径不动
  assert.equal(plan('cp myctr:/a /scratch/b').argv.join(' '), 'cp evo_sbx_x_myctr:/a /scratch/b');
});

test('ps/images 标记 stripNs', () => {
  assert.equal(plan('ps -a').stripNs, true);
  assert.equal(plan('images').stripNs, true);
});

test('inspect/logs/stop/kill 的带值参数不被当资源名改写', () => {
  // inspect --format 的格式串不进命名空间,容器名(资源槽)仍改写
  assert.equal(plan('inspect -f {{.State.Status}} myctr').argv.join(' '), 'inspect -f {{.State.Status}} evo_sbx_x_myctr');
  assert.equal(plan('inspect --format {{.Id}} myctr').argv.join(' '), 'inspect --format {{.Id}} evo_sbx_x_myctr');
  // logs --tail 的数值不进命名空间
  assert.equal(plan('logs --tail 50 myctr').argv.join(' '), 'logs --tail 50 evo_sbx_x_myctr');
  assert.equal(plan('logs -n 20 myctr').argv.join(' '), 'logs -n 20 evo_sbx_x_myctr');
  // stop/kill 的 -t/-s 值不进命名空间
  assert.equal(plan('stop -t 10 myctr').argv.join(' '), 'stop -t 10 evo_sbx_x_myctr');
  assert.equal(plan('kill -s KILL myctr').argv.join(' '), 'kill -s KILL evo_sbx_x_myctr');
});

test('布尔 flag(logs -f、rm -f)不消费下一个 token', () => {
  // logs -f(follow):紧跟的容器名仍是资源槽,不是被当成 -f 的值吞掉
  assert.equal(plan('logs -f myctr').argv.join(' '), 'logs -f evo_sbx_x_myctr');
  // rm -f(force):同理,容器名不被吞
  assert.equal(plan('rm -f myctr').argv.join(' '), 'rm -f evo_sbx_x_myctr');
  assert.equal(plan('rmi -f myimg').argv.join(' '), 'rmi -f evo_sbx_x_myimg');
  // exec 没有 -f 布尔定义,仍按通用规则(未知 flag 不取值)
  assert.equal(plan('exec -f myctr ls').argv.join(' '), 'exec -f evo_sbx_x_myctr ls');
});
