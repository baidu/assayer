// DGM 等价验证驱动(要读原生运行目录和 SWE-bench 数据集)。
//   replay:原生录制(native_run.py 的 events.jsonl)→ iter 端口录制 → iter 图回放 → L2 逐步比对 + 调用前比对 + 产物比对 → 报告
//   live  :iter 图真实运行(OneAPI + DGM 原语桥,容器 / coding agent / 评测真跑)
// 用法:npx tsx scripts/iter/dgm/equiv.ts replay --native <events 目录> --out <dir>
//       npx tsx scripts/iter/dgm/equiv.ts live --seed 0 --model <model> --max_generation 2 --selfimprove_size 2 --run_name iter-s0 --out <dir>
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGraph3, type StepTrace3 } from '../../../packages/shared/src/iter/v3/interpret.js';
import { validateV3Iter } from '../../../packages/shared/src/iter/v3/validate.js';
import { withIterAgents, libOf } from '../../../packages/shared/src/iter/v3/library.js';
import { execFileRunner } from '../../../packages/shared/src/iter/v3/fileRunner.js';
import { profileFromEnv } from '../../../packages/shared/src/adapters/sandbox/profile.js';
import { oneApiRaw } from '../../../packages/shared/src/iter/v3/resilience.js';
import { runCategoryOf } from '../../../packages/shared/src/iter/v3/runtime.js';
import type { RecEvent } from '../../../packages/shared/src/iter/v3/recorder.js';
import { compareL2, buildReport, reportMarkdown, type CanonStep, type FnDiff } from '../../../packages/shared/src/iter/v3/equiv/index.js';
import { PyBridge } from '../../../packages/shared/src/iter/v3/algos/pybridge.js';
import { requireMainModel } from '../../../packages/shared/src/models/modelChain.js';
import { registerDgmRunners } from '../../../packages/shared/src/iter/v3/algos/dgm.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const SUFFIX = process.env.EVO_DGM_REPLAY_SUFFIX || 'iter';
const arg = (k: string, d?: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1]! : d; };


type NEv = { seq: number; kind: string; gen: number; item: number | null; [k: string]: unknown };

/** 原生事件 → iter 端口录制 + 原生规范步骤。 */
/** Python 异常 repr → 桥返回的错误信息格式(`bridge: <repr>`),回放时两侧的错误文本一致 */
const bridgeErr = (repr: string) => `bridge: ${repr}`;

