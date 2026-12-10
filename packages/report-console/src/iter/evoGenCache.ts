// 进化器代详情(evogen CLI,每次约 1.7 s)的缓存与后台预热。
// 已入档的代(gens/<gen>/entry.json 存在)文件不再变:按 entry.json 的 mtime 做键永久缓存(有上限);
// 还在跑的代短缓存。同一个键的并发请求与预热共用一个 Promise,不会重复起 CLI。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type EvoGenLoader = (outDir: string, gen: string) => Promise<unknown>;

export interface EvoGenCache {
  get: (outDir: string, gen: string) => Promise<unknown>;
  /** 后台串行算完这个产物目录下所有已入档、还没缓存的代;同一目录预热中不重复排队 */
  prewarm: (outDir: string) => Promise<void>;
}

const GEN = /^gen-\d+$/;

const mtime = (p: string): number => { try { return statSync(p).mtimeMs; } catch { return 0; } };

/**
 * 已入档的代的缓存键:evogen 读这一代目录下的文件(entry / eval / 审计 / 笔记…)和运行级的 final.json、final_test.json
 * (终选那代的 test 结果是入档之后才写的),所以键取这些文件 mtime 的最大值,任何一个改了都重取。
 */
function settledKey(outDir: string, gen: string): string | null {
  const gd = join(outDir, 'gens', gen);
  if (!existsSync(join(gd, 'entry.json'))) return null;
  let m = Math.max(mtime(join(outDir, 'final.json')), mtime(join(outDir, 'final_test.json')));
  for (const f of readdirSync(gd)) m = Math.max(m, mtime(join(gd, f)));
  return `${outDir}\u0000${gen}\u0000${m}`;
}

export function createEvoGenCache(load: EvoGenLoader, opts: { cap?: number; runningMs?: number; log?: (msg: string) => void } = {}): EvoGenCache {
  const cap = opts.cap ?? 300;
  const runningMs = opts.runningMs ?? 10_000;
  const settled = new Map<string, unknown>();                       // 插入序 = 淘汰序
  const running = new Map<string, { at: number; v: unknown }>();
  const inflight = new Map<string, Promise<unknown>>();
  const warming = new Set<string>();

  const once = (key: string, outDir: string, gen: string, done: (v: unknown) => void): Promise<unknown> => {
    const p0 = inflight.get(key);
    if (p0) return p0;
    const p = load(outDir, gen).then((v) => { done(v); return v; }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  const get = (outDir: string, gen: string): Promise<unknown> => {
    const sk = settledKey(outDir, gen);
    if (sk) {
      if (settled.has(sk)) return Promise.resolve(settled.get(sk));
      return once(sk, outDir, gen, (v) => {
        settled.set(sk, v);
        while (settled.size > cap) settled.delete(settled.keys().next().value as string);
      });
    }
    const rk = `${outDir}\u0000${gen}\u0000running`;
    const hit = running.get(rk);
    if (hit && Date.now() - hit.at < runningMs) return Promise.resolve(hit.v);
    return once(rk, outDir, gen, (v) => running.set(rk, { at: Date.now(), v }));
  };

  const prewarm = async (outDir: string): Promise<void> => {
    if (warming.has(outDir)) return;
    warming.add(outDir);
    try {
      const gensDir = join(outDir, 'gens');
      const gens = existsSync(gensDir) ? readdirSync(gensDir).filter((g) => GEN.test(g)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))) : [];
      for (const g of gens) {
        const sk = settledKey(outDir, g);
        if (!sk || settled.has(sk)) continue;
        try { await get(outDir, g); } catch (e) { opts.log?.(`evogen warm-up failed ${outDir} ${g}: ${e instanceof Error ? e.message.split('\n').pop() : String(e)}`); }
      }
    } finally { warming.delete(outDir); }
  };

  return { get, prewarm };
}
