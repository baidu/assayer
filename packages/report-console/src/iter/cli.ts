// 调 orchestrator-cli 的 iter 子命令(沿用本仓约定:spawn `npx tsx packages/orchestrator-cli/src/cli.ts`,cwd=repoRoot)。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ConsoleConfig } from '../config.js';

const exec = promisify(execFile);
export const CLI = ['tsx', 'packages/orchestrator-cli/src/cli.ts', 'iter'];

/** 宽松解析 CLI 输出:整段优先(graph 是多行 pretty JSON),否则回退到最后一行(list/suggest/run --json)。 */
export function parseJsonLoose(s: string): unknown {
  const t = s.trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const lines = t.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]!); } catch { /* keep scanning */ }
  }
  throw new Error(`iter CLI output is not JSON: ${t.slice(0, 200)}`);
}

export async function iterCli(cfg: ConsoleConfig, args: string[]): Promise<unknown> {
  const { stdout } = await exec('npx', [...CLI, ...args], { cwd: cfg.repoRoot, maxBuffer: 64 * 1024 * 1024, env: process.env });
  return parseJsonLoose(stdout);
}


export interface IterInputView { id: string; label: string; kind: string; required?: boolean; default?: string | number; detect?: string; flag?: string }
export interface IterStepView { id: string; label: string; note?: string; segs?: string[] }
export interface IterShow { id: string; name: string; description?: string; intents: string[]; nameEn?: string; descriptionEn?: string; intentsEn?: string[]; artifactClass: string; strategy: string; ungoverned: boolean; role?: 'use' | 'evolve'; loadable?: boolean; panels?: string[]; inputs: IterInputView[]; loop?: IterStepView[] }

/**
 * 过期即回、后台刷新(stale-while-revalidate):有缓存就立刻回(页面刷新不再等 CLI 子进程 1–2 秒),
 * 超过 freshMs 的在后台重拉,所以文件改了最多 freshMs 后生效;没缓存才等第一次加载,同一个 key 的并发加载共用一个 Promise。
 */
export function swr<K, V>(map: Map<K, { at: number; v: V }>, inflight: Map<K, Promise<V>>, key: K, load: () => Promise<V>, freshMs = 60_000): Promise<V> {
  const hit = map.get(key);
  if (hit) {
    if (Date.now() - hit.at >= freshMs && !inflight.has(key)) void load().then((v) => map.set(key, { at: Date.now(), v })).catch(() => undefined);
    return Promise.resolve(hit.v);
  }
  const running = inflight.get(key);
  if (running) return running;
  const p = load().then((v) => { map.set(key, { at: Date.now(), v }); return v; }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
const graphCache = new Map<string, { at: number; v: unknown }>();
const graphInflight = new Map<string, Promise<unknown>>();
/** iter 的图(GraphView);按 (dir|iter) 缓存,过期即回、后台刷新。/iter/graph 与 /iter/slot 共用 */
export function iterGraph(cfg: ConsoleConfig, ref: string, dir?: string): Promise<unknown> {
  return swr(graphCache, graphInflight, `${dir ?? ''}\u0000${ref}`, () => iterCli(cfg, ['graph', '--iter', ref, ...(dir ? ['--dir', dir] : [])]));
}

/**
 * 启动预热:槽位里载入过的 iter 依次取一遍 show + graph(每个冷请求起一次 CLI 约 1.7 s),
 * 控制台重启后第一次打开对话不再等。一次一个,失败只记日志。返回实际预热的 id。
 */
export async function prewarmIters(cfg: ConsoleConfig, ids: Iterable<string>, log: (m: string) => void = () => undefined): Promise<string[]> {
  const done: string[] = [];
  for (const id of new Set(ids)) {
    try { await iterShow(cfg, id); await iterGraph(cfg, id); done.push(id); } catch (e) { log(`Warm-up of ${id} failed: ${e instanceof Error ? e.message.split('\n').pop() : String(e)}`); }
  }
  return done;
}

const showCache = new Map<string, { at: number; v: IterShow }>();
const showInflight = new Map<string, Promise<IterShow>>();
/** iter 的 meta + 策略 + inputs;按 id 缓存,过期即回、后台刷新(文件改了一分钟内生效) */
export async function iterShow(cfg: ConsoleConfig, id: string, dir?: string): Promise<IterShow> {
  const key = `${dir ?? ''}\u0000${id}`;
  return swr(showCache, showInflight, key, () => iterCli(cfg, ['show', '--iter', id, '--json', ...(dir ? ['--dir', dir] : [])]) as Promise<IterShow>);
}
