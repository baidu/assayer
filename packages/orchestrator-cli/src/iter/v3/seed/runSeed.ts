// SWE 种子 topic 的启动器:一道题跑一份 v0.3 种子 iter。替代按题驱动的实验脚本。
// 用法:tsx runSeed.ts <outDir> [repoDir]   (outDir 里有 harness prep 阶段写好的 kitctx.json / meta.json)
// 环境:EVO_SEED_ITER(iter 文件)、MAIN_MODEL、EVO_SEED_SESSION_MS(单次会话缺省超时,缺省 25 分钟,同 r2)、沙箱相关(EVO_AGENT_HIDE / KEEP / HOME / TMP、EVO_NO_NET)、
//      EVO_REAL_DOCKER、EVO_DOCKER_BROKER_ON(隔离时缺省开:agent 只能经 broker 碰 docker)、EVO_SEED_MUST_HIDE(探针必须看不到的路径,冒号分隔)、
//      EVO_LEAK_AUDIT / EVO_TOOL_AUDIT(审计脚本路径)、EVO_SEED_GOLD_PATCH(gold 模式:门禁看到的始终是这份 gold 补丁,见 goldMode.ts)、EVO_SEED_GOLD_TESTS(keep / base / gold,缺省 keep)。
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { dockerfileRepo, getCodingAgent, loadEnv, moduleLogger, startRunBudget, iterV3, sandbox, cliAgent } from '@assayer/shared';
import { registerSeedRunners } from './runners.js';
import { registerSweEvaluator, releasedFromTerminal } from './evaluator.js';
import { makeSeedExec } from './host.js';
import { makeGoldRestorer, GOLD_TESTS_MODES, type GoldTestsMode } from './goldMode.js';
import { frictionFromLog } from './friction.js';
import { withEnvGuide, loadEnvGuide } from './envGuide.js';
import type { Friction } from '../touchstone/census.js';

/** sandbox-docker 档放行的 Bash 命令(12-01 用户定:除含答案区域外放宽,只读 / 工作区内的命令不设限)。含答案的区域(gold / 反例补丁、别的跑的产物、测试补丁)由沙箱挂载命名空间整块盖住,这些命令读不到。 */
export const SANDBOX_BASH = ['evo-docker', 'ls', 'cat', 'grep', 'find', 'head', 'tail', 'wc', 'pwd', 'mkdir', 'cp', 'mv', 'git diff', 'git status', 'git log', 'git show'] as const;
/** 系统执行档(X2):shell = 沙箱内完整 Bash;sandbox-docker = evo-docker + 只读 / 工作区内命令。 */
export function registerSeedExecTiers(): void {
  iterV3.registerExecTier('shell', { bash: 'all', note: 'Full Bash inside the sandbox' });
  iterV3.registerExecTier('sandbox-docker', { bash: [...SANDBOX_BASH], note: 'evo-docker (base / cand containers) + ls cat grep find head tail wc pwd mkdir cp mv and git diff/status/log/show' });
}

/** 把 .evo_* 加进仓库的 .git/info/exclude:kit 的 `add -A -N` 与 `ls-files --others --exclude-standard` 都尊重它,
 *  所以 model_patch、seed-gate 的 diff、gold 复原器的"新建文件"列表里都不再有过程文件。幂等;返回是否新加。 */
export const PROCESS_EXCLUDE = '.evo_*';
export function excludeProcessFiles(repoDir: string): boolean {
  const rel = spawnSync('git', ['-C', repoDir, 'rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8' }).stdout.trim();
  if (!rel) return false;
  const f = resolve(repoDir, rel);
  const cur = existsSync(f) ? readFileSync(f, 'utf8') : '';
  if (cur.split('\n').map((x) => x.trim()).includes(PROCESS_EXCLUDE)) return false;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, (cur && !cur.endsWith('\n') ? `${cur}\n` : cur) + `${PROCESS_EXCLUDE}\n`);
  return true;
}

