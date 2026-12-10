// GEPA 进化一轮的生效核对与两代对比。
// 生效证据:派生一侧 run.json 的 iterFile 是派生文件、被改 / 新建文件的哈希是派生版(亲代一侧是亲代版或没有);
// 派生图里新增的节点出现在派生一侧的轨迹里;被改节点两侧的路由键分布。结果:valset best、候选数、评测次数、test 切分分数(held-out)。
// 用法:tsx scripts/iter/gepa/evo_check.mts --proposal <proposal.json> --g0 <dir,…> --g1 <dir,…> [--md <报告.md>]
//      各运行目录里若有 test.json(test_eval.py 的输出)就一并列出。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

type R = Record<string, any>;
const argv = process.argv.slice(2);
const arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const prop = JSON.parse(readFileSync(arg('--proposal')!, 'utf8')) as R;
const G0 = arg('--g0')!.split(','); const G1 = arg('--g1')!.split(',');
const json = (p: string) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined);

const ids = (g: R, at = ''): string[] => (g?.nodes ?? []).flatMap((n: R) => [at + n.id, ...(n.graph ? ids(n.graph, `${at}${n.id}/`) : [])]);
const base = json(prop.base); const derived = json(prop.derived);
const added = ids(derived.iterator.graph).filter((x) => !ids(base.iterator.graph).includes(x));
const removed = ids(base.iterator.graph).filter((x) => !ids(derived.iterator.graph).includes(x));
// 被改节点:changedPaths 落在哪个节点上(按派生图解析下标)
const at = (o: R, p: string) => p.split('/').slice(1).reduce<any>((x, k) => (x == null ? undefined : x[k]), o);
const touched = [...new Set((prop.derivation.changedPaths as string[]).map((p) => {
  const m = p.match(/^(\/iterator\/graph(?:\/nodes\/\d+\/graph)*\/nodes\/\d+)/); if (!m) return undefined;
  const segs = m[1]!.split('/nodes/').slice(1).map((s) => Number(s.replace('/graph', '')));
  let g = derived.iterator.graph; const names: string[] = [];
  for (const i of segs) { const n = g?.nodes?.[i]; if (!n) return undefined; names.push(n.id); g = n.graph; }
  return names.join('/');
}).filter((x): x is string => !!x))];

const problems: string[] = [];
function side(dir: string, gen: 0 | 1) {
  const run = json(join(dir, 'run.json')) ?? {}; const trace = (json(join(dir, 'trace.json')) ?? []) as R[];
  const res = (json(join(dir, 'result.json')) ?? {}) as R; const test = json(join(dir, 'test.json')) as R | undefined;
  if (gen === 1 && run.iterFile !== prop.derived) problems.push(`${dir}: iterFile=${run.iterFile}, expected the derived file`);
  for (const [f, h] of Object.entries(prop.changedFileHashes as Record<string, { base: string | null; derived: string }>)) {
    const got = run.fileHashes?.[f] ?? null;
    if (gen === 1 && got !== h.derived) problems.push(`${dir}: hash of ${f} is not the derived version`);
    if (gen === 0 && run.fileHashes && got !== h.base) problems.push(`${dir}: hash of ${f} is not the parent version`);
  }
  const routes = Object.fromEntries([...touched, ...added].map((id) => {
    const ks: Record<string, number> = {};
    for (const s of trace) if (s.path === id || s.path.replace(/\[\d+\]/g, '') === id) { const k = s.routeKey ?? s.status ?? s.route; ks[k] = (ks[k] ?? 0) + 1; }
    return [id, ks];
  }));
  if (gen === 1) for (const a of added) if (!trace.some((s) => s.path === a)) problems.push(`${dir}: new node ${a} does not appear in the trace`);
  // 被改 / 新增节点自己出错(如绑定了不存在的变量):生效了但跑坏了
  if (gen === 1) for (const [id, ks] of Object.entries(routes)) if ((ks as Record<string, number>).error) problems.push(`${dir}: node ${id} errored ${(ks as Record<string, number>).error} times`);
  const r = res.result ?? {};
  return { dir, exit: res.exit?.kind, wall: res.wall_s, best: r.val_scores?.[r.best_idx], candidates: r.num_candidates, evals: r.total_evals, test: test?.test_score, routes };
}
const rows = { g0: G0.map((d) => side(d, 0)), g1: G1.map((d) => side(d, 1)) };
const mean = (xs: (number | undefined)[]) => { const v = xs.filter((x): x is number => typeof x === 'number'); return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : null; };
const summary = Object.fromEntries((['g0', 'g1'] as const).map((g) => [g, { best: mean(rows[g].map((r) => r.best)), test: mean(rows[g].map((r) => r.test)), evals: mean(rows[g].map((r) => r.evals)), candidates: mean(rows[g].map((r) => r.candidates)) }]));
const out = { added, removed, touched, rows, summary, problems };
console.log(JSON.stringify(out, null, 1));
if (arg('--md')) {
  const line = (g: string, r: ReturnType<typeof side>) => `| ${g} | ${r.dir.split('/').pop()} | ${r.exit} | ${r.best ?? '—'} | ${r.test ?? '—'} | ${r.candidates} | ${r.evals} | ${Math.round(r.wall ?? 0)} | ${Object.entries(r.routes).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('; ')} |`;
  writeFileSync(arg('--md')!, [
    `Added nodes: ${added.join(', ') || 'none'}; removed nodes: ${removed.join(', ') || 'none'}; modified nodes: ${touched.join(', ') || 'none'}`, '',
    '| Gen | Run | Exit | valset best | test | Candidates | Evals | Wall s | Routes of modified / added nodes |', '|---|---|---|---|---|---|---|---|---|',
    ...rows.g0.map((r) => line('g0', r)), ...rows.g1.map((r) => line('g1', r)), '',
    `Means: g0 best ${summary.g0!.best} / test ${summary.g0!.test} / evals ${summary.g0!.evals}; g1 best ${summary.g1!.best} / test ${summary.g1!.test} / evals ${summary.g1!.evals}`,
    problems.length ? `\nEffectiveness check problems:\n${problems.map((p) => `- ${p}`).join('\n')}` : '\nEffectiveness check: passed',
  ].join('\n') + '\n');
}
process.exit(problems.length ? 1 : 0);
