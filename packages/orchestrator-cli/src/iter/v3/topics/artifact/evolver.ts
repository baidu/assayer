// artifact topic 接进进化器:把 spec 映射成 TouchstoneState 要的 evaluate / lintWords / catalog / summarize / topicText,
// 以及终选后在 test 上跑一次(final_test.json)。code topic 仍走 runTouchstone.ts 的 harness 路径,两边共用 TouchstoneState 与图。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { iterV3 } from '@assayer/shared';
import { TouchstoneState, type Evaluate } from '../../touchstone/state.js';
import type { Outcome } from '../../seed/evaluator.js';
import { loadIds } from '../../seed/scheduler.js';
import { parseDataset, validateRows, type Row } from '../../../dataset.js';
import { stageInputFiles } from './caseRunner.js';
import { loadTopic, TOPICS_DIR, caseIdOf, type Topic } from '../index.js';
import { makeArtifactEvaluate, type ArtifactEvalDeps } from './evaluate.js';
import { coderSession, judgeSession, judgeModelOf } from './sessions.js';

import { artifactSummary } from './summary.js';
import { registerArtifactRunners } from './runners.js';
import { setFitness, scoreFitness } from '../../touchstone/census.js';

/** 进化器 Spec 的 artifact 部分(与 runTouchstone.ts 的 Spec 合并使用)。 */
export interface ArtifactSpecPart {
  runId: string; root: string; seedIter: string;
  goal?: string;                     // 进化目标(judge rubric 与种子 prompt 共用);缺了报错
  dataset: string;                   // 数据集 jsonl(train / val / test 的题都在里面)
  suite: { name: string; idsFile: string; sha256: string };
  test?: { idsFile: string; sha256: string };   // 给了就在终选后跑一次,写 final_test.json
  val?: { idsFile: string; sha256: string };    // 给了就每代在验证集上跑一次(采纳检查用);缺省不跑验证
  conc: number; timeoutMs?: number; mustHide?: string[];
  repoRoot?: string;                 // 定位仓库(盖住 iters/ 不给判官 / 生产者看);缺省 cwd
  /** 评测判官的模型(进化器输入;一次进化内冻结);缺省链见 sessions.judgeModelOf */
  judgeModel?: string;
  /** 被进化 iter 的起点模型(runTouchstone 在 init 前写进 gen-0);这里只透传 */
  seedModel?: string;
}

export interface ArtifactEvolver {
  st: TouchstoneState;
  ids: string[];
  valIds: string[];
  testIds: string[];
  evaluate: Evaluate;
  cases: Map<string, Row>;
  topic: Topic;
}

/** Resumer 的 {{topic}}:topic 目录的 resumer-topic.md + 进化目标。 */
export function topicTextOf(topic: Topic, goal: string, topicsDir = TOPICS_DIR): string {
  const f = topic.resumerHints ? join(topicsDir, topic.name, topic.resumerHints) : '';
  const hints = f && existsSync(f) ? readFileSync(f, 'utf8') : '';
  return [`## 进化目标(用户定的,判官按它打分)`, goal.trim(), '', hints.trim()].filter(Boolean).join('\n');
}

/** topic 目录有 CATALOG.md 就用它(制品的部件目录),没有用进化器通用的。 */
export function catalogOf(topic: Topic, fallback: string, topicsDir = TOPICS_DIR): string {
  const f = join(topicsDir, topic.name, 'CATALOG.md');
  return existsSync(f) ? f : fallback;
}