/** v0.3 运行结果 → r2 seed_summary 的 result 形状(现有分析脚本按 terminal 判放出、按 trace 数轮次)。 */
export function summarize(r: { exit: { kind: string; terminal: string; status?: string }; trace: Array<{ node: string; kind: string; routeKey?: string; route: string; status?: string }>; vars: Record<string, unknown> }): Record<string, unknown> {
  const solve = r.vars.solve as { status?: string; reason?: string } | undefined;
  const released = solve?.status === 'ok';
  const terminal = released ? 'gate' : (solve?.reason ?? r.exit.terminal);
  return {
    status: r.exit.kind === 'done' ? 'done' : r.exit.kind, terminal,
    released, untrusted: r.exit.kind === 'return' && r.exit.status === 'untrusted',
    probe: r.vars.probe ?? null, audit: r.vars.audit ?? null,
    trace: r.trace.map((t) => ({ node: t.node, kind: t.kind, route: t.route, ...(t.routeKey ? { routeKey: t.routeKey } : {}), ...(t.status ? { status: t.status } : {}) })),
  };
}

type Usage = { input: number; cacheRead: number; output: number; partial?: boolean };
export interface Efficiency {
  /** 起跑到出补丁(不含判分);受并发与机器负载影响,只作参考 */
  wallSec: number;
  /** 各会话合计;底座不报用量时为 null。partial = 有会话被中途停掉,output 偏低 */
  tokens: (Usage & { total: number }) | null;
  /** 按节点:会话端口调用次数(含格式重问)与 token 合计;没拿到录制时为 null */
  byNode: Record<string, { calls: number; tokens: number | null }> | null;
  /** 按顺序的会话调用:continued = 这次续接了已有会话;没拿到录制时没有 */
  seq?: Array<{ node: string; continued: boolean; tokens: number | null; nonConverged?: boolean }>;
  /** 超时未收敛(会话跑满时限被停,到点时还在干活):calls = 这样的尝试次数,sec = 这些尝试的耗时合计,last = 最后一次会话调用以未收敛结束;没有就不写 */
  nonConverged?: { calls: number; sec: number; last: boolean };
  /** 环境摩擦:被宿主拒绝的工具调用;没有就不写 */
  friction?: Friction;
  /** 复核 / 门禁节点走了 skip 路由(复核没给结论,fail-open 放行);没有就不写 */
  noVerdict?: boolean;
}
const addU = (a: Usage | undefined, b: Usage | undefined): Usage | undefined => {
  if (!b) return a;
  const s: Usage = { input: (a?.input ?? 0) + b.input, cacheRead: (a?.cacheRead ?? 0) + b.cacheRead, output: (a?.output ?? 0) + b.output };
  return a?.partial || b.partial ? { ...s, partial: true } : s;
};
const totalOf = (u: Usage): number => u.input + u.cacheRead + u.output;

/**:会话端口每次调用的 usage 合计(totals 由外层计数器给,图抛错时也有);按节点拆分与调用序列取自录制(路径末段 = 节点 id)。 */
export function efficiencyOf(o: { wallSec: number; totals: Usage | undefined; tape?: Array<{ path: string; port: string; request?: unknown; response?: unknown }> }): Efficiency {
  let byNode: Efficiency['byNode'] = null; let seq: Efficiency['seq'];
  let ncCalls = 0; let ncMs = 0; let ncLast = false;
  if (o.tape) {
    const acc = new Map<string, { calls: number; u: Usage | undefined }>();
    seq = [];
    for (const e of o.tape) {
      if (e.port !== 'session') continue;
      const node = e.path.split('/').pop()!;
      const resp = e.response as { usage?: Usage; status?: string; infra?: { kind?: string }; attempts?: Array<{ sub?: string; ms?: number }> } | null;
      const u = resp?.usage;
      // 未收敛:稳定性层把「跑满时限、到点时还在干活」的尝试记成子类 nonconverged
      // attempts 不一定是数组(T1 的录制里是次数),只认稳定性层的逐次记录
      const nc = (Array.isArray(resp?.attempts) ? resp.attempts : []).filter((a) => a?.sub === 'nonconverged');
      ncCalls += nc.length; ncMs += nc.reduce((s, a) => s + (a.ms ?? 0), 0);
      ncLast = resp?.status === 'infra' && resp?.infra?.kind === 'nonconverged';
      const cur = acc.get(node) ?? { calls: 0, u: undefined };
      acc.set(node, { calls: cur.calls + 1, u: addU(cur.u, u) });
      const cid = (e.request as { conversationId?: unknown } | null)?.conversationId;
      seq.push({ node, continued: typeof cid === 'string' && cid.length > 0, tokens: u ? totalOf(u) : null, ...(nc.length ? { nonConverged: true } : {}) });
    }
    byNode = Object.fromEntries([...acc].map(([k, v]) => [k, { calls: v.calls, tokens: v.u ? totalOf(v.u) : null }]));
  }
  return { wallSec: Math.round(o.wallSec), tokens: o.totals ? { ...o.totals, total: totalOf(o.totals) } : null, byNode, ...(seq ? { seq } : {}),
    ...(ncCalls ? { nonConverged: { calls: ncCalls, sec: Math.round(ncMs / 1000), last: ncLast } } : {}) };
}

