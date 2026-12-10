// iter-workbench 后端:把 orchestrator-cli 的 iter 能力暴露在 /api/iter/*。
// 沿用本仓既有约定:不 import orchestrator-cli,而是 spawn `npx tsx packages/orchestrator-cli/src/cli.ts iter ...`,
// cwd=repoRoot。list/suggest/graph 一次性取 JSON;run 以 SSE 流式转发子进程输出 + 终态 result。
// 每次 run 落盘 archive/iter-runs/_console/<runId>/{run.json,console.jsonl}:控制台重启后仍能重放、判中断、续跑。
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { route, json } from '../router.js';
import { isImagePath, readJsonSafe, serveImage } from '../artifacts.js';
import { isPageDoc, pageDocResponse } from '../preview.js';
import { jsonBody } from '../api.js';
import type { ConsoleConfig } from '../config.js';
import { CLI, iterCli, iterGraph, iterShow, parseJsonLoose, swr, type IterInputView } from './cli.js';
import { readSlot, writeSlot, iterRunRef, type IterSlotState } from './slot.js';
import { dirProjectOf } from '../dirchat.js';
import { iterCoreHash, validateIter, canonicalIterId } from '@assayer/shared';
import { foldSteps } from './steps.js';
import { summarizeRun } from './runSummary.js';
import { createEvoGenCache, type EvoGenCache } from './evoGenCache.js';

const RUN_ID = /^ir-[a-z0-9]{1,16}-[0-9]{1,6}$/;
const FILE_CAP = 512 * 1024;
const TREE_CAP = 2000;

type RunStatus = 'running' | 'done' | 'planned' | 'blocked' | 'failed' | 'interrupted';
interface RunBody { iter: string; dir?: string; args: string[]; live: boolean; allowUngoverned: boolean; outDir?: string }
interface RunRecord extends RunBody {
  runId: string; status: RunStatus; startedAt: string; endedAt?: string; code?: number | null;
  resumedFrom?: string; outDir?: string; result?: unknown;
  /** 子进程 pid:控制台重启后据此判断运行是否还活着(活着就不判中断) */
  pid?: number;
  /** 子进程的进程组 id(detached 启动 = 子进程 pid):npx 包装进程退出后,真正的 tsx / 策略子进程仍在同一组里,按组判存活 */
  pgid?: number;
  /** 控制台重启过、进程仍在跑时的说明(前端照此显示,不再说"已中断") */
  note?: string;
}
interface LogLine { stream: 'out' | 'err'; text: string }
interface LiveRun { rec: RunRecord; lines: LogLine[]; child: ChildProcess; stopped: boolean; subs: Set<ServerResponse> }

const live = new Map<string, LiveRun>();
let seq = 0;
let evoSeq = 0;   // 进化器产物目录 evo-<ts>-<seq>(与控制台 runId 分开:续跑沿用同一目录)

const runsRoot = (cfg: ConsoleConfig): string => join(cfg.repoRoot, 'archive', 'iter-runs');
const runDir = (cfg: ConsoleConfig, runId: string): string => join(runsRoot(cfg), '_console', runId);

function query(req: IncomingMessage, k: string): string {
  return new URL(req.url ?? '', 'http://x').searchParams.get(k) ?? '';
}

// ── iter 实例:载入即拷一份到项目目录(agent root 内可改),卸载/沉淀按它算改动 ──
const SAFE_ITER_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function baseIterPath(cfg: ConsoleConfig, id0: string, dir?: string): string | null {
  const id = canonicalIterId(id0);
  const cands = [
    ...(dir ? [join(resolve(cfg.repoRoot, dir), '.iter', `${id}.iter.json`)] : []),
    join(cfg.repoRoot, 'iters', `${id}.iter.json`),
  ];
  return cands.find((p) => existsSync(p)) ?? null;
}

function instanceDirOf(cfg: ConsoleConfig, issueId: string, dir?: string): string {
  return dir ? join(resolve(cfg.repoRoot, dir), '.iter') : join(cfg.archiveRoot, 'reports', issueId, '.iter');
}

/** 载入:拷基线模版成实例文件;基线找不到/读不出返回 null(退化为只记 id,不建实例)。 */
function createInstance(cfg: ConsoleConfig, issueId: string, id: string, dir?: string): { instancePath: string; baseCoreHash: string } | null {
  const basePath = baseIterPath(cfg, id, dir);
  if (!basePath) return null;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(basePath, 'utf8')); } catch { return null; }
  const d = instanceDirOf(cfg, issueId, dir);
  mkdirSync(d, { recursive: true });
  const instancePath = join(d, `${id}.instance.iter.json`);
  writeFileSync(instancePath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  return { instancePath, baseCoreHash: iterCoreHash(raw) };
}

function removeInstance(instancePath?: string | null): void {
  if (instancePath) { try { rmSync(instancePath, { force: true }); } catch { /* 删不掉不阻断 */ } }
}

/** 实例相对基线是否改过核心配置(排除 /inputs)。实例读不出/坏了也算改过,别默默丢用户编辑。 */
function instanceModified(slot: IterSlotState): boolean {
  if (!slot.instancePath || !slot.baseCoreHash) return false;
  try { return iterCoreHash(JSON.parse(readFileSync(slot.instancePath, 'utf8'))) !== slot.baseCoreHash; }
  catch { return true; }
}

// ── 给决策工位的 iter 清单(拼进系统提示)──

interface CatalogEntry { id: string; ok: boolean; name?: string; intents?: string[]; artifactClass?: string; ungoverned?: boolean; role?: 'use' | 'evolve' }
const catalogMap = new Map<string, { at: number; v: string }>(); const catalogInflight = new Map<string, Promise<string>>();

/** 目录按用途分组:use = 载入后填字段跑一遍;evolve = 进化器,多代提议 + 评测 + 择优,产出可固化成普通 iter。 */
/** 目录对话里 agent 用的 evo 命令(它的 cwd 是项目目录,PATH / node_modules 都不是仓库的;tsx 与 cli 都用绝对路径)。 */
export function evoCommand(cfg: { repoRoot: string }): string {
  return `${join(cfg.repoRoot, 'node_modules', '.bin', 'tsx')} ${join(cfg.repoRoot, 'packages', 'orchestrator-cli', 'src', 'cli.ts')}`;
}

