// evo-docker 安全策略核(纯函数,默认拒)。agent 只能经 evo-docker 碰 docker;
// 本模块决定一条 argv 怎么转换/是否放行。所有资源强制落在 per-run 命名空间前缀 ns 下,
// 于是 agent 既删不到、也看不到别的租户的镜像/容器。
// 返回:
//   {action:'exec', argv, stripNs?}  —— 用改写后的 argv 调真 docker;stripNs=ps/images 回显时过滤+剥前缀
//   {action:'emulatePrune', kind}    —— 外壳自己枚举 ns 资源、只删这些(绝不透传原生 prune)
//   {action:'reject', reason}        —— 拒绝
// 合成的 run/build 级 flag 一律 splice 到子命令后(image 之前),避免被当成容器内命令参数。

const CREATE = new Set(['run', 'create']);
const OPERATE = new Set(['exec', 'logs', 'inspect', 'stop', 'start', 'restart', 'kill', 'rm', 'rmi', 'wait', 'port', 'top', 'cp', 'tag']);
const READ = new Set(['ps', 'images']);
const WHITELIST = new Set([...CREATE, ...OPERATE, ...READ, 'build']);
const BLOCK_SUB = new Set(['system', 'volume', 'network', 'login', 'logout', 'push', 'save', 'load', 'commit', 'pull', 'import', 'export', 'swarm', 'node', 'service', 'context', 'buildx', 'compose']);
const ESCAPE = ['--privileged', '--pid', '--ipc', '--uts', '--userns', '--device', '--cap-add', '--security-opt', '--add-host', '--dns'];
const HEXID = /^[0-9a-f]{12,64}$/i;
// OPERATE 子命令的带值参数:其值不算位置资源,不改写(尤其 exec -w/-e/-u)。
// 按子命令分表(同一短 flag 在不同子命令可能是布尔:logs -f=follow 不取值,rm -f=force 不取值)。
const OP_VALUE_FLAGS = new Set(['-e', '--env', '-w', '--workdir', '-u', '--user', '-l', '--label']);
const OP_VALUE_FLAGS_BY_SUB = {
  inspect: new Set(['-f', '--format', '--filter', '--size']),
  logs: new Set(['-n', '--tail', '--since', '--until']),
  stop: new Set(['-t', '--time']),
  kill: new Set(['-s', '--signal']),
  restart: new Set(['-t', '--time']),
};
// 同一 flag 在该子命令下是布尔(不取值),即使出现在 OP_VALUE_FLAGS(_BY_SUB)里也不消费下一个 token。
const OP_BOOL_FLAGS_BY_SUB = {
  logs: new Set(['-f', '--follow']),
  rm: new Set(['-f', '--force']),
  rmi: new Set(['-f', '--force']),
};

// 把一个资源名目标透明改写进命名空间:已在本命名空间(ns 或 ns_*)保持;裸 hex ID 拒;其余补前缀。
// 严格 `ns_` 边界,防 ns 是别 run 前缀的子串时串台。兼容 cp 的 container:path —— 只改冒号左边容器名。
function nsTarget(tok, ns) {
  const ci = tok.indexOf(':');
  const name = ci >= 0 ? tok.slice(0, ci) : tok;
  const rest = ci >= 0 ? tok.slice(ci) : '';
  if (name.startsWith('/') || name.startsWith('.')) return { tok };                 // 纯路径(cp 宿主侧),不动
  if (HEXID.test(name)) return { reject: 'use a name you created (the namespaced display name); bare IDs are not accepted' };
  const own = name === ns || name.startsWith(ns + '_');
  return { tok: (own ? name : `${ns}_${name}`) + rest };
}
// OPERATE 第 posN 个位置参数是否"要操作的资源名"(需改写);否则是命令/源,放过。
function isResourceSlot(sub, posN) {
  if (sub === 'exec') return posN === 0;        // exec <容器> <命令...>:只容器
  if (sub === 'tag') return posN === 1;         // tag <源> <目标>:只目标进命名空间
  return true;                                   // rm/rmi/stop/logs/inspect/...:所有位置都是资源
}

function splitFlag(tok, next) {
  const eq = tok.indexOf('=');
  if (eq >= 0) return [tok.slice(0, eq), tok.slice(eq + 1), false];
  return [tok, next ?? '', true];
}
const reject = (reason) => ({ action: 'reject', reason });
function h(s) { let x = 0; for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) | 0; return Math.abs(x).toString(36); }

