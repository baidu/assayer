// DGM 变异测试:同一份原生录制,原 iter 与改了一处的 iter 各回放一次,
// 断言"变了,且第一处不同在被改处"。需要 EVO_DGM_EQ_RUNS(含 native-s0 / native-s1 录制的目录)与 DGM 运行环境
// (EVO_DGM_ROOT、EVO_DGM_PYTHON、HF 离线缓存);本机没有就跳过。回放产物写 *.mut.json,不覆盖等价回放的 *.iter.json。
import type { LooseJson } from '../../../util/json.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { REPO_ROOT } from '../fileRunner.js';
import { validateV3Iter } from '../validate.js';
import { v3IterHash, checkDerivationV3 } from '../files.js';
import { runCategoryOf } from '../runtime.js';
import type { V3Iter } from '../schema.js';
import { hashFiles } from '../../../testing/iterEquiv/mutate.js';
import { runDgmIter } from '../../../../../../scripts/iter/dgm/equiv.js';

type R = Record<string, LooseJson>;
const RUNS = process.env.EVO_DGM_EQ_RUNS ?? '';
const S0 = join(RUNS, 'native-s0'); const S1 = join(RUNS, 'native-s1');
const BASE_FILE = join(REPO_ROOT, 'iters/v3/dgm.iter.json');
const ready = !!RUNS && existsSync(join(S0, 'events.jsonl')) && existsSync(join(S1, 'events.jsonl')) && !!process.env.EVO_DGM_ROOT;