export function renderCatalog(items: CatalogEntry[], evo = 'evo'): string {
  const fence = '```';
  const line = (e: CatalogEntry): string => `- ${e.id} [${e.artifactClass ?? '?'}]${e.ungoverned ? '(research)' : ''}:${e.name ?? ''}${e.intents?.length ? `; typical intents:${e.intents.join(' / ')}` : ''}`;
  const use = items.filter((e) => (e.role ?? 'use') === 'use');
  const evolve = items.filter((e) => e.role === 'evolve');
  if (!items.length) return '';
  return [
    '## Loadable pipelines (iter)',
    'When the user\'s request is to "iteratively improve an artifact until it meets the bar" (bug-fix loops, making failing tests pass, optimizing prompts / skills, iterating an agent or the iterator itself, polishing documents / slides / image edits, etc.), you may recommend loading an iter. First check whether one of the iters above fits: if so, use load / derive. If none fits (for example, artifacts not listed above such as slides / documents / prompt sets / image processing), follow the routing rules in the "Evolver" section below and ask the user first; do not decide to evolve on their behalf. Currently available:',
    'When the user explicitly says "evolve / run an evolution experiment / improve an iter with evolution", this is an evolution request: do not ask them to pick which iter to load, and do not list ordinary iters as candidates; directly recommend loading the evolver from "Loadable evolvers" that matches the artifact class, then only ask for the missing fields (evolution goal, dataset, number of generations).',
    `Models are configured through fields: when loading a use iter, if the iter has a \`model\` field (optional) and the artifact is an image / design type, first run \`${evo} iter models --vision\` (no approval needed in a directory chat) to see which models can read images before filling it in; the user will see and confirm this on the configuration page in the right panel.`,
    ...use.map(line),
    ...(evolve.length ? [
      '',
      '## Loadable evolvers',
      'For artifacts with no ready-made iter above, first ask the user in the chat which route to take (ask everything in one go; do not default to evolution):',
      'A) Build it directly with a generic seed + a tailored prompt (no evolution): this needs the artifact class (artifact, e.g. ppt) and a goal (what counts as a good artifact) → output an iter block with mode seed; the system initializes and loads an artifact seed, and it runs once the requirements are filled in.',
      `B) Evolve one: ask for the evolution goal, dataset (a jsonl with one item per line, or existing train / test ids) and number of generations, then recommend loading an evolver. Its fields are topic (artifact for artifacts, image for image editing) / artifact / goal / dataset / split or suiteIds / maxGens, plus three model fields: resumerModel (the evolver itself) / seedModel (the starting point of the iter being evolved) / judgeModel (the evaluation judge, frozen during evolution) — all optional; for image types, probe with \`${evo} iter models --vision\` first and fill in models that can read images. The user will see the grouped fields on the evolution configuration page in the right panel and start from there. The output is an evolved derived iter; once finished it can be pinned as a new iter in the library (load it to run on a single input). Improving an existing solution pipeline (seed / touchstone) also goes this route: set topic to code and provide a harness / training set. Currently available:`,
      ...evolve.map(line),
    ] : []),
    'When you determine the request is iterative, output one iter block at the end of your reply (at most one):',
    `${fence}iter`,
    '{"id": "<an id from above>", "mode": "load", "why": "one-sentence reason"}',
    fence,
    'When nothing fits exactly but the closest one can be adapted, use "mode": "derive" and list the changes in the "changes" array (gate thresholds / optimizer parameters / node roles, etc.).',
    'For route A, use a seed block (id is optional and defaults to <artifact>-seed):',
    `${fence}iter`,
    '{"mode": "seed", "artifact": "ppt", "goal": "<evolution goal>", "why": "one-sentence reason"}   (for image editing, set artifact to image; after loading, use iterinputs to fill in model / image / brief)',
    fence,
    'If the request is not iterative, do not output an iter block.',
  ].join('\n');
}

export async function iterCatalogPrompt(cfg: ConsoleConfig): Promise<string> {
  // 每轮对话都会拼目录:过期即回、后台刷新,别每轮等 CLI
  return swr(catalogMap, catalogInflight, 'catalog', async () => {
    const items = (await iterCli(cfg, ['list', '--json']) as CatalogEntry[]).filter((e) => e.ok);
    return renderCatalog(items, evoCommand(cfg));
  });
}

// ── 预算估算:配置页表单变化时 dry-run 一次(不写文件、不起进化器),拿 plan.job.budget / 缺字段 / 拦截原因 ──
route('POST', /^\/api\/iter\/estimate$/, async (req, res, cfg) => {
  const b = await jsonBody(req);
  const iter = String(b.iter ?? '');
  if (!iter) { json(res, { error: 'Missing iter' }, 400); return; }
  let missing: string[] = [];
  try {
    const show = await iterShow(cfg, iter, typeof b.dir === 'string' ? b.dir : undefined);
    // 字段以请求为准,没带的用槽位里的(含对话回填的);目录对话里相对路径按打开的目录解析(与 /run 同口径)
    const v = (b.values && typeof b.values === 'object' ? b.values : {}) as Record<string, string>;
    const issueId = typeof b.issueId === 'string' ? b.issueId : '';
    const slot = issueId ? await readSlot(cfg.archiveRoot, issueId) : null;
    const chatDir = issueId ? (await dirProjectOf(cfg, issueId))?.dir : undefined;
    const merged: Record<string, string> = { ...(slot?.values ?? {}), ...v };
    if (chatDir) for (const d of show.inputs) if (d.kind === 'path' && merged[d.id] && !isAbsolute(merged[d.id]!)) merged[d.id] = resolve(chatDir, merged[d.id]!);
    const ia = inputArgs(show.inputs, merged);
    missing = ia.missing;
    const args2 = [...ia.args];
    if (b.confirmBudget) args2.push('--confirm-budget');
    const r = await iterCli(cfg, ['run', '--iter', iter, '--json', ...(chatDir ? ['--dir', chatDir] : []), ...(args2.length ? ['--', ...args2] : [])]) as { status: string; detail?: string; plan?: { job?: { budget?: unknown; seedIter?: string } } };
    json(res, { missing, status: r.status, detail: r.detail ?? null, budget: r.plan?.job?.budget ?? null });
  } catch (e) {
    // CLI 对 blocked / failed 退出码 1(exec 抛错),但 stdout 末行仍是结果 JSON:能解析就按结果回,不然才当失败
    const out = (e as { stdout?: string }).stdout;
    const parsed = out ? parseJsonLoose(out) as { status?: string; detail?: string; plan?: { job?: { budget?: unknown } } } | null : null;
    if (parsed && parsed.status) { json(res, { missing, status: parsed.status, detail: parsed.detail ?? null, budget: parsed.plan?.job?.budget ?? null }); return; }
    const msg = e instanceof Error ? String((e as { stderr?: string }).stderr ?? e.message).trim().split('\n').pop() : String(e);
    json(res, { error: msg || 'Estimation failed' }, 500);
  }
});

// ── 模型探测:配置页给模型字段标「能否读图」;透传 CLI,服务端缓存 10 分钟 ──
export interface VisionModel { id: string; vision: string; detail?: string }
interface ModelsCache { at: number; ttl: number; v: VisionModel[] }
/** 探测结果落盘:只放内存的话,控制台一重启(或过 10 分钟)就要重新全量探测,期间 modelVision 超时 → 这一轮被误判成「不能读图」 */
const MODELS_CACHE_FILE = join(process.cwd(), '.assayer', 'cache', 'vision-models.json');
function readModelsCache(): ModelsCache | null {
  try {
    const c = JSON.parse(readFileSync(MODELS_CACHE_FILE, 'utf8')) as ModelsCache;
    // 从磁盘读到的结果按 24 小时算新鲜:能力很少变,重启后不该再赌一次探测
    return Array.isArray(c.v) && c.v.length && typeof c.at === 'number' ? { at: c.at, ttl: 24 * 3600_000, v: c.v } : null;
  } catch { return null; }
}
let modelsCache: ModelsCache | null = readModelsCache();
let modelsInflight: Promise<VisionModel[]> | null = null;
/** 探测全量模型能否读图(并发请求共用一次);失败不缓存(下一次再探) */
export function visionModels(cfg: ConsoleConfig): Promise<VisionModel[]> {
  if (modelsCache && Date.now() - modelsCache.at < modelsCache.ttl && modelsCache.v.length) {
    // 有旧结果先用着,超过 10 分钟在后台刷新:对话轮不为此等待
    if (Date.now() - modelsCache.at > 10 * 60_000 && !modelsInflight) void probeModels(cfg).catch(() => undefined);
    return Promise.resolve(modelsCache.v);
  }
  return probeModels(cfg);
}
function probeModels(cfg: ConsoleConfig): Promise<VisionModel[]> {
  if (modelsInflight) return modelsInflight;
  modelsInflight = (async () => {
    try {
      const v = await iterCli(cfg, ['models', '--vision', '--json']) as VisionModel[];
      modelsCache = { at: Date.now(), ttl: 24 * 3600_000, v };
      try { mkdirSync(dirname(MODELS_CACHE_FILE), { recursive: true }); writeFileSync(MODELS_CACHE_FILE, JSON.stringify(modelsCache)); } catch { /* 落盘失败不影响本轮 */ }
      return v;
    } catch (e) {
      // 探测失败短暂缓存空结果,免得每轮对话都等一次失败
      modelsCache = { at: Date.now(), ttl: 2 * 60_000, v: [] };
      throw e;
    } finally { modelsInflight = null; }
  })();
  return modelsInflight;
}
/** 探测缓存里有结果就返回(不触发探测);没有 null */
export function modelsCached(): VisionModel[] | null {
  return modelsCache && Date.now() - modelsCache.at < modelsCache.ttl && modelsCache.v.length ? modelsCache.v : null;
}export type ModelVision = 'vision' | 'text' | 'unavailable' | 'unknown';
/** 某个模型能否读图:探测里没有它 / 探测失败 / 超时都算 unknown */
export async function modelVision(cfg: ConsoleConfig, modelId: string, timeoutMs = 60_000): Promise<ModelVision> {
  try {
    const v = await Promise.race([visionModels(cfg), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Model probe timed out')), timeoutMs))]);
    const hit = v.find((m) => m.id.toLowerCase() === modelId.trim().toLowerCase());
    return hit && (hit.vision === 'vision' || hit.vision === 'text' || hit.vision === 'unavailable') ? hit.vision : 'unknown';
  } catch { return 'unknown'; }
}
route('GET', /^\/api\/iter\/models$/, async (_req, res, cfg) => {
  try { json(res, await visionModels(cfg)); }
  catch (e) { json(res, { error: `Model probe failed: ${e instanceof Error ? (e.message.split('\n').slice(-2).join(' ') || e.message) : String(e)}` }, 500); }
});

// ── 运行记录 ──

function saveRecord(cfg: ConsoleConfig, rec: RunRecord): void {
  const d = runDir(cfg, rec.runId);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'run.json'), JSON.stringify(rec, null, 2));
}

