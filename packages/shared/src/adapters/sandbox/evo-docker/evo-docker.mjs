#!/usr/bin/env node
// evo-docker CLI 外壳:agent 唯一能碰 docker 的入口。解析 → 经 policy 裁决 → 调真 docker / 模拟 prune / 拒。
// 真 docker 用绝对路径(agent 的 PATH 不放 raw docker),命名空间与 scratch 由 harness 经 env 注入。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { planEvoDocker } from './policy.mjs';
import { createConnection } from 'node:net';

// broker 模式:隔离命名空间里摸不到真 docker(socket / 二进制都被盖住),evo-docker 只把 argv 与 stdio
// 转给命名空间外的 broker;broker 用它自己的命名空间配置(不信任这边的 env)再跑本脚本的本地模式。
if (process.env.EVO_DOCKER_BROKER) {
  const sock = createConnection(process.env.EVO_DOCKER_BROKER);
  let buf = '';
  sock.on('error', (e) => { process.stderr.write(`[evo-docker] broker unavailable: ${e.message}\n`); process.exit(3); });
  sock.on('connect', () => {
    sock.write(JSON.stringify({ t: 'argv', argv: process.argv.slice(2), cwd: process.cwd() }) + '\n');
    if (process.stdin.isTTY) sock.write(JSON.stringify({ t: 'ie' }) + '\n');
    else {
      process.stdin.on('data', (d) => sock.write(JSON.stringify({ t: 'i', d: d.toString('base64') }) + '\n'));
      process.stdin.on('end', () => sock.write(JSON.stringify({ t: 'ie' }) + '\n'));
    }
  });
  sock.on('data', (d) => {
    buf += d.toString('utf8');
    let k;
    while ((k = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, k); buf = buf.slice(k + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.t === 'o') process.stdout.write(Buffer.from(m.d, 'base64'));
      else if (m.t === 'e') process.stderr.write(Buffer.from(m.d, 'base64'));
      else if (m.t === 'x') { process.stdout.end?.(); process.exitCode = m.code; sock.end(); }
    }
  });
} else {

const REAL = process.env.EVO_REAL_DOCKER || '/usr/bin/docker';
const NS = process.env.EVO_SBX_NS;
const SCRATCH = process.env.EVO_SBX_SCRATCH;
const die = (msg, code = 2) => { process.stderr.write(`[evo-docker] rejected/error: ${msg}\n`); process.exit(code); };
if (!NS || !SCRATCH) die('environment is missing EVO_SBX_NS / EVO_SBX_SCRATCH (the harness should inject them)', 3);

const argv = process.argv.slice(2);

// harness-only 清理:删光本命名空间的容器与镜像(agent 调也只清自己,无害)。
function reap() {
  const cs = run(['ps', '-aq', '--filter', `name=${NS}`]).stdout.trim().split('\n').filter(Boolean);
  if (cs.length) run(['rm', '-f', ...cs]);
  const imgs = run(['images', '--filter', `reference=${NS}*`, '-q']).stdout.trim().split('\n').filter(Boolean);
  if (imgs.length) run(['rmi', '-f', ...imgs]);
  process.exit(0);
}
function run(a, opts = {}) { return spawnSync(REAL, a, { encoding: 'utf8', ...opts }); }

if (argv[0] === '__reap') reap();

const plan = planEvoDocker(argv, { ns: NS, scratchDir: SCRATCH });

if (plan.action === 'reject') die(plan.reason);

if (plan.action === 'emulatePrune') {
  // 只清本命名空间:枚举 → 删,绝不透传原生 prune(那会扫全局)。
  const cs = run(['ps', '-aq', '--filter', `name=${NS}`]).stdout.trim().split('\n').filter(Boolean);
  if (cs.length) run(['rm', '-f', ...cs]);
  const imgs = run(['images', '--filter', `reference=${NS}*`, '-q']).stdout.trim().split('\n').filter(Boolean);
  if (imgs.length) run(['rmi', '-f', ...imgs]);
  process.stdout.write(`cleaned this namespace: ${cs.length} containers / ${imgs.length} images\n`);
  process.exit(0);
}

// exec:ps/images 捕获输出→只留本命名空间行、剥前缀后展示;其余(build/run/exec/logs...)直通 stdio。
if (plan.stripNs) {
  const r = run(plan.argv);
  if (r.stderr) process.stderr.write(r.stderr);
  const lines = (r.stdout || '').split('\n');
  const strip = (s) => s.split(`${NS}_`).join('').split(NS).join('');
  const kept = lines.filter((ln, i) => i === 0 || ln.includes(NS) || ln.trim() === '');
  process.stdout.write(kept.map(strip).join('\n'));
  process.exit(r.status ?? 0);
}

const r = spawnSync(REAL, plan.argv, { stdio: 'inherit' });
process.exit(r.status ?? 0);
}
