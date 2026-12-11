import { toGraphView, iterLoopSteps, loadIterFile, resolveIterStrategy, consolePanels, v3LoopSteps, v3GraphView, iterV3 } from '@assayer/shared';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { registerBuiltinStrategies } from './strategies/index.js';
import { listIters, suggestIters, iterPathOf, v3IterPathOf } from './select.js';
import { runIter } from './runIter.js';

/**
 * graph-interp 实际执行的是 0.3 图文件(iters/v3/<id>/<id>.iter.json)。展示步骤条和流程图时优先用它,
 * 这样运行前看到的节点与运行中 steps.jsonl 记下的一致;没有 0.3 图的 iter 才退回包装文件里的概要图。
 */
function executedGraph(iter: { meta: { id: string }; optimizer: { strategy: string } }): iterV3.V3Graph | null {
  if (iter.optimizer.strategy !== 'registry://optimizer/graph-interp') return null;
  const path = v3IterPathOf(process.cwd(), iter.meta.id, []);
  if (!path) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { formatVersion?: string; iterator?: { graph?: iterV3.V3Graph } };
    return raw.formatVersion === '0.3.0' ? raw.iterator?.graph ?? null : null;
  } catch { return null; }
}

// evo iter list | suggest | run | derive。
const ITER_USAGE = [
  'usage: evo iter <list|suggest|show|run|graph|serve|evogen|evofinal|evosettle|dataset|seed|models>',
  '  evo iter list [--dir <target dir>] [--json]',
  '  evo iter suggest --intent "<intent>" [--dir <target dir>] [--json]',
  '  evo iter show --iter <id|path> [--json]         (meta + strategy + inputs fields)',
  '  evo iter run --iter <id|path> [--dir <dir>] [--live] [--allow-ungoverned] [--run-id <id>] -- <task args>',
  '  evo iter graph --iter <id|path>          (print graph data for visualization)',
  '  evo iter serve [--port 8799]               (start the HTTP demo server)',
  '  evo iter evogen --run-dir <run output dir> --gen gen-k [--json]  (inspect one generation: change diff / analysis / decisions)',
  '  evo iter evofinal --run-dir <run output dir>                    (evolution result page: final pick vs gen-0, per-case test artifacts, lineage and cumulative changes)',
  '  evo iter evosettle --run-dir <run output dir> --name <kebab-id>  (pin the final-pick generation as iters/<name>.iter.json)',
  '  evo iter dataset split --in <ds.jsonl> --out <dir> --topic <name> [--train 0.6 --val 0.2 --test 0.2 --seed 0]',
  '                                        (split the dataset into train / val / test automatically; writes ids files + manifest.json)',
  '  evo iter seed init --topic artifact --artifact <ppt|doc|…> --goal "<evolution goal>" --name <kebab-id> [--out iters/v3/<name>/]',
  '                                        (render a seed iter from the generic artifact seed: 0.3 graph + 0.2 wrapper; reused if it already exists)',
  '  evo iter models [--vision] [--json]     (list gateway models; --vision probes each one for vision support, cached for 10 minutes; --refresh re-probes)',
].join('\n');

const opt = (a: string[], n: string): string | undefined => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
const has = (a: string[], n: string): boolean => a.includes(n);