function readRecord(cfg: ConsoleConfig, runId: string): RunRecord | null {
  const f = join(runDir(cfg, runId), 'run.json');
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, 'utf8')) as RunRecord; } catch { return null; }
}

function readLog(cfg: ConsoleConfig, runId: string): LogLine[] {
  const f = join(runDir(cfg, runId), 'console.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l) as LogLine]; } catch { return []; }
  });
}

/** 进程靠 pid 活着(同 alive) */
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** 进程组里还有活进程:detached 起的 npx 退出后,tsx / 策略子进程仍留在同一组 */
const aliveGroup = (pgid: number): boolean => { try { process.kill(-pgid, 0); return true; } catch { return alive(pgid); } };

class RouteBusy extends Error {}

/** 路线锁还被活进程占着 = 已有同类实验在跑;没有锁 / 锁里的进程已死 = null(死锁会被 CLI 自己接管) */
export function routeLockBusy(runsRootDir: string, isAlive: (pid: number) => boolean = aliveGroup): { lock: string; pid: number } | null {
  let files: string[] = [];
  try { files = readdirSync(runsRootDir).filter((f) => f.endsWith('.lock')); } catch { return null; }
  for (const f of files) {
    const p = join(runsRootDir, f);
    let pid = 0;
    try { pid = Number(readFileSync(p, 'utf8').trim()); } catch { continue; }
    if (pid && isAlive(pid)) return { lock: f, pid };
  }
  return null;
}

const readJsonSync = <T>(f: string): T | null => {
  try { return JSON.parse(readFileSync(f, 'utf8')) as T; } catch { return null; }
};

/** 从产物目录读终态:graph-interp 单次运行的 result.json、进化器的 progress.json(phase=done)。
 *  控制台重启丢了 close 回调、或 stdout 没解析出结果时,用它补记,别把跑完的运行说成"已中断"。没有 = null。 */
export function outcomeFromOutDir(outDir: string | undefined, win: { since?: number; until?: number } = {}): { status: 'done' | 'failed'; result: Record<string, unknown> } | null {
  if (!outDir) return null;
  // 只认本次运行时间窗内写的终态:续跑沿用同一产物目录,上一次的 result.json 不算这次的(since),
  // 已判中断的旧记录也不认续跑后写的终态(until)
  const fresh = (f: string): boolean => {
    if (!existsSync(f)) return false;
    const t = statSync(f).mtimeMs;
    return (win.since === undefined || t >= win.since) && (win.until === undefined || t <= win.until);
  };
  const r = fresh(join(outDir, 'result.json')) && readJsonSync<{ released?: unknown; artifactDir?: string; selfScore?: unknown; blockedReason?: string | null; error?: string | null }>(join(outDir, 'result.json'));
  if (r && typeof r.released === 'boolean') {
    const score = typeof r.selfScore === 'number' ? ` (self-score ${r.selfScore})` : '';
    return r.released
      ? { status: 'done', result: { status: 'done', ungoverned: false, outDir, detail: `Artifact: ${r.artifactDir ?? join(outDir, 'artifact')}${score}` } }
      : { status: 'failed', result: { status: 'failed', ungoverned: false, outDir, detail: `Not released: ${r.blockedReason ?? r.error ?? 'reason not recorded'}${score} (see ${outDir}/trace.json)` } };
  }
  const p = fresh(join(outDir, 'progress.json')) ? readJsonSync<{ phase?: string; final?: string | null }>(join(outDir, 'progress.json')) : null;
  if (p?.phase === 'done') return { status: 'done', result: { status: 'done', ungoverned: false, outDir, detail: p.final ? `Evolution finished; final pick ${p.final}` : 'Evolution finished; no final pick' } };
  return null;
}

/** 记录的时间窗:开跑时刻起;已判中断的记录到判定时刻止 */
const runWindow = (rec: RunRecord): { since?: number; until?: number } => {
  const ms = (s: string | undefined): number | undefined => { const t = s ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : undefined; };
  const since = ms(rec.startedAt); const until = rec.status === 'interrupted' ? ms(rec.endedAt) : undefined;
  return { ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}) };
};

const STOPPED_DETAIL = 'Stopped manually';
const BACKFILL_NOTE = 'The process had already exited when the console restarted; final status backfilled from the artifact directory';

export function effective(cfg: ConsoleConfig, runId: string): RunRecord | null {
  const lr = live.get(runId);
  if (lr) return lr.rec;
  const rec = readRecord(cfg, runId);
  if (rec && rec.status === 'running' && (rec.pgid ?? rec.pid) && aliveGroup(rec.pgid ?? rec.pid!)) {
    // 控制台重启过,但 CLI 进程还在(detached):不判中断,只是输出不再跟踪;结束后产物在 outDir
    rec.note = 'The console was restarted; the process is still running but its output is no longer tracked; artifacts will be in the artifact directory when it finishes';
    return rec;
  }
  // 进程已不在:产物目录里有终态就按它补记(含早先已被误判为中断、但不是人工停止的记录)
  const lost = rec && (rec.status === 'running'
    || (rec.status === 'interrupted' && (rec.result as { detail?: unknown } | undefined)?.detail !== STOPPED_DETAIL));
  if (rec && lost) {
    const o = outcomeFromOutDir(rec.outDir, runWindow(rec));
    if (o) {
      rec.status = o.status; rec.result = { ...o.result, detail: `${String(o.result.detail)}. ${BACKFILL_NOTE}` }; rec.note = BACKFILL_NOTE;
      rec.endedAt = rec.endedAt ?? new Date().toISOString();
      saveRecord(cfg, rec);
      return rec;
    }
  }
  if (rec && rec.status === 'running') {
    rec.status = 'interrupted';
    rec.endedAt = rec.endedAt ?? new Date().toISOString();
    rec.result = { status: 'interrupted', ungoverned: false, detail: `The console was restarted or the process was lost; this run did not complete. Artifact directory: ${rec.outDir ?? '(unknown)'}; console log: archive/iter-runs/_console/${runId}/console.jsonl` };
    saveRecord(cfg, rec);
  }
  return rec;
}

const SSE_HEAD = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' };
const logEvent = (l: LogLine): string => `data: ${JSON.stringify({ type: 'log', ...l })}\n\n`;
const resultEvent = (rec: RunRecord): string => `event: result\ndata: ${JSON.stringify({ code: rec.code ?? null, result: rec.result ?? null })}\n\n`;

/** iter 声明的 inputs + 已填的值 → 非 iter 管线的任务参数(--<flag> <值>,按声明顺序);返回缺的必填 */
export function inputArgs(defs: IterInputView[], values: Record<string, string | number>): { args: string[]; missing: string[] } {
  const args: string[] = [];
  const missing: string[] = [];
  for (const x of defs) {
    const raw = values[x.id];
    const v = raw === undefined || raw === '' ? undefined : String(raw);
    if (v === undefined) {
      if (x.required && x.default === undefined) missing.push(`${x.id} (${x.label})`);
      else if (x.default !== undefined && x.flag) args.push(x.flag, String(x.default));
      continue;
    }
    if (x.flag) args.push(x.flag, v);
  }
  return { args, missing };
}

