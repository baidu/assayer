// artifact topic 的逐题摘要:写进 Resumer 工作区 evidence/<代>/SUMMARY.md。
// 每题:各次结局、判官分 / 自评分、图终点、评审意见(取第 1 次跑的 judge.json)、token / 墙钟、证据目录。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CALLS_NOTE, WALL_NOTE, effCells, agentConfigLines, type CaseEff } from '../../touchstone/census.js';
import type { SummaryCtx } from '../../touchstone/state.js';
import type { Outcome } from '../../seed/evaluator.js';

export interface ArtifactCaseInfo { outcomes: Outcome[]; dir?: string; effs?: Array<CaseEff | null> }
interface JudgeJson { released: boolean; terminal: string; blockedReason: string | null; error: string | null; judge: { pass: boolean; score: number; reasons: string[] }; judgeError: string | null; outcome: Outcome; selfScore: number | null }

const J = (p: string): JudgeJson | null => { try { return JSON.parse(readFileSync(p, 'utf8')) as JudgeJson; } catch { return null; } };
const cell = (s: string | undefined, n: number): string => (s ? s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, n) : '—');

export function artifactSummary(gen: string, cases: Record<string, ArtifactCaseInfo>, ctx: SummaryCtx = {}): string {
  const rows = Object.entries(cases).map(([id, c]) => {
    const j = c.dir ? J(join(c.dir, 'judge.json')) : null;
    const scores = c.outcomes.length ? `${j?.judge.score ?? '—'}` : '—';
    const end = j ? (j.error ? `Error: ${cell(j.error, 60)}` : j.blockedReason ? cell(j.blockedReason, 60) : j.terminal || 'done') : '—';
    const why = j?.judge?.reasons?.length ? cell(j.judge.reasons.join(';'), 160) : (j?.judgeError ? cell(j.judgeError, 80) : '—');
    return `| ${id} | ${c.outcomes.join('/') || '—'} | ${scores} | ${j?.selfScore ?? '—'} | ${end} | ${why} | ${effCells(c.effs).join(' | ')} | ${c.dir ?? '—'} |`;
  });
  return [`# ${gen} per-case summary (artifact)`, '', '## Session settings and inputs of this generation\'s agent nodes', ...agentConfigLines(ctx.iter, ctx.defaults), '',
    `Outcomes: D delivered / M misrelease / B blocked / b misblock / X error; multiple runs are separated by /. Judge score = 0–1 score given by the host judge (first run); self score = score from the judge node inside the candidate graph; end = where the graph stopped (with reason when not released). token / wall time are averaged over runs.${CALLS_NOTE}${WALL_NOTE}`, '',
    '| Case | Outcome | Judge score | Self score | End | Review notes | token | Wall time | Call sequence | Evidence |', '|---|---|---|---|---|---|---|---|---|---|', ...rows,
    '', 'In the evidence directory: `artifact/` holds the produced files, `judge.json` the judge verdict and reasons, `trace.json` the graph execution trace, `logs/` the session logs.', ''].join('\n');
}

/** 某代各题的判官分(第 1 次跑的 judge.json);给终选 / 测试汇总用。 */
export function judgeScoresOf(cases: Record<string, ArtifactCaseInfo>): Record<string, number | null> {
  return Object.fromEntries(Object.entries(cases).map(([id, c]) => { const j = c.dir && existsSync(join(c.dir, 'judge.json')) ? J(join(c.dir, 'judge.json')) : null; return [id, j && !j.error && !j.judgeError ? j.judge.score : null]; }));
}
