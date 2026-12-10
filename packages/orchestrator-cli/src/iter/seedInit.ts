// 种子初始化:没见过的制品 → 从 topic 的通用种子图渲染出一份可用的 seed iter。
//   落两处:iters/v3/<name>/<name>.iter.json(0.3 图 + prompts/produce.md;立刻可作进化器的 seedIter)
//          iters/<name>.iter.json(0.2 包装,strategy = graph-interp;载入即可对单个输入执行)
//   已存在就复用(对话里 A / B 两条路共用同一个种子,不重复生成)。
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { iterV3, strategyResolver, validateIter, type Iter, type IterInput } from '@assayer/shared';
import { loadTopic, TOPICS_DIR, type Topic } from './v3/topics/index.js';
import { copyIterWithRefs } from './v3/touchstone/state.js';

export interface SeedInitOptions {
  topic: string;          // topic 名(artifact)
  artifact: string;       // 制品类(ppt / doc / prompt-set …),写进 artifact.class
  goal: string;           // 进化目标,写进 iterator.config.goal(种子 prompt 与判官 rubric 都用它)
  name: string;           // kebab-case id
  repoRoot?: string;
  out?: string;           // 图目录(缺省 iters/v3/<name>/)
}
export type SeedInitResult =
  | { ok: true; name: string; reused: boolean; graphDir: string; graphFile: string; wrapperFile: string; topic: Topic }
  | { ok: false; error: string };

export const SEED_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const GRAPH_INTERP = 'registry://optimizer/graph-interp';

const flagOf = (id: string): string => '--' + id.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

/** 0.2 包装:克隆 seed-min 的壳(策略已是 graph-interp),换成制品类的 meta / graph / inputs(inputs = topic.caseSchema)。 */
export function buildArtifactWrapper(template: Iter, o: { name: string; artifact: string; goal: string; topic: Topic }): Iter {
  const goal = o.goal.trim();
  const inputs: IterInput[] = [
    // 通用可选:本次运行用什么模型(覆盖 iter 的 iterator.config.model;图片类要能读图的,见 evo iter models --vision)
    { id: 'model', label: 'Model (optional; defaults to the iter\'s own configuration; for image artifacts pick a vision-capable model — run evo iter models --vision first)', kind: 'text', required: false, flag: '--model', detect: 'For image artifacts run the model probe first (evo iter models --vision) and pick a model that can read images' },
    ...o.topic.caseSchema.map((f) => ({
    id: f.id, label: f.label, kind: f.type === 'path' ? 'path' as const : 'text' as const, ...(f.required === false ? { required: false } : {}),
    flag: flagOf(f.id), detect: f.type === 'path' ? 'Absolute path on this machine; leave empty if none' : 'Take it from the user request',
    }))];
  const w = JSON.parse(JSON.stringify(template)) as Iter;
  w.meta = { ...w.meta, id: o.name, name: `${o.artifact} seed · produce → self-check → judge (generic artifact seed)`,
    description: `Initialized from the generic artifact seed for the goal: ${goal.slice(0, 200)}${goal.length > 200 ? '…' : ''}\nGraph file iters/v3/${o.name}/${o.name}.iter.json; one task = fill in the inputs (caseSchema), run it with graph-interp, and artifacts land in archive/iter-runs/<runId>/artifact/.`,
    intents: [`produce a ${o.artifact}`, `${o.artifact} artifact`, 'adapt the seed prompt'] };
  delete w.meta.role;
  w.artifact = { ...w.artifact, class: o.artifact, target: 'registry://target/artifact' };
  const it = w.iterator as unknown as Record<string, unknown>;
  it.graph = { entry: 'produce', nodes: [
    { id: 'produce', kind: 'claim', role: 'Produce the artifact into artifact/ for the evolution goal and this task (prompt: prompts/produce.md in the graph directory)', output: { contract: 'optimization', claims: [] }, next: { to: 'selfCheck' } },
    { id: 'selfCheck', kind: 'check', impl: 'registry://run/artifact-selfcheck', on: { ok: { to: 'judge' }, bad: { retry: 'produce' } } },
    { id: 'judge', kind: 'check', impl: 'registry://run/artifact-judge', on: { pass: 'done', fail: { retry: 'produce' } } },
  ] };
  const sched = it.scheduler as { loops?: unknown[] } | undefined;
  if (sched) sched.loops = [{ id: 'retry', label: 'Self-check failed / reviewer rejected → redo', from: 'judge', to: 'produce', maxIter: 2 }];
  w.taskSuite = { ...w.taskSuite, train: `registry://suite/${o.name}` };
  if (w.governance.profile === 'product') w.governance = { ...w.governance, hardPrereqs: ['selfCheck', 'judge'] };
  w.fitness = { ...w.fitness, score: 'registry://fitness/artifact-judge-score' };
  w.inputs = inputs;
  return w;
}