function toBody(b: Record<string, unknown>): RunBody {
  const raw = b.args;
  const args = Array.isArray(raw) ? raw.map(String) : (typeof raw === 'string' && raw.trim() ? raw.trim().split(/\s+/) : []);
  return {
    iter: String(b.iter ?? ''), ...(typeof b.dir === 'string' && b.dir ? { dir: b.dir } : {}),
    args, live: b.live === true, allowUngoverned: b.allowUngoverned === true,
  };
}

function startIterRun(cfg: ConsoleConfig, body: RunBody, resumedFrom?: string, reuse?: RunRecord): string {
  // 进化器有路线锁:同类实验同时只能有一个。锁里的进程还活着就直接拒,别起一个注定 exit 1 的新进程
  if (body.iter === 'touchstone') {
    const busy = routeLockBusy(runsRoot(cfg));
    if (busy) throw new RouteBusy(`An evolution experiment is already running (pid ${busy.pid}); wait for it to finish or stop it from the right panel before starting/resuming`);
  }
  const runId = reuse?.runId ?? `ir-${Date.now().toString(36)}-${++seq}`;
  // 一律把自己的 runId 交给 CLI:产物目录 = archive/iter-runs/<runId>,启动即知,运行中就能列产物 / 读日志。
  // 进化器与续跑由调用方给 outDir(续跑沿用同一目录 → 进化器从磁盘续代);续跑复用原记录,页面只留一张运行卡
  const outDir = body.outDir ?? reuse?.outDir ?? join(runsRoot(cfg), runId);
  const args = ['run', '--iter', body.iter, '--json', '--run-id', basename(outDir)];
  if (body.dir) args.push('--dir', body.dir);
  if (body.live) args.push('--live');
  if (body.allowUngoverned) args.push('--allow-ungoverned');
  if (body.args.length) args.push('--', ...body.args);

  const rec: RunRecord = reuse
    ? { ...reuse, ...body, runId, outDir, status: 'running', startedAt: new Date().toISOString(), ...(resumedFrom ? { resumedFrom } : {}) }
    : { ...body, outDir, runId, status: 'running', startedAt: new Date().toISOString(), ...(resumedFrom ? { resumedFrom } : {}) };
  // 续跑:上一次的退出码 / 终态 / 停在旧 pid 上的"已中断"标记都要清掉,否则页面继续显示中断
  delete rec.pid; delete rec.pgid; delete rec.code; delete rec.endedAt; delete rec.result; delete rec.note;
  saveRecord(cfg, rec);
  const logFile = join(runDir(cfg, runId), 'console.jsonl');

  // detached:自成进程组,停止时连 npx → tsx → 策略子进程(python / docker 客户端)一起收掉
  const child = spawn('npx', [...CLI, ...args], { cwd: cfg.repoRoot, env: { ...process.env }, detached: true });
  rec.pid = child.pid; rec.pgid = child.pid; saveRecord(cfg, rec);
  const lr: LiveRun = { rec, lines: [], child, stopped: false, subs: new Set() };
  live.set(runId, lr);

  const push = (stream: 'out' | 'err', chunk: unknown): void => {
    for (const text of String(chunk).split('\n')) {
      if (!text) continue;
      const line = { stream, text };
      lr.lines.push(line);
      appendFileSync(logFile, `${JSON.stringify(line)}\n`);
      const ev = logEvent(line);
      for (const r of lr.subs) r.write(ev);
    }
  };
  child.stdout?.on('data', (c) => push('out', c));
  child.stderr?.on('data', (c) => push('err', c));
  child.on('error', (e) => push('err', `spawn failed: ${e instanceof Error ? e.message : String(e)}`));
  child.on('close', (code) => {
    let result: Record<string, unknown> | null = null;
    try { result = parseJsonLoose(lr.lines.filter((l) => l.stream === 'out').map((l) => l.text).join('\n')) as Record<string, unknown>; } catch { result = null; }
    if (lr.stopped) {
      rec.status = 'interrupted';
      rec.result = { ...(result ?? { ungoverned: false }), status: 'interrupted', detail: STOPPED_DETAIL };
    } else {
      const st = result?.status;
      // stdout 没解析出结果(输出被截断 / 混进非 JSON)时,先看产物目录里有没有本次写的终态
      const o = st === undefined ? outcomeFromOutDir(rec.outDir, runWindow(rec)) : null;
      if (o) { rec.status = o.status; rec.result = o.result; }
      else {
        rec.status = st === 'done' || st === 'planned' || st === 'blocked' || st === 'failed' ? st : 'failed';
        rec.result = result ?? { status: 'failed', ungoverned: false, detail: `Child process exited with code=${code ?? 'signal'} without producing a result` };
      }
    }
    rec.code = code;
    rec.endedAt = new Date().toISOString();
    if (typeof result?.outDir === 'string') rec.outDir = result.outDir;
    saveRecord(cfg, rec);
    const ev = resultEvent(rec);
    for (const r of lr.subs) { r.write(ev); r.end(); }
    lr.subs.clear();
    live.delete(runId);
  });
  return runId;
}

function stopRun(runId: string): boolean {
  const lr = live.get(runId);
  if (!lr?.child.pid) return false;
  lr.stopped = true;
  const pid = lr.child.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch { return false; }
  setTimeout(() => { if (live.has(runId)) { try { process.kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ } } }, 10_000).unref();
  return true;
}

