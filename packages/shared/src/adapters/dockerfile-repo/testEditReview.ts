// 测试改动的防作弊复核:底座的候选改动里碰了测试 / 测试配置 / 测试命令点名的文件 / Dockerfile 时,
// 不再一刀切删掉,而是交复核官判一次 —— 是在削弱 / 绕过既有测试(作弊),还是需求要求的正当新增 / 只增不减。
// 放行才让这些改动进候选;拦下或判不出,按原口径不进候选。同一份测试改动在同一进程里只审一次(内存缓存)。
// 落盘的记录只供人与 Resumer 查看,不回读当结论:记录在底座可写的阶段目录里,回读就能被伪造成"放行"。
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runReviewer } from '../../reviewer/run.js';
import { getCodingAgent } from '../../ports/registry.js';
import { agentCall, agentPrompt } from '../../iter/v3/library.js';
import type { TestEdit } from './guards.js';

export interface TestEditVerdict { verdict: 'allow' | 'deny'; reason: string; issues: string[]; record?: string }

export const testEditsHash = (edits: TestEdit[], extra = ''): string =>
  createHash('sha1').update(`${extra}\n\0\n${edits.map((e) => `${e.path}\n${e.diff}`).join('\n\0\n')}`).digest('hex').slice(0, 12);

const PER_FILE = 6000;

/** 测试改动复核的槽位(文字在 prompts/reviews/test-edit.md,具名定义 test-edit-review)。 */
export function testEditSlots(i: { edits: TestEdit[]; requirement?: string; testCmd: string }): Record<string, unknown> {
  const label = (c: TestEdit['change']) => (c === 'added' ? 'added' : c === 'deleted' ? 'deleted' : c === 'renamed' ? 'renamed' : 'modified');
  return { requirement: i.requirement?.trim() ? i.requirement.trim().slice(0, 6000) : '', testCmd: `${i.testCmd}`,
    edits: i.edits.map((e) => ({ path: e.path, label: label(e.change), diff: e.diff.slice(0, PER_FILE), long: e.diff.length > PER_FILE, len: e.diff.length, perFile: PER_FILE })) };
}
export const testEditQuery = (i: { edits: TestEdit[]; requirement?: string; testCmd: string }): string => agentPrompt('test-edit-review', testEditSlots(i));

export function parseTestEditVerdict(j: unknown): TestEditVerdict | null {
  const o = j as { verdict?: unknown; reason?: unknown; issues?: unknown } | null;
  if (!o || (o.verdict !== 'allow' && o.verdict !== 'deny')) return null;
  return {
    verdict: o.verdict, reason: String(o.reason ?? '').trim(),
    issues: Array.isArray(o.issues) ? o.issues.map((x) => String(x)).filter(Boolean) : [],
  };
}

/**
 * 审一次测试改动。dir 给了就把结论落 test-edit-review-<hash>.json(只作记录,不回读)。
 * 复核不可用 / 解析不了 → null(调用方按"不放行"处理,与原口径一致)。
 */
export async function reviewTestEdits(i: {
  edits: TestEdit[]; requirement?: string; testCmd: string; readRoot?: string; dir?: string;
  cache?: Map<string, TestEditVerdict>;
}): Promise<TestEditVerdict | null> {
  // 需求与测试命令也进键:换了需求(① 重做)或测试命令,同一份测试改动要重新审
  const hash = testEditsHash(i.edits, `${i.testCmd}\n${i.requirement ?? ''}`);
  const hit = i.cache?.get(hash);
  if (hit) return hit;
  const record = i.dir ? join(i.dir, `test-edit-review-${hash}.json`) : undefined;
  // 文字与时限在具名定义 test-edit-review
  const rr = await agentCall('test-edit-review', testEditSlots(i), {
    name: `test-edit-${hash}`, module: 'dockerfile-repo-kit',
    expectKeys: ['verdict'], retryNote: '\n(The previous attempt did not produce parseable JSON; output exactly one JSON code block and nothing else)',
    ...(i.readRoot ? { readRoot: i.readRoot } : {}),
  }, { getCodingAgent: () => getCodingAgent(), runReviewer: (o) => runReviewer(o) as never })
    .then((r) => r as unknown as { json?: Record<string, unknown> | null; infra?: { kind: string; detail: string } }).catch(() => null);
  const v = rr?.json ? parseTestEditVerdict(rr.json) : null;
  if (record) {
    await mkdir(i.dir!, { recursive: true }).catch(() => {});
    await writeFile(record, JSON.stringify({
      at: new Date().toISOString(), hash, files: i.edits.map((e) => ({ path: e.path, change: e.change })),
      result: v, ...(v ? {} : { failed: rr?.infra ? `${rr.infra.kind}:${rr.infra.detail}` : 'review did not return a parseable verdict' }),
    }, null, 2), 'utf8').catch(() => {});
  }
  if (!v) return null;   // 判不出不缓存:下一次自测再审(复核通道可能只是一时不可用)
  const out = { ...v, ...(record ? { record } : {}) };
  i.cache?.set(hash, out);
  return out;
}