export function seedInit(o: SeedInitOptions): SeedInitResult {
  const repoRoot = resolve(o.repoRoot ?? process.cwd());
  if (!SEED_NAME_RE.test(o.name)) return { ok: false, error: `Name must use lowercase letters / digits / hyphens (kebab-case): ${o.name}` };
  if (!o.goal.trim()) return { ok: false, error: 'Evolution goal is missing (goal)' };
  if (!SEED_NAME_RE.test(o.artifact)) return { ok: false, error: `Artifact class must use lowercase letters / digits / hyphens: ${o.artifact}` };
  let topic: Topic;
  try { topic = loadTopic(o.topic, TOPICS_DIR); } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  if (topic.kind !== 'artifact' || !topic.seed) return { ok: false, error: `topic ${topic.name} is not an artifact topic and has no generic seed graph` };

  const graphDir = o.out ? resolve(repoRoot, o.out) : join(repoRoot, 'iters', 'v3', o.name);
  const graphFile = join(graphDir, `${o.name}.iter.json`);
  const wrapperFile = join(repoRoot, 'iters', `${o.name}.iter.json`);
  if (existsSync(graphFile)) {
    if (!existsSync(wrapperFile)) return { ok: false, error: `Graph already exists but its wrapper is missing: ${graphFile} (delete the graph directory and start over, or add ${wrapperFile})` };
    return { ok: true, name: o.name, reused: true, graphDir, graphFile, wrapperFile, topic };
  }
  // 图 + 引用文件(prompts/produce.md)拷过去:copyIterWithRefs 只带引用到的文件;主文件按新名写,模板同名的删掉
  const tplFile = join(TOPICS_DIR, topic.name, topic.seed);
  const tpl = iterV3.V3IterSchema.parse(JSON.parse(readFileSync(tplFile, 'utf8')));
  const goal = o.goal.trim();
  const graph = { ...tpl, meta: { ...tpl.meta, id: o.name, name: `${o.artifact} seed · produce → self-check → judge`, description: `${tpl.meta.description}\n\nEvolution goal: ${goal}`, intents: [`produce a ${o.artifact}`] },
    artifact: { ...tpl.artifact, class: o.artifact }, iterator: { ...tpl.iterator, config: { ...(tpl.iterator.config ?? {}), goal, topic: topic.name } } };
  copyIterWithRefs(tplFile, graphDir);
  const copied = join(graphDir, topic.seed);
  if (copied !== graphFile) unlinkSync(copied);
  mkdirSync(graphDir, { recursive: true });
  writeFileSync(graphFile, JSON.stringify(graph, null, 2) + '\n');
  const v = iterV3.validateV3Iter(graph, { baseDir: graphDir, categoryOf: iterV3.runCategoryOf });
  if (!v.ok) return { ok: false, error: `Rendered seed iter is invalid:\n${v.errors.map((e) => `  ${e.path} ${e.message}`).join('\n')}` };

  const tplWrapper = join(repoRoot, 'iters', 'seed-min.iter.json');
  if (!existsSync(tplWrapper)) return { ok: false, error: `Wrapper template not found: ${tplWrapper}` };
  const wrapper = buildArtifactWrapper(JSON.parse(readFileSync(tplWrapper, 'utf8')) as Iter, { name: o.name, artifact: o.artifact, goal, topic });
  const wv = validateIter(wrapper, { resolver: (ref) => ref === GRAPH_INTERP || strategyResolver(ref) });
  if (!wv.ok) return { ok: false, error: `Wrapper iter is invalid:\n${wv.errors.map((e) => `  ${e.path} ${e.message}`).join('\n')}` };
  writeFileSync(wrapperFile, JSON.stringify(wrapper, null, 2) + '\n');
  return { ok: true, name: o.name, reused: false, graphDir, graphFile, wrapperFile, topic };
}
