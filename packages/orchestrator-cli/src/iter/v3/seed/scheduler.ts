// 评测调度器:题集冻结校验、holdout 放行、并发上限、
// 流水线接续(上一次跑只剩 ≤ tail 题时起下一次)、每条路线同时一个实验的锁。单题怎么跑由注入的 runCase 决定
// (SWE 实验里 = scripts/iter/seed/batch.sh 的单题 worker:prep → 种子图 → 判分(退避重判)→ 审计 → 回收)。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';

export interface RunSpec { exp: string; ids: string[]; /** 题集 id 列表文件的 sha256(冻结校验) */ sha256?: string; /** 题集是 holdout:只有 final=true 才放行 */ holdout?: boolean }
export interface SchedulerOpts {
  conc: number; tail: number; final?: boolean;
  runCase: (exp: string, id: string) => Promise<void>;
  log?: (msg: string) => void;
  /** 每条路线同时一个实验:锁文件路径(已被别的活进程占用则拒跑) */
  lockPath?: string;
}

export function sha256OfIds(text: string): string { return createHash('sha256').update(text).digest('hex'); }
export function loadIds(path: string, expectSha?: string): string[] {
  const text = readFileSync(path, 'utf8');
  if (expectSha && sha256OfIds(text) !== expectSha) throw new Error(`sha256 of id list ${path} does not match the frozen value; refusing to run`);
  return text.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** 路线锁:写入本进程 pid;已有锁且持有进程还活着 → 拒跑。返回释放函数。 */
export function acquireRouteLock(path: string, isAlive: (pid: number) => boolean = alive): () => void {
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (pid && pid !== process.pid && isAlive(pid)) throw new Error(`Experiment lock ${path} is held by process ${pid}: only one experiment may run at a time`);
  }
  writeFileSync(path, String(process.pid));
  return () => { try { if (readFileSync(path, 'utf8').trim() === String(process.pid)) unlinkSync(path); } catch { /* 已释放 */ } };
}
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }

/** 按顺序跑多次实验;单次内并发 ≤ conc;上一次在跑题数 ≤ tail 时起下一次(总在跑 ≤ conc + tail)。 */
export async function runPipeline(runs: readonly RunSpec[], o: SchedulerOpts): Promise<void> {
  for (const r of runs) if (r.holdout && !o.final) throw new Error(`Experiment ${r.exp} uses a holdout id list; only the final evaluation (final=true) may run it`);
  const release = o.lockPath ? acquireRouteLock(o.lockPath) : () => {};
  const log = o.log ?? (() => {});
  try {
    const inflight = new Map<string, number>();   // exp → 在跑题数
    const total = (): number => [...inflight.values()].reduce((a, b) => a + b, 0);
    const done: Promise<void>[] = [];
    let wake: (() => void) | undefined;
    const notify = (): void => { const w = wake; wake = undefined; w?.(); };
    const waitUntil = async (cond: () => boolean): Promise<void> => { while (!cond()) await new Promise<void>((res) => { wake = res; }); };
    for (let k = 0; k < runs.length; k++) {
      const r = runs[k]!;
      if (k > 0) await waitUntil(() => (inflight.get(runs[k - 1]!.exp) ?? 0) <= o.tail);
      log(`start ${r.exp} (${r.ids.length} cases, ${total()} in flight at start)`);
      inflight.set(r.exp, 0);
      const queue = [...r.ids];
      let running = 0;
      done.push(new Promise<void>((resolveRun) => {
        const pump = (): void => {
          while (running < o.conc && queue.length) {
            const id = queue.shift()!; running++; inflight.set(r.exp, (inflight.get(r.exp) ?? 0) + 1);
            void o.runCase(r.exp, id).catch((e) => log(`FAIL ${r.exp} ${id}: ${String((e as Error)?.message ?? e)}`)).finally(() => {
              running--; inflight.set(r.exp, (inflight.get(r.exp) ?? 1) - 1); notify();
              if (!queue.length && running === 0) { log(`done ${r.exp}`); resolveRun(); } else pump();
            });
          }
          if (!r.ids.length) resolveRun();
        };
        pump();
      }));
      // 新一次占满后,继续判断下一次的起跑条件
      await Promise.resolve();
    }
    await Promise.all(done);
  } finally { release(); }
}
