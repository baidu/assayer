// GEPA 变异测试:同一份原生录制,原 iter 与改了一处的 iter 各回放一次(不调模型),
// 断言"变了,且第一处不同就在被改处";另测派生校验与图被改坏时载入被拒。
// 依赖本机录制 .iter-eq/gepa/{native-s0,merge-native-s0} 与 third_party/gepa;缺了就跳过。
import type { LooseJson } from '../../../util/json.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from '../fileRunner.js';
import { validateV3Iter } from '../validate.js';
import { v3IterHash, checkDerivationV3 } from '../files.js';
import { runCategoryOf } from '../runtime.js';
import type { V3Iter } from '../schema.js';
import { nodePtr, getAt, hashFiles } from '../../../testing/iterEquiv/mutate.js';
import { runGepaIter } from '../../../../../../scripts/iter/gepa/equiv.js';

type R = Record<string, LooseJson>;
const EQ = join(REPO_ROOT, '.iter-eq/gepa');
const PLAIN = join(EQ, 'native-s0'); const MERGE = join(EQ, 'merge-native-s0');
const BASE_FILE = join(REPO_ROOT, 'iters/v3/gepa.iter.json');
const ready = existsSync(join(PLAIN, 'events.jsonl')) && existsSync(join(MERGE, 'events.jsonl'))
  && spawnSync('python3', ['-c', 'import sys; sys.path.insert(0, "third_party/gepa/src"); import gepa'], { cwd: REPO_ROOT }).status === 0;

const loadBase = () => {
  const v = validateV3Iter(JSON.parse(readFileSync(BASE_FILE, 'utf8')), { baseDir: dirname(BASE_FILE) });
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  return { iter: JSON.parse(readFileSync(BASE_FILE, 'utf8')) as R, files: v.files!, hashes: v.fileHashes! };
};
/** 改过的 iter 落盘(iter 文件 + 引用文件),回放按 --iter 同一条路载入。 */
function materialize(iter: R, files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'gepa-mut-'));
  for (const [ref, t] of Object.entries(files)) { const p = join(d, ref.slice('file:'.length)); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); }
  writeFileSync(join(d, 'gepa.iter.json'), JSON.stringify(iter, null, 1));
  return join(d, 'gepa.iter.json');
}
type Run = Awaited<ReturnType<typeof runGepaIter>>;
const replay = (native: string, iterFile: string) => runGepaIter({ mode: 'replay', iterFile, native });
const stepKey = (s: { path: string; routeKey?: string; route: string; digest?: string }) => `${s.path}|${s.routeKey ?? ''}|${s.route}|${s.digest ?? ''}`;
/** 两次回放轨迹第一处不同的步(-1 = 相同)。 */
function firstTraceDiff(a: Run, b: Run): number {
  const n = Math.max(a.res.trace.length, b.res.trace.length);
  for (let i = 0; i < n; i++) if (!a.res.trace[i] || !b.res.trace[i] || stepKey(a.res.trace[i]!) !== stepKey(b.res.trace[i]!)) return i;
  return -1;
}

/** over 的元素路径 seed[3] → 节点路径 seed。 */
const nodeOf = (p: string) => p.replace(/\[\d+\]/g, '');
/** 两次回放外部调用序列第一处不同(路径 / 端口 / 请求)。 */
function firstTapeDiff(a: Run, b: Run): number {
  const k = (e: Run['res']['tape']['events'][number] | undefined) => e && JSON.stringify([e.path, e.port, e.seq, e.request]);
  const n = Math.max(a.res.tape.events.length, b.res.tape.events.length);
  for (let i = 0; i < n; i++) if (k(a.res.tape.events[i]) !== k(b.res.tape.events[i])) return i;
  return -1;
}

interface Mut { name: string; native: 'plain' | 'merge'; edit: (it: R, files: Record<string, string>) => void;
  /** 期望的第一处请求分歧(调用前比对)所在节点 */ divergeAt?: string;
  /** 期望的第一处轨迹不同所在节点(不给 = 轨迹应与原 iter 完全相同) */ traceAt?: string;
  check?: (base: Run, mut: Run) => void }

const G1 = (it: R) => it.iterator.graph.nodes.find((n: R) => n.id === 'G1').graph.nodes as R[];
const top = (it: R) => it.iterator.graph.nodes as R[];
const node = (nodes: R[], id: string) => nodes.find((n) => n.id === id)!;
const PICK = 'def run(inputs, config):\n    # 总选最新的候选(代替 Pareto 抽样)\n    return {"parent_idx": inputs["n"] - 1}\n';
const POST = 'def run(inputs, config):\n    # 反思输出原样传下去(只验证图结构改动:新节点出现、其余不变)\n    return {"raw": inputs["raw"]}\n';