export function nativeToTape(events: NEv[]): { tape: RecEvent[]; canon: CanonStep[]; cfg: Record<string, unknown>; outBase: string; crashed?: boolean } {
  const cfg = events.find((e) => e.kind === 'config') as Record<string, unknown>;
  const done = events.find((e) => e.kind === 'done') as Record<string, unknown> | undefined;
  const root = String(cfg.dgm_root);
  const runName = String((done?.output_dir as string | undefined)?.split('/').pop() ?? `native-s${cfg.seed}`);
  const outBase = `./output_dgm/${runName}`;
  const model = String(cfg.model);
  const MAXTOK = Number(cfg.max_tokens ?? 4096);
  const tape: RecEvent[] = []; const canon: CanonStep[] = [];
  const seqs = new Map<string, number>();
  const put = (path: string, port: RecEvent['port'], request: unknown, response: unknown, name?: string) => {
    const k = `${path}|${port}`; const seq = (seqs.get(k) ?? 0) + 1; seqs.set(k, seq);
    tape.push({ path, port, seq, ...(name ? { name } : {}), request, response });
  };
  const gens = [...new Set(events.filter((e) => e.kind === 'gen').map((e) => e.gen))];
  for (const g of gens) {
    const ev = events.filter((e) => e.gen === g);
    canon.push({ node: 'genGate', key: 'under' });
    for (const r of ev.filter((e) => e.kind === 'random' && e.item === null)) put('choose', 'random', r.dist, r.error !== undefined ? { __error: bridgeErr(String(r.error)) } : r.result, String(r.fn));
    const ent = ev.find((e) => e.kind === 'entries');
    if (!ent) {   // 原生在选亲代 / 任务时就崩了(如 random.choice([])):整次运行结束
      canon.push({ node: 'choose', key: 'to:chooseOk' }, { node: 'chooseOk', key: 'crash' });
      return { tape, canon, cfg, outBase, crashed: true };
    }
    const entries = ent.value as [string, string][];
    canon.push({ node: 'choose', key: 'to:chooseOk', digest: `entries=${JSON.stringify(entries)}` }, { node: 'chooseOk', key: 'ok' });
    const okFlags: number[] = []; const runIds: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const P = `D1[${i}]`;
      const ie = ev.filter((e) => e.item === i);
      const one = (k: string) => ie.find((e) => e.kind === k);
      const start = one('si_start')!; const end = one('si_end'); const err = one('si_error');
      const setup = one('setup');
      okFlags.push(end ? 1 : 0);
      if (end) runIds.push(String((end.metadata as Record<string, unknown>).run_id));
      const parent = String(start.parent_commit);
      if (!setup) {
        put(`${P}/setup`, 'exec', { kind: 'dgm.setup', req: { parent_commit: parent, out_base: outBase } }, { error: String(err?.error ?? 'setup crash') });
        canon.push({ node: `${P}/setupOk`, key: 'crash' }); continue;
      }
      const cname = String(setup.container_name); const runId = cname.replace('dgm-container-', '');
      const outDir = `${root}/${outBase}/${runId}/`;
      const patchFiles = setup.patch_files as string[];
      put(`${P}/setup`, 'exec', { kind: 'dgm.setup', req: { parent_commit: parent, out_base: outBase } },
        { run_id: runId, container_name: cname, commit_hash: setup.commit_hash, patch_files: patchFiles, output_dir: outDir });
      canon.push({ node: `${P}/setupOk`, key: 'ok' });
      canon.push({ node: `${P}/promptOk`, key: 'ok' });
      for (const l of ie.filter((e) => e.kind === 'llm' && !e.error)) {
        put(`${P}/diagnose`, 'llm', { model: String(l.model).replace(/^oneapi\//, ''), messages: [{ role: 'system', content: l.system }, { role: 'user', content: l.msg }],
          temperature: l.temperature, maxTokens: MAXTOK, tools: [] }, { text: l.response, model });
      }
      const stmt = one('diag')?.problem_statement as string | null | undefined;
      canon.push({ node: `${P}/stmt`, key: stmt ? 'ok' : 'none' });
      const clean = one('cleanup');
      if (!stmt) {
        if (clean) put(`${P}/cleanNo`, 'exec', { kind: 'dgm.cleanup', req: { container_name: cname } }, {});
        continue;
      }
      const patch = one('patch'); const harness = ie.filter((e) => e.kind === 'harness');
      const sessReq = { driver: 'coding-agent', inputs: { container_name: cname, problem_statement: stmt, commit_hash: setup.commit_hash, output_dir: outDir },
        chain: [model], tools: [], capabilities: {} };
      const crashed = !!err && !clean && harness.length === 0;
      const text = (patch?.text as string | null | undefined) ?? null;
      put(`${P}/selfEdit`, 'session', sessReq, crashed
        ? { error: String(err!.error) }
        : { patch_exists: !!patch?.exists, patch_text: text, patch_nonempty: !!(patch?.exists && text && text.trim()), model_patch_file: `${outDir}model_patch.diff` });
      const pk = crashed ? 'crash' : (patch?.exists && text && text.trim()) ? 'yes' : 'empty';
      canon.push({ node: `${P}/patchOk`, key: pk });
      if (pk !== 'yes') continue;
      if (clean) put(`${P}/cleanup`, 'exec', { kind: 'dgm.cleanup', req: { container_name: cname } }, {});
      const chain = [...patchFiles, `${outDir}model_patch.diff`];
      // 分级评测:harness 事件切出每一级
      const tiers = ['evalSmall', 'evalMed'];
      const hIdx = ie.map((e, k) => (e.kind === 'harness' ? k : -1)).filter((k) => k >= 0);
      hIdx.forEach((hk, t) => {
        tier(hk, t);
        if (t === 0) canon.push({ node: `${P}/more`, key: hIdx.length > 1 ? 'more' : 'final' });
      });
      function tier(hk: number, t: number) {
        const T = `${P}/${tiers[t]}`; const seg = ie.slice(hk, hIdx[t + 1] ?? ie.length);
        const h = ie[hk]!; const env = seg.find((e) => e.kind === 'env_images'); const hend = seg.find((e) => e.kind === 'harness_end');
        const dname = hend ? String((hend.dnames as string[])[0]) : `${h.pred_dname}/${runId}_0`;
        put(`${T}/prep`, 'exec', { kind: 'dgm.tier_prep', req: { tasks: h.test_task_list, model_name_or_path: runId, pred_dname: h.pred_dname } },
          env ? { ids: env.ids, dname, dnames: [dname], model_inst: `${runId}_0` } : { error: 'harness crash' });
        if (!env) return;
        const ids = env.ids as string[];
        for (const s of seg.filter((e) => e.kind === 'solve')) {
          const j = ids.indexOf(String(s.instance_id));
          put(`${T}/solve[${j}]`, 'exec', { kind: 'dgm.solve', req: { instance_id: s.instance_id, dname: s.out_dname, model_inst: s.model, patch_files: s.patch_files } },
            { result: s.result, model_patch: s.model_patch });
        }
        if (!hend) return;
        if (seg.find((e) => e.kind === 'make_report')) put(`${T}/grade`, 'exec', { kind: 'dgm.grade', req: { dnames: [dname], run_id: runId, output_dir: outDir } }, {});
        const pf = seg.find((e) => e.kind === 'perf');
        if (pf) {
          put(`${T}/perf`, 'exec', { kind: 'dgm.perf', req: { run_id: runId, output_dir: pf.results_dir } }, { value: pf.value });
          const v = pf.value as Record<string, unknown> | null;
          canon.push({ node: `${T}/perf`, key: 'to:perfOk', digest: v ? `resolved=${v.total_resolved_instances}/${v.total_submitted_instances}` : 'none' });
        }
      }
      void chain;
    }
    const order = ev.find((e) => e.kind === 'order')!.value as number[];
    put('D1', 'random', { n: entries.length }, order, 'over-order');
    const okOrdered = order.map((i) => okFlags[i]);
    const ids = order.map((i) => i).filter((i) => okFlags[i]).length;
    void ids;
    canon.push({ node: 'collect', key: 'to:filter', digest: `order=${JSON.stringify(order)} ok=${okOrdered.join('')}` });
    const flt = ev.find((e) => e.kind === 'filter')!.value as string[];
    canon.push({ node: 'filter', key: 'to:update', digest: `n=${flt.length}` });
    const arc = ev.find((e) => e.kind === 'archive')!.value as string[];
    canon.push({ node: 'update', key: 'to:save', digest: `size=${arc.length}` });
    void runIds;
  }
  canon.push({ node: 'genGate', key: 'over' });
  return { tape, canon, cfg, outBase };
}