function streamRun(req: IncomingMessage, res: ServerResponse, cfg: ConsoleConfig, runId: string): void {
  const lr = live.get(runId);
  const rec = lr ? lr.rec : effective(cfg, runId);
  if (!rec) { json(res, { error: `runId not found: ${runId}` }, 404); return; }
  res.writeHead(200, SSE_HEAD);
  res.write('event: reset\ndata: {}\n\n');
  for (const l of lr ? lr.lines : readLog(cfg, runId)) res.write(logEvent(l));
  if (!lr) {
    // 控制台重启过但进程还活着:没有新输出可跟,但不发 result、不断流(前端据此仍显示运行中);断开前每 20s 一个 ping
    if (rec.note && rec.status === 'running') {
      res.write(`event: note\ndata: ${JSON.stringify({ note: rec.note })}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      req.on('close', () => clearInterval(ping));
      return;
    }
    res.write(resultEvent(rec)); res.end(); return;
  }
  lr.subs.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => { lr.subs.delete(res); clearInterval(ping); });
}

/** 本次运行的产物目录:只认 archive/iter-runs/ 下(且不是控制台自己的 _console 记录)的真实路径 */
async function outDirOf(cfg: ConsoleConfig, rec: RunRecord): Promise<string | null> {
  if (!rec.outDir) return null;
  try {
    const root = await realpath(runsRoot(cfg));
    const d = await realpath(rec.outDir);
    const rel = relative(root, d);
    if (!rel || rel.startsWith('..') || rel.startsWith('_console')) return null;
    return d;
  } catch { return null; }
}

/** 运行目录里对看产物的人是噪音的目录:agent 独立 HOME(skill 图标、会话库)、Resumer 的 HOME/tmp、缓存、上一轮产物备份。
 *  在哪一层都跳过(制品 topic 每题工作区各有一份 logs/.home/),不占 TREE_CAP;只计数 */
export const NOISE_DIRS = new Set(['.home', '.resumer-home', '.resumer-tmp', '__pycache__', '.tmp', '.prev_artifact', 'node_modules', '.git', '.cache']);
async function listFiles(dir: string): Promise<{ entries: { path: string; size: number }[]; truncated: boolean; hidden: number }> {
  const entries: { path: string; size: number }[] = [];
  let hidden = 0;
  const countAll = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) { if (e.isDirectory()) await countAll(join(d, e.name)); else hidden++; if (hidden > 100_000) return; }
  };
  const walk = async (d: string): Promise<boolean> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory() && NOISE_DIRS.has(e.name)) { await countAll(full); continue; }
      if (e.isDirectory()) { if (!(await walk(full))) return false; }
      else if (e.isFile()) {
        entries.push({ path: relative(dir, full).split(sep).join('/'), size: (await stat(full)).size });
        if (entries.length >= TREE_CAP) return false;
      }
    }
    return true;
  };
  const complete = await walk(dir);
  return { entries, truncated: !complete, hidden };
}

const RUN_PATH = /^\/api\/iter\/run\/([^/?]+)(\/[a-z]+)?$/;

// ── 目录选择弹窗(open-dir-project):列出服务器上的目录,只列目录、不动文件。
// 默认从仓库根开始,上级可以一直走到 /,所有目录都能选(创建项目时才做校验,见 projects.ts dirAllowed)──

export interface FsFileEntry { name: string; path: string; size: number; mtimeMs: number; image: boolean }

/** 目录一层的普通文件(不含点开头),按名字序,上限 500;标出图片 */
/** 目录对话「文件」页:项目目录下某一层(sub = 相对项目目录;空 = 第一层)的子目录与文件。realpath 限定在项目目录内,
 *  点开头的与依赖 / 缓存目录不列;rel = 相对项目目录的路径(给 /api/file?root=dir 用) */
export const DIR_SKIP = new Set(['node_modules', '__pycache__', '.git', 'dist', '.venv', 'venv']);
export function listDirLevel(root: string, sub: string): { sub: string; dirs: Array<{ name: string; rel: string }>; files: Array<FsFileEntry & { rel: string }>; truncated: boolean } | { error: string } {
  const clean = sub.replace(/^\/+|\/+$/g, '');
  if (clean.split('/').some((x) => x === '..' || x === '.' || x.startsWith('.'))) return { error: 'Invalid subdirectory' };
  let base: string; let dir: string;
  try { base = realpathSync(root); dir = realpathSync(join(base, clean)); } catch { return { error: `Directory not found: ${clean}` }; }
  if (dir !== base && !dir.startsWith(base + sep)) return { error: 'Out of bounds' };
  if (!statSync(dir).isDirectory()) return { error: `Not a directory: ${clean}` };
  let entries: import('node:fs').Dirent[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)); } catch { /* 读不了就空 */ }
  const relOf = (n: string): string => (clean ? `${clean}/${n}` : n);
  const dirs = entries.filter((e) => e.isDirectory() && !DIR_SKIP.has(e.name)).slice(0, 500).map((e) => ({ name: e.name, rel: relOf(e.name) }));
  const fileEnts = entries.filter((e) => e.isFile());
  const files = fileEnts.slice(0, 500).map((e) => { const st = statSync(join(dir, e.name)); return { name: e.name, path: join(dir, e.name), rel: relOf(e.name), size: st.size, mtimeMs: st.mtimeMs, image: isImagePath(e.name) }; });
  return { sub: clean, dirs, files, truncated: fileEnts.length > 500 || dirs.length >= 500 };
}

export function listDirFiles(dir: string): { files: FsFileEntry[]; truncated: boolean } {
  let entries: import('node:fs').Dirent[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)); } catch { /* 读不了就给空列表 */ }
  return { files: entries.slice(0, 500).map((e) => { const st = statSync(join(dir, e.name)); return { name: e.name, path: join(dir, e.name), size: st.size, mtimeMs: st.mtimeMs, image: isImagePath(e.name) }; }), truncated: entries.length > 500 };
}

export function registerFsRoutes(): void {
  route('GET', /^\/api\/fs\/roots$/, async (_req, res, cfg) => {
    json(res, { default: cfg.repoRoot });
  });
  route('GET', /^\/api\/fs\/list$/, async (req, res, cfg) => {
    const asked = query(req, 'path') || cfg.repoRoot;
    let dir: string;
    try { dir = realpathSync(asked); } catch { json(res, { error: `Directory not found: ${asked}` }, 404); return; }
    if (!statSync(dir).isDirectory()) { json(res, { error: `Not a directory: ${asked}` }, 400); return; }
    let names: string[] = [];
    try { names = readdirSync(dir).filter((n) => { try { return statSync(join(dir, n)).isDirectory(); } catch { return false; } }); } catch { /* 读不了就给空列表 */ }
    const dirs = names.filter((n) => !n.startsWith('.')).sort().slice(0, 500).map((n) => ({ name: n, path: join(dir, n) }));
    // files=1:同一层的普通文件也列出来(目录对话右栏「项目目录」用;标出图片好排缩略图)。不递归,上限 500
    if (query(req, 'files') === '1') {
      const l = listDirFiles(dir);
      json(res, { path: dir, parent: dir === '/' ? null : dirname(dir), dirs, files: l.files, truncated: names.length > 500 || l.truncated });
      return;
    }
    json(res, {
      path: dir,
      parent: dir === '/' ? null : dirname(dir),
      dirs, truncated: names.length > 500,
    });
  });
}

// 代详情缓存:loader 要 cfg(repoRoot),进程内各配置各一份(测试里会起多个 server)
const evoGenCaches = new WeakMap<ConsoleConfig, EvoGenCache>();
function evoGens(cfg: ConsoleConfig): EvoGenCache {
  let c = evoGenCaches.get(cfg);
  if (!c) {
    c = createEvoGenCache((outDir, gen) => iterCli(cfg, ['evogen', '--run-dir', outDir, '--gen', gen]), { log: (m) => console.warn(`[iter] ${m}`) });
    evoGenCaches.set(cfg, c);
  }
  return c;
}

/** 结果页数据预热(registerIterRoutes 里赋值;/progress 被请求时调用) */
let prewarmFinal: (cfg: ConsoleConfig, outDir: string) => void = () => undefined;
let prewarmFinalAwait: (cfg: ConsoleConfig, outDir: string) => Promise<unknown> = async () => undefined;

export function registerIterRoutes(): void {
  const listCache = new Map<string, { at: number; v: unknown }>(); const listInflight = new Map<string, Promise<unknown>>();
  route('GET', /^\/api\/iter\/list$/, async (req, res, cfg) => {
    const dir = query(req, 'dir');
    json(res, await swr(listCache, listInflight, dir ?? '', () => iterCli(cfg, ['list', '--json', ...(dir ? ['--dir', dir] : [])])));
  });
  // suggest 一次一个 CLI 子进程(约 1.6 秒):同一 (目录, 意图) 1 分钟内复用,并发只跑一次
  const sugCache = new Map<string, { at: number; v: unknown }>(); const sugInflight = new Map<string, Promise<unknown>>();
  route('GET', /^\/api\/iter\/suggest$/, async (req, res, cfg) => {
    const dir = query(req, 'dir'); const intent = query(req, 'intent');
    const k = `${dir}\u0000${intent}`;
    const hit = sugCache.get(k);
    if (hit && Date.now() - hit.at < 60_000) { json(res, hit.v); return; }
    let p = sugInflight.get(k);
    if (!p) {
      p = iterCli(cfg, ['suggest', '--intent', intent, '--json', ...(dir ? ['--dir', dir] : [])])
        .then((v) => { sugCache.set(k, { at: Date.now(), v }); if (sugCache.size > 200) sugCache.delete(sugCache.keys().next().value as string); return v; })
        .finally(() => sugInflight.delete(k));
      sugInflight.set(k, p);
    }
    json(res, await p);
  });
  // 图按 (dir|iter) 缓存:过期即回、后台刷新(不缓存就是一个 CLI 子进程 / 次)
  route('GET', /^\/api\/iter\/graph$/, async (req, res, cfg) => {
    const ref = query(req, 'iter');
    const dir = query(req, 'dir');
    if (!ref) { json(res, { error: 'Missing iter parameter' }, 400); return; }
    try {
      json(res, await iterGraph(cfg, ref, dir || undefined));
    } catch (e) {
      json(res, { error: `Invalid iter or not found: ${e instanceof Error ? e.message : String(e)}` }, 404);
    }
  });
  route('GET', /^\/api\/iter\/show$/, async (req, res, cfg) => {
    const ref = query(req, 'iter');
    if (!ref) { json(res, { error: 'Missing iter parameter' }, 400); return; }
    try { json(res, await iterShow(cfg, ref, query(req, 'dir') || undefined)); } catch (e) {
      json(res, { error: `Invalid iter or not found: ${e instanceof Error ? e.message : String(e)}` }, 404);
    }
  });
  route('GET', /^\/api\/iter\/slot$/, async (req, res, cfg) => {
    const issueId = query(req, 'issueId');
    if (!issueId) { json(res, { error: 'Missing issueId' }, 400); return; }
    const slot = await readSlot(cfg.archiveRoot, issueId);
    // 最近一次运行的状态随槽位一起回:前端在运行流连上之前就知道它跑完没有(否则打开跑完的对话会先闪一下「运行中」)
    const runStatus = slot.runId && RUN_ID.test(slot.runId) ? effective(cfg, slot.runId)?.status ?? null : null;
    if (!slot.id) { json(res, { slot, iter: null, graph: null, runStatus }); return; }
    // 图随槽位一起回(并行取),前端不必拿到槽位后再串行请求一次 /iter/graph
    const [iter, graph] = await Promise.all([iterShow(cfg, slot.id).catch(() => null), iterGraph(cfg, slot.id).catch(() => null)]);
    json(res, { slot, iter, graph, runStatus });
  });
  route('POST', /^\/api\/iter\/slot$/, async (req, res, cfg) => {
    const b = await jsonBody(req);
    const issueId = String(b.issueId ?? '');
    if (!issueId) { json(res, { error: 'Missing issueId' }, 400); return; }
    const slot = await readSlot(cfg.archiveRoot, issueId);
    // 只认 iter 声明过的字段;载入 / 卸载 / 记 runId 分开改
    let values = slot.values;
    if (b.values && typeof b.values === 'object') {
      const defs = slot.id ? (await iterShow(cfg, slot.id)).inputs : [];
      const known = new Set(defs.map((x) => x.id));
      values = {
        ...slot.values,
        ...Object.fromEntries(
          Object.entries(b.values as Record<string, unknown>)
            .filter(([k, v]) => known.has(k) && (typeof v === 'string' || typeof v === 'number'))
            .map(([k, v]) => [k, String(v)] as const),
        ),
      };
    }
    const nextId = b.id === undefined ? slot.id : (typeof b.id === 'string' && b.id ? b.id : null);
    // 种子模式:先 seed init(已存在复用)再把新 iter 载入槽位;失败 400,槽位不动
    let seeded: { graphFile: string; wrapperFile: string; reused: boolean } | null = null;
    if (b.seed && typeof b.seed === 'object' && nextId) {
      const sd = b.seed as Record<string, unknown>;
      const artifact = String(sd.artifact ?? '').trim(); const goal = String(sd.goal ?? '').trim();
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(artifact) || !goal) { json(res, { error: 'seed requires artifact (kebab-case) and goal' }, 400); return; }
      if (!SAFE_ITER_NAME.test(nextId)) { json(res, { error: 'Invalid iter name' }, 400); return; }
      try {
        const r = await iterCli(cfg, ['seed', 'init', '--topic', String(sd.topic ?? 'artifact'), '--artifact', artifact, '--goal', goal, '--name', nextId, '--json']) as { ok: boolean; name?: string; reused?: boolean; graphFile?: string; wrapperFile?: string };
        if (!r.ok || !r.name) { json(res, { error: 'seed init failed', }, 400); return; }
        seeded = { graphFile: r.graphFile!, wrapperFile: r.wrapperFile!, reused: !!r.reused };
      } catch (e) {
        const msg = e instanceof Error ? String((e as { stderr?: string }).stderr ?? e.message).trim().split('\n').pop() : String(e);
        json(res, { error: msg || 'seed init failed' }, 400); return;
      }
    }
    const idChanged = (b.id !== undefined || seeded) && nextId !== slot.id;
    let instancePath = slot.instancePath ?? null;
    let baseCoreHash = slot.baseCoreHash ?? null;
    if (idChanged) {
      removeInstance(slot.instancePath);   // 换/卸载前先清旧实例
      instancePath = null; baseCoreHash = null;
      if (nextId) {
        const dir = (await dirProjectOf(cfg, issueId))?.dir;
        const inst = createInstance(cfg, issueId, nextId, dir);
        if (inst) { instancePath = inst.instancePath; baseCoreHash = inst.baseCoreHash; }
      }
    }
    const next = writeSlot(cfg.archiveRoot, issueId, {
      id: nextId,
      values: idChanged ? {} : values,
      runId: b.runId === undefined ? slot.runId : (typeof b.runId === 'string' ? b.runId : null),
      instancePath, baseCoreHash,
      updatedAt: '',
    });
    json(res, seeded ? { ...next, seeded } : next);
  });
  // 这个对话里跑过的 iter 运行(旧的在前):对话里的运行卡片、右栏「第 k 次」用
  route('GET', /^\/api\/iter\/runs$/, async (req, res, cfg) => {
    const issueId = query(req, 'issueId');
    if (!issueId) { json(res, { error: 'Missing issueId' }, 400); return; }
    const slot = await readSlot(cfg.archiveRoot, issueId);
    const ids = [...new Set([...(slot.runs ?? []), ...(slot.runId && slot.runId !== issueId ? [slot.runId] : [])])];
    const recs = ids.map((id) => effective(cfg, id)).filter((r): r is RunRecord => !!r);
    json(res, { runs: recs.map((r) => summarizeRun(r)) });
    // 对话里跑完的进化:右栏「第 k 次」切过去时结果页要 evofinal(冷启动 2–3 秒),这里后台按顺序先算好(已缓存的不再跑)
    void (async () => {
      for (const r of recs) {
        if (r.status === 'running') continue;
        const d = await outDirOf(cfg, r).catch(() => null);
        if (d && existsSync(join(d, 'final.json'))) await prewarmFinalAwait(cfg, d);
      }
    })().catch(() => undefined);
  });
  // 实例是否改过(卸载时前端据此:未改直接卸载,改过则问是否沉淀)
  route('GET', /^\/api\/iter\/instance\/status$/, async (req, res, cfg) => {
    const issueId = query(req, 'issueId');
    if (!issueId) { json(res, { error: 'Missing issueId' }, 400); return; }
    const slot = await readSlot(cfg.archiveRoot, issueId);
    json(res, { id: slot.id, instancePath: slot.instancePath ?? null, modified: instanceModified(slot) });
  });
  // 沉淀:改过的实例存成 iters/<name>.iter.json(新模版,与 gepa/dgm 并列),清实例与槽位
  route('POST', /^\/api\/iter\/instance\/settle$/, async (req, res, cfg) => {
    const b = await jsonBody(req);
    const issueId = String(b.issueId ?? '');
    const name = String(b.name ?? '').trim();
    if (!issueId) { json(res, { error: 'Missing issueId' }, 400); return; }
    if (!SAFE_ITER_NAME.test(name)) { json(res, { error: 'Name must use lowercase letters/digits/hyphens (kebab-case), e.g. my-gepa-v2' }, 400); return; }
    const slot = await readSlot(cfg.archiveRoot, issueId);
    if (!slot.id || !slot.instancePath) { json(res, { error: 'There is no instance to save' }, 400); return; }
    const target = join(cfg.repoRoot, 'iters', `${name}.iter.json`);
    if (existsSync(target)) { json(res, { error: `An iter named ${name} already exists; choose another name` }, 409); return; }
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(slot.instancePath, 'utf8')); }
    catch (e) { json(res, { error: `Cannot read the instance: ${e instanceof Error ? e.message : String(e)}` }, 400); return; }
    // 名字作为新 iter 的 id
    if (raw && typeof raw === 'object') {
      const meta = (raw as Record<string, unknown>).meta;
      if (meta && typeof meta === 'object') (meta as Record<string, unknown>).id = name;
    }
    const v = validateIter(raw);
    if (!v.ok) { json(res, { error: `Invalid instance, cannot save:\n${v.errors.map((e) => `  ${e.path} ${e.message}`).join('\n')}` }, 400); return; }
    mkdirSync(join(cfg.repoRoot, 'iters'), { recursive: true });
    writeFileSync(target, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    removeInstance(slot.instancePath);
    writeSlot(cfg.archiveRoot, issueId, { id: null, values: {}, runId: null, instancePath: null, baseCoreHash: null, updatedAt: '' });
    json(res, { ok: true, id: name, path: target, message: `Saved as iters/${name}.iter.json` });
  });
  route('POST', /^\/api\/iter\/run$/, async (req, res, cfg) => {
    const b = await jsonBody(req);
    const body = toBody(b);
    if (!body.iter) { json(res, { error: 'Missing iter' }, 400); return; }
    const inputs = b.inputs && typeof b.inputs === 'object' ? Object.fromEntries(Object.entries(b.inputs as Record<string, unknown>).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => [k, String(v)])) : undefined;
    // 目录对话里的默认代码管线:交给现有 S1 流水线(排队 / 停止 / 续跑 / 进度 / Diff 全是现成的)
    const issueId = typeof b.issueId === 'string' ? b.issueId : '';
    const chatSlot = issueId ? await readSlot(cfg.archiveRoot, issueId) : null;
    // 字段以表单提交为准,没带就用槽位里存的(含智能体回填的)
    const slotValues: Record<string, string> = { ...(chatSlot?.values ?? {}), ...(inputs ?? {}) };
    const show = await iterShow(cfg, body.iter).catch(() => null);
    // 进化器(role=evolve):走通用 evo iter run(策略 = evolver),但产物目录按本次 runId 启动即定,
    // 代条 / 代表 / 代详情都读 archive/iter-runs/<runId>/{progress.json, gens/};续跑沿用同一目录
    if (show?.role === 'evolve' && body.live) {
      const chatDir = issueId ? (await dirProjectOf(cfg, issueId))?.dir : undefined;
      const v = { ...slotValues };
      if (chatDir) for (const d of show.inputs) if (d.kind === 'path' && v[d.id] && !isAbsolute(String(v[d.id]))) v[d.id] = resolve(chatDir, String(v[d.id]));
      const { args: args2, missing: missing2 } = inputArgs(show.inputs, v);
      if (missing2.length) { json(res, { error: `Missing required fields: ${missing2.join(';')}` }, 400); return; }
      const outDir = join(runsRoot(cfg), `evo-${Date.now().toString(36)}-${++evoSeq}`);
      let rid: string;
      try { rid = startIterRun(cfg, { iter: body.iter, ...(chatDir ? { dir: chatDir } : {}), args: [...args2, ...body.args], live: true, allowUngoverned: true, outDir }); }
      catch (e) { if (e instanceof RouteBusy) { json(res, { error: e.message }, 409); return; } throw e; }
      if (issueId) writeSlot(cfg.archiveRoot, issueId, { id: body.iter, values: v, runId: rid, instancePath: null, baseCoreHash: null, updatedAt: '' });
      json(res, { runId: rid });
      return;
    }
    // 其它 iter(含目录对话里的默认代码管线 macro-loop:开源版没有 S1 流水线可转交,与别的 iter 一样走通用 iter 运行):
    // 字段 → 参数,缺必填拒;记进槽位
    const defs = (await iterShow(cfg, body.iter)).inputs;
    // 目录对话里:path 类字段若是相对路径,按打开的目录解析成绝对路径(gepa_bridge 等按 cwd=repoRoot 跑,相对路径会找不到文件)
    const chatDir = issueId ? (await dirProjectOf(cfg, issueId))?.dir : undefined;
    if (chatDir) {
      for (const d of defs) {
        const val = slotValues[d.id];
        if ((d.kind === 'path') && val && !isAbsolute(val)) slotValues[d.id] = resolve(chatDir, val);
      }
      if (!body.dir) body.dir = chatDir;
    }
    const { args, missing } = inputArgs(defs, slotValues);
    if (missing.length) { json(res, { error: `Missing required fields: ${missing.join('; ')}` }, 400); return; }
    // 有对话实例(且就是当前载入的这个 iter)就跑实例文件 —— 对话里改过的门禁/编排/prompt/skill/预算生效;否则跑基线模版
    const runRef = chatSlot ? iterRunRef(chatSlot, body.iter) : body.iter;
    let runId: string;
    try { runId = startIterRun(cfg, { ...body, iter: runRef, args: [...args, ...body.args] }); }
    catch (e) { if (e instanceof RouteBusy) { json(res, { error: e.message }, 409); return; } throw e; }
    if (issueId) writeSlot(cfg.archiveRoot, issueId, { id: body.iter, values: slotValues, runId, instancePath: chatSlot?.instancePath ?? null, baseCoreHash: chatSlot?.baseCoreHash ?? null, updatedAt: '' });
    json(res, { runId });
  });
  // ── 进化器:进度 / 代详情 / 固化 ──
  const EVO_GEN_PATH = /^\/api\/iter\/run\/([^/?]+)\/evo\/gen$/;
  // /progress 并入上面通用 RUN_PATH 处理器(路由表先匹配先得,不能单独注册一条 RUN_PATH GET)
  route('GET', EVO_GEN_PATH, async (req, res, cfg, m) => {
    const runId = decodeURIComponent(m[1]!);
    if (!RUN_ID.test(runId)) { json(res, { error: 'Invalid runId' }, 400); return; }
    const gen = query(req, 'gen');
    if (!/^gen-\d+$/.test(gen)) { json(res, { error: 'gen must look like gen-3' }, 400); return; }
    const rec = effective(cfg, runId);
    const outDir = rec ? await outDirOf(cfg, rec) : null;
    if (!outDir) { json(res, { error: 'This run has no artifact directory' }, 404); return; }
    try {
      json(res, await evoGens(cfg).get(outDir, gen));
    } catch (e) { json(res, { error: `evogen failed: ${e instanceof Error ? (e.message.split('\n').slice(-3).join(' ') || e.message) : String(e)}` }, 500); }
  });
  // 结果页(终选卡):终选 vs gen-0、test 逐题产物、谱系与累计改动;按 final.json / final_test.json 的 mtime 缓存
  const finalCache = new Map<string, { key: string; v: unknown }>();
  const finalInflight = new Map<string, Promise<unknown>>();
  // 一次 evofinal 是一个 CLI 子进程(冷启动 1–3 秒):同一目录并发只跑一次
  const evoFinalOf = (cfg: ConsoleConfig, outDir: string): Promise<unknown> => {
    const mt = (f: string): number => { try { return statSync(join(outDir, f)).mtimeMs; } catch { return 0; } };
    const key = `${mt('final.json')}|${mt('final_test.json')}|${mt('progress.json')}`;
    const hit = finalCache.get(outDir);
    if (hit && hit.key === key) return Promise.resolve(hit.v);
    const k = `${outDir}\u0000${key}`;
    let p = finalInflight.get(k);
    if (!p) {
      p = iterCli(cfg, ['evofinal', '--run-dir', outDir]).then((v) => {
        finalCache.set(outDir, { key, v }); if (finalCache.size > 100) finalCache.delete(finalCache.keys().next().value as string);
        return v;
      }).finally(() => finalInflight.delete(k));
      finalInflight.set(k, p);
    }
    return p;
  };
  prewarmFinal = (cfg, outDir) => { if (existsSync(join(outDir, 'final.json'))) void evoFinalOf(cfg, outDir).catch(() => undefined); };
  prewarmFinalAwait = (cfg, outDir) => evoFinalOf(cfg, outDir).catch(() => undefined);
  route('GET', /^\/api\/iter\/run\/([^/?]+)\/evo\/final$/, async (_req, res, cfg, m) => {
    const runId = decodeURIComponent(m[1]!);
    if (!RUN_ID.test(runId)) { json(res, { error: 'Invalid runId' }, 400); return; }
    const rec = effective(cfg, runId);
    const outDir = rec ? await outDirOf(cfg, rec) : null;
    if (!outDir) { json(res, { error: 'This run has no artifact directory' }, 404); return; }
    try { json(res, await evoFinalOf(cfg, outDir)); }
    catch (e) { json(res, { error: `evofinal failed: ${e instanceof Error ? (e.message.split('\n').slice(-3).join(' ') || e.message) : String(e)}` }, 500); }
  });
  route('POST', /^\/api\/iter\/evolve\/settle$/, async (req, res, cfg) => {
    const b = await jsonBody(req);
    const runId = String(b.runId ?? ''); const name = String(b.name ?? '').trim();
    if (!RUN_ID.test(runId)) { json(res, { error: 'Invalid runId' }, 400); return; }
    if (!SAFE_ITER_NAME.test(name)) { json(res, { error: 'Name must use lowercase letters/digits/hyphens (kebab-case), e.g. my-seed-v2' }, 400); return; }
    const rec = effective(cfg, runId);
    const outDir = rec ? await outDirOf(cfg, rec) : null;
    if (!outDir) { json(res, { error: 'This run has no artifact directory' }, 404); return; }
    try {
      const r = await iterCli(cfg, ['evosettle', '--run-dir', outDir, '--name', name]) as { ok: boolean; id?: string; path?: string; graphPath?: string; gen?: string; seed?: string; error?: string };
      if (!r.ok) { json(res, { ok: false, error: r.error ?? 'Failed to pin' }, 409); return; }
      json(res, { ...r, message: `Pinned as iters/${r.id}.iter.json (graph file ${r.graphPath})` });
    } catch (e) {
      // CLI 对失败退出码 1,stderr 末行是原因
      const msg = e instanceof Error ? String((e as { stderr?: string }).stderr ?? e.message).trim().split('\n').pop() : String(e);
      json(res, { ok: false, error: msg || 'Failed to pin' }, 409);
    }
  });
  route('GET', RUN_PATH, async (req, res, cfg, m) => {
    const runId = decodeURIComponent(m[1]!);
    if (!RUN_ID.test(runId)) { json(res, { error: 'Invalid runId' }, 400); return; }
    const sub = m[2] ?? '';
    if (sub === '/stream') { streamRun(req, res, cfg, runId); return; }
    const rec = effective(cfg, runId);
    if (!rec) { json(res, { error: `runId not found: ${runId}` }, 404); return; }
    if (sub === '') { json(res, rec); return; }
    const outDir = await outDirOf(cfg, rec);
    // 进化器进度快照(<outDir>/progress.json,进化器原子写);没有产物目录 / 还没写 = null
    if (sub === '/progress') {
      const f = outDir && join(outDir, 'progress.json');
      if (!f || !existsSync(f)) { json(res, null); return; }
      // 人看进度时多半接着点代详情:后台把已入档的代先算好(一次一个)
      void evoGens(cfg).prewarm(outDir!);
      prewarmFinal(cfg, outDir!);   // 跑完的进化:结果页数据也先算好
      try { json(res, JSON.parse(readFileSync(f, 'utf8'))); } catch { json(res, null); }
      return;
    }
    // 单次运行逐节点进度(<outDir>/steps.jsonl,graph-interp 写);没有 = null
    if (sub === '/steps') {
      const f = outDir && join(outDir, 'steps.jsonl');
      if (!f || !existsSync(f)) { json(res, null); return; }
      try { json(res, foldSteps(readFileSync(f, 'utf8'))); } catch { json(res, null); }
      return;
    }
    if (sub === '/tree') { json(res, outDir ? { outDir, ...(await listFiles(outDir)) } : { outDir: null, entries: [], truncated: false, hidden: 0 }); return; }
    if (sub === '/file') {
      if (!outDir) { json(res, { error: 'This run has no artifact directory' }, 404); return; }
      const rel = query(req, 'path');
      try {
        const target = await realpath(resolve(outDir, rel));
        if (!target.startsWith(outDir + sep)) { json(res, { error: 'Path out of bounds' }, 400); return; }
        // raw=1:图片(产物 compare.png 等)按原始字节返回,给网页缩略图 / 大图
        if (query(req, 'raw') === '1' && isImagePath(target) && serveImage(res, target, (await stat(target)).size)) return;
        // raw=1 的 html 产物(html 幻灯片等):CSP sandbox 让它跑在不透明源里,碰不到控制台的接口与存储;前端再套一层 iframe sandbox
        if (query(req, 'raw') === '1' && /\.html?$/i.test(target)) {
          const buf = await readFile(target);
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': 'sandbox allow-scripts', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
          res.end(buf); return;
        }
        // 文档按页预览(pptx 产物等):pages=1 页列表,page=N 第 N 页
        if ((query(req, 'page') || query(req, 'pages')) && isPageDoc(target)) {
          await pageDocResponse({ res, cfg, abs: target, page: query(req, 'page') || null, pages: !!query(req, 'pages'), srcBase: (n) => `/api/iter/run/${encodeURIComponent(runId)}/file?path=${encodeURIComponent(rel)}&page=${n}` });
          return;
        }
        const buf = await readFile(target);
        json(res, { text: buf.subarray(0, FILE_CAP).toString('utf8'), truncated: buf.length > FILE_CAP });
      } catch { json(res, { error: `File not found: ${rel}` }, 404); }
      return;
    }
    json(res, { error: 'No such path' }, 404);
  });
  route('POST', RUN_PATH, async (_req, res, cfg, m) => {
    const runId = decodeURIComponent(m[1]!);
    if (!RUN_ID.test(runId)) { json(res, { error: 'Invalid runId' }, 400); return; }
    const sub = m[2] ?? '';
    if (sub === '/stop') {
      const ok = stopRun(runId);
      json(res, { ok, message: ok ? `Stopped ${runId}` : `${runId} is not running` });
      return;
    }
    if (sub === '/resume') {
      const rec = effective(cfg, runId);
      if (!rec) { json(res, { error: `runId not found: ${runId}` }, 404); return; }
      if (live.has(runId)) { json(res, { error: 'Still running; no resume needed' }, 409); return; }
      const { iter, dir, args, live: isLive, allowUngoverned, outDir } = rec;
      // 进化器续跑:目录被清了就不能续(进化器从磁盘续代)
      if (outDir && !existsSync(outDir)) { json(res, { error: `Resuming requires the original artifact directory: ${outDir} no longer exists` }, 400); return; }
      let newId: string;
      try { newId = startIterRun(cfg, { iter, ...(dir ? { dir } : {}), args, live: isLive, allowUngoverned, ...(outDir ? { outDir } : {}) }, rec.runId, rec); }
      catch (e) { if (e instanceof RouteBusy) { json(res, { error: e.message }, 409); return; } throw e; }
      json(res, { runId: newId });
      return;
    }
    json(res, { error: 'No such path' }, 404);
  });
}

/** 每轮附给决策 agent 的[Current run]:槽位里的 runId → 状态 / 产物目录 / 日志 / 续跑命令(decide 的上下文拼在 iterContextPrompt 后面) */
export async function runContextPrompt(cfg: ConsoleConfig, issueId: string): Promise<string> {
  const s = await readSlot(cfg.archiveRoot, issueId);
  if (!s.runId) return '';
  const rec = effective(cfg, s.runId);
  if (!rec) return '';
  const status = rec.status === 'running' ? (rec.note ? 'Running (console restarted; output not tracked)' : 'Running') : rec.status === 'interrupted' ? 'Interrupted' : rec.status === 'done' ? 'Completed' : rec.status;
  const outDir = rec.outDir ?? null;
  const lines = [
    `[Current run]runId=${rec.runId} · Status: ${status}`,
    outDir ? `Artifact directory: ${outDir} (artifacts are under artifact/; the evolver also has gens/ and progress.json)` : 'Artifact directory: (none for this run)',
    `Console log: ${join(runsRoot(cfg), '_console', rec.runId, 'console.jsonl')}`,
  ];
  if (outDir && existsSync(join(outDir, 'progress.json'))) {
    const p = await readJsonSafe<{ gen?: string; phase?: string; final?: string }>(join(outDir, 'progress.json'));
    if (p) lines.push(`Evolution progress: ${p.gen ?? '-'} · phase ${p.phase ?? '-'}${p.final ? ` · final pick ${p.final}` : ''}`);
  }
  if (rec.status !== 'done') {
    const base = cfg.port && cfg.port > 0 ? `http://127.0.0.1:${cfg.port}` : 'http://127.0.0.1:<console-port>';
    lines.push(`Resume: curl -s -X POST ${base}/api/iter/run/${rec.runId}/resume; Stop: curl -s -X POST ${base}/api/iter/run/${rec.runId}/stop`);
  }
  lines.push('When the user asks about run status / why it failed / where the artifacts are, read the two directories above directly (read-only; do not modify artifacts).');
  return lines.join('\n');
}