export function planEvoDocker(rawArgv, ctx) {
  const argv = Array.isArray(rawArgv) ? rawArgv.slice() : [];
if (!ctx || !ctx.ns || !ctx.scratchDir) return reject('internal error: missing ns/scratchDir');
if (argv.length === 0) return reject('empty command');
const sub = argv[0];
if (sub.startsWith('-')) return reject('docker global options are not supported; run evo-docker <subcommand> directly');
if (sub === 'prune') return { action: 'emulatePrune', kind: 'all' };
if (BLOCK_SUB.has(sub)) return reject(`subcommand '${sub}' is not whitelisted (escape / privilege escalation / data exfiltration risk)`);
if (!WHITELIST.has(sub)) return reject(`subcommand '${sub}' is not whitelisted`);

  const out = [sub];
  let sawName = false, sawTag = false, posN = 0;

  for (let i = 1; i < argv.length; i++) {
    const t = argv[i];
    for (const bad of ESCAPE) if (t === bad || t.startsWith(bad + '=')) return reject(`forbidden argument ${bad} (host escape risk)`);
    // 丢弃用户的网络设定(run/create 稍后强制 none)
    if (t === '--network' || t === '--net') { i++; continue; }
    if (t.startsWith('--network=') || t.startsWith('--net=')) continue;
    // 绑定挂载:宿主源须在 scratchDir 内;禁 docker.sock
    if (t === '-v' || t === '--volume' || t === '--mount' || t.startsWith('-v=') || t.startsWith('--volume=') || t.startsWith('--mount=')) {
      const [, val, consumed] = splitFlag(t, argv[i + 1]);
if (/docker\.sock/.test(val)) return reject('mounting docker.sock is forbidden (container escape)');
const host = val.includes('=') ? (val.match(/(?:^|,)(?:src|source)=([^,]+)/)?.[1] ?? '') : (val.split(':')[0] || '');
if (host.startsWith('/') && !host.startsWith(ctx.scratchDir)) return reject(`bind mounts are only allowed inside the scratch directory ${ctx.scratchDir}`);
      out.push(t); if (consumed) out.push(argv[++i]);
      continue;
    }
    if (t === '--name' || t.startsWith('--name=')) {
      const [, val, consumed] = splitFlag(t, argv[i + 1]);
      out.push('--name', val.startsWith(ctx.ns) ? val : `${ctx.ns}_${val}`); sawName = true;
      if (consumed) i++;
      continue;
    }
    if ((sub === 'build' || sub === 'tag') && (t === '-t' || t === '--tag' || t.startsWith('-t=') || t.startsWith('--tag='))) {
      const [, val, consumed] = splitFlag(t, argv[i + 1]);
      out.push('-t', val.startsWith(ctx.ns) ? val : `${ctx.ns}_${val}`); sawTag = true;
      if (consumed) i++;
      continue;
    }
    if (OPERATE.has(sub) && t.startsWith('-')) {              // OPERATE 的带值参数:值跟着走,不算位置资源
      out.push(t);
      const bare = t.split('=')[0];
      const isBool = OP_BOOL_FLAGS_BY_SUB[sub]?.has(bare);
      const takesValue = !isBool && t.indexOf('=') < 0 && (OP_VALUE_FLAGS.has(bare) || OP_VALUE_FLAGS_BY_SUB[sub]?.has(bare));
      if (takesValue) out.push(argv[++i]);
      continue;
    }
    if (OPERATE.has(sub) && !t.startsWith('-')) {             // 位置参数:资源槽则透明改写进命名空间(拒裸 ID)
      if (isResourceSlot(sub, posN)) {
        const r = nsTarget(t, ctx.ns);
        if (r.reject) return reject(r.reject);
        out.push(r.tok);
      } else out.push(t);
      posN++;
      continue;
    }
    out.push(t);
  }

  const inject = [];
  if (CREATE.has(sub) || sub === 'build') inject.push('--network', 'none'); // 运行+构建恒断网:堵运行期/构建期(pip 升级到含修复新版本)下载答案;框架已预建带依赖的 base,agent 从它离线 build cand
  if (CREATE.has(sub) && !sawName) inject.push('--name', `${ctx.ns}_run_${h(argv.join(' '))}`);
  if (sub === 'build' && !sawTag) inject.push('-t', `${ctx.ns}_img_${h(argv.join(' '))}`);
  if (inject.length) out.splice(1, 0, ...inject);                        // 合成 flag 放 image 前
  return READ.has(sub) ? { action: 'exec', argv: out, stripNs: true } : { action: 'exec', argv: out };
}