const MUTS: Mut[] = [
  { name: '反思模板改一句', native: 'plain', divergeAt: 'G1/reflect',
    edit: (_it, f) => { f['file:gepa/prompts/reflect.md'] = f['file:gepa/prompts/reflect.md']!.replace('Your task is to write a new instruction', 'Your job is to write a new instruction'); } },
  { name: '候选评测模板', native: 'plain', divergeAt: 'seed',
    edit: (_it, f) => { f['file:gepa/prompts/eval-user.md'] = 'Question: {{input}}'; } },
  { name: 'minibatch 3 → 4', native: 'plain', divergeAt: 'G1/sample', edit: (it) => { it.iterator.config.minibatch = 4; } },
  { name: '亲代选择器 pareto → current_best', native: 'plain', divergeAt: 'G1/select', edit: (it) => { it.iterator.config.selector = 'current_best'; } },
  { name: '反思子代接受判据 acc 改为恒拒', native: 'plain', traceAt: 'acc',
    edit: (it) => { node(top(it), 'acc').rules[1].when = { lit: false }; } },
  { name: '满分跳过阈值 perfectScore 1 → 2', native: 'plain', traceAt: 'G1/perfect', edit: (it) => { it.iterator.config.perfectScore = 2; } },
  { name: '合并接受判据 accChk 改为恒拒', native: 'merge', traceAt: 'G2/accChk',
    edit: (it) => { node(top(it).find((n) => n.id === 'G2')!.graph.nodes, 'accChk').rules[0].when = { lit: false }; } },
  { name: 'file: runner 替换 select(总选最新候选)', native: 'plain', traceAt: 'G1/selFacts',
    edit: (it, f) => {
      const g = G1(it); const i = g.findIndex((n) => n.id === 'select');
      g.splice(i, 1,
        { id: 'selFacts', kind: 'run', category: 'operator', impl: 'registry://gepa/select-facts@1', next: { to: 'pick' } },
        { id: 'pick', kind: 'run', category: 'operator', impl: 'file:gepa/runners/pick.py', inputs: { n: 'selFacts.n', scores: 'selFacts.scores' }, next: { to: 'select' } },
        { id: 'select', kind: 'run', category: 'operator', impl: 'registry://gepa/candidate-of@1', inputs: { idx: 'pick.parent_idx' }, next: { to: 'sample' } });
      it.iterator.graph.nodes.find((n: R) => n.id === 'G1').graph.entry = 'selFacts';
      f['file:gepa/runners/pick.py'] = PICK;
    },
    check: (base, mut) => {
      const sel = (r: Run) => r.res.trace.filter((s) => s.path === 'G1/select').map((s) => s.digest);
      expect(mut.res.trace.some((s) => s.path === 'G1/pick')).toBe(true);
      expect(sel(mut)).not.toEqual(sel(base));   // 选出的亲代确实变了
      const n = sel(mut).length; expect(sel(mut).at(-1)).not.toBe('parent=0'); expect(n).toBeGreaterThan(1);
    } },
  { name: '图结构:删掉合并分支 G2', native: 'merge', traceAt: 'mChk',
    edit: (it) => {
      const t = top(it);
      for (const id of ['G2', 'g2Chk', 'mAcc', 'mClr']) t.splice(t.findIndex((n) => n.id === id), 1);
      node(t, 'mChk').on.merge = { to: 'mClr2' };
    },
    check: (_b, mut) => { expect(mut.res.trace.some((s) => s.path.startsWith('G2'))).toBe(false); } },
  { name: '图结构:反思后加一个 file: runner 节点', native: 'plain', traceAt: 'G1/reflect',
    edit: (it, f) => {
      const g = G1(it);
      node(g, 'reflect').next = { to: 'post' };
      g.splice(g.findIndex((n) => n.id === 'reflect') + 1, 0,
        { id: 'post', kind: 'run', category: 'operator', impl: 'file:gepa/runners/post.py', inputs: { raw: 'reflect.raw' }, next: { to: 'parse' } });
      node(g, 'parse').inputs.raw = 'post.raw';
      f['file:gepa/runners/post.py'] = POST;
    },
    check: (base, mut) => {
      // 只多了 post 这一步:去掉它之后轨迹与原 iter 一字不差;唯一的分歧是 post 没有录制(本地跑)
      const strip = mut.res.trace.filter((s) => s.path !== 'G1/post').map((s) => (s.path === 'G1/reflect' ? { ...s, route: 'G1/parse' } : s));
      expect(strip.map(stepKey)).toEqual(base.res.trace.map((s) => stepKey({ ...s, ...(s.path === 'G1/reflect' ? { route: 'G1/parse' } : {}) })));
      expect(new Set(mut.res.tape.divergences.map((d) => `${d.path}:${d.kind}`))).toEqual(new Set(['G1/post:missing']));
      expect(mut.res.vars.result).toEqual(base.res.vars.result);
    } },
];

