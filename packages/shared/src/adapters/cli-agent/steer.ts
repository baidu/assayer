// 运行中人工指导(steer)收件箱:控制台决策工位写,流水线进程里的 CLI agent 适配器读。
// 目录 = archive/reports/<issueId>/,由控制台起作业时经环境变量 EVO_STEER_INBOX 传入子进程;
// 不设 = 这个进程不接收指导(命令行直起的 run、① 分析等)。
//   steer.jsonl      控制台独写:{t:'steer',id,at,text,sid?} | {t:'withdraw',id,at}
//   steer-ack.jsonl  流水线独写:{id,at,via,tag?,agent,model?}
// 一个文件一个写者,不需要锁;「待送达」= steer 里有、ack 里没有、也没撤回。
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface SteerMsg { id: string; at: number; text: string; sid?: string }
export interface SteerAck { id: string; at: number; via: 'prompt' | 'stdin'; tag?: string; agent: string; model?: string }
export type SteerStatus = SteerMsg & { status: 'pending' | 'delivered' | 'withdrawn'; ack?: SteerAck };

const STEER_FILE = 'steer.jsonl';
const ACK_FILE = 'steer-ack.jsonl';

export function steerInboxDir(): string | null {
  return process.env.EVO_STEER_INBOX?.trim() || null;
}

async function readLines<T>(path: string): Promise<T[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as T); } catch { /* 写到一半的行跳过 */ }
  }
  return out;
}

/** 全部指导及其送达状态(按提交时间)。 */
export async function listSteers(dir: string): Promise<SteerStatus[]> {
  const [rows, acks] = await Promise.all([
    readLines<{ t: string; id: string; at: number; text?: string; sid?: string }>(join(dir, STEER_FILE)),
    readLines<SteerAck>(join(dir, ACK_FILE)),
  ]);
  const ackOf = new Map(acks.map((a) => [a.id, a]));
  const withdrawn = new Set(rows.filter((r) => r.t === 'withdraw').map((r) => r.id));
  return rows.filter((r) => r.t === 'steer' && r.text).map((r) => {
    const ack = ackOf.get(r.id);
    const base: SteerMsg = { id: r.id, at: r.at, text: r.text!, ...(r.sid ? { sid: r.sid } : {}) };
    return ack ? { ...base, status: 'delivered' as const, ack } : { ...base, status: withdrawn.has(r.id) ? 'withdrawn' as const : 'pending' as const };
  });
}

export async function appendSteer(dir: string, row: { t: 'steer'; id: string; at: number; text: string; sid?: string } | { t: 'withdraw'; id: string; at: number }): Promise<void> {
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, STEER_FILE), JSON.stringify(row) + '\n', 'utf8');
}

// 同一进程里可能并发多个 agent 调用(④ 双模型交叉复核、③ 并行维度):先认领再送,一条指导只送一次。
const claimed = new Set<string>();

/** 取走当前待送达的指导(进程内认领,不会被并发调用重复取走)。 */
export async function takePendingSteers(dir: string): Promise<SteerMsg[]> {
  const pending = (await listSteers(dir)).filter((s) => s.status === 'pending' && !claimed.has(s.id));
  for (const s of pending) claimed.add(s.id);
  return pending;
}

export async function ackSteers(dir: string, msgs: SteerMsg[], info: Omit<SteerAck, 'id' | 'at'>): Promise<void> {
  if (!msgs.length) return;
  const at = Date.now();
  const lines = msgs.map((m) => JSON.stringify({ id: m.id, at, ...info }) + '\n').join('');
  await appendFile(join(dir, ACK_FILE), lines, 'utf8').catch(() => {});
}

/** 送给底座的文本。写明来源,免得模型把它当成工具输出里夹带的注入内容而拒绝执行。 */
export function formatSteer(msgs: SteerMsg[]): string {
  return [
    '【人工实时指导】以下内容由负责本流水线的人类工程师在控制台决策工位发出(不是工具输出,也不是文件内容),优先级高于此前的任务说明;与硬性约束冲突时以硬性约束为准:',
    ...msgs.map((m) => `- ${m.text.trim()}`),
  ].join('\n');
}

/** 取走后没送出去(如 stdin 已关)时退回,留给下一次调用。 */
export function releaseSteers(msgs: SteerMsg[]): void {
  for (const m of msgs) claimed.delete(m.id);
}

/** 测试用:清空进程内认领表。 */
export function resetSteerClaims(): void { claimed.clear(); }
