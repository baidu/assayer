// 方案选择自动决策的记录:需求没定的方案选择由 Resumer 按业界倾向定下来后,
// 落 reports/<id>/decisions.json,并以"已定方案"一段注入 ② 各阶段、内循环复核与 ④ 交叉复核,
// 防止下一轮复核按另一种理解打回(s1_1106_02:请求作用域缓存语义在 I4 / I10 / I12 / I13 之间来回)。
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runEnv } from '../config/runSwitches.js';

export interface Decision {
  id: string;
  at: string;
  by: 'resumer' | 'human';
  question: string;
  options: string[];
  chosen: string;
  rationale: string;
  source?: string;
}

export const DECISIONS_FILE = 'decisions.json';
export const MAX_DECISIONS = 5;

export function autoDecideEnabled(env: NodeJS.ProcessEnv = runEnv()): boolean {
  return /^(1|true|on|yes)$/i.test(String(env.EVO_AUTO_DECIDE ?? '').trim());
}

export async function loadDecisions(reportDir: string): Promise<Decision[]> {
  return (await readDecisionsFile(reportDir)).decisions;
}

/** corrupt=true:文件在但解析不了 —— 追加会把已有决策覆盖掉,调用方应拒绝追加 */
async function readDecisionsFile(reportDir: string): Promise<{ decisions: Decision[]; corrupt: boolean }> {
  const text = await readFile(join(reportDir, DECISIONS_FILE), 'utf8').catch(() => null);
  if (text === null) return { decisions: [], corrupt: false };
  try {
    const j = JSON.parse(text) as { decisions?: unknown };
    return { decisions: Array.isArray(j.decisions) ? (j.decisions as Decision[]) : [], corrupt: !Array.isArray(j.decisions) };
  } catch { return { decisions: [], corrupt: true }; }
}

/** 一条决策是否完整:有问题、≥2 个选项、选中的在选项里、写了理由 */
export function decisionComplete(d: Partial<Decision> | null | undefined): d is Pick<Decision, 'question' | 'options' | 'chosen' | 'rationale'> {
  if (!d) return false;
  const opts = Array.isArray(d.options) ? d.options.map((o) => String(o).trim()).filter(Boolean) : [];
  const chosen = String(d.chosen ?? '').trim();
  return !!String(d.question ?? '').trim() && opts.length >= 2 && !!chosen && !!String(d.rationale ?? '').trim()
    // 选中项要与某个选项一致(允许"A"对应"A:…"这种前缀写法,但前缀必须只对应一个选项)
    && (opts.includes(chosen) || opts.filter((o) => o.startsWith(chosen) || chosen.startsWith(o)).length === 1);
}

const tokens = (t: string): Set<string> => {
  const out = new Set<string>(t.toLowerCase().match(/[a-z_][a-z0-9_.]{2,}/g) ?? []);
  for (const run of t.match(/[\u4e00-\u9fa5]+/g) ?? []) for (let k = 0; k + 1 < run.length; k++) out.add(run.slice(k, k + 2));
  return out;
};
const STOP = new Set(['the', 'and', 'for', 'with', 'how', 'what', '怎么', '如何', '是否', '应该', '请求', '应用', '服务']);
/** 同一问题:去掉泛词后关键词 Jaccard ≥ 0.5 且至少 3 个共同关键词 */
function sameQuestion(a: string, b: string): boolean {
  const x = new Set([...tokens(a)].filter((t) => !STOP.has(t))); const y = new Set([...tokens(b)].filter((t) => !STOP.has(t)));
  if (!x.size || !y.size) return false;
  let inter = 0; for (const t of x) if (y.has(t)) inter++;
  return inter >= 3 && inter / (x.size + y.size - inter) >= 0.5;
}

export type AppendResult = { ok: true; decision: Decision; reused: boolean } | { ok: false; reason: string };

/** 追加一条决策:同一问题已有决策就沿用(不改判);超过上限说明需求太模糊,拒绝(交人工) */
export async function appendDecision(reportDir: string, d: Omit<Decision, 'id' | 'at'> & { at?: string }): Promise<AppendResult> {
  const f = await readDecisionsFile(reportDir);
  if (f.corrupt) return { ok: false, reason: `${DECISIONS_FILE} is corrupt (cannot be parsed); existing decisions are not overwritten, handing off to a human` };
  const all = f.decisions;
  const hit = all.find((x) => sameQuestion(x.question, d.question));
  if (hit) return { ok: true, decision: hit, reused: true };
  if (all.length >= MAX_DECISIONS) return { ok: false, reason: `auto-decided ${all.length} time(s) (limit ${MAX_DECISIONS}); the request is too vague, handing off to a human` };
  const next = all.reduce((m, x) => Math.max(m, Number(String(x.id).slice(1)) || 0), 0) + 1;
  const decision: Decision = { ...d, id: `D${next}`, at: d.at ?? new Date().toISOString() };
  const tmp = join(reportDir, `${DECISIONS_FILE}.tmp`);
  await writeFile(tmp, JSON.stringify({ decisions: [...all, decision] }, null, 2), 'utf8');
  await rename(tmp, join(reportDir, DECISIONS_FILE));
  return { ok: true, decision, reused: false };
}

export function decisionLine(d: Decision): string {
  return `${d.id}:${d.question} → selected "${d.chosen}" (${d.rationale.replace(/\s+/g, ' ').slice(0, 300)})`;
}

/** 提示词里的"已定方案"段;没有决策时返回空串 */
export function decisionsSection(ds: readonly Decision[]): string {
  if (!ds.length) return '';
  return [
    '\n## 已定的方案选择(需求原文没定、已按业界惯例定下来;按它实现与判定,不要再推翻)',
    ...ds.map((d) => `- ${decisionLine(d)}`),
    '与这些选择一致的实现不得以"另一种理解"判不通过;认为某条决策本身会导致安全或数据损坏问题时,在 blockers 里点名决策 id 并给证据。',
  ].join('\n');
}
