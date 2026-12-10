// SWE topic 的逐题摘要:进化器每代工作区 evidence/<代>/SUMMARY.md 的 SWE 内容。
// 只读评测产物(seed_summary.json / armA_predictions.jsonl / judgeA.tests.json)与 train 题的 gold 判分;缺什么就写"—"。
import type { LooseJson } from '@assayer/shared';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { partialProgress, cleanPatch, type TestsStatus } from './evaluator.js';
import type { Outcome } from './evaluator.js';
import { effCells, agentConfigLines, CALLS_NOTE, WALL_NOTE, type CaseEff } from '../touchstone/census.js';
import type { SummaryCtx } from '../touchstone/state.js';

const readJson = (p: string): LooseJson => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; } };
function testsStatus(file: string, id: string): TestsStatus | undefined {
  const j = readJson(file);
  return j?.[id]?.tests_status ?? j?.tests_status;
}
function patchFiles(dir: string): string[] {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'armA_predictions.jsonl'), 'utf8').split('\n')[0]!).model_patch as string;
    return [...cleanPatch(p ?? '').matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!);
  } catch { return []; }
}

export interface CaseInfo { outcomes: Outcome[]; dir?: string; effs?: Array<CaseEff | null> }
/** 一代的 SWE 逐题摘要(markdown 表)。goldTests:题 → gold 判分逐用例文件。 */
export function sweSummary(gen: string, cases: Record<string, CaseInfo>, goldTests: Record<string, string | undefined> = {}, ctx: SummaryCtx = {}): string {
  const rows = Object.entries(cases).map(([id, c]) => {
    const d = c.dir;
    const s = d ? readJson(join(d, 'seed_summary.json')) : undefined;
    const trace: Array<{ node?: string; routeKey?: string }> = s?.result?.trace ?? [];
    const nodes = trace.map((t) => (t.routeKey ? `${t.node}:${t.routeKey}` : t.node)).filter(Boolean).join(' → ') || '—';
    const files = d ? patchFiles(d) : [];
    const cand = d && existsSync(join(d, 'judgeA.tests.json')) ? testsStatus(join(d, 'judgeA.tests.json'), id) : undefined;
    const gold = goldTests[id] && existsSync(goldTests[id]!) ? testsStatus(goldTests[id]!, id) : undefined;
    const pp = cand ? partialProgress(cand, gold) : undefined;
    const tests = pp ? `F2P ${pp.f2pPassed}/${pp.f2pTotal}, new P2P failures ${pp.newP2pFailures}` : '—';
    const log = d ? join(d, 'A/archive/logs', id, 'rounds/stages') : '—';
    return `| ${id} | ${c.outcomes.join('/') || '—'} | ${s?.result?.terminal ?? s?.error ?? '—'} | ${nodes} | ${files.join(', ') || '(none)'} | ${tests} | ${effCells(c.effs).join(' | ')} | ${log} |`;
  });
  return [`# ${gen} per-case summary (from the first run; outcomes of multiple runs are separated by /)`, '',
    '## Session settings and inputs of this generation\'s agent nodes', ...agentConfigLines(ctx.iter, ctx.defaults), '',
    'Outcomes: D delivered / M misrelease / B blocked / b misblock / X scoring error. New P2P failures = tests that newly fail beyond those that also fail on gold.',
    `token / wall time are averaged over runs (scoring excluded).${CALLS_NOTE}${WALL_NOTE}`, '',
    '| Case | Outcome | Ended at | Nodes visited | Files changed by patch | Per-test scoring | token | Wall time | Call sequence | Session logs |', '|---|---|---|---|---|---|---|---|---|---|', ...rows].join('\n') + '\n';
}
