// Topic 适配器:进化器对不同制品的差别全部收在这里 ——
// 数据集一行的 id 字段、输入字段(caseSchema)、评测方式(harness = 路线二的 batch.sh;artifact = 内置 caseRunner + judge)、
// judge、fitness 口径、去实例化 lint 词、种子图、给 Resumer 的制品说明。目录布局:iters/v3/topics/<name>/topic.json + 引用文件。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TopicCaseField { id: string; label: string; type: 'string' | 'path' | 'json'; required?: boolean }
export interface Topic {
  name: string;
  kind: 'code' | 'artifact';
  title: string;
  /** 数据集每行的 case id 字段(code = instance_id,artifact = id)。 */
  caseIdField: string;
  /** 跑一个 case 要的输入(artifact);code 的题面由 harness 准备,这里为空。 */
  caseSchema: TopicCaseField[];
  evaluate: 'harness' | 'artifact';
  /** artifact:llm(goal + judge.md + 逐题 rubric,k 次取多数)/ script(数据集给的打分脚本);code:由 harness 的放出 × judge 判决定,null。 */
  judge: { kind: 'llm' | 'script'; k: number } | null;
  /** swe = delivered − misrelease − max(0, 7 − delivered);score = mean(分数) − 罚 × 误放。 */
  fitness: { kind: 'swe' | 'score'; misreleasePenalty?: number };
  lintWords: string[];
  seed: string | null;
  resumerHints: string | null;
}

export const TOPICS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../iters/v3/topics');

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 读 + 校验 topic.json;引用文件(seed / resumerHints)必须存在。错误信息直接给人和 agent 看。 */
export function loadTopic(name: string, topicsDir: string = TOPICS_DIR): Topic {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`Invalid topic name: ${name}`);
  const file = join(topicsDir, name, 'topic.json');
  if (!existsSync(file)) throw new Error(`No such topic: ${name} (available: ${listTopics(topicsDir).join(' / ') || 'none'})`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`topic.json of topic ${name} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`); }
  if (!isObj(raw)) throw new Error(`topic ${name}: topic.json must be an object`);
  const err = (m: string): never => { throw new Error(`topic ${name}:${m}`); };
  const kind = raw.kind as Topic['kind']; if (kind !== 'code' && kind !== 'artifact') err(`kind must be code / artifact (got ${String(kind)})`);
  const evaluate = raw.evaluate as Topic['evaluate']; if (evaluate !== 'harness' && evaluate !== 'artifact') err(`evaluate must be harness / artifact`);
  const fitness = isObj(raw.fitness) ? raw.fitness : err('fitness is missing');
  if (fitness.kind !== 'swe' && fitness.kind !== 'score') err('fitness.kind must be swe / score');
  if (!Array.isArray(raw.caseSchema)) err('caseSchema must be an array');
  for (const f of raw.caseSchema as unknown[]) {
    if (!isObj(f) || typeof f.id !== 'string' || typeof f.label !== 'string' || !['string', 'path', 'json'].includes(String(f.type))) err(`Invalid caseSchema field: ${JSON.stringify(f)}`);
  }
  let judge: Topic['judge'] = null;
  if (raw.judge !== null && raw.judge !== undefined) {
    const j = raw.judge as Record<string, unknown>;
    if (!isObj(j) || (j.kind !== 'llm' && j.kind !== 'script')) err('judge.kind must be llm / script');
    judge = { kind: j.kind as 'llm' | 'script', k: Number(j.k ?? 1) > 0 ? Number(j.k ?? 1) : 1 };
  }
  if (evaluate === 'artifact' && !judge) err('artifact evaluation requires a judge');
  if (evaluate === 'harness' && judge) err('harness evaluation lets the harness decide the outcome; do not configure a judge');
  for (const rel of [raw.seed, raw.resumerHints]) if (typeof rel === 'string' && !existsSync(join(topicsDir, name, rel))) err(`Referenced file does not exist: ${rel}`);
  if (kind === 'artifact' && typeof raw.seed !== 'string') err('artifact topic must provide seed (the generic seed graph)');
  if (!Array.isArray(raw.lintWords) || (raw.lintWords as unknown[]).some((w) => typeof w !== 'string')) err('lintWords must be an array of strings');
  if (typeof raw.caseIdField !== 'string' || !raw.caseIdField) err('caseIdField is missing');
  return {
    name, kind, title: String(raw.title ?? name), caseIdField: raw.caseIdField as string,
    caseSchema: raw.caseSchema as TopicCaseField[], evaluate, judge,
    fitness: { kind: fitness.kind as 'swe' | 'score', ...(typeof fitness.misreleasePenalty === 'number' ? { misreleasePenalty: fitness.misreleasePenalty } : {}) },
    lintWords: raw.lintWords as string[], seed: (raw.seed as string | null | undefined) ?? null, resumerHints: (raw.resumerHints as string | null | undefined) ?? null,
  };
}

export function listTopics(topicsDir: string = TOPICS_DIR): string[] {
  if (!existsSync(topicsDir)) return [];
  return readdirSync(topicsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(topicsDir, d.name, 'topic.json'))).map((d) => d.name).sort();
}

/** 数据集一行 → case id。 */
export const caseIdOf = (topic: Topic, row: Record<string, unknown>): string => String(row[topic.caseIdField] ?? '');
