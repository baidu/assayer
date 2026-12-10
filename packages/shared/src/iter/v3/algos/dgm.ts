// DGM 的 run 节点 runner(registry://dgm/*)与诊断解析器(registry://parser/dgm-diagnose)。
// 每个 runner 只做一步:碰外部世界的(容器、coding agent、评测)走 ctx.ports.exec,随机走 ctx.ports.random,
// 其余是 scripts/iter/dgm/bridge.py 里 DGM 原生代码的确定性片段。分支 / 循环 / 并行 / 重试都在 iters/v3/dgm.iter.json。
import { registerRun, registerParser, type NodeCtx } from '../runtime.js';
import type { PyBridge } from './pybridge.js';
import { renderTemplate } from '../agent.js';
import { gateCall } from '../gates.js';
import { scopedAgents } from '../library.js';

type Info = { commits: string[]; probs: number[] | null; info: Record<string, { empty: string[]; resolved: string[]; unresolved: string[] }> };
type Perf = Record<string, unknown> | null;

export function registerDgmRunners(bridge: () => PyBridge): void {
  const B = () => bridge();
  const archive = (ctx: NodeCtx) => (ctx.stores.archive?.op('list') as string[]) ?? [];

  registerRun('registry://dgm/init', { category: 'operator', version: '1', run: async (i, ctx) => {
    const r = await B().call<{ archive: string[]; small: string[]; medium: string[] }>('init', { out_base: i.out_base, seed: i.seed, mode: i.mode,
      // iterator.config 的时限与代码模型(null = 原默认 / 环境变量)
      self_edit_timeout_s: i.selfEditTimeoutS ?? null, solve_timeout_s: i.solveTimeoutS ?? null, code_model: i.codeModel ?? null });
    for (const a of r.archive) ctx.stores.archive?.op('append', a);
    return { small: r.small, medium: r.medium, more_at: r.small.length * Number(i.testMoreThreshold ?? 0.4),
      num_swe_issues: [r.small.length, r.medium.length] };
  } });

  type PS = { method?: string; steepness?: number; midpoint?: number; childPenalty?: number } | undefined;
  const chooseInfo = (ctx: NodeCtx, ps: PS) => B().call<Info & { facts: Record<string, { accuracy: number; children: number }> }>('choose_info', {
    archive: archive(ctx), method: ps?.method ?? 'score_child_prop', steepness: ps?.steepness ?? 10, midpoint: ps?.midpoint ?? 0.5, child_penalty: ps?.childPenalty ?? 1 });
  // 换权重公式用:选亲代要看的事实(候选、准确率、子代数),交给 file: runner 算权重,再经 choose 的 probs 输入传回
  registerRun('registry://dgm/choose-facts', { category: 'operator', version: '1', run: async (i, ctx) => {
    const r = await chooseInfo(ctx, i.parentSelect as PS);
    return { commits: r.commits, facts: r.facts, probs: r.probs };
  } });
  // choose_selfimproves:权重是确定性函数(桥里原样计算,系数取 iterator.config.parentSelect;给了 probs 输入就用它),
  // 抽取全经 ports.random(分布即录即比);自我问题分支是具名门禁 dgm.self-problem(阈值在 iter,随机数按需才抽)。
  registerRun('registry://dgm/choose', { category: 'operator', version: '1', run: async (i, ctx) => {
    const k = Number(i.selfimprove_size ?? 2);
    scopedAgents('DGM');
    const got = await chooseInfo(ctx, i.parentSelect as PS);
    const { commits, info } = got;
    const probs = Array.isArray(i.probs) ? (i.probs as number[]) : got.probs;
    // 抽取失败(原生 random.choice([]) 抛 IndexError,DGM 整次运行就此崩溃)也作为一次抽取结果录下,随后照样抛出
    const draw = async <T>(name: string, fn: string, dist: Record<string, unknown>): Promise<T> => {
      const v = await ctx.ports.random<T | { __error: string }>(name, dist,
        () => B().call<T>('draw', { fn, ...dist }).catch((e: Error) => ({ __error: String(e.message).split('\n')[0]! })));
      if (v && typeof v === 'object' && '__error' in (v as object)) throw new Error((v as { __error: string }).__error);
      return v as T;
    };
    const parents = await draw<string[]>('parents', 'choices', { population: commits, weights: probs, k });
    const entries: [string, string][] = [];
    for (const p of parents) {
      const { empty, resolved, unresolved } = info[p]!;
      const g = await gateCall('dgm.self-problem', { empty: empty.length, total: empty.length + resolved.length + unresolved.length }, {
        uEmpty: async () => ({ uEmpty: await draw<number>('u-empty', 'random', {}) }),
        uStoch: async () => ({ uStoch: await draw<number>('u-stoch', 'random', {}) }),
        ctxExceed: async () => ({ ctxExceed: (await B().call<{ value: boolean }>('ctx_exceed', { parent_commit: p, ids: [...empty, ...unresolved] })).value }),
        uCtx: async () => ({ uCtx: await draw<number>('u-ctx', 'random', {}) }),
      });
      const fixed = g.result.entry as string | undefined;
      // 上游 DGM 的 `if unresolved_ids == 0: continue` 是笔误(列表与 0 比较恒假),
      // 亲代没有未解题时会走到 random.choice([]) 崩溃(native-s0 录制里同样崩)。
      // 按其本意(应为 len(unresolved_ids) == 0)跳过这样的亲代。
      if (fixed === undefined && unresolved.length === 0) continue;
      entries.push([p, fixed ?? await draw<string>('entry', 'choice', { population: unresolved })]);
    }
    return { entries, digest: `entries=${JSON.stringify(entries)}` };
  } });

  const exec = (kind: string, pick: (i: Record<string, unknown>) => Record<string, unknown>, category: 'materialize' | 'exec' = 'exec') =>
    registerRun(`registry://dgm/${kind}`, { category, version: '1', run: async (i, ctx) =>
      (await ctx.ports.exec(`dgm.${kind}`, pick(i))) as Record<string, unknown> });
  exec('setup', (i) => ({ parent_commit: i.parent_commit, out_base: i.out_base }), 'materialize');
  exec('cleanup', (i) => ({ container_name: i.container_name }));
  exec('tier_prep', (i) => ({ tasks: i.tier === 'medium' ? i.medium : i.small, model_name_or_path: i.run_id, pred_dname: `${i.output_dir}predictions` }));
  exec('solve', (i) => ({ instance_id: i.instance_id, dname: i.dname, model_inst: i.model_inst, patch_files: i.patch_files }));
  exec('grade', (i) => ({ dnames: [i.dname], run_id: i.run_id, output_dir: i.output_dir }));
  registerRun('registry://dgm/perf', { category: 'score', version: '1', run: async (i, ctx) => {
    const r = (await ctx.ports.exec('dgm.perf', { run_id: i.run_id, output_dir: i.output_dir })) as { value: Perf };
    const v = r.value;
    return { value: v, digest: v ? `resolved=${v.total_resolved_instances}/${v.total_submitted_instances}` : 'none' };
  } });

  // 诊断 prompt 的槽位(自我问题类型、agent 代码、日志、补丁、测试结果);正文是 diagnose 节点的模板文件,按类型取子模板
  registerRun('registry://dgm/diag-prompt', { category: 'operator', version: '1', run: async (i) => {
    const r = await B().call<Record<string, unknown> & { kind: string }>('diag_prompt', { entry: i.entry, parent_commit: i.parent_commit, patch_files: i.patch_files });
    return { ...r, isIssue: r.kind === 'issue', isEmpty: r.kind === 'empty', isStoch: r.kind === 'stoch', isCtx: r.kind === 'ctx' };
  } });
  // 诊断回复解析出的两段按 config.template(iter 的模板文件)包成交给自改会话的问题描述
  registerRun('registry://dgm/problem-statement', { category: 'operator', version: '1', run: (i, ctx) => {
    const ref = String(ctx.config.template ?? '');
    const tpl = ctx.files?.[ref];
    if (tpl === undefined) throw new Error(`problem-statement: template ${ref} is not loaded`);
    return { text: renderTemplate(tpl, i) };
  } });

  // 自改补丁并入补丁链(self_improve 里 patch_files.append(model_patch_file))
  registerRun('registry://dgm/chain', { category: 'operator', version: '1', run: (i) =>
    ({ patch_files: [...((i.patch_files as string[]) ?? []), i.model_patch_file] }) });

  // metadata.json:按 self_improve 在各出口处已写入的字段组装
  registerRun('registry://dgm/save-meta', { category: 'operator', version: '1', run: async (i, ctx) => {
    const m: Record<string, unknown> = { run_id: i.run_id, parent_commit: i.parent_commit };
    const stage = String(ctx.config.stage);
    m.entry = i.entry; m.problem_statement = stage === 'nostmt' ? null : i.problem_statement;
    if (stage === 'evaluated') {
      m.model_patch_exists = true; m.model_patch_notempty = true;
      const s = i.small as { status?: string; dnames?: string[]; perf?: Perf } | undefined;
      const md = i.medium as { status?: string; perf?: Perf } | undefined;
      if (s?.dnames) m.swe_dnames = s.dnames;
      if (s?.status === 'ok') m.overall_performance = s.perf;
      if (md?.status === 'ok') m.overall_performance = md.perf;
    }
    await B().call('save_meta', { output_dir: i.output_dir, metadata: m });
    return { run_id: i.run_id };
  } });

  // harness 里 future.result() 会把单题异常抛出整个 harness;这里数出异常份数供 check 分支
  registerRun('registry://dgm/count-errors', { category: 'operator', version: '1', run: (i) => {
    const items = ((i.over as { items?: { status?: string; error?: unknown }[] })?.items) ?? [];
    return { count: items.filter((x) => x.status !== 'ok' || x.error !== undefined).length };
  } });

  registerRun('registry://dgm/collect', { category: 'operator', version: '1', run: (i) => {
    const d = i.D1 as { items: { status: string; run_id?: string }[]; order: number[] };
    const ids = d.items.filter((x) => x.status === 'ok' && x.run_id).map((x) => x.run_id!);
    return { run_ids: ids, digest: `order=${JSON.stringify(d.order)} ok=${d.items.map((x) => x.status === 'ok' ? 1 : 0).join('')}` };
  } });
  registerRun('registry://dgm/filter', { category: 'operator', version: '1', run: async (i) => {
    const r = await B().call<{ value: string[] }>('filter', { run_ids: i.run_ids, num_swe_issues: i.num_swe_issues });
    return { compiled: r.value, digest: `n=${r.value.length}` };
  } });
  registerRun('registry://dgm/update', { category: 'operator', version: '1', run: async (i, ctx) => {
    const before = archive(ctx);
    const r = await B().call<{ value: string[] }>('update', { archive: before, new_ids: i.compiled, method: i.method ?? 'keep_all', noise_leeway: i.noiseLeeway ?? 0.1 });
    for (const a of r.value.slice(before.length)) ctx.stores.archive?.op('append', a);
    return { archive: r.value, digest: `size=${r.value.length}` };
  } });
  registerRun('registry://dgm/save-gen', { category: 'operator', version: '1', run: async (i, ctx) => {
    await B().call('save_gen', { gen: Number(ctx.stores.gen?.op('get') ?? 1) - 1, entries: i.entries, children: i.children,
      compiled: i.compiled, archive: i.archive });
    return {};
  } });

  registerParser('registry://parser/dgm-diagnose', async (raw) =>
    B().call<{ implementation_suggestion: string; problem_description: string }>('diag_parse', { raw }));
}
