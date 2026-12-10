// DGM parentSelect / archive 配置变异证据(gepa-dgm 遗留 P1-2):
// 用真实进化运行(iter-evo-p1-s5)的 iter 端口录制回放——它的档案里有多个候选、亲代已有子代,
// 所以 parentSelect 的系数与 archive 的入档策略才可能改变行为(native-s0/s1 录制在 choose 时档案只有 initial,测不出)。
// 需要 EVO_DGM_EQ_P1(含 tape.jsonl / result.json 的运行目录)与 DGM 运行环境;本机没有就跳过。
// 回放产物写 *.mut.json,不覆盖原生产物。
import type { LooseJson } from '../../../util/json.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { REPO_ROOT } from '../fileRunner.js';
import { validateV3Iter } from '../validate.js';
import { runDgmIter } from '../../../../../../scripts/iter/dgm/equiv.js';

type R = Record<string, LooseJson>;
const TAPE_RUN = process.env.EVO_DGM_EQ_P1 ?? '';
const ready = !!TAPE_RUN && existsSync(join(TAPE_RUN, 'tape.jsonl')) && existsSync(join(TAPE_RUN, 'result.json')) && !!process.env.EVO_DGM_ROOT;
const BASE_FILE = join(REPO_ROOT, 'iters/v3/dgm.iter.json');
const OUT_BASE = ready ? String((JSON.parse(readFileSync(join(TAPE_RUN, 'result.json'), 'utf8')) as R).out_base) : '';
// p1-s5 的运行参数(与 equiv.ts live 启动时一致)
const SEED = 5; const MODEL = 'DeepSeek-V4-Pro'; const MAX_GEN = 2; const K = 2;

const loadBase = (): { iter: R; files: Record<string, string> } => {
  const v = validateV3Iter(JSON.parse(readFileSync(BASE_FILE, 'utf8')), { baseDir: dirname(BASE_FILE) });
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  const iter = JSON.parse(readFileSync(BASE_FILE, 'utf8')) as R;
  // p1-s5 用的是派生 iter(dgm.self-problem.prob=1.0),基线必须与录制时一致,否则门禁抽取会对不上
  iter.iterator.gates['dgm.self-problem'].params.prob = 1.0;
  return { iter, files: v.files! };
};
function materialize(iter: R, files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'dgm-cfgmut-'));
  for (const [ref, t] of Object.entries(files)) { const p = join(d, ref.slice('file:'.length)); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t); }
  writeFileSync(join(d, 'dgm.iter.json'), JSON.stringify(iter, null, 1));
  return join(d, 'dgm.iter.json');
}
type Run = Awaited<ReturnType<typeof runDgmIter>>;
const replay = (iterFile: string): Promise<Run> => runDgmIter({
  mode: 'replay', iterFile, tape: join(TAPE_RUN, 'tape.jsonl'), outBase: OUT_BASE,
  model: MODEL, seed: SEED, maxGeneration: MAX_GEN, selfimproveSize: K,
});
const nodeOf = (p: string) => p.replace(/\[\d+\]/g, '');
const stepKey = (s: { path: string; routeKey?: string; route: string; digest?: string }) => `${s.path}|${s.routeKey ?? ''}|${s.route}|${s.digest ?? ''}`;
/** D1 的两份自改并行跑,轨迹里交错的次序不是外部输入:按自改下标归组,在 D1 收尾处按下标展开(同 equiv.ts 的 iterCanonDgm)。 */
function canonTrace(r: Run): Run['res']['trace'] {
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
const newDivs = (b: Run, m: Run) => {
  const seen = new Set(b.res.tape.divergences.map((d) => JSON.stringify([d.path, d.port, d.seq, d.kind])));
  return m.res.tape.divergences.filter((d) => !seen.has(JSON.stringify([d.path, d.port, d.seq, d.kind])));
};

interface Mut { name: string; edit: (it: R) => void; divergeAt?: string; traceAt?: string; weightsChange?: boolean }
// parentSelect 系数只改抽样分布:回放会注入录制的抽样结果,轨迹不变,所以证据是 choose 的 dist-mismatch(权重请求变了)。
const MUTS: Mut[] = [
  { name: 'parentSelect.steepness 10 → 1( sigmoid 变平,权重变)', edit: (it) => { it.iterator.config.parentSelect.steepness = 1; }, divergeAt: 'choose', weightsChange: true },
  { name: 'parentSelect.midpoint 0.5 → 0.9(权重变)', edit: (it) => { it.iterator.config.parentSelect.midpoint = 0.9; }, divergeAt: 'choose', weightsChange: true },
  { name: 'parentSelect.childPenalty 1 → 3(initial 已有 2 个子代,权重变)', edit: (it) => { it.iterator.config.parentSelect.childPenalty = 3; }, divergeAt: 'choose', weightsChange: true },
  { name: 'parentSelect.method score_child_prop → random(权重为空)', edit: (it) => { it.iterator.config.parentSelect.method = 'random'; }, divergeAt: 'choose', weightsChange: true },
  // 单改 archive.method 在本录制上看不出:keep_better 的阈值 = initial 分数 0.2 - 0.1 = 0.1,所有入档子代分数都 ≥0.333。
  // 这里同时收紧阈值(noiseLeeway=-1 → 阈值 1.2),让子代被丢弃,验证 method/noiseLeeway 确实进到 update runner。
  { name: 'archive keep_all → keep_better 且 noiseLeeway → -1(阈值高于所有子代,入档结果变)', edit: (it) => { it.iterator.config.archive.method = 'keep_better'; it.iterator.config.archive.noiseLeeway = -1; }, traceAt: 'update' },
];

describe.skipIf(!ready)('DGM parentSelect / archive 配置变异证据(录制回放,p1-s5 tape 回放)', () => {
  process.env.EVO_DGM_REPLAY_SUFFIX = 'mut';
  let base: Run;
  beforeAll(async () => {
    // 基线必须与录制时的 iter 完全一致(含 prob=1.0),否则门禁抽取会对不上,变异差异会被基线分歧淹没
    const { iter, files } = loadBase();
    base = await replay(materialize(iter, files));
  }, 1_800_000);

  it('基线回放与真实进化运行零分歧,最终档案一致', () => {
    expect(base.res.tape.divergences).toEqual([]);
    expect(base.res.tape.unconsumed()).toEqual([]);
    expect((base.res.vars.update as { archive?: string[] } | undefined)?.archive)
      .toEqual(['initial', '20261128_231025_012362', '20261128_231025_012409', '20261128_234858_270962']);
  }, 1_800_000);

  for (const mu of MUTS) {
    it(mu.name, async () => {
      const { iter, files } = loadBase();
      mu.edit(iter);
      const m = await replay(materialize(iter, files));
      const nd = newDivs(base, m); const ti = firstTraceDiff(base, m);
      if (mu.divergeAt) {
        expect(nd[0] && nodeOf(nd[0].path), JSON.stringify(nd.slice(0, 3)).slice(0, 600)).toBe(mu.divergeAt);
      }
      if (mu.traceAt) {
        expect(ti).toBeGreaterThanOrEqual(0);
        expect(nodeOf(canonTrace(m)[ti]?.path ?? canonTrace(base)[ti]!.path)).toBe(mu.traceAt);
      }
      if (mu.weightsChange) {
        expect(nd[0]!.kind).toBe('dist-mismatch');
        const d = nd[0]!.detail as { recorded?: { weights?: unknown }; actual?: { weights?: unknown } };
        expect(JSON.stringify(d.actual?.weights)).not.toBe(JSON.stringify(d.recorded?.weights));
      }
    }, 1_800_000);
  }
});