export function makeArtifactEvolver(spec: ArtifactSpecPart, topicName = 'artifact', hooks: { onStart?: (n: number) => void; onCase?: (id: string, outcome: Outcome) => void } = {}, sessions?: ArtifactEvalDeps['makeSessions']): ArtifactEvolver {
  const topic = loadTopic(topicName);
  if (topic.evaluate !== 'artifact') throw new Error(`topic ${topic.name} is not artifact evaluation`);
  if (!spec.goal?.trim()) throw new Error('artifact topic requires spec.goal (evolution goal)');
  // fitness 口径按 topic 切换(score = 分数均值 − 罚 × 误放);一个进程一个 topic
  setFitness(scoreFitness(topic.fitness.misreleasePenalty ?? 1));
  const rows = parseDataset(readFileSync(spec.dataset, 'utf8'));
  validateRows(rows, topic);   // id 非空唯一、artifact 每行 input 带必填字段;不合法直接抛
  const byId = new Map(rows.map((r) => [caseIdOf(topic, r), r]));
  const ids = loadIds(spec.suite.idsFile, spec.suite.sha256);
  const testIds = spec.test ? loadIds(spec.test.idsFile, spec.test.sha256) : [];
  const valIds = spec.val ? loadIds(spec.val.idsFile, spec.val.sha256) : [];
  const missing = [...ids, ...valIds, ...testIds].filter((id) => !byId.has(id));
  if (missing.length) throw new Error(`Cases missing from the dataset: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? '…' : ''}`);
  const repoRoot = spec.repoRoot ?? process.cwd();
  // 沙箱(真机踩过:生产者会去数据集目录找生成脚本、读 img.jsonl 里的参考图):
  //   生产者 = 整个仓库 + 数据集都盖住,只放回本题工作区(原图由宿主拷进 workDir/input/);
  //   判官 = 盖住仓库(候选图 / 别题),但放回数据集目录(看参考图)
  const datasetDir = dirname(spec.dataset);
  const producerHide = [repoRoot, datasetDir, ...(spec.mustHide ?? [])];
  const judgeHide = [spec.root, join(repoRoot, 'iters'), ...(spec.mustHide ?? [])];
  const evalRoot = join(spec.root, 'eval');
  // 本题输入里的路径类字段拷进 workDir/input/(stageInputFiles),task 里换成拷贝路径
  const prepareInput = stageInputFiles;
  const judgeModel = judgeModelOf(spec);
  registerArtifactRunners({ goal: spec.goal, judge: { kind: topic.judge!.kind, k: 1, sessionFor: (w) => judgeSession({ workDir: w, extraDirs: [datasetDir], hide: judgeHide, logDir: join(w, 'logs') }, judgeModel), timeoutMs: spec.timeoutMs }, topicDir: join(TOPICS_DIR, topic.name) });
  const deps: ArtifactEvalDeps = { topic, topicDir: join(TOPICS_DIR, topic.name), goal: spec.goal, cases: byId, evalRoot, conc: spec.conc, prepareInput,
    makeSessions: sessions ?? ((_workDir: string) => ({
      // 生产者:只看本题工作区(原图拷贝在 input/);仓库 / 数据集 / 候选图全盖住
      session: coderSession({ workDir: _workDir, hide: producerHide, logDir: join(_workDir, 'logs'), timeoutMs: spec.timeoutMs }),
      // 判官:只读断网;盖住仓库里的候选图与别题,放回数据集目录(参考图)
      judge: judgeSession({ workDir: _workDir, extraDirs: [datasetDir], hide: judgeHide, logDir: join(_workDir, 'logs') }, judgeModel),
    })),
    hooks: { onStart: hooks.onStart, onCase: hooks.onCase } };
  const evaluate = makeArtifactEvaluate(deps);
  const validate = (raw: unknown, baseDir: string) => iterV3.validateV3Iter(raw, { baseDir, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
  // 验证集:每代在 valIds 上跑一次,val.json 记结果;没有配 val 就和以前一样只跑训练题
  const st = new TouchstoneState({ root: spec.root, seedIter: spec.seedIter, suite: { name: spec.suite.name, ids }, evaluate, validate,
    ...(valIds.length ? { valIds, valEvaluate: evaluate } : {}),
    lintWords: [...new Set([...topic.lintWords, ...ids])],
    catalog: catalogOf(topic, join(repoRoot, 'iters', 'v3', 'touchstone', 'CATALOG.md')),
    topicText: topicTextOf(topic, spec.goal, TOPICS_DIR),
    // artifact 的真实缺省:生产者会话 60 分钟(sessions.ts coderSession),每模型 2 次、watchdog-rotate、shell 档
    hostDefaults: { timeoutMs: spec.timeoutMs ?? 3_600_000, perModel: 2, resilienceImpl: 'watchdog-rotate', defaultExecTier: 'shell' },
    summarize: (gen, cases, ctx) => artifactSummary(gen, cases, ctx) });
  return { st, ids, valIds, testIds, evaluate, cases: byId, topic };
}

export interface FinalTestSummary { final: string; ids: string[]; outcomes: Record<string, string>; scores: Record<string, number | null>; evidence: Record<string, string | null>; meanScore: number | null; delivered: number; misrelease: number; blocked: number; misblock: number; error: number; fitness: number | null;
  /** 同一组 test 题上 gen-0(种子)的对照;终选就是 gen-0 时不跑 = null。结果页拿它说明「比种子好没好」 */
  baseline?: Omit<FinalTestSummary, 'baseline'> | null }

const summarize = (gen: string, ids: string[], res: Record<string, Record<string, unknown>>): Omit<FinalTestSummary, 'baseline'> => {
  const scores = Object.values(res).map((r) => r.score).filter((x): x is number => typeof x === 'number');
  const outcomes = Object.fromEntries(Object.entries(res).map(([id, r]) => [id, String(r.outcome)]));
  const count = (o: string): number => Object.values(outcomes).filter((x) => x === o).length;
  const mean = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
  return { final: gen, ids, outcomes, scores: Object.fromEntries(Object.entries(res).map(([id, r]) => [id, typeof r.score === 'number' ? r.score : null])), evidence: Object.fromEntries(Object.entries(res).map(([id, r]) => [id, typeof r.evidenceDir === 'string' ? r.evidenceDir : null])),
    meanScore: mean === null ? null : Number(mean.toFixed(3)), delivered: count('D'), misrelease: count('M'), blocked: count('B'), misblock: count('b'), error: count('X'),
    fitness: mean === null ? null : Number((mean - count('M')).toFixed(3)) };
};

/** 终选后在 test 上跑一次(已有 final_test.json 就不重跑):逐题结局 + 判官分 + 汇总;终选不是 gen-0 时同一组题再跑一次 gen-0 作对照。绝不进 Resumer 工作区。 */
export async function runFinalTest(e: ArtifactEvolver, finalIter: string, finalGen: string, k = 1): Promise<FinalTestSummary | null> {
  const out = join(e.st.o.root, 'final_test.json');
  if (!e.testIds.length || existsSync(out)) return null;
  const run = async (iter: string, tag: string): Promise<Record<string, Record<string, unknown>>> => {
    const res: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < k; i++) Object.assign(res, await e.evaluate(iter, e.testIds, `${tag}${k > 1 ? `_r${i + 1}` : ''}`));
    return res;
  };
  const summary: FinalTestSummary = { ...summarize(finalGen, e.testIds, await run(finalIter, 'final_test')), baseline: null };
  const seedIter = finalGen === 'gen-0' ? null : e.st.iterPath('gen-0');
  if (seedIter) summary.baseline = summarize('gen-0', e.testIds, await run(seedIter, 'final_test_gen-0'));
  writeFileSync(out, JSON.stringify(summary, null, 2));
  return summary;
}