const INNER = new Set(['setupOk', 'promptOk', 'stmt', 'patchOk', 'more']);
/** iter 轨迹 → 规范步骤;并行自改的步骤按自改下标归组(trace 里两份交错),在 D1 完成处按下标顺序展开。 */
function iterCanonDgm(trace: StepTrace3[]): CanonStep[] {
  const out: CanonStep[] = []; let buf = new Map<number, CanonStep[]>();
  for (const s of trace) {
    const m = s.path.match(/^D1\[(\d+)\]\/(.*)$/);
    if (m) {
      const i = Number(m[1]); const rest = m[2]!;
      const leaf = rest.split('/').pop()!;
      const keep = (INNER.has(rest)) || /^(evalSmall|evalMed)\/perf$/.test(rest);
      if (!keep) continue;
      (buf.get(i) ?? buf.set(i, []).get(i)!).push({ node: s.path, key: s.routeKey ?? s.route, ...(leaf === 'perf' && s.digest ? { digest: s.digest } : {}) });
      continue;
    }
    if (s.path === 'D1') { [...buf.keys()].sort((a, b) => a - b).forEach((k) => out.push(...buf.get(k)!)); buf = new Map(); continue; }
    if (s.path === 'genGate') out.push({ node: 'genGate', key: s.routeKey! });
    else if (s.path === 'chooseOk') out.push({ node: 'chooseOk', key: s.routeKey! });
    else if (['choose', 'collect', 'filter', 'update'].includes(s.path)) out.push({ node: s.path, key: s.route, ...(s.digest ? { digest: s.digest } : {}) });
  }
  return out;
}

export interface DgmRunOpts {
  mode: 'replay' | 'live';
  iterFile: string;
  native?: string;
  /** replay:直接用 iter 端口录制(tape.jsonl)回放,不需要原生 events.jsonl;用于真实进化产物的配置变异验证 */
  tape?: string;
  /** replay(tape 模式):运行目录里的 out_base(如 ./output_dgm/iter-evo-p1-s5) */
  outBase?: string;
  model?: string; seed?: number; runName?: string; maxGeneration?: number; selfimproveSize?: number;
  /** live:每条端口事件追加写到这里 */
  partialTape?: string;
}

