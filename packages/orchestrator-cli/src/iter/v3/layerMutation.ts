// 各层变异测试的公共部分:同一份脚本化外部输入分别跑原 iter 与改了一处的 iter,
// 比对外部调用序列。每条变异要"变了"(N 个场景里至少一个出现分歧),且"只在该处变"(第一处分歧是被改的那类调用;
// 文本 / 字段类改动把该处换回原值后两条序列逐条相同)。跑哪张图、外部输入怎么造,由各层的差分测试文件给。
import type { LooseJson } from '@assayer/shared';
import { it, expect } from 'vitest';
import { mutateIter, firstDivergence, sameModulo, withReq, type Call, type IterUnderTest, type IterEdit } from '../../../../shared/src/testing/iterEquiv/index.js';

type R = Record<string, LooseJson>;
export type Check = (b: Call[], m: Call[], i: number) => string | null;
export interface LayerMut { name: string; edits: (u: IterUnderTest) => IterEdit[]; check: Check }

const S = (x: unknown) => JSON.stringify(x);
export const rq = (c: Call | undefined) => (c?.req ?? {}) as R;
export const need = (ok: boolean, msg: string) => (ok ? null : msg);
export const all = (...cs: Check[]): Check => (b, m, i) => { for (const c of cs) { const e = c(b, m, i); if (e) return e; } return null; };
export const modulo = (norm: (c: Call) => Call): Check => (b, m) => need(sameModulo(b, m, norm), 'Sequences still differ after restoring the original value at that site (something else changed too)');
/** 文本类改动:把变异侧的新文字换回原文字(整条调用里)。 */
export const back = (from: string, to: string) => { const f = S(from).slice(1, -1); const t = S(to).slice(1, -1); return (c: Call) => JSON.parse(S(c).split(t).join(f)) as Call; };
/** 字段类改动:满足 pred 的调用去掉这些字段再比。 */
export const drop = (pred: (c: Call) => boolean, ...keys: string[]) => (c: Call) => (pred(c) ? withReq(c, (r) => { for (const k of keys) delete r[k]; return r; }) : c);
export const firstIs = (pred: (c: Call | undefined) => boolean, msg: string): Check => (_b, m, i) => need(pred(m[i]), msg);
/** 文本类改动的标准检查:第一处分歧是带新文字的 pred 调用,把文字换回后其余逐条相同。 */
export const textMut = (pred: (c: Call | undefined) => boolean, from: string, to: string): Check =>
  all(firstIs((c) => pred(c) && S(c).includes(S(to).slice(1, -1)), `First divergence is not a call carrying the new text: ${to.slice(0, 40)}`), modulo(back(from, to)));
/** 门禁判据改动的标准检查:第一处分歧是该门禁的结论变化(调用序列里要记门禁结论,见 gateObserver)。 */
export const gateKeyChanged = (gate: string): Check => (b, m, i) =>
  need(m[i]?.port === 'gate' && m[i]!.op === gate && S(rq(b[i]).keys) !== S(rq(m[i]).keys), `First divergence is not a verdict change of gate ${gate}`);

/** 为每条变异生成一个 it:跑 n 个场景,统计分歧场景数,第一个分歧场景要过 check。 */
export function layerMutations(o: { base: () => IterUnderTest; muts: LayerMut[]; n: number; run: (seed: number, u: IterUnderTest) => Promise<Call[]>; after?: () => void; timeoutMs?: number }): void {
  const cache = new Map<number, Call[]>();
  const baseOf = async (seed: number) => { if (!cache.has(seed)) cache.set(seed, await o.run(seed, o.base())); return cache.get(seed)!; };
  it('Control: with an unmodified iter, the call sequences of two runs are identical', async () => {
    for (let seed = 1; seed <= Math.min(10, o.n); seed++) expect(firstDivergence(await baseOf(seed), await o.run(seed, mutateIter(o.base(), [])))).toBe(-1);
    o.after?.();
  }, o.timeoutMs ?? 600_000);
  for (const mu of o.muts) {
    it(mu.name, async () => {
      const u = mutateIter(o.base(), mu.edits(o.base()));
      let hits = 0; const bad: unknown[] = [];
      for (let seed = 1; seed <= o.n; seed++) {
        const b = await baseOf(seed); const m = await o.run(seed, u);
        const i = firstDivergence(b, m);
        if (i < 0) continue;
        hits++;
        const e = mu.check(b, m, i);
        if (e) { bad.push({ seed, at: i, why: e, base: b[i], mut: m[i], prev: m[i - 1] }); break; }
      }
      o.after?.();
      console.info(`[mutation] ${mu.name}: ${hits}/${o.n} scenarios diverged`);
      if (bad.length) console.info(S(bad).slice(0, 3000));
      expect(bad).toEqual([]);
      expect(hits).toBeGreaterThan(0);
    }, o.timeoutMs ?? 1_800_000);
  }
}
