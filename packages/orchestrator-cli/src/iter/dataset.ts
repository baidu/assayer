// 数据集读取与划分:jsonl 一行一个 case;按比例 seeded shuffle 划 train / val / test,
// 写 ids 文件 + manifest.json(比例、seed、各文件 sha256,与 loadIds 的校验同口径)。test 只给终选后跑一次,进化器拿不到。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { caseIdOf, loadTopic, type Topic } from './v3/topics/index.js';
import { sha256OfIds } from './v3/seed/scheduler.js';

export type Row = Record<string, unknown>;
export interface Split { train: string[]; val: string[]; test: string[] }
export interface SplitOpts { train: number; val: number; test: number; seed: number }
export interface Manifest {
  dataset: string; datasetSha256: string; topic: string; ratios: { train: number; val: number; test: number }; seed: number;
  counts: { total: number; train: number; val: number; test: number };
  files: { train: { file: string; sha256: string }; val: { file: string; sha256: string } | null; test: { file: string; sha256: string } | null };
}


/** 可复现的 PRNG(mulberry32):同 seed 同序列。 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function parseDataset(text: string): Row[] {
  return text.split('\n').map((l, i) => {
    if (!l.trim()) return null;
    try { return JSON.parse(l) as Row; } catch (e) { throw new Error(`Dataset line ${i + 1} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`); }
  }).filter((r): r is Row => r !== null);
}

/** 校验:id 非空且唯一;artifact topic 每行 `input` 要有 caseSchema 的必填字段。返回 id 列表。 */
export function validateRows(rows: Row[], topic: Topic): string[] {
  const ids: string[] = []; const seen = new Set<string>();
  rows.forEach((r, i) => {
    const id = caseIdOf(topic, r);
    if (!id) throw new Error(`Dataset line ${i + 1} is missing ${topic.caseIdField}`);
    if (seen.has(id)) throw new Error(`Duplicate dataset id: ${id}`);
    seen.add(id); ids.push(id);
    if (topic.caseSchema.length) {
      const input = r.input;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`Dataset line ${i + 1} (${id}) is missing the input object (required by the caseSchema of topic ${topic.name})`);
      for (const f of topic.caseSchema) if (f.required !== false && (input as Row)[f.id] === undefined) throw new Error(`Dataset line ${i + 1} (${id}) is missing required input ${f.id} (${f.label})`);
    }
  });
  return ids;
}

/** 按比例划分:比例归一化后取 floor,余数补进 train;val / test 比例为 0 则为空。 */
export function splitIds(ids: string[], o: SplitOpts): Split {
  const sum = o.train + o.val + o.test;
  if (!(sum > 0)) throw new Error('train / val / test ratios must sum to > 0');
  if (o.train < 0 || o.val < 0 || o.test < 0) throw new Error('Ratios must not be negative');
  const order = [...ids];
  const r = rng(o.seed);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [order[i], order[j]] = [order[j]!, order[i]!]; }
  const nVal = Math.floor(order.length * o.val / sum); const nTest = Math.floor(order.length * o.test / sum);
  const val = order.slice(0, nVal); const test = order.slice(nVal, nVal + nTest); const train = order.slice(nVal + nTest);
  // 各集合内部按原顺序排,便于人读
  const rank = new Map(ids.map((id, i) => [id, i]));
  const byOrig = (a: string, b: string): number => rank.get(a)! - rank.get(b)!;
  return { train: train.sort(byOrig), val: val.sort(byOrig), test: test.sort(byOrig) };
}

const idsText = (ids: string[]): string => ids.join('\n') + (ids.length ? '\n' : '');

/** 划分并落盘:train.ids / val.ids / test.ids + manifest.json。返回 manifest。 */
export function writeSplit(rows: Row[], topic: Topic, o: SplitOpts, outDir: string, datasetPath: string, minAuto = 10): Manifest {
  const ids = validateRows(rows, topic);
  if (ids.length < minAuto) throw new Error(`Dataset has only ${ids.length} cases, too few for an automatic split (at least ${minAuto}); provide the train / val / test ids files directly`);
  const s = splitIds(ids, o);
  mkdirSync(outDir, { recursive: true });
  const files: Manifest['files'] = { train: { file: 'train.ids', sha256: sha256OfIds(idsText(s.train)) }, val: null, test: null };
  writeFileSync(join(outDir, 'train.ids'), idsText(s.train));
  if (s.val.length) { writeFileSync(join(outDir, 'val.ids'), idsText(s.val)); files.val = { file: 'val.ids', sha256: sha256OfIds(idsText(s.val)) }; }
  if (s.test.length) { writeFileSync(join(outDir, 'test.ids'), idsText(s.test)); files.test = { file: 'test.ids', sha256: sha256OfIds(idsText(s.test)) }; }
  const m: Manifest = {
    dataset: resolve(datasetPath), datasetSha256: createHash('sha256').update(readFileSync(datasetPath)).digest('hex'), topic: topic.name,
    ratios: { train: o.train / (o.train + o.val + o.test), val: o.val / (o.train + o.val + o.test), test: o.test / (o.train + o.val + o.test) }, seed: o.seed,
    counts: { total: ids.length, train: s.train.length, val: s.val.length, test: s.test.length }, files,
  };
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  return m;
}

/** 读 manifest(进化器 / 控制台用);不存在或坏了返回 null。 */
export function readManifest(outDir: string): Manifest | null {
  const f = join(outDir, 'manifest.json');
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, 'utf8')) as Manifest; } catch { return null; }
}

export function splitDatasetFile(datasetPath: string, topicName: string, o: SplitOpts, outDir: string): Manifest {
  if (!existsSync(datasetPath)) throw new Error(`Dataset not found: ${datasetPath}`);
  return writeSplit(parseDataset(readFileSync(datasetPath, 'utf8')), loadTopic(topicName), o, outDir, datasetPath);
}