const loadBase = () => {
  const v = validateV3Iter(JSON.parse(readFileSync(BASE_FILE, 'utf8')), { baseDir: dirname(BASE_FILE) });
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  return { iter: JSON.parse(readFileSync(BASE_FILE, 'utf8')) as R, files: v.files!, hashes: v.fileHashes! };
};
function materialize(iter: R, files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'dgm-mut-'));
  for (const [ref, t] of Object.entries(files)) { const p = join(d, ref.slice('file:'.length)); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); }
  writeFileSync(join(d, 'dgm.iter.json'), JSON.stringify(iter, null, 1));
  return join(d, 'dgm.iter.json');
}
type Run = Awaited<ReturnType<typeof runDgmIter>>;
const replay = (native: string, iterFile: string) => runDgmIter({ mode: 'replay', iterFile, native });
const nodeOf = (p: string) => p.replace(/\[\d+\]/g, '');
const stepKey = (s: { path: string; routeKey?: string; route: string; digest?: string }) => `${s.path}|${s.routeKey ?? ''}|${s.route}|${s.digest ?? ''}`;
/** D1 的两份自改并行跑,轨迹里交错的次序不是外部输入:按自改下标归组,在 D1 收尾处按下标展开(同 equiv.ts 的 iterCanonDgm)。 */
function canonTrace(r: Run) {
  const out: Run['res']['trace'] = []; let buf = new Map<number, Run['res']['trace']>();
  for (const s of r.res.trace) {
    const m = s.path.match(/^D1\[(\d+)\]\//);
    if (m) { const i = Number(m[1]); (buf.get(i) ?? buf.set(i, []).get(i)!).push(s); continue; }
    if (s.path === 'D1') { [...buf.keys()].sort((x, y) => x - y).forEach((k) => out.push(...buf.get(k)!)); buf = new Map(); }
    out.push(s);
  }
  return out;
}
function firstTraceDiff(a: Run, b: Run): number {
  const ta = canonTrace(a); const tb = canonTrace(b);
  const n = Math.max(ta.length, tb.length);
  for (let i = 0; i < n; i++) if (!ta[i] || !tb[i] || stepKey(ta[i]!) !== stepKey(tb[i]!)) return i;
  return -1;
}
/** 原 iter 回放已有的分歧(native-s0 有一条已知缺录)之外,新出现的第一条。 */
/** 新加的 file: runner 节点没有录制(本地跑、记 missing),不算请求分歧。 */
const newDivs = (b: Run, m: Run) => {
  const seen = new Set(b.res.tape.divergences.map((d) => JSON.stringify([d.path, d.port, d.seq, d.kind])));
  const old = new Set(b.res.trace.map((s) => s.path));
  return m.res.tape.divergences.filter((d) => !seen.has(JSON.stringify([d.path, d.port, d.seq, d.kind])) && !(d.kind === 'missing' && d.port === 'exec' && !old.has(d.path)));
};

const top = (it: R) => it.iterator.graph.nodes as R[];
const node = (nodes: R[], id: string) => nodes.find((n) => n.id === id)!;
const WEIGHTS = 'def run(inputs, config):\n    # 换亲代权重公式:不归一化的常数权重(random.choices 只看相对大小)\n    return {"probs": [2.0 for _ in inputs["commits"]]}\n';

/** structural:改了图结构(新节点插在被改处之前),轨迹从插入处就不同,不再要求分歧点之前轨迹一致。 */
interface Mut { name: string; rec: 's0' | 's1'; edit: (it: R, f: Record<string, string>) => void; divergeAt?: string; traceAt?: string; structural?: boolean; check?: (b: Run, m: Run) => void }
const MUTS: Mut[] = [
  { name: '诊断模板改一句(issue 类)', rec: 's0', divergeAt: 'D1/diagnose',
    edit: (_it, f) => { f['file:dgm/prompts/diagnose-issue.md'] = f['file:dgm/prompts/diagnose-issue.md']!.replace('Here is the log for the coding agent', 'Below is the log of the coding agent'); } },
  { name: '诊断模板改一句(上下文超长类)', rec: 's1', divergeAt: 'D1/diagnose',
    edit: (_it, f) => { f['file:dgm/prompts/diagnose-context-length.md'] = f['file:dgm/prompts/diagnose-context-length.md']!.replace('Handle cases where the input is too long', 'Handle the cases where the input is too long'); } },
  { name: '问题描述包装改一句', rec: 's1', divergeAt: 'D1/selfEdit',
    edit: (_it, f) => { f['file:dgm/prompts/problem-statement.md'] = f['file:dgm/prompts/problem-statement.md']!.replace('# To Implement', '# Implement This'); } },
  { name: '自我问题门禁阈值 prob 0.25 → 0.9', rec: 's0', traceAt: 'choose',
    edit: (it) => { it.iterator.gates['dgm.self-problem'].params.prob = 0.9; } },
  { name: '自我问题门禁阈值 prob 0.25 → 0(三类自我问题都不再选)', rec: 's1', traceAt: 'choose',
    edit: (it) => { it.iterator.gates['dgm.self-problem'].params.prob = 0; },
    check: (b, m) => {
      const dg = (r: Run) => r.res.trace.find((s) => s.path === 'choose')?.digest ?? '';
      expect(dg(b)).toContain('solve_contextlength'); expect(dg(m)).not.toContain('solve_');
    } },
  { name: '亲代选择方式 score_child_prop → random(权重为空)', rec: 's0', divergeAt: 'choose',
    edit: (it) => { it.iterator.config.parentSelect.method = 'random'; } },
  { name: 'file: runner 换权重计算', rec: 's0', divergeAt: 'choose', structural: true,
    edit: (it, f) => {
      const t = top(it); const i = t.findIndex((n) => n.id === 'choose');
      t.splice(i, 0, { id: 'weights0', kind: 'run', category: 'operator', impl: 'registry://dgm/choose-facts@1', reads: ['archive'], inputs: { parentSelect: 'iter.parentSelect' }, next: { to: 'weights' } },
        { id: 'weights', kind: 'run', category: 'operator', impl: 'file:dgm/runners/weights.py', inputs: { commits: 'weights0.commits', facts: 'weights0.facts' }, next: { to: 'choose' } });
      node(t, 'genGate').on.under = { to: 'weights0' };
      node(t, 'choose').inputs.probs = 'weights.probs';
      f['file:dgm/runners/weights.py'] = WEIGHTS;
    },
    check: (_b, m) => { expect(m.res.trace.some((s) => s.path === 'weights')).toBe(true); } },
];

describe.skipIf(!ready)('DGM 变异测试(录制回放)', () => {
  process.env.EVO_DGM_REPLAY_SUFFIX = 'mut';
  const base: Record<string, Run> = {};
  const B = ready ? loadBase() : undefined;
  beforeAll(async () => {
    base.s0 = await replay(S0, BASE_FILE);
    base.s1 = await replay(S1, BASE_FILE);
  }, 1_800_000);

  for (const mu of MUTS) {
    it(mu.name, async () => {
      const iter = structuredClone(B!.iter); const files = { ...B!.files };
      mu.edit(iter, files);
      const b = base[mu.rec]!;
      const m = await replay(mu.rec === 's0' ? S0 : S1, materialize(iter, files));
      const nd = newDivs(b, m); const ti = firstTraceDiff(b, m);
      if (mu.divergeAt) {
        expect(nd[0] && nodeOf(nd[0].path), JSON.stringify(nd.slice(0, 3)).slice(0, 600)).toBe(mu.divergeAt);
        const at = canonTrace(m).findIndex((s) => nodeOf(s.path) === mu.divergeAt);
        if (!mu.structural) expect(ti === -1 || ti >= at).toBe(true);
      }
      if (mu.traceAt) {
        expect(ti).toBeGreaterThanOrEqual(0);
        expect(nodeOf(canonTrace(m)[ti]?.path ?? canonTrace(b)[ti]!.path)).toBe(mu.traceAt);
      }
      mu.check?.(b, m);
    }, 1_800_000);
  }

  it('派生校验:上面每条都通过;改 governance / editable 被拒', () => {
    const lineage = { parentId: B!.iter.meta.id, parentVersion: String(B!.iter.formatVersion), parentHash: v3IterHash(B!.iter as V3Iter, B!.hashes) };
    const derive = (edit: (it: R, f: Record<string, string>) => void) => {
      const iter = structuredClone(B!.iter); const files = { ...B!.files }; edit(iter, files);
      iter.meta = { ...iter.meta, id: 'dgm-v3-mut' }; iter.lineage = lineage;
      return checkDerivationV3(B!.iter as V3Iter, B!.hashes, iter as V3Iter, hashFiles(files));
    };
    for (const mu of MUTS) expect({ name: mu.name, ...derive(mu.edit) }).toMatchObject({ name: mu.name, ok: true });
    expect(derive((it) => { it.governance.profile = 'lenient'; }).ok).toBe(false);
    expect(derive((it) => { it.editable.push('/governance'); }).ok).toBe(false);
    const bad = structuredClone(B!.iter); node(top(bad), 'update').impl = 'registry://dgm/no-such@1';
    expect(validateV3Iter(bad, { categoryOf: runCategoryOf, requireRegistered: true, baseDir: dirname(BASE_FILE) }).ok).toBe(false);
  });
});
