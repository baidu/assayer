// Resumer 的单阶段时长检查:探测容器里的命令跑过"疑似挂住线"仍没结束时,
// 先交底座判一次是挂住(脚本没退出 / 死循环 / 等永远不来的输入)还是确实在干活,
// 挂住就提前中止并给返修建议,不再干等满 20 分钟超时。
// 这里放阈值、提示词、解析与一次只读诊断调用;何时触发、怎么中止由 kit 的 runOn 负责。
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractJson } from '../util/extractJson.js';
import { getCodingAgent } from '../ports/registry.js';
import { agentCall, agentPrompt } from '../iter/v3/library.js';
import type { StallInfo } from '../ports/target-kit.js';

/** 疑似挂住线:对照侧(同一命令在另一侧)跑完了就取其耗时 ×10 与 120s 的大者;没有对照取 300s。EVO_STALL_CHECK_MS 覆盖 */
export function stallThreshold(o: { otherSideMs?: number | undefined }, env: NodeJS.ProcessEnv = process.env): number {
  const fixed = Number(env.EVO_STALL_CHECK_MS);
  if (Number.isFinite(fixed) && fixed > 0) return fixed;
  return o.otherSideMs !== undefined && o.otherSideMs >= 0 ? Math.max(o.otherSideMs * 10, 120_000) : 300_000;
}

export interface StallInput {
  /** 哪一步在跑(repro-cand / repotest-cand / selftrial-cand-03 …) */
  tag: string;
  cmd: string;
  /** cmd 是 `sh <脚本>` 时脚本原文 */
  script?: string;
  elapsedMs: number;
  other?: { exitCode: number; durationMs: number; outputTail: string } | undefined;
  outputTail: string;
  processes: string;
}

export interface StallVerdict { hung: boolean; reason: string; advice?: { fromStage: 'C' | 'D' | 'E'; direction: string } }

const clipTail = (s: string, n: number): string => (s.length > n ? `…${s.slice(-n)}` : s);

/** 时长检查的槽位(文字在 prompts/reviews/stall.md,具名定义 stall-check)。
 *  容器里读出来的进程命令行 / 输出可能带 NUL(/proc/<pid>/cmdline 的分隔符),进命令行参数会让底座调用直接失败:槽位里先换掉。 */
export function stallSlots(i: StallInput): Record<string, unknown> {
  const nul = (s: string) => s.replace(/\0/g, ' ');
  return { tag: nul(i.tag), elapsedSec: String(Math.round(i.elapsedMs / 1000)), cmd: nul(i.cmd.slice(0, 2000)), script: i.script ? nul(i.script.slice(0, 6000)) : '',
    other: i.other ? { exitCode: `${i.other.exitCode}`, durSec: String(Math.round(i.other.durationMs / 1000)), tail: nul(clipTail(i.other.outputTail, 2000)) } : null,
    outputTail: nul(clipTail(i.outputTail, 3000) || '(no output)'), processes: nul(i.processes.slice(0, 3000) || '(unavailable)') };
}
export const stallQuery = (i: StallInput): string => agentPrompt('stall-check', stallSlots(i));

export function parseStallReply(raw: string): StallVerdict | null {
  const j = extractJson<{ verdict?: unknown; reason?: unknown; fromStage?: unknown; direction?: unknown }>(raw);
  if (!j || (j.verdict !== 'hung' && j.verdict !== 'slow')) return null;
  const reason = String(j.reason ?? '').trim();
  if (j.verdict === 'slow') return { hung: false, reason };
  const st = String(j.fromStage ?? '').trim().toUpperCase();
  const direction = String(j.direction ?? '').trim();
  // 起点只认 C / D / E;没给或给了别的:按"脚本 / 用例问题"回 E(挂住最常见的原因)
  const fromStage = (['C', 'D', 'E'].includes(st) ? st : 'E') as 'C' | 'D' | 'E';
  return { hung: true, reason, advice: { fromStage, direction: direction || `Command did not finish on the candidate side: ${reason}` } };
}

/**
 * 做一次时长检查:底座只读会话,180s 上限。调用失败 / 解析不了 → null(调用方照原超时继续等,不因诊断失败杀命令)。
 * dir 给了就把材料摘要与结论落 stall-<tag>-<n>.json。
 */
export async function checkStall(i: StallInput, o: { dir?: string; seq: number; cwd: string; timeoutMs?: number }): Promise<StallInfo | null> {
  let thrown = '';
  // 只读会话,文字与时限在具名定义 stall-check(调用方给了 timeoutMs 以它为准)
  const out = await agentCall('stall-check', stallSlots(i), { cwd: o.cwd, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), tag: `stall-check ${i.tag}` },
    { getCodingAgent: () => getCodingAgent(), runReviewer: () => { throw new Error('Duration check does not use the reviewer'); } })
    .then((r) => r as unknown as { body?: string; infra?: { kind: string; detail?: string } })
    .catch((e: unknown) => { thrown = String(e instanceof Error ? e.message : e).slice(0, 300); return null; });
  const v = out && !out.infra ? parseStallReply(String(out.body || '')) : null;
  let record: string | undefined;
  if (o.dir) {
    record = join(o.dir, `stall-${i.tag}-${o.seq}.json`);
    await mkdir(o.dir, { recursive: true }).catch(() => {});
    await writeFile(record, JSON.stringify({
      at: new Date().toISOString(), tag: i.tag, cmd: i.cmd, elapsedMs: i.elapsedMs, other: i.other ?? null,
      outputTail: clipTail(i.outputTail, 2000), processes: i.processes.slice(0, 2000),
      verdict: v ?? null, ...(v ? {} : { failed: thrown ? `Call threw: ${thrown}` : out?.infra ? `${out.infra.kind}:${String(out.infra.detail ?? '').slice(0, 200)}` : 'No parseable verdict was returned', bodyTail: String(out?.body ?? '').slice(-500) }),
    }, null, 2), 'utf8').catch(() => {});
  }
  if (!v) return null;
  return { hung: v.hung, elapsedMs: i.elapsedMs, reason: v.reason, ...(v.advice ? { advice: v.advice } : {}), ...(record ? { record } : {}) };
}
