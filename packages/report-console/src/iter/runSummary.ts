// 对话里的运行卡片 / 右栏「第 k 次」用的运行摘要(console-polish 13 / 14.5):状态、起止时间、关键数字、第一张产物图。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RunSummary {
  runId: string; iter: string; status: string; startedAt: string; endedAt?: string;
  /** 一句话原因(拦截 / 报错 / 中断) */
  reason?: string;
  score?: number | null; tokens?: number | null; wallSec?: number | null;
  /** 进化器:终选代与它在 test 上的分数 */
  final?: string | null; testScore?: number | null;
  /** 产物目录里的第一张图(相对产物目录):artifact/compare.png 优先 */
  image?: string;
}

const IMG = /\.(png|jpe?g|webp|gif)$/i;
const readJson = (f: string): Record<string, unknown> | null => { try { return JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>; } catch { return null; } };
const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

export function firstImage(outDir: string): string | undefined {
  const art = join(outDir, 'artifact');
  if (!existsSync(art)) return undefined;
  const imgs = readdirSync(art).filter((f) => IMG.test(f)).sort();
  const pick = imgs.find((f) => /^compare\./i.test(f)) ?? imgs[0];
  return pick ? `artifact/${pick}` : undefined;
}

export function summarizeRun(rec: { runId: string; iter: string; status: string; startedAt: string; endedAt?: string; outDir?: string; result?: unknown }): RunSummary {
  const out: RunSummary = { runId: rec.runId, iter: rec.iter, status: rec.status, startedAt: rec.startedAt, ...(rec.endedAt ? { endedAt: rec.endedAt } : {}) };
  const r = (rec.result ?? {}) as Record<string, unknown>;
  if (typeof r.detail === 'string' && rec.status !== 'done') out.reason = r.detail.split('\n')[0]!.slice(0, 200);
  if (!rec.outDir) return out;
  const res = readJson(join(rec.outDir, 'result.json'));
  if (res) {
    out.score = num(res.selfScore);
    const eff = (res.efficiency ?? {}) as { wallSec?: unknown; tokens?: { total?: unknown } };
    out.wallSec = num(eff.wallSec); out.tokens = num(eff.tokens?.total);
    const why = typeof res.blockedReason === 'string' ? res.blockedReason : typeof res.error === 'string' ? res.error : '';
    if (why && rec.status !== 'done') out.reason = why.slice(0, 200);
  }
  const prog = readJson(join(rec.outDir, 'progress.json'));
  if (prog) {
    out.final = typeof prog.final === 'string' ? prog.final : null;
    out.testScore = num((prog.test as { meanScore?: unknown } | null | undefined)?.meanScore);
  }
  const img = firstImage(rec.outDir);
  if (img) out.image = img;
  return out;
}
