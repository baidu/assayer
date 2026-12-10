// GEPA 等价验证驱动:
//   replay:原生录制(native_run.py 的 events.jsonl)→ 转成 iter 端口录制 → iter 图回放 → L2 逐步比对 + 调用前比对 + 结果比对 → 报告
//   live  :iter 图真实运行(OneAPI + 原生原语桥),产出轨迹与结果(L3 用)
// 用法:npx tsx scripts/iter/gepa/equiv.ts replay --native <dir> --out <dir>
//       npx tsx scripts/iter/gepa/equiv.ts live --data <json> --budget 100 --seed 0 --model <model> --out <dir>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGraph3 } from '../../../packages/shared/src/iter/v3/interpret.js';
import { validateV3Iter } from '../../../packages/shared/src/iter/v3/validate.js';
import { withIterAgents, libOf } from '../../../packages/shared/src/iter/v3/library.js';
import { execFileRunner } from '../../../packages/shared/src/iter/v3/fileRunner.js';
import { profileFromEnv } from '../../../packages/shared/src/adapters/sandbox/profile.js';
import { oneApiRaw } from '../../../packages/shared/src/iter/v3/resilience.js';
import { runCategoryOf } from '../../../packages/shared/src/iter/v3/runtime.js';
import type { RecEvent } from '../../../packages/shared/src/iter/v3/recorder.js';
import { compareL2, iterCanon, buildReport, reportMarkdown, type CanonStep } from '../../../packages/shared/src/iter/v3/equiv/index.js';
import { PyBridge } from '../../../packages/shared/src/iter/v3/algos/pybridge.js';
import { requireMainModel } from '../../../packages/shared/src/models/modelChain.js';
import { registerGepaRunners } from '../../../packages/shared/src/iter/v3/algos/gepa.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const arg = (k: string, d?: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };
const MAXTOK = 4000;

interface NEv { seq: number; kind: string; name?: string; role?: string; idx?: number; model?: string; request?: unknown; response?: unknown;
  node?: string; candidates?: unknown; choice?: unknown; event?: Record<string, unknown>; [k: string]: unknown }

const CANON_NODES = new Set(['budget', 'mChk', 'G2/pairChk', 'G2/subChk', 'G2/accChk', 'G1/perfect', 'G1/hasPrompt', 'G1/parsed', 'acc']);

