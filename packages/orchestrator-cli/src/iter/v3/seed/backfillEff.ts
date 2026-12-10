//从已有 train 产物的会话记录补算逐题效率(供回放;旧产物的 seed_summary 没有 efficiency)。
// 用法:tsx backfillEff.ts <outRoot> <backfillDir> <exp>...
//   读 <outRoot>/<exp>/<题>/,写 <backfillDir>/<exp>/<题>.json(形状同 seed_summary.efficiency,另加 source);不改原产物。
// 口径:
//   - 会话 = 事件日志里一段以 system/init 开头的行;token 用该段的 result usage,没有 result(进程被停)按 message.id 去重求和并标 partial。
//   - 按节点:会话段数与 trace 里 agent 节点的步数相同才一一对应;对不上(格式重问、稳定性重试、交接)记 null,只给合计。
//   - 墙钟:seed_summary.json 与 prep.log 的修改时间差(prep 结束 → 出补丁);缺文件时用各会话 duration_ms 之和。只作参考。
import { readFileSync, existsSync, statSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliAgent } from '@assayer/shared';
import type { CaseEff } from '../touchstone/census.js';
import { frictionFromLog } from './friction.js';

type U = { input: number; cacheRead: number; output: number; partial?: boolean };
const AGENT_KINDS = new Set(['agent', 'claim']);   // v0.3 / r2 seedGraph 里 agent 节点的 trace kind

/** 一份事件日志 + trace → 效率。日志里没有任何 usage 时 tokens 为 null。
 *  调用序列 seq:每段一项;continued = 本段的 session_id 在前面某段出现过(续接);段数与 agent 步数对不上时节点记 "?"。 */
export function effFromLog(log: string, trace: Array<{ node?: string; kind?: string; routeKey?: string }>, wallSec: number | undefined): CaseEff & { durationSec: number } {
  const segs: Array<{ meter: InstanceType<typeof cliAgent.UsageMeter>; ms: number; sid: string }> = [];
  for (const line of log.split('\n')) {
    if (!line.trim()) continue;
    if (line.includes('"init"') && /"subtype"\s*:\s*"init"/.test(line)) {
      let sid = ''; try { sid = String(JSON.parse(line).session_id ?? ''); } catch { /* 坏行 */ }
      segs.push({ meter: new cliAgent.UsageMeter(), ms: 0, sid }); continue;
    }
    const cur = segs[segs.length - 1];
    if (!cur) continue;
    cur.meter.add(line);
    if (line.includes('"result"') && line.includes('duration_ms')) { try { const o = JSON.parse(line); if (o.type === 'result') cur.ms += Number(o.duration_ms ?? 0); } catch { /* 坏行 */ } }
  }
  const us = segs.map((s) => s.meter.get());
  const sum = us.reduce<U | undefined>((a, u) => (u ? { input: (a?.input ?? 0) + u.input, cacheRead: (a?.cacheRead ?? 0) + u.cacheRead, output: (a?.output ?? 0) + u.output, ...(a?.partial || u.partial ? { partial: true } : {}) } : a), undefined);
  const tot = (u: U): number => u.input + u.cacheRead + u.output;
  const steps = trace.filter((t) => AGENT_KINDS.has(String(t.kind)) && t.node).map((t) => t.node!);
  const aligned = segs.length > 0 && steps.length === segs.length;
  let byNode: CaseEff['byNode'] = null;
  if (aligned) {
    byNode = {};
    steps.forEach((n, i) => {
      const u = us[i]; const cur = byNode![n] ?? { calls: 0, tokens: null };
      byNode![n] = { calls: cur.calls + 1, tokens: u ? (cur.tokens ?? 0) + tot(u) : cur.tokens };
    });
  }
  const seen = new Set<string>();
  const seq = segs.map((s, i) => {
    const continued = !!s.sid && seen.has(s.sid); if (s.sid) seen.add(s.sid);
    const u = us[i];
    return { node: aligned ? steps[i]! : '?', continued, tokens: u ? tot(u) : null };
  });
  const durationSec = Math.round(segs.reduce((a, s) => a + s.ms, 0) / 1000);
  const friction = frictionFromLog(log);
  return { wallSec: Math.round(wallSec ?? durationSec), tokens: sum ? { ...sum, total: tot(sum) } : null, byNode, ...(segs.length ? { seq } : {}), ...(friction ? { friction } : {}), ...(trace.some((t) => t?.routeKey === 'skip') ? { noVerdict: true } : {}), durationSec };
}

/** 一道题的产物目录 → 效率(会话日志在 A/archive/logs/<题>/rounds/stages/*.jsonl,按文件名顺序拼接)。 */
export function effFromCaseDir(dir: string, id: string): (CaseEff & { source: string }) | null {
  const stages = join(dir, 'A', 'archive', 'logs', id, 'rounds', 'stages');
  if (!existsSync(stages)) return null;
  const logs = readdirSync(stages).filter((f) => f.endsWith('.jsonl') && f !== 'seed-run.jsonl').sort();
  if (!logs.length) return null;
  let trace: Array<{ node?: string; kind?: string; routeKey?: string }> = [];
  try { trace = JSON.parse(readFileSync(join(dir, 'seed_summary.json'), 'utf8'))?.result?.trace ?? []; } catch { /* 没跑完 */ }
  const ss = join(dir, 'seed_summary.json'); const prep = join(dir, 'prep.log');
  const wall = existsSync(ss) && existsSync(prep) ? (statSync(ss).mtimeMs - statSync(prep).mtimeMs) / 1000 : undefined;
  const e = effFromLog(logs.map((f) => readFileSync(join(stages, f), 'utf8')).join('\n'), trace, wall !== undefined && wall > 0 ? wall : undefined);
  const { durationSec, ...rest } = e;
  return { ...rest, source: `backfill:${logs.join('+')};wall=${wall !== undefined && wall > 0 ? 'mtime' : `duration(${durationSec}s)`}` };
}

function main(): void {
  const [outRoot, dst, ...exps] = process.argv.slice(2);
  if (!outRoot || !dst || !exps.length) { console.error('usage: backfillEff <outRoot> <backfillDir> <exp>...'); process.exit(2); }
  for (const exp of exps) {
    const ed = join(outRoot, exp);
    if (!existsSync(ed)) { console.error(`[backfill] ${ed} not found`); continue; }
    mkdirSync(join(dst, exp), { recursive: true });
    let n = 0; let split = 0;
    for (const id of readdirSync(ed).filter((x) => x.includes('__'))) {
      const e = effFromCaseDir(join(ed, id), id);
      if (!e) continue;
      writeFileSync(join(dst, exp, `${id}.json`), JSON.stringify(e, null, 2)); n++; if (e.byNode) split++;
    }
    console.log(`[backfill] ${exp}: ${n} cases, ${split} of them can be split per node`);
  }
}

const isMain = process.argv[1] && /backfillEff\.(ts|js)$/.test(process.argv[1]);
if (isMain) main();
