// GEPA 进化提议:编码 agent(只读会话)读基线 GEPA 的几次运行产物,提出一份派生 iter。
// 与 Touchstone 的 propose.mts 同一套路,区别:这里明确允许改图结构(节点增删、路由、runner 引用)与新建 file: runner。
// 提议者输出 JSON:{ rationale, edits },edits 是 IterEdit({set,value} / {del} / {file,from,to}),外加 {create:"file:gepa/…", text} 新建文件。
// 本脚本:应用改动 → 写派生目录 → 按派生文件自己的目录载入校验(runner 注册、file: 载入)→ checkDerivationV3;不过就带错误续问(最多再问 2 次)。
// 不交给提议者的:数据集的 test 切分(held-out,只在 test_eval.py 用)。
// 用法:tsx scripts/iter/gepa/propose.mts --runs <dir1,dir2,…> --out <派生目录> [--base iters/v3/gepa.iter.json] [--id gepa-v3-g1] [--reply <回复文件>]
import { mkdir, writeFile, cp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCodingAgent } from '../../../packages/shared/src/ports/registry.js';
import { validateV3Iter } from '../../../packages/shared/src/iter/v3/validate.js';
import { v3IterHash, checkDerivationV3 } from '../../../packages/shared/src/iter/v3/files.js';
import { runCategoryOf } from '../../../packages/shared/src/iter/v3/runtime.js';
import { registerGepaRunners } from '../../../packages/shared/src/iter/v3/algos/gepa.js';
import { mutateIter, type IterEdit } from '../../../packages/shared/src/testing/iterEquiv/mutate.js';
import type { V3Iter } from '../../../packages/shared/src/iter/v3/schema.js';
import { profileFromEnv, isolated } from '../../../packages/shared/src/adapters/sandbox/profile.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1]! : d; };
const RUNS = (arg('--runs') ?? (() => { throw new Error('Missing --runs'); })()).split(',').map((p) => resolve(p));
const OUT = resolve(arg('--out') ?? (() => { throw new Error('Missing --out'); })());
const BASE = resolve(arg('--base', join(ROOT, 'iters/v3/gepa.iter.json'))!);
const ID = arg('--id', 'gepa-v3-g1')!;
const TIMEOUT_MS = Number(arg('--timeout-ms', '2400000'));
const REPLY = arg('--reply');
// 隔离基建:提议者只看得到自己的工作区、私有 HOME / tmp 与 EVO_AGENT_KEEP 里的底座安装目录(数据集 test 切分在被盖的根下);没配隔离就不调底座
const ENV_SBX = profileFromEnv();
if (!REPLY && !isolated(ENV_SBX) && process.env.EVO_PROPOSE_NO_ISOLATE !== '1')
  throw new Error('The proposer must run under isolation: set EVO_AGENT_HIDE (data roots to hide, colon-separated) and EVO_AGENT_KEEP (base install directories); to run without isolation on purpose set EVO_PROPOSE_NO_ISOLATE=1');

type R = Record<string, any>;
registerGepaRunners(() => { throw new Error('The bridge must not be called during the propose stage'); });
const load = (file: string) => validateV3Iter(JSON.parse(readFileSync(file, 'utf8')), { categoryOf: runCategoryOf, requireRegistered: true, baseDir: dirname(file) });
const baseV = load(BASE);
if (!baseV.ok) throw new Error('Parent iter failed validation: ' + JSON.stringify(baseV.errors));
const baseIter = JSON.parse(readFileSync(BASE, 'utf8')) as R; const baseFiles = baseV.files!; const baseHashes = baseV.fileHashes!;

// ── 提议者的只读工作区 ──
const WS = join(OUT, '_proposer');
await mkdir(join(WS, 'iter'), { recursive: true });
await cp(join(dirname(BASE), 'gepa'), join(WS, 'iter', 'gepa'), { recursive: true });
await writeFile(join(WS, 'iter', 'gepa.iter.json'), readFileSync(BASE, 'utf8'));
await mkdir(join(WS, 'ref'), { recursive: true });
await cp(join(ROOT, 'scripts/iter/gepa/bridge.py'), join(WS, 'ref', 'bridge.py'));
await cp(join(ROOT, 'packages/shared/src/iter/v3/algos/gepa.ts'), join(WS, 'ref', 'gepa-runners.ts'));
const names: string[] = [];
for (const r of RUNS) {
  const n = basename(r); names.push(n);
  await mkdir(join(WS, 'runs', n), { recursive: true });
  for (const f of ['trace.json', 'result.json', 'tape.jsonl']) await cp(join(r, f), join(WS, 'runs', n, f)).catch(() => {});
}
await writeFile(join(WS, 'EDITABLE.json'), JSON.stringify(baseIter.editable, null, 1));
const sandbox = isolated(ENV_SBX) ? { ...ENV_SBX, keep: [...ENV_SBX.keep, WS], home: join(OUT, '.agent-home'), tmp: join(OUT, '.agent-tmp') } : ENV_SBX;