/** 原生事件 → iter 端口录制(键 = iter 节点路径 + 序号)+ 原生规范步骤。 */
export function nativeToTape(events: NEv[]): { tape: RecEvent[]; canon: CanonStep[]; config: Record<string, unknown> } {
  const tape: RecEvent[] = []; const canon: CanonStep[] = [];
  const seqs = new Map<string, number>();
  const next = (path: string, port: string) => { const k = `${path}|${port}`; const n = (seqs.get(k) ?? 0) + 1; seqs.set(k, n); return n; };
  const config = (events.find((e) => e.kind === 'config') ?? {}) as Record<string, unknown>;
  let inIter = false; let evalEnds = 0; let skipped = false; let reflDs = false; let proposed = false; let decided: string | undefined;
  // merge:本轮是否进了 G2(mChk 记 merge / reflect)、G2 的结局、G2 内的评测阶段(子样本 / 全量)
  let mDecided = false; let inMerge = false; let mergeEvals = 0; let mergeDone = false;
  const decideM = (merge: boolean) => { if (!mDecided) { canon.push({ node: 'mChk', key: merge ? 'merge' : 'reflect' }); mDecided = true; } };
  const closeIter = () => {
    if (!inIter) return;
    decideM(false);
    if (mergeDone) return;
    canon.push({ node: 'G1/perfect', key: skipped ? 'skip' : 'go' });
    if (!skipped) {
      canon.push({ node: 'G1/hasPrompt', key: reflDs ? 'yes' : 'no' });
      if (reflDs) canon.push({ node: 'G1/parsed', key: proposed ? 'ok' : 'none' });
    }
    canon.push({ node: 'acc', key: decided ?? 'skip' });
  };
  for (const e of events) {
    if (e.kind === 'llm') {
      const req = { model: e.model, messages: e.request, temperature: 0, maxTokens: MAXTOK, tools: [] };
      let path: string;
      if (e.role === 'reflection') path = 'G1/reflect';
      else if (!inIter) path = `seed[${e.idx}]`;
      else if (inMerge) path = mergeEvals === 0 ? `G2/evalMerged[${e.idx}]` : `G2/evalFullM[${e.idx}]`;
      else path = evalEnds === 0 ? `G1/evalParent[${e.idx}]` : evalEnds === 1 ? `G1/evalChild[${e.idx}]` : `G3/evalFull[${e.idx}]`;
      tape.push({ path, port: 'llm', seq: next(path, 'llm'), request: req, response: { text: e.response, model: e.model } });
    } else if (e.kind === 'random' && e.node === 'merge-pair') {
      decideM(true);
      const m = e.choice as { id1: number; id2: number; ancestor: number } | null;
      tape.push({ path: 'G2/pair', port: 'random', seq: next('G2/pair', 'random'), name: 'merge-pair', request: e.candidates, response: m });
      canon.push({ node: 'G2/pairChk', key: m ? 'found' : 'none' });
      inMerge = !!m; mergeEvals = 0;
    } else if (e.kind === 'random' && e.node === 'merge-sub') {
      const ids = e.choice as number[];
      tape.push({ path: 'G2/sub', port: 'random', seq: next('G2/sub', 'random'), name: 'merge-sub', request: e.candidates, response: ids });
      canon.push({ node: 'G2/subChk', key: ids.length ? 'yes' : 'no' });
      if (!ids.length) inMerge = false;
    } else if (e.kind === 'random' && e.node === 'select') {
      decideM(false); inMerge = false;
      tape.push({ path: 'G1/select', port: 'random', seq: next('G1/select', 'random'), name: 'select', request: e.candidates, response: e.choice });
      canon.push({ node: 'G1/select', key: 'to:sample', digest: `parent=${e.choice}` });
    } else if (e.kind === 'cb') {
      const ev = e.event ?? {};
      switch (e.name) {
        case 'on_iteration_start':
          closeIter();
          canon.push({ node: 'budget', key: 'has' });
          inIter = true; evalEnds = 0; skipped = false; reflDs = false; proposed = false; decided = undefined;
          mDecided = false; inMerge = false; mergeEvals = 0; mergeDone = false; break;
        case 'on_minibatch_sampled': {
          const ids = ev.minibatch_ids as number[];
          tape.push({ path: 'G1/sample', port: 'random', seq: next('G1/sample', 'random'), name: 'sample',
            request: { n: ev.trainset_size, size: 3 }, response: ids });
          canon.push({ node: 'G1/sample', key: 'to:evalParent', digest: `ids=${JSON.stringify(ids)}` }); break;
        }
        case 'on_evaluation_end': if (inMerge) mergeEvals++; else evalEnds++; break;
        case 'on_merge_accepted': canon.push({ node: 'G2/accChk', key: 'accept' }); mergeDone = true; inMerge = false; break;
        case 'on_merge_rejected': canon.push({ node: 'G2/accChk', key: 'reject' }); mergeDone = true; inMerge = false; break;
        case 'on_evaluation_skipped': if (ev.reason === 'all_scores_perfect') skipped = true; break;
        case 'on_reflective_dataset_built': reflDs = true; break;
        case 'on_proposal_end': proposed = true; break;
        case 'on_candidate_accepted': if (!mergeDone) { decided = 'accept'; evalEnds = 2; } break;
        case 'on_candidate_rejected': decided = 'reject'; break;
        case 'on_optimization_end': closeIter(); inIter = false; canon.push({ node: 'budget', key: 'exhausted' }); break;
      }
    }
  }
  return { tape, canon, config };
}

function iterCanonGepa(trace: Parameters<typeof iterCanon>[0]): CanonStep[] {
  return iterCanon(trace, { keep: (s) => CANON_NODES.has(s.path) || s.path === 'G1/select' || s.path === 'G1/sample' })
    .map((c) => (c.node === 'G1/select' || c.node === 'G1/sample' ? c : { node: c.node, key: c.key }));
}

export interface GepaRunOpts {
  mode: 'replay' | 'live';
  /** iter 文件;引用文件(prompt、file: runner)相对它所在目录载入 */
  iterFile: string;
  /** replay:原生录制目录(events.jsonl) */
  native?: string;
  data?: string; seed?: number; budget?: number; model?: string; components?: number; useMerge?: boolean;
}