/** 跑一次 DGM iter(回放原生录制或真跑)。变异测试直接调它;回放写出的产物后缀由 EVO_DGM_REPLAY_SUFFIX 定(缺省 iter)。 */
export async function runDgmIter(o: DgmRunOpts) {
  const iterRaw = JSON.parse(readFileSync(o.iterFile, 'utf8'));
  const ref: { bridge?: PyBridge } = {};
  registerDgmRunners(() => ref.bridge!);
  const v = validateV3Iter(iterRaw, { categoryOf: runCategoryOf, requireRegistered: true, baseDir: dirname(o.iterFile) });
  if (!v.ok) throw new Error(`${o.iterFile} failed validation: ` + JSON.stringify(v.errors));
  const it = v.iter!;
  const bridge = ref.bridge = new PyBridge(join(HERE, 'bridge.py'), { python: process.env.EVO_DGM_PYTHON ?? 'python3' });
  try {
    let conv: ReturnType<typeof nativeToTape> | undefined; let task: Record<string, unknown>; let model: string;
    let tapeEvents: RecEvent[] | undefined;
    if (o.mode === 'replay') {
      if (o.native) {
        const native = readFileSync(join(o.native, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as NEv);
        conv = nativeToTape(native);
        model = String(conv.cfg.model);
        task = { out_base: conv.outBase, seed: conv.cfg.seed, mode: 'replay', max_generation: conv.cfg.max_generation, selfimprove_size: conv.cfg.selfimprove_size };
      } else if (o.tape) {
        // iter 端口录制回放:真实进化运行的 tape.jsonl(含多候选档案),用来验证 parentSelect/archive 等配置改动生效
        tapeEvents = readFileSync(o.tape, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as RecEvent);
        model = o.model ?? requireMainModel();
        task = { out_base: o.outBase ?? '', seed: o.seed ?? 0, mode: 'replay', max_generation: o.maxGeneration ?? 2, selfimprove_size: o.selfimproveSize ?? 2 };
      } else throw new Error('replay requires --native (native recording) or --tape (iter port tape)');
    } else {
      model = o.model ?? requireMainModel();
      task = { out_base: `./output_dgm/${o.runName ?? 'iter-s0'}`, seed: o.seed ?? 0, mode: 'live', max_generation: o.maxGeneration ?? 2, selfimprove_size: o.selfimproveSize ?? 2 };
    }
    const t0 = Date.now();
    const iterConfig = { ...(it.iterator.config ?? {}), model };
    // 本次 iter 的作用域:宿主里的具名定义 / 门禁取自它,不回退到 Touchstone 的基线
    const res = await withIterAgents(libOf(it, v.files, iterConfig), () => runGraph3({
      graph: it.iterator.graph, templates: it.iterator.templates, policies: it.iterator.policies,
      iterConfig, task, files: v.files,
      fileRunner: (q) => execFileRunner(q, { baseDir: dirname(o.iterFile), profile: profileFromEnv(), log: (m) => console.error(m) }),
      mode: o.mode, recorded: conv?.tape ?? tapeEvents,
      onEvent: (e) => { if (o.partialTape) writeFileSync(o.partialTape, JSON.stringify(e) + '\n', { flag: 'a' }); },
      live: o.mode === 'replay' ? undefined : {
        rawLlm: oneApiRaw({ baseUrl: process.env.ONEAPI_BASE_URL ?? 'http://127.0.0.1:8000/v1', apiKey: process.env.ONEAPI_API_KEY ?? '' }),
        session: async (req) => bridge!.call('self_edit', (req as unknown as { inputs: Record<string, unknown> }).inputs),
        exec: async (kind, req) => bridge!.call(kind.replace(/^dgm\./, ''), req as Record<string, unknown>),
      },
    }));
    return { res, conv, it, task, model, files: v.files ?? {}, fileHashes: v.fileHashes, wall: (Date.now() - t0) / 1000 };
  } finally {
    // 与 native_run.py 结束时的清理对称:删掉本次建过、还没删的自改容器
    await bridge.call('sweep').catch(() => undefined);
    bridge.close();
  }
}

async function main() {
  const mode = process.argv[2] === 'replay' ? 'replay' as const : 'live' as const;
  const out = resolve(arg('out', 'runs/dgm-equiv')!);
  mkdirSync(out, { recursive: true });
  // --iter:跑派生 iter(进化 / 变异测试);引用文件(prompt、file: runner)相对 iter 所在目录载入
  const iterFile = resolve(arg('iter', join(ROOT, 'iters/v3/dgm.iter.json'))!);
  const nativeArg = arg('native'); const tapeArg = arg('tape');
  const { res, conv, it, task, model, wall, fileHashes } = await runDgmIter({ mode, iterFile,
    native: mode === 'replay' && nativeArg ? resolve(nativeArg) : undefined,
    tape: mode === 'replay' && tapeArg ? resolve(tapeArg) : undefined,
    outBase: arg('out_base'),
    model: arg('model'), seed: Number(arg('seed', '0')), runName: arg('run_name', 'iter-s0'),
    maxGeneration: Number(arg('max_generation', '2')), selfimproveSize: Number(arg('selfimprove_size', '2')),
    partialTape: mode === 'replay' ? undefined : join(out, 'tape.partial.jsonl') });
  writeFileSync(join(out, 'run.json'), JSON.stringify({ iterFile, iterId: it.meta.id, fileHashes, iterConfig: it.iterator.config ?? {} }, null, 1));
  {
    writeFileSync(join(out, 'trace.json'), JSON.stringify(res.trace, null, 1));
    writeFileSync(join(out, 'tape.jsonl'), res.tape.events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const archive = (res.vars.update as { archive?: string[] } | undefined)?.archive;
    writeFileSync(join(out, 'result.json'), JSON.stringify({ exit: res.exit, wall_s: wall, archive, out_base: task.out_base }, null, 1));
    if (mode !== 'replay') { console.log(JSON.stringify({ exit: res.exit.kind, wall_s: wall, archive })); return; }
    if (!conv) {
      // tape 回放没有原生规范步骤可比对,只报端口分歧与未消费事件(配置变异验证看这些)
      console.log(JSON.stringify({ exit: res.exit.kind, wall_s: wall, archive, divergences: res.tape.divergences.length, unconsumed: res.tape.unconsumed().length }));
      return;
    }
    const icanon = iterCanonDgm(res.trace);
    const l2 = compareL2(conv!.canon, icanon);
    // 产物比对:iter 回放写出的 metadata.iter.json / dgm_metadata.iter.jsonl 与原生产物逐个比
    const dgmRoot = String(conv!.cfg.dgm_root); const base = join(dgmRoot, conv!.outBase);
    const metaDiff: FnDiff = { name: 'metadata.json (per child)', cases: 0, mismatches: [] };
    const norm = (x: unknown) => JSON.stringify(x, Object.keys(x as object).sort());
    for (const e of conv!.tape.filter((t) => t.path.endsWith('/setup') && (t.response as { run_id?: string }).run_id)) {
      const rid = (e.response as { run_id: string }).run_id;
      const a = join(base, rid, 'metadata.json'); const b = join(base, rid, `metadata.${SUFFIX}.json`);
      if (!existsSync(a) && !existsSync(b)) continue;
      metaDiff.cases++;
      const ja = existsSync(a) ? JSON.parse(readFileSync(a, 'utf8')) : null; const jb = existsSync(b) ? JSON.parse(readFileSync(b, 'utf8')) : null;
      if (JSON.stringify(ja && Object.fromEntries(Object.entries(ja).sort())) !== JSON.stringify(jb && Object.fromEntries(Object.entries(jb).sort())))
        metaDiff.mismatches.push({ input: rid, a: ja, b: jb });
    }
    const genDiff: FnDiff = { name: 'dgm_metadata.jsonl (per generation)', cases: 1, mismatches: [] };
    const ga = readFileSync(join(base, 'dgm_metadata.jsonl'), 'utf8'); const gbp = join(base, `dgm_metadata.${SUFFIX}.jsonl`);
    const gb = existsSync(gbp) ? readFileSync(gbp, 'utf8') : '';
    if (ga !== gb) genDiff.mismatches.push({ input: 'dgm_metadata', a: ga.slice(0, 2000), b: gb.slice(0, 2000) });
    void norm;
    const nl = conv!.tape;
    const notes = [
      `Native: ${conv!.cfg.max_generation} generations × ${conv!.cfg.selfimprove_size} self-edits, model ${model}; recorded external inputs ${nl.length} (` +
        ['llm', 'session', 'exec', 'random'].map((p) => `${p} ${nl.filter((e) => e.port === p).length}`).join(' · ') + ')',
      `iter exit ${res.exit.kind}; final archive ${JSON.stringify(archive)}`,
    ];
    const rep = buildReport({ algorithm: 'DGM', run: resolve(arg('native')!), l2, divergences: res.tape.divergences,
      unconsumed: res.tape.unconsumed().length, functionDiffs: [metaDiff, genDiff], notes }, new Date().toISOString());
    writeFileSync(join(out, 'equiv-report.json'), JSON.stringify({ ...rep, nativeCanon: conv!.canon, iterCanon: icanon, unconsumedEvents: res.tape.unconsumed() }, null, 1));
    writeFileSync(join(out, 'equiv-report.md'), reportMarkdown(rep));
    console.log(reportMarkdown(rep));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