const QUERY = `你是 GEPA 优化器的**进化提议者**。GEPA 是一个 prompt 优化算法(反思式变异 + Pareto 选亲代 + 可选合并),整套控制流写在一份 iter 文件里,
被优化的对象是任务模型的系统提示(候选)。你的任务:读这份 iter 在 ${names.length} 次运行(同一数据集、不同 seed)上的产物,找出**优化器本身**可以改进的地方,提出一份派生 iter。

## 工作区(只读,cwd)
- \`iter/gepa.iter.json\`:亲代 iter。\`iterator.graph\` 是图:顶层是预算循环,G1 子图是一次反思变异(选亲代 → 抽 minibatch → 亲代评测 → 打分 → 满分跳过 → 反思 → 解析 → 子代评测 → 打分),\`acc\` 判子代是否接受,G3 全量评测入档,G2 是合并。\`iterator.config\` 是常数与选择器。
- \`iter/gepa/prompts/\`:反思模板 reflect.md(槽位 {{curr_param}} 当前组件文本、{{side_info}} 反思数据集)、候选评测的系统 / 用户模板。
- \`ref/gepa-runners.ts\`、\`ref/bridge.py\`:\`registry://gepa/*\` runner 的实现(每个是对 GEPA 原生函数的一次调用),看它们输入输出什么。
- \`runs/<运行>/\`:\`trace.json\` 图上走过的节点与路由,\`result.json\` 最终候选与 valset 分数、评测次数,\`tape.jsonl\` 全部模型调用的请求与回复、随机抽取。
- \`EDITABLE.json\`:允许改的位置。

## 能改什么
- 图结构:节点增删、路由、check 判据、节点输入、子图、runner 引用都可以改;改完必须仍是合法的图(路由目标存在、registry runner 已注册)。
- 新建 runner:run 节点的 \`impl\` 可以写 \`file:gepa/runners/<名字>.py\`(或 .ts),文件里定义 \`run(inputs, config)\`,输入输出都是 JSON;
  它在隔离环境里跑(断网、看不到模型网关,拿不到 GEPA 的内部状态),只能用节点 \`inputs\` 绑定进来的值(其他节点的输出、\`iter.x\` 配置、\`task.x\`)。
  要随机数或模型调用的,仍由图上的 agent / registry 节点做。类别只能是 operator 或 score。
- 模板文件、\`iterator.config\`(minibatch、mergeSubsample、selector 可选 pareto / current_best / {"type":"epsilon_greedy","epsilon":x} / {"type":"top_k_pareto","k":n}、perfectScore 等)。

## 约束
- 改的是**优化器**,必须对任意 GEPA 任务都成立:模板、runner、判据里不许写这个数据集的任务知识(题型、答案格式、解题技巧)。
- 评测预算(\`budget\` 检查与 \`evals\` 计数)不许绕过,每次候选评测都要计入预算;不许跳过 valset 全量评测直接入档。
- 至少有一处图结构改动或新建 runner;总体保持小而有针对性,说明预期哪一步的行为会变。

## 输出
先简要写诊断(引用产物里的原文:哪几轮、哪一步、为什么没有改进),然后在**回复最后**给一个 \`\`\`json 代码块:
{"rationale":"要改的机制、为什么、预期效果","edits":[ ... ]}
edits 每项四种之一:
- {"set":"<JSON Pointer>","value":<新值>}  写 iter 里的一个值(如 "/iterator/graph/nodes/12/graph/nodes/3",数组下标写数字)
- {"del":"<JSON Pointer>"}  删一个键或数组元素(同一数组删多个时从后往前删)
- {"file":"file:gepa/<路径>","from":"<原文片段>","to":"<新片段>"}  改已有文件,from 必须恰好出现一次
- {"create":"file:gepa/runners/<名字>.py","text":"<完整文件内容>"}  新建文件
`;

const lastJson = (body: string): R => {
  const ms = [...body.matchAll(/```json\s*([\s\S]*?)```/g)];
  const t = ms.length ? ms[ms.length - 1]![1]! : body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1);
  return JSON.parse(t) as R;
};