/** 跑一次 GEPA iter(回放原生录制或真跑)。变异测试与进化驱动直接调它。 */
export async function runGepaIter(o: GepaRunOpts) {
  const iterRaw = JSON.parse(readFileSync(o.iterFile, 'utf8'));
  const ref: { bridge?: PyBridge } = {};
  registerGepaRunners(() => ref.bridge!);
  const v = validateV3Iter(iterRaw, { categoryOf: runCategoryOf, requireRegistered: true, baseDir: dirname(o.iterFile) });
  if (!v.ok) throw new Error(`${o.iterFile} failed validation: ` + JSON.stringify(v.errors));
  const it = v.iter!;
  const bridge = ref.bridge = new PyBridge(join(HERE, 'bridge.py'));
  try {
    let conv: ReturnType<typeof nativeToTape> | undefined;
    let dataPath: string; let seed: number; let budget: number; let model: string;
    if (o.mode === 'replay') {
      const native: NEv[] = readFileSync(join(o.native!, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      conv = nativeToTape(native);
      dataPath = String(conv.config.data); seed = Number(conv.config.seed); budget = Number(conv.config.budget); model = String(conv.config.model);
    } else {
      dataPath = resolve(o.data!); seed = o.seed ?? 0; budget = o.budget ?? 100; model = o.model ?? requireMainModel();
    }
    const data = JSON.parse(readFileSync(dataPath, 'utf8'));
    const comps = Number(conv?.config.components ?? o.components ?? 1);
    const seedCand = (conv?.config.seed_candidate as Record<string, string> | undefined)
      ?? { system_prompt: 'You are a helpful assistant.', ...(comps >= 2 ? { answer_format: 'Follow the answer format requested in the question.' } : {}) };
    const useMerge = o.mode === 'replay' ? !!conv!.config.use_merge : !!o.useMerge;
    const task = { data: dataPath, seed, budget, trainSize: data.train.length, valset: data.val, use_merge: useMerge,
      seed_candidate: seedCand, seed_sys: Object.values(seedCand).join('\n\n') };
    const t0 = Date.now();
    const iterConfig = { ...(it.iterator.config ?? {}), model };
    // 本次 iter 的作用域:宿主里的具名定义 / 门禁取自它,不回退到 Touchstone 的基线
    const res = await withIterAgents(libOf(it, v.files, iterConfig), () => runGraph3({
      graph: it.iterator.graph, templates: it.iterator.templates, policies: it.iterator.policies,
      iterConfig, task, files: v.files,
      fileRunner: (q) => execFileRunner(q, { baseDir: dirname(o.iterFile), profile: profileFromEnv(), log: (m) => console.error(m) }),
      mode: o.mode, recorded: conv?.tape,
      live: o.mode === 'replay' ? undefined : { rawLlm: oneApiRaw({ baseUrl: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1', apiKey: process.env.ONEAPI_API_KEY ?? '' }) },
    }));
    return { res, conv, it, files: v.files ?? {}, fileHashes: v.fileHashes, wall: (Date.now() - t0) / 1000 };
  } finally { bridge.close(); }
}

async function main() {
  const mode = process.argv[2] === 'replay' ? 'replay' as const : 'live' as const;
  const out = resolve(arg('out', 'runs/gepa-equiv')!);
  mkdirSync(out, { recursive: true });
  // --iter:跑派生 iter(进化 / 变异测试)
  const iterFile = resolve(arg('iter', join(ROOT, 'iters/v3/gepa.iter.json'))!);
  const nd = mode === 'replay' ? resolve(arg('native')!) : undefined;
  const { res, conv, wall, fileHashes, it } = await runGepaIter({ mode, iterFile, native: nd, data: arg('data'), seed: Number(arg('seed', '0')),
    budget: Number(arg('budget', '100')), model: arg('model'), components: Number(arg('components', '1')), useMerge: process.argv.includes('--use-merge') });
  // 生效证据:跑的是哪份 iter、引用文件哈希、生效配置(进化核对用)
  writeFileSync(join(out, 'run.json'), JSON.stringify({ iterFile, iterId: it.meta.id, fileHashes, iterConfig: it.iterator.config ?? {} }, null, 1));
  writeFileSync(join(out, 'trace.json'), JSON.stringify(res.trace, null, 1));
  writeFileSync(join(out, 'tape.jsonl'), res.tape.events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const result = res.vars.result as Record<string, unknown>;
  writeFileSync(join(out, 'result.json'), JSON.stringify({ exit: res.exit, wall_s: wall, result }, null, 1));
  if (mode === 'replay') {
    const icanon = iterCanonGepa(res.trace);
    const l2 = compareL2(conv!.canon, icanon);
    const nres = JSON.parse(readFileSync(join(nd!, 'result.json'), 'utf8'));
    const same = JSON.stringify(nres.val_scores) === JSON.stringify(result?.val_scores) && nres.best_idx === result?.best_idx;
    const notes = [
      `Native: ${nres.num_candidates} candidates, valset scores ${JSON.stringify(nres.val_scores)}, best=${nres.best_idx}`,
      `iter: ${result?.num_candidates} candidates, valset scores ${JSON.stringify(result?.val_scores)}, best=${result?.best_idx}, total evals ${result?.total_evals}`,
      `Final results ${same ? 'match' : '**differ**'}; iter exit ${res.exit.kind}`,
      `Native recording has ${conv!.tape.length} external inputs (llm ${conv!.tape.filter((e) => e.port === 'llm').length} · random ${conv!.tape.filter((e) => e.port === 'random').length})`,
    ];
    const rep = buildReport({ algorithm: 'GEPA', run: nd!, l2, divergences: res.tape.divergences,
      unconsumed: res.tape.unconsumed().length, functionDiffs: [], notes }, new Date().toISOString());
    writeFileSync(join(out, 'equiv-report.json'), JSON.stringify({ ...rep, nativeCanon: conv!.canon, iterCanon: icanon }, null, 1));
    writeFileSync(join(out, 'equiv-report.md'), reportMarkdown(rep));
    console.log(reportMarkdown(rep));
  } else {
    console.log(JSON.stringify({ exit: res.exit.kind, wall_s: wall, best_idx: result?.best_idx, val_scores: result?.val_scores, num_candidates: result?.num_candidates }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