describe.skipIf(!ready)('GEPA 变异测试(录制回放,不调模型)', () => {
  const base: Record<string, Run> = {};
  const B = ready ? loadBase() : undefined;
  beforeAll(async () => {
    base.plain = await replay(PLAIN, BASE_FILE);
    base.merge = await replay(MERGE, BASE_FILE);
    for (const r of Object.values(base)) expect(r.res.tape.divergences).toEqual([]);
  }, 300_000);

  for (const mu of MUTS) {
    it(mu.name, async () => {
      const iter = structuredClone(B!.iter); const files = { ...B!.files };
      mu.edit(iter, files);
      const b = base[mu.native]!;
      const m = await replay(mu.native === 'plain' ? PLAIN : MERGE, materialize(iter, files));
      const firstDiv = m.res.tape.divergences[0];
      const ti = firstTraceDiff(b, m);
      if (mu.divergeAt) {
        expect(firstDiv && nodeOf(firstDiv.path)).toBe(mu.divergeAt);
        // 调用前请求里分歧出现之前,轨迹与原 iter 完全相同
        const at = m.res.trace.findIndex((s) => s.path === mu.divergeAt);
        expect(ti === -1 || ti >= at).toBe(true);
      }
      if (mu.traceAt) {
        expect(ti).toBeGreaterThanOrEqual(0);
        expect(m.res.trace[ti]?.path ?? b.res.trace[ti]?.path).toBe(mu.traceAt);
        // 外部调用序列第一处不同(请求变了 / 多了少了)出现在轨迹分叉之后:它所在的节点在分叉点及之后才执行到
        const j = firstTapeDiff(b, m);
        if (j >= 0) {
          const e = m.res.tape.events[j] ?? b.res.tape.events[j]!;
          expect(m.res.trace.slice(ti).some((s) => s.path === nodeOf(e.path)), `外部调用 ${e.path} 在分叉点 ${mu.traceAt} 之前就不同`).toBe(true);
        }
      }
      if (!mu.traceAt && !mu.check) expect(ti).toBe(-1);
      mu.check?.(b, m);
    }, 300_000);
  }

  describe('派生校验', () => {
    const lineage = () => ({ parentId: B!.iter.meta.id, parentVersion: String(B!.iter.formatVersion), parentHash: v3IterHash(B!.iter as V3Iter, B!.hashes) });
    const derive = (edit: (it: R, f: Record<string, string>) => void) => {
      const iter = structuredClone(B!.iter); const files = { ...B!.files };
      edit(iter, files);
      iter.meta = { ...iter.meta, id: 'gepa-v3-mut' }; iter.lineage = lineage();
      return checkDerivationV3(B!.iter as V3Iter, B!.hashes, iter as V3Iter, hashFiles(files));
    };
    it('上面每条变异(模板文件、config、判据、图结构、新建 runner)都通过', () => {
      for (const mu of MUTS) {
        const d = derive(mu.edit);
        expect({ name: mu.name, ok: d.ok, errors: d.errors }).toEqual({ name: mu.name, ok: true, errors: [] });
        expect(d.changedPaths.length + d.changedFiles.length).toBeGreaterThan(0);
      }
    });
    it('改 governance / editable 被拒;iter 目录外的文件被拒', () => {
      expect(derive((it) => { it.governance.profile = 'lenient'; }).ok).toBe(false);
      expect(derive((it) => { it.editable.push('/governance'); }).ok).toBe(false);
      expect(derive((_it, f) => { f['file:seed/x.md'] = 'x'; }).errors.map((e) => e.message)).toContain('文件改动不在 editable 里');
    });
    it('改坏的图载入时被拒:悬空路由、未注册 runner、file: runner 文件缺失', async () => {
      await replay(PLAIN, BASE_FILE).catch(() => {});   // 注册 gepa runner
      const bad = (edit: (it: R) => void) => {
        const iter = structuredClone(B!.iter); edit(iter);
        return validateV3Iter(iter, { categoryOf: runCategoryOf, requireRegistered: true, baseDir: dirname(BASE_FILE) });
      };
      expect(bad((it) => { node(top(it), 'acc').on.accept = { to: 'nowhere' }; }).ok).toBe(false);
      expect(bad((it) => { node(top(it), 'init').impl = 'registry://gepa/no-such@1'; }).ok).toBe(false);
      expect(bad((it) => { node(G1(it), 'parse').impl = 'file:gepa/runners/missing.py'; }).ok).toBe(false);
      expect(getAt(B!.iter, `${nodePtr(B!.iter, 'graph', 'parse')}/impl`)).toBe('registry://gepa/parse@1');
    }, 120_000);
  });
});
