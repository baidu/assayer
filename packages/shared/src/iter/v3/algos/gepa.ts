// GEPA 的 run 节点 runner(注册到 registry://gepa/*):每个都是一次桥调用;随机的两个经 ports.random。
import { registerRun } from '../runtime.js';
import type { PyBridge } from './pybridge.js';

type Out = { text?: string; raw?: string; status?: string };
const texts = (items: unknown): string[] => ((items as { items?: Out[] })?.items ?? (items as Out[]) ?? []).map((x) => x?.raw ?? x?.text ?? '');

export function registerGepaRunners(bridge: () => PyBridge): void {
  const B = () => bridge();
  const counter = (ctx: { stores: Record<string, { op(n: string, ...a: unknown[]): unknown }> }, total: number) => ctx.stores.evals?.op('set', total);
  registerRun('registry://gepa/init', { category: 'operator', version: '1', run: async (i, ctx) => {
    const r = await B().call<{ total_evals: number; val_scores: number[] }>('init', {
      data: i.data, seed: i.seed, seed_candidate: i.seed_candidate, outputs: texts(i.outputs),
      // iterator.config 里的常数与选择器(init 节点输入绑 iter.x;null / 缺省 = GEPA 原默认)
      minibatch: i.minibatch, max_merge: i.maxMerge, val_overlap_floor: i.valOverlapFloor, frontier_type: i.frontierType,
      selector: i.selector, component_selector: i.componentSelector });
    counter(ctx, r.total_evals);
    return { total_evals: r.total_evals, val_scores: r.val_scores };
  } });
  registerRun('registry://gepa/iteration-start', { category: 'operator', version: '1', run: async () => B().call('iteration_start') as Promise<Record<string, unknown>> });
  registerRun('registry://gepa/select', { category: 'operator', version: '1', run: async (_i, ctx) => {
    const dist = await B().call('select_dist');
    const idx = await ctx.ports.random<number>('select', dist, () => B().call<number>('select_draw'));
    const candidate = await B().call('candidate', { idx });
    const sys = await B().call<string>('sys', { candidate });
    return { parent_idx: idx, candidate, sys, digest: `parent=${idx}` };
  } });
  // 把亲代选择换成 file: runner 时用的两半:选择要看的事实(select-facts),按选中的下标取候选(candidate-of,输出与 select 同形)
  registerRun('registry://gepa/select-facts', { category: 'operator', version: '1', run: async () => B().call('select_facts') as Promise<Record<string, unknown>> });
  registerRun('registry://gepa/candidate-of', { category: 'operator', version: '1', run: async (i) => {
    const idx = Number(i.idx);
    const candidate = await B().call('candidate', { idx });
    const sys = await B().call<string>('sys', { candidate });
    return { parent_idx: idx, candidate, sys, digest: `parent=${idx}` };
  } });
  registerRun('registry://gepa/sample', { category: 'operator', version: '1', run: async (i, ctx) => {
    const ids = await ctx.ports.random<number[]>('sample', { n: i.n, size: i.size }, () => B().call<number[]>('sample_draw'));
    const batch = await B().call('batch', { ids });
    return { ids, batch, digest: `ids=${JSON.stringify(ids)}` };
  } });
  registerRun('registry://gepa/parent-scored', { category: 'score', version: '1', run: async (i, ctx) => {
    const r = await B().call<{ scores: number[]; total_evals: number }>('parent_scored', {
      parent_idx: i.parent_idx, ids: i.ids, outputs: texts(i.outputs) });
    counter(ctx, r.total_evals);
    return r;
  } });
  registerRun('registry://gepa/reflect-prep', { category: 'operator', version: '1', run: async (i) => {
    // 桥只给槽位(当前组件文本、反思数据集的 markdown);反思 prompt 正文是图上 reflect 节点的模板文件
    const r = await B().call<{ components: string[]; slots: { component: string; curr_param: string; side_info: string }[] }>('reflect_prep', { parent_idx: i.parent_idx });
    const first = r.slots[0];
    return { components: r.components, has: !!first, component: first?.component, curr_param: first?.curr_param, side_info: first?.side_info };
  } });
  registerRun('registry://gepa/parse', { category: 'operator', version: '1', run: async (i) =>
    B().call('parse', { raw: i.raw ?? '', parent_idx: i.parent_idx, component: i.component }) as Promise<Record<string, unknown>> });
  registerRun('registry://gepa/child-scored', { category: 'score', version: '1', run: async (i, ctx) => {
    const r = await B().call<{ scores: number[]; total_evals: number }>('child_scored', { candidate: i.candidate, ids: i.ids, outputs: texts(i.outputs) });
    counter(ctx, r.total_evals);
    return r;
  } });
  registerRun('registry://gepa/add', { category: 'operator', version: '1', run: async (i, ctx) => {
    const r = await B().call<{ new_idx: number; total_evals: number; val_scores: number[] }>('add', {
      parent_idx: i.parent_idx, candidate: i.candidate, outputs: texts(i.outputs) });
    counter(ctx, r.total_evals);
    return r;
  } });
  registerRun('registry://gepa/result', { category: 'operator', version: '1', run: async () => B().call('result') as Promise<Record<string, unknown>> });

  // ── merge(G2)。调度状态(merges_due / total_merges_tested / last_iter_found_new_program)在 kv store `ms`,判定在图上 ──
  type Merge = { candidate: Record<string, string>; id1: number; id2: number; ancestor: number } | null;
  registerRun('registry://gepa/merge-pair', { category: 'operator', version: '1', run: async (_i, ctx) => {
    const dist = await B().call('merge_dist');
    const m = await ctx.ports.random<Merge>('merge-pair', dist, () => B().call<Merge>('merge_pair_draw'));
    if (!m) return { found: false, digest: 'none' };
    const sys = await B().call<string>('sys', { candidate: m.candidate });
    return { found: true, ...m, parents: [m.id1, m.id2], sys, digest: `${m.id1}+${m.id2}<${m.ancestor}` };
  } });
  registerRun('registry://gepa/merge-sub', { category: 'operator', version: '1', run: async (i, ctx) => {
    const n = Number(i.n ?? 5);
    const ids = await ctx.ports.random<number[]>('merge-sub', { n }, () => B().call<number[]>('merge_sub_draw', { id1: i.id1, id2: i.id2, n }));
    const batch = ids.length ? await B().call('val_batch', { ids }) : [];
    return { ids, batch, has: ids.length > 0, digest: `ids=${JSON.stringify(ids)}` };
  } });
  registerRun('registry://gepa/merge-scored', { category: 'score', version: '1', run: async (i, ctx) => {
    const r = await B().call<{ before: number[]; after: number[]; total_evals: number }>('merge_scored', {
      candidate: i.candidate, ids: i.ids, id1: i.id1, id2: i.id2, outputs: texts(i.outputs) });
    counter(ctx, r.total_evals);
    return r;
  } });
  registerRun('registry://gepa/merge-sched', { category: 'operator', version: '1', run: async (i, ctx) => {
    const ms = ctx.stores.ms!;
    const get = (k: string, d: unknown) => (ms.op('get', k) as unknown) ?? d;
    const due = Number(get('due', 0)); const tested = Number(get('tested', 0)); const lastNew = !!get('lastNew', false);
    switch (i.op) {
      case 'read': return { due, tested, lastNew };
      case 'clear-last': ms.op('set', 'lastNew', false); return {};
      // engine:反思子代入档后 last_iter_found_new_program = True;"total_merges_tested < max 时 merges_due += 1" 的判据在图上 mDue
      case 'reflect-accepted': ms.op('set', 'lastNew', true); return { due, tested };
      case 'due-inc': ms.op('set', 'due', due + 1); return {};
      // engine:合并候选入档后 merges_due -= 1、total_merges_tested += 1
      case 'merge-accepted': ms.op('set', 'due', due - 1); ms.op('set', 'tested', tested + 1); return {};
      default: throw new Error(`merge-sched: unknown op ${String(i.op)}`);
    }
  } });
}