let query = QUERY; let conversationId: string | undefined; const tries: R[] = [];
// --continue <上一份 proposal.json>:上一份提议当时过了校验,后来校验加严(或运行时暴露问题)才不能用;回到同一对话带错误续问
const CONT = arg('--continue');
if (CONT) {
  const prev = JSON.parse(readFileSync(resolve(CONT), 'utf8')) as R;
  const ld = load(String(prev.derived));
  if (ld.ok) throw new Error(`${prev.derived} still passes load validation, so no follow-up is needed`);
  conversationId = prev.conversationId as string;
  query = `你上一份提议(${basename(String(prev.derived))})在加严后的载入校验下不能用:${JSON.stringify(ld.errors).slice(0, 2000)}\n` +
    '请按原要求修正(工作区里的亲代 iter 没变),并在回复最后重新给出完整的 ```json 代码块(rationale + edits,edits 仍相对亲代 iter)。';
  tries.push({ attempt: 0, from: CONT, error: JSON.stringify(ld.errors).slice(0, 2000) });
}
for (let k = 0; k < 3; k++) {
  const out = REPLY ? { status: 'ok', body: readFileSync(REPLY, 'utf8') } as R : await getCodingAgent().run({ query, cwd: WS, readOnly: true, timeoutMs: TIMEOUT_MS, tag: 'evo-propose-gepa', sandbox,
    ...(process.env.MAIN_MODEL ? { model: process.env.MAIN_MODEL } : {}), ...(conversationId ? { conversationId } : {}),
    eventLogPath: join(OUT, `_proposer-session-${k}.jsonl`) } as never) as unknown as R;
  conversationId = (out.conversationId as string | undefined) ?? conversationId;
  const body = String(out.body ?? '');
  await writeFile(join(OUT, `_proposer-reply-${k}.md`), body);
  try {
    if (out.status === 'infra' || !body.trim()) throw new Error(`The coding agent returned no reply (status=${String(out.status)})`);
    const p = lastJson(body);
    const all = p.edits as (IterEdit | { create: string; text: string })[];
    if (!Array.isArray(all) || !all.length) throw new Error('edits is empty or not an array');
    const created = all.filter((e): e is { create: string; text: string } => 'create' in e);
    for (const c of created) {
      if (!/^file:gepa\/[\w./-]+$/.test(c.create) || c.create.includes('..')) throw new Error(`Invalid path for a new file: ${c.create}`);
      if (baseFiles[c.create] !== undefined) throw new Error(`${c.create} already exists; to edit an existing file use {file,from,to}`);
    }
    const u = mutateIter({ iter: baseIter, files: baseFiles }, all.filter((e) => !('create' in e)) as IterEdit[]);
    u.iter.meta = { ...(u.iter.meta as R), id: ID };
    u.iter.lineage = { parentId: baseIter.meta.id, parentVersion: String(baseIter.formatVersion), parentHash: v3IterHash(baseIter as V3Iter, baseHashes) };
    await cp(join(dirname(BASE), 'gepa'), join(OUT, 'gepa'), { recursive: true, force: true });
    for (const [ref, t] of Object.entries(u.files)) if (t !== baseFiles[ref]) await writeFile(join(OUT, ref.slice('file:'.length)), t);
    for (const c of created) { const f = join(OUT, c.create.slice('file:'.length)); await mkdir(dirname(f), { recursive: true }); await writeFile(f, c.text); }
    const file = join(OUT, `${ID}.iter.json`);
    await writeFile(file, JSON.stringify(u.iter, null, 1) + '\n');
    const ld = load(file);
    if (!ld.ok) throw new Error(`Derived iter failed load validation: ${JSON.stringify(ld.errors)}`);
    const created_ = created.map((c) => c.create).filter((r) => ld.fileHashes?.[r] === undefined);
    if (created_.length) throw new Error(`New file(s) not referenced by the graph: ${created_.join(', ')}`);
    const d = checkDerivationV3(baseIter as V3Iter, baseHashes, JSON.parse(readFileSync(file, 'utf8')) as V3Iter, ld.fileHashes!);
    if (!d.ok) throw new Error(`Derivation check failed: ${JSON.stringify(d.errors)}`);
    const structural = d.changedPaths.some((x) => /\/(nodes\/\d+(\/(next|on|impl|graph|inputs))?|entry)$/.test(x) || /\/(next|on|impl|entry)(\/|$)/.test(x)) || d.changedFiles.some((f) => f.startsWith('file:gepa/runners/'));
    if (!structural) throw new Error('No graph structure change or new runner (at least one is required this round)');
    const rec = { base: BASE, derived: file, id: ID, attempts: k + 1, conversationId, rationale: p.rationale, edits: all, derivation: d,
      parentHash: u.iter.lineage.parentHash, derivedHash: v3IterHash(JSON.parse(readFileSync(file, 'utf8')) as V3Iter, ld.fileHashes!),
      changedFileHashes: Object.fromEntries(d.changedFiles.map((f) => [f, { base: baseHashes[f] ?? null, derived: ld.fileHashes![f] }])), runs: RUNS, tries };
    await writeFile(join(OUT, 'proposal.json'), JSON.stringify(rec, null, 1));
    console.log(JSON.stringify({ ok: true, derived: file, attempts: k + 1, changedPaths: d.changedPaths, changedFiles: d.changedFiles, rationale: p.rationale }));
    process.exit(0);
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 2000);
    tries.push({ attempt: k + 1, error: msg });
    console.error(`[propose] proposal from attempt ${k + 1} is unusable: ${msg}`);
    query = `你上一份提议不能用:${msg}\n请按原要求修正,并在回复最后重新给出完整的 \`\`\`json 代码块(rationale + edits)。`;
  }
}
await writeFile(join(OUT, 'proposal.json'), JSON.stringify({ ok: false, tries, runs: RUNS, base: basename(BASE) }, null, 1));
console.log(JSON.stringify({ ok: false, tries }));
process.exit(1);