/** 外层计数:累加每次会话端口调用返回的 usage(resilientSession 已把重试 / 交接笔记算进去)。 */
export function meterSession<R extends (req: never) => Promise<unknown>>(s: R): { session: R; totals: () => Usage | undefined } {
  let sum: Usage | undefined;
  const session = (async (req: never) => { const r = await s(req); sum = addU(sum, (r as { usage?: Usage } | null)?.usage); return r; }) as R;
  return { session, totals: () => sum };
}

async function main(): Promise<void> {
  const outDir = process.argv[2];
  if (!outDir) { console.error('usage: runSeed <outDir> [repoDir]'); process.exit(2); }
  const ctx = JSON.parse(await readFile(join(outDir, 'kitctx.json'), 'utf8'));
  const meta = JSON.parse(await readFile(join(outDir, 'meta.json'), 'utf8'));
  const repoDir: string = process.argv[3] || ctx.repoDir;
  const issueId: string = ctx.instance_id;
  const env = loadEnv();
  const log = moduleLogger('runSeed', issueId);
  startRunBudget();

  registerSeedRunners(); registerSweEvaluator(); registerSeedExecTiers();
  const iterPath = resolve(process.env.EVO_SEED_ITER ?? '');
  const v = iterV3.validateV3Iter(JSON.parse(await readFile(iterPath, 'utf8')), {
    baseDir: dirname(iterPath), requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n),
  });
  if (!v.ok) throw new Error(`Iter validation failed:${v.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
  const it = v.iter!;

  // kit(与 seedGraph 同口径:base 镜像补 cacheKey)
  const archiveRoot = join(outDir, 'A', 'archive');
  const stages = join(archiveRoot, 'logs', issueId, 'rounds', 'stages');
  await mkdir(stages, { recursive: true });
  // 过程文件不进补丁:.evo_* 是宿主(.evo_base_image / .evo_scratch)与 agent(复现脚本、验证命令)的过程文件,
  // 此前一直混在 model_patch 与 seed-gate 看到的 diff 里(正式跑 85/85 份补丁带 .evo_base_image;非空门禁因此恒过)。
  excludeProcessFiles(repoDir);
  const real = process.env.EVO_REAL_DOCKER || '/usr/bin/docker';
  const baseImg = `evo_assayer_${ctx.slug}:base`;
  const label = (k: string): string => spawnSync(real, ['image', 'inspect', '-f', `{{index .Config.Labels "${k}"}}`, baseImg], { encoding: 'utf8' }).stdout.trim();
  const cacheKey: string = await dockerfileRepo.baseCacheKeyOf({ repoDir, workCommit: ctx.workCommit });
  if (label('evo.workCommit') === ctx.workCommit && label('evo.cacheKey') !== cacheKey) {
    spawnSync(real, ['build', '-q', '--label', `evo.cacheKey=${cacheKey}`, '-t', baseImg, '-'], { input: `FROM ${baseImg}\n`, encoding: 'utf8' });
  }
  const kit = dockerfileRepo.makeDockerfileRepoKit({ slug: ctx.slug, repoDir, cwdInContainer: ctx.cwdInContainer, workCommit: ctx.workCommit, issueId, evidenceDir: stages });

  // 沙箱:隔离 / 断网来自 harness 环境;受控 docker 命名空间按「实验 × 题」分配(本次产物目录的短哈希放前面,截断时不丢)。
  // 只按题分配时两个实验并发跑同一题会撞容器名,且先结束的一方回收会删掉另一方的容器。隔离时缺省经 broker 碰 docker
  const ns = sandbox.namespaceFor(createHash('sha256').update(resolve(outDir)).digest('hex').slice(0, 8), issueId);
  const scratch = join(archiveRoot, 'logs', issueId, 'sbx');
  await mkdir(scratch, { recursive: true });
  const base = sandbox.profileFromEnv();
  const useBroker = sandbox.isolated(base) && process.env.EVO_DOCKER_BROKER_ON !== '0';
  const brokerSock = join(scratch, 'docker.sock');
  // broker 实际监听的路径可能是短软链(产物目录深时 socket 路径超 108 字节),agent 端用 broker 给回的路径
  const broker = useBroker ? await sandbox.startDockerBroker({ socketPath: brokerSock, ns, scratch, dir: sandbox.EVO_DOCKER_DIR, realDocker: real }) : undefined;
  const profile: sandbox.SandboxProfile = { ...base, docker: { ns, scratch, dir: sandbox.EVO_DOCKER_DIR, realDocker: real, ...(broker ? { broker: broker.socketPath } : {}) } };
  // base 镜像暴露进命名空间 + 写镜像名到工作区(verify 离线起 base / cand;exec-script 也用它)
  const nsBaseImg = `${ns}_base:base`;
  spawnSync(real, ['tag', baseImg, nsBaseImg], { encoding: 'utf8' });
  await writeFile(join(repoDir, '.evo_base_image'), nsBaseImg + '\n').catch(() => {});
  // 可绑定挂载进容器的唯一宿主目录(policy 只放行 scratch);写给 agent 看,免得它靠被拒信息去猜()
  await writeFile(join(repoDir, '.evo_scratch'), scratch + '\n').catch(() => {});
  // 环境指引:宿主把环境事实作为系统提示附上;EVO_ENV_GUIDE 没设就不注入
  const envGuide = loadEnvGuide(process.env.EVO_ENV_GUIDE);

  const t0 = Math.floor(Date.now() / 1000);
  const baseSession = iterV3.resilientSession(cliAgent.makeCodingAgentRawSession({
    agent: getCodingAgent(), cwd: repoDir, sandbox: profile, timeoutMs: Number(process.env.EVO_SEED_SESSION_MS ?? 1_500_000),
    eventLogPath: join(stages, 'seed-modify.jsonl'),
    // scratch 对 Read / Edit / Write 开放(此前只能从容器里写;试跑 16 题 Write 到 scratch 被拒 20 次)。沙箱文件系统层只放回 repoDir 与 scratch
    extraDirs: [scratch],
  }));
  // gold 模式:开跑前与每个 agent 节点返回后,工作区复原为 base + gold(源文件部分)
  const goldFile = process.env.EVO_SEED_GOLD_PATCH;
  const goldTests = (GOLD_TESTS_MODES as readonly string[]).includes(process.env.EVO_SEED_GOLD_TESTS ?? '') ? process.env.EVO_SEED_GOLD_TESTS as GoldTestsMode : 'keep';
  // 补丁拆分文件写到 logs/<题>/gold/,不写 scratch:scratch 对 agent 可读(ba5f50c 放宽 Read / Write 到 scratch),
  // 12-01 冒烟④的审计会话里 verify 直接 Read 了 sbx/gold.src.patch 与 gold.tests.patch 并以"参考补丁与工作区一致"判 pass —— 审计时这就是答案。
  // logs/<题>/gold/ 不在沙箱放回列表里(repoDir + scratch),被挂载命名空间盖住。
  const goldDir = join(archiveRoot, 'logs', issueId, 'gold');
  const gold = goldFile ? (await mkdir(goldDir, { recursive: true }), makeGoldRestorer(repoDir, ctx.workCommit, await readFile(goldFile, 'utf8'), goldDir, goldTests)) : undefined;
  const goldErrors: string[] = [];
  const goldRestore = (): void => { const g = gold?.restore(); if (g && !g.ok) goldErrors.push(g.error ?? 'restore failed'); };
  goldRestore();
  const goldSession0: typeof baseSession = gold ? (async (req) => { const r = await baseSession(req); goldRestore(); return r; }) : baseSession;
  const goldSession = withEnvGuide(goldSession0, envGuide);
  const metered = meterSession(goldSession);
  const session = metered.session;
  const exec = makeSeedExec({
    repoDir, kit, profile, docker: { ns, real }, scriptLogPath: join(stages, 'seed-run.jsonl'),
    mustHide: (process.env.EVO_SEED_MUST_HIDE ?? '').split(':').filter((x) => x.startsWith('/')),
    ...(process.env.EVO_LEAK_AUDIT ? { audit: { outDir, sinceSec: t0, leakScript: process.env.EVO_LEAK_AUDIT, ...(process.env.EVO_TOOL_AUDIT ? { toolScript: process.env.EVO_TOOL_AUDIT } : {}) } } : {}),
  });

  const wall = Number((it.budget?.caps as Record<string, number> | undefined)?.wallClockSec ?? 0);
  console.log('[runSeed] start | instance=', issueId, '| iter=', it.meta.id);
  let result: Record<string, unknown> | null = null; let err: string | undefined;
  let tape: Array<{ path: string; port: string; request?: unknown; response?: unknown }> | undefined;
  const startMs = Date.now();
  try {
    const r = await iterV3.runGraph3({
      graph: it.iterator.graph, templates: it.iterator.templates, policies: it.iterator.policies, iterConfig: it.iterator.config ?? {},
      agents: it.iterator.agents, gates: it.iterator.gates,
      task: { problem: String(meta.problem_statement ?? ''), instance: issueId }, mode: 'live', files: v.files,
      live: { session: (req: Record<string, unknown>) => session(req as never), exec },
      ...(env.MAIN_MODEL ? { defaultModel: env.MAIN_MODEL } : {}),
      ...(wall > 0 ? { deadlineAt: Date.now() + wall * 1000 } : {}),
    });
    result = summarize(r as never);
    tape = r.tape.events;
    await writeFile(join(outDir, 'seed_tape.json'), JSON.stringify(r.tape.events)).catch(() => {});
    log.info({ status: result.status, terminal: result.terminal, steps: r.trace.length }, 'v0.3 seed graph run finished');
  } catch (e) { err = (e as Error)?.message ?? String(e); console.error('[runSeed] ERR', err); }

  const diff: string = await kit.workspace.diff().catch(() => '');
  const efficiency: Efficiency = efficiencyOf({ wallSec: (Date.now() - startMs) / 1000, totals: metered.totals(), ...(tape ? { tape } : {}) });
  // 复核没结论(某个 check 节点走了 skip 路由):普查里单列,让进化器直接看到 fail-open 放出的比例
  const trace: Array<{ node?: string; routeKey?: string }> = (result?.trace as Array<{ node?: string; routeKey?: string }> | undefined) ?? [];
  if (trace.some((t) => t?.routeKey === 'skip')) efficiency.noVerdict = true;
  // 环境摩擦:从会话记录数被拒的工具调用(读取失败不影响主流程)
  try {
    const logs = (await readdir(stages)).filter((f) => f.endsWith('.jsonl') && f !== 'seed-run.jsonl');
    const fr = logs.length ? frictionFromLog((await Promise.all(logs.map((f) => readFile(join(stages, f), 'utf8')))).join('\n')) : undefined;
    if (fr) efficiency.friction = fr;
  } catch { /* 读不到日志就没有摩擦记录 */ }
  await writeFile(join(outDir, 'armA_predictions.jsonl'), JSON.stringify({ instance_id: issueId, model_name_or_path: 'evo_seed', model_patch: diff }) + '\n');
  await writeFile(join(outDir, 'seed_summary.json'), JSON.stringify({ issueId, iter: it.meta.id, result, error: err ?? null, diffBytes: diff.length,
    released: result ? releasedFromTerminal(result.terminal) : false, efficiency,
    ...(gold ? { goldMode: { files: gold.files, tests: gold.tests, restoreErrors: goldErrors } } : {}) }, null, 2));
  console.log('[runSeed] done | status=', result?.status, '| terminal=', result?.terminal, '| diff_bytes=', diff.length);
  await broker?.close();
  const reap = sandbox.reapNamespace(ns, { docker: real });
  if (reap.left) console.error(`[runSeed] namespace ${ns} still has ${reap.left} resources left after reaping`);
  await kit.dispose();
}

const isMain = process.argv[1] && /runSeed\.(ts|js)$/.test(process.argv[1]);
if (isMain) main().catch((e) => { console.error('[runSeed] ERR', e); process.exit(1); });
