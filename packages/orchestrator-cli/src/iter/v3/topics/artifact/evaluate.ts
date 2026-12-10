// artifact topic 的评测:Evaluate 签名与 code topic 一致(每题一个 CaseResult)。
// 每题:跑候选 iter 图 → 宿主 judge(冻结的判官,k 次取多数)→ Outcome:
//   放行 ∧ judge 通过 = D;放行 ∧ 不过 = M(误放);拦截 ∧ 通过 = b(误拦);拦截 ∧ 不过 = B;运行错误 = X。
// 分数(judge 均分)写进 CaseResult.score → eval.json 的 scores → score fitness。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { iterV3 } from '@assayer/shared';
import type { CaseResult, Evaluate } from '../../touchstone/state.js';
import type { Outcome } from '../../seed/evaluator.js';
import type { Efficiency } from '../../seed/runSeed.js';
import { judgeArtifact, type JudgeSession, type JudgeVerdict } from './judge.js';
import { runArtifactCase } from './caseRunner.js';
import { judgeSessions } from './runners.js';
import type { Topic } from '../index.js';

export type Row = Record<string, unknown>;
export interface ArtifactEvalDeps {
  topic: Topic; topicDir: string; goal: string;
  cases: Map<string, Row>;
  /** 评测工作区根:每题 <evalRoot>/<exp>/<id>/ */
  evalRoot: string;
  conc: number;
  /** 宿主给会话:编码 agent(cwd = 本题工作区,沙箱由宿主定)与只读 judge;input = 本题输入(path 类字段要放回沙箱) */
  makeSessions: (workDir: string, input: Row) => { session: iterV3.RawSession; judge: JudgeSession };
  /** 跑图前整理本题输入(进化器用:把 path 类输入拷进 workDir/input/,让生产者只看工作区、看不到数据集里的参考图) */
  prepareInput?: (workDir: string, input: Row) => Row;
  judgeTimeoutMs?: number;
  hooks?: { onStart?: (total: number) => void; onCase?: (id: string, outcome: Outcome) => void };
}

export const outcomeOf = (released: boolean, judgePass: boolean, error?: string): Outcome => {
  if (error) return 'X';
  if (released) return judgePass ? 'D' : 'M';
  return judgePass ? 'b' : 'B';
};

/** 一题:跑图 → 判官 → 结局;judge.json / trace.json 落在本题工作区(= 证据目录)。 */
export async function evalOneCase(d: ArtifactEvalDeps, iterFile: string, exp: string, id: string): Promise<CaseResult & { run: ReturnType<typeof runArtifactCase> extends Promise<infer R> ? R : never; verdict: JudgeVerdict; judgeError?: string }> {
  const row = d.cases.get(id); if (!row) throw new Error(`Evaluation: ${id} not found in the dataset`);
  const rowInput = (row.input ?? {}) as Row; const jc = (row.judge ?? {}) as Row;
  const workDir = join(d.evalRoot, exp, id); mkdirSync(workDir, { recursive: true });
  const input = d.prepareInput ? d.prepareInput(workDir, rowInput) : rowInput;
  const s = d.makeSessions(workDir, input);
  const judgeKind = d.topic.judge!.kind;
  judgeSessions.set(workDir, s.judge);   // 图内 judge 节点(候选自评)也用这个判官
  let run: Awaited<ReturnType<typeof runArtifactCase>>;
  try { run = await runArtifactCase({ iterFile, input, goal: d.goal, workDir, session: s.session, topicDir: d.topicDir, traceFile: true,
    ...(typeof jc.rubric === 'string' ? { rubric: jc.rubric } : {}), ...(typeof jc.reference === 'string' ? { reference: jc.reference } : {}),
    // script judge:图内 judge 节点要拿到本题的脚本路径(之前没传,图内自评每次报错、候选一律被自己的分数门拦下)
    ...(judgeKind === 'script' && typeof jc.script === 'string' ? { judge: { kind: 'script', k: d.topic.judge!.k, script: jc.script } } : {}) }); }
  finally { judgeSessions.delete(workDir); }
  let verdict: JudgeVerdict = { pass: false, score: 0, reasons: ['not judged'] };
  let judgeError: string | undefined;
  if (!run.error) {
    try {
      verdict = await judgeArtifact({ kind: judgeKind, k: d.topic.judge!.k, artifactDir: run.artifactDir, workDir, goal: d.goal, timeoutMs: d.judgeTimeoutMs, input,
        ...(typeof jc.rubric === 'string' ? { rubric: jc.rubric } : {}), ...(typeof jc.reference === 'string' ? { reference: jc.reference } : {}),
        ...(judgeKind === 'script' ? { script: String(jc.script ?? '') } : { session: s.judge }), judgeTemplate: judgeTemplateOf(d.topicDir) });
    } catch (e) { judgeError = e instanceof Error ? e.message : String(e); }
  }
  const outcome = outcomeOf(run.released, verdict.pass, run.error ?? judgeError);
  writeFileSync(join(workDir, 'judge.json'), JSON.stringify({ released: run.released, terminal: run.terminal, blockedReason: run.blockedReason ?? null, error: run.error ?? null, judge: verdict, judgeError: judgeError ?? null, outcome, selfScore: run.selfScore ?? null }, null, 2));
  const eff: Efficiency | null = run.efficiency;
  return { outcome, evidenceDir: workDir, efficiency: eff as CaseResult['efficiency'], ...(run.error || judgeError ? {} : { score: verdict.score }), run, verdict, ...(judgeError ? { judgeError } : {}) };
}

export function judgeTemplateOf(topicDir: string): string | undefined {
  const f = join(topicDir, 'judge.md'); return existsSync(f) ? readFileSync(f, 'utf8') : undefined;
}

/** 组装 Evaluate(iterFile 由 TouchstoneState 在每代传入);并发 ≤ conc。 */
export function makeArtifactEvaluate(d: ArtifactEvalDeps): Evaluate {
  return async (iterFile, ids, tag) => {
    const exp = tag.replace(/[^A-Za-z0-9_-]/g, '_');
    d.hooks?.onStart?.(ids.length);
    const out: Record<string, CaseResult> = {};
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Math.min(d.conc, ids.length)) }, async () => {
      for (;;) { const i = next++; if (i >= ids.length) return; const id = ids[i]!; const r = await evalOneCase(d, iterFile, exp, id); out[id] = { outcome: r.outcome, evidenceDir: r.evidenceDir, efficiency: r.efficiency, ...(r.score !== undefined ? { score: r.score } : {}) }; d.hooks?.onCase?.(id, r.outcome); }
    }));
    return out;
  };
}