export async function runIterCli(argv: string[]): Promise<void> {
  registerBuiltinStrategies();
  const sub = argv[0];
  const rest = argv.slice(1);
  const dir = opt(rest, '--dir');
  const asJson = has(rest, '--json');   // 机读输出:供 report-console 等上层解析

  if (sub === 'list') {
    const items = listIters(dir);
    if (asJson) { console.log(JSON.stringify(items)); return; }
    for (const e of items) {
      console.log(e.ok ? `  ✓ ${e.id.padEnd(18)} [${e.artifactClass}]${e.ungoverned ? ' (ungoverned)' : ''}  ${e.name}` : `  ✗ ${e.id.padEnd(18)} invalid: ${e.reason}`);
    }
    return;
  }
  if (sub === 'suggest') {
    const intent = opt(rest, '--intent') ?? '';
    const items = suggestIters(intent, dir);
    if (asJson) { console.log(JSON.stringify(items)); return; }
    for (const s of items) {
      console.log(`  [${s.score}] ${s.id.padEnd(18)} ${s.why.join('; ') || '(no clear match)'}`);
    }
    return;
  }
  if (sub === 'show') {
    const ref = opt(rest, '--iter'); if (!ref) { console.error('missing --iter'); process.exit(2); }
    const path = iterPathOf(ref, dir);
    const v = path ? loadIterFile(path) : undefined;
    if (!v?.ok || !v.iter) { console.error('Invalid iter or not found'); process.exit(2); }
    const it = v.iter;
    const g3 = executedGraph(it);
    const view = {
      id: it.meta.id, name: it.meta.name, description: it.meta.description, intents: it.meta.intents,
      nameEn: it.meta.nameEn, descriptionEn: it.meta.descriptionEn, intentsEn: it.meta.intentsEn,
      artifactClass: it.artifact.class, strategy: it.optimizer.strategy, ungoverned: v.ungoverned, role: it.meta.role ?? 'use',
      loadable: !!resolveIterStrategy(it.optimizer.strategy), panels: consolePanels(it), inputs: it.inputs ?? [], loop: g3 ? v3LoopSteps(g3) : iterLoopSteps(it),
    };
    console.log(asJson ? JSON.stringify(view) : JSON.stringify(view, null, 2));
    return;
  }
  if (sub === 'graph') {
    const ref = opt(rest, '--iter'); if (!ref) { console.error('missing --iter'); process.exit(2); }
    const path = iterPathOf(ref, dir);
    const v = path ? loadIterFile(path) : undefined;
    if (!v?.ok || !v.iter) { console.error('Invalid iter or not found'); process.exit(2); }
    const g3 = executedGraph(v.iter);
    console.log(JSON.stringify(g3 ? v3GraphView(g3) : toGraphView(v.iter), null, 2));
    return;
  }
  if (sub === 'serve') {
    const { serveIter } = await import('./serve.js');
    await serveIter(Number(opt(rest, '--port') ?? 8799));
    return;   // 常驻,不 return 退出
  }
  if (sub === 'dataset') {
    const cmd = rest[0];
    if (cmd !== 'split') { console.error('usage: evo iter dataset split --in <ds.jsonl> --out <dir> --topic <name> [...]'); process.exit(2); }
    const a = rest.slice(1);
    const input = opt(a, '--in'); const out = opt(a, '--out'); const topic = opt(a, '--topic');
    if (!input || !out || !topic) { console.error('missing --in / --out / --topic'); process.exit(2); }
    const num = (v: string | undefined, d: number): number => { const n = v === undefined ? d : Number(v); if (!Number.isFinite(n) || n < 0) { console.error(`Invalid ratio: ${v}`); process.exit(2); } return n; };
    const { splitDatasetFile } = await import('./dataset.js');
    const m = splitDatasetFile(resolve(input), topic, { train: num(opt(a, '--train'), 0.6), val: num(opt(a, '--val'), 0.2), test: num(opt(a, '--test'), 0.2), seed: num(opt(a, '--seed'), 0) }, resolve(out));
    console.log(asJson ? JSON.stringify(m) : `train ${m.counts.train} / val ${m.counts.val} / test ${m.counts.test} (${m.counts.total} total, seed ${m.seed}) → ${resolve(out)}`);
    return;
  }
  if (sub === 'models') {
    const { probeModels, renderModels } = await import('./models.js');
    try {
      const models = await probeModels({ vision: has(rest, '--vision'), refresh: has(rest, '--refresh') });
      console.log(asJson ? JSON.stringify(models) : renderModels(models));
    } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
    return;
  }
  if (sub === 'seed') {
    const cmd = rest[0];
    if (cmd !== 'init') { console.error('usage: evo iter seed init --topic artifact --artifact <ppt|doc|…> --goal "<evolution goal>" --name <kebab-id> [--out iters/v3/<name>/]'); process.exit(2); }
    const a = rest.slice(1);
    const topic = opt(a, '--topic') ?? 'artifact'; const artifact = opt(a, '--artifact'); const goal = opt(a, '--goal'); const name = opt(a, '--name');
    if (!artifact || !goal || !name) { console.error('missing --artifact / --goal / --name'); process.exit(2); }
    const { seedInit } = await import('./seedInit.js');
    const r = seedInit({ topic, artifact, goal, name, repoRoot: process.cwd(), ...(opt(a, '--out') ? { out: opt(a, '--out') } : {}) });
    if (!r.ok) { console.error(r.error); process.exit(1); }
    console.log(asJson ? JSON.stringify(r) : `${r.reused ? 'Already exists, reusing' : 'Generated'}: ${r.graphFile}\nWrapper: ${r.wrapperFile} (strategy graph-interp; evo iter run --iter ${r.name} -- --<input> …)`);
    return;
  }
  if (sub === 'evogen') {
    const runDir = opt(rest, '--run-dir'); const gen = opt(rest, '--gen');
    if (!runDir || !gen) { console.error('missing --run-dir / --gen'); process.exit(2); }
    const { evoGen } = await import('./evo.js');
    const d = evoGen(runDir, gen);
    if ('error' in d) { console.error(d.error); process.exit(1); }
    console.log(JSON.stringify(d));
    return;
  }
  if (sub === 'evofinal') {
    const runDir = opt(rest, '--run-dir');
    if (!runDir) { console.error('missing --run-dir'); process.exit(2); }
    const { evoFinal } = await import('./evo.js');
    const d = evoFinal(runDir);
    if ('error' in d) { console.error(d.error); process.exit(1); }
    console.log(JSON.stringify(d));
    return;
  }
  if (sub === 'evosettle') {
    const runDir = opt(rest, '--run-dir'); const name = opt(rest, '--name');
    if (!runDir || !name) { console.error('missing --run-dir / --name'); process.exit(2); }
    const { evoSettle } = await import('./evo.js');
    const r = evoSettle(runDir, name, process.cwd());
    if (!r.ok) { console.error(r.error); process.exit(1); }
    console.log(JSON.stringify(r));
    return;
  }
  if (sub === 'run') {
    const iterRef = opt(rest, '--iter'); if (!iterRef) { console.error('missing --iter'); process.exit(2); }
    const sep = rest.indexOf('--');
    const taskArgv = sep >= 0 ? rest.slice(sep + 1) : [];
    const res = await runIter({ iterRef, dir, taskArgv, live: has(rest, '--live'), allowUngoverned: has(rest, '--allow-ungoverned'), ...(opt(rest, '--run-id') ? { runId: opt(rest, '--run-id') } : {}) });
    if (asJson) {
      console.log(JSON.stringify(res));   // 机读:末行单行 JSON,供 report-console 解析终态
    } else {
      console.log(`status=${res.status} ungoverned=${res.ungoverned}`);
      if (res.detail) console.log(res.detail);
      if (res.plan) console.log(`\nWill run:\n  ${res.plan.cmd} ${res.plan.args.join(' ')}\n  cwd=${res.plan.cwd}`);
      if (res.outDir) console.log(`Output: ${res.outDir}`);
    }
    if (res.status === 'blocked' || res.status === 'failed') process.exit(1);
    return;
  }
  console.error(ITER_USAGE);
  process.exit(2);
}
