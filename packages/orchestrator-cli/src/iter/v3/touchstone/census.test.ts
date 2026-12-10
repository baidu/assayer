///5:普查与 lint。fixture =train 的实测结局(gen-0 两跑、gen-4 / gen-9 三跑,第 3 跑只跑摇摆题)
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { census, meanFit, topTwo, flips, strata, renderCensus, caseEffMeans, effSummary, paired, fmtPaired, effCells, agentConfigLines, type GenEval, type CaseEff, type HostDefaults } from './census.js';
import { lintWords, lintText } from './lint.js';

const fx = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'census.fixture.json'), 'utf8')) as { ids: string[]; gens: GenEval[] };
const G = (g: string): GenEval => fx.gens.find((x) => x.gen === g)!;

describe('普查(与 k=3 配对比较同口径)', () => {
  it('k=3 均值:gen-4 与 gen-9 fit 都是 +2.0,误放 5.33 / 6.33(21.18–21.19)', () => {
    const a = meanFit(G('gen-4'), fx.ids); const b = meanFit(G('gen-9'), fx.ids);
    expect([a.runs, a.fitness, +a.misrelease.toFixed(2), +a.delivered.toFixed(2)]).toEqual([3, 2, 5.33, 7.67]);
    expect([b.runs, b.fitness, +b.misrelease.toFixed(2), +b.delivered.toFixed(2)]).toEqual([3, 2, 6.33, 8.33]);
    expect(meanFit(G('gen-0'), fx.ids).fitness).toBe(-1);
  });
  it('终选候选复现:前两名 gen-4 / gen-9', () => {
    expect(topTwo(fx.gens, fx.ids)).toEqual(['gen-4', 'gen-9']);
  });
  it('分层、翻转、矩阵文本', () => {
    const st = strata(fx.gens, fx.ids);
    expect(st['django__django-16145']).toBe('stable-delivered');
    expect(st['pylint-dev__pylint-4661']).toBe('stable-failed');
    expect(st['django__django-15695']).toBe('swing');
    const f = flips({ ...G('gen-4'), parent: 'gen-0' }, G('gen-0'), fx.ids);
    expect(f.length).toBeGreaterThan(0);
    const c = census([G('gen-0'), { ...G('gen-4'), parent: 'gen-0' }], fx.ids);
    expect(c.latest).toMatchObject({ gen: 'gen-4', parent: 'gen-0', deltaVsParent: 6, withinNoise: false });
    expect(renderCensus(c)).toContain('| django__django-16145 | D/D | D/D | stable-delivered |');   // 第 3 跑只跑摇摆题
  });
});

describe('效率汇总', () => {
  const E = (t: number | null, w: number, byNode: CaseEff['byNode'] = null): CaseEff => ({ wallSec: w, tokens: t === null ? null : { input: t, cacheRead: 0, output: 0, total: t }, byNode });
  const p: GenEval = { gen: 'gen-0', runs: [{ a: 'D', b: 'M', c: 'B' }], effs: [{ a: E(10e6, 600), b: E(20e6, 1200), c: null }] };
  const ch: GenEval = { gen: 'gen-1', parent: 'gen-0', runs: [{ a: 'D', b: 'D', c: 'B' }, { b: 'M' }], effs: [{ a: E(20e6, 900), b: E(30e6, 1800), c: E(5e6, 300) }, { b: E(50e6, 2400) }] };
  it('逐题多次跑取均值;每代均值 / 中位数;没有效率记录 → null', () => {
    expect(caseEffMeans(ch).b).toEqual({ tokens: 40e6, wallSec: 2100, n: 2 });
    expect(effSummary(ch, ['a', 'b', 'c'])).toEqual({ cases: 3, tokensMean: 65e6 / 3, tokensMedian: 20e6, wallMean: 1100, wallMedian: 900 });
    expect(effSummary({ gen: 'x', runs: [{ a: 'D' }] }, ['a'])).toBeNull();
    expect(caseEffMeans({ gen: 'x', runs: [{ a: 'D' }], effs: [{ a: E(null, 60) }] }).a).toEqual({ tokens: null, wallSec: 60, n: 1 });
  });
  it('与亲代配对:按题期望值,fit 差 < 1 题标噪声带内;token 只在两边都有记录的题上比', () => {
    const pr = paired(ch, p, ['a', 'b', 'c']);
    // b:亲代 M(1 误放),子代 D/M(0.5 交付 0.5 误放)→ 交付 +0.5、误放 −0.5;7 − 交付的惩罚也少 0.5 → fit 差 +1.5
    expect([pr.ids, pr.fitDiff, pr.misDiff, pr.withinNoise]).toEqual([3, 1.5, -0.5, false]);
    expect(pr.tokenPct).toBeCloseTo((60e6 / 30e6 - 1) * 100);   // a、b 两题:子代 20+40,亲代 10+20
    const same = paired({ ...ch, runs: [{ a: 'D', b: 'M', c: 'B' }], effs: undefined }, p, ['a', 'b', 'c']);
    expect([same.fitDiff, same.withinNoise, same.tokenPct]).toEqual([0, true, null]);
    expect(fmtPaired(same)).toContain('噪声带内');
  });
  it('普查文本与逐题三列', () => {
    const c = census([p, ch], ['a', 'b', 'c']);
    const t = renderCensus(c);
    expect(t).toContain('| b | 20.0M / 20m | 40.0M / 35m |');
    expect(t).toContain('每题 token 均值 21.7M');
    expect(t).toContain('与亲代:配对 fit 差 +1.50(超出噪声带 1 题)');
    expect(t).toContain('只作参考');
    expect(effCells([E(10e6, 120, { modify: { calls: 3, tokens: 9e6 }, verify: { calls: 2, tokens: 1e6 } }), null])).toEqual(['10.0M', '2m', 'modify ×3 / 9.0M;verify ×2 / 1.0M']);
    expect(effCells(undefined)).toEqual(['—', '—', '—']);
    expect(renderCensus(census([{ gen: 'gen-0', runs: [{ a: 'D' }] }], ['a']))).toContain('无效率记录');
  });
});

describe('去实例化 lint', () => {
  const words = lintWords([{ instance_id: 'django__django-15695', FAIL_TO_PASS: ['tests.migrations.test_operations.OperationTests.test_rename_index_unnamed_index'] },
    { instance_id: 'scikit-learn__scikit-learn-26194', FAIL_TO_PASS: '["sklearn/metrics/tests/test_ranking.py::test_roc_curve_with_probablity_estimates"]' }]);
  it('题号、仓库-编号、失败测试名被抓', () => {
    expect(lintText('像 django-15695 那样', words)).toContain('django-15695');
    expect(lintText('如 203 passed 1 failed 里 26194 那个', words)).toContain('26194');
    expect(lintText('跑 test_rename_index_unnamed_index', words)).toContain('test_rename_index_unnamed_index');
  });
  it('机制级描述不误报', () => {
    expect(lintText('verify 要区分 issue 字面建议与维护者设计;改动后跑既有测试差分,超时 1500000 毫秒', words)).toEqual([]);
  });
});

describe('每代摘要开头的生效配置(agentConfigLines)', () => {
  const D: HostDefaults = { timeoutMs: 1_500_000, perModel: 2, resilienceImpl: 'watchdog-rotate', defaultExecTier: 'shell' };
  const iter = {
    iterator: {
      policies: { resilience: { impl: 'registry://resilience/watchdog-rotate', quota: { perModel: 2 } }, capabilities: {} },
      graph: { nodes: [{ id: 'start', kind: 'run', impl: 'registry://run/x' }] },
      templates: { solve: { nodes: [
        { id: 'modify', kind: 'agent', policy: { resilience: { timeoutMs: 900_000 }, capabilities: { exec: false } }, inputs: { problem: 'task.problem' }, next: { to: 'gate' } },
        { id: 'gate', kind: 'check', next: { to: 'verify' }, on: { bad: { to: 'modify', limit: 3 }, uncertain: { to: 'modify', limit: 5 } }, onExhausted: { to: 'modify', limit: 9 } },
        { id: 'verify', kind: 'agent', session: { mode: 'reuse' }, policy: { capabilities: { exec: { allow: ['docker', 'shell'] } } }, next: 'return' },
      ], policies: { resilience: { quota: { perModel: 4 } } } } },
    },
  };
  it('节点 → 子图 → iter 全局 → 宿主缺省逐项解析并标来源;回边上限一并列出', () => {
    const lines = agentConfigLines(iter, D);
    expect(lines).toEqual([
      '- solve/modify:会话 fresh(每次进入新开);inputs:problem ← task.problem',
      '  生效配置:单次会话时限 15 分钟(节点写明);每模型最多尝试 4 次(子图写明);弹性策略 watchdog-rotate(iter 全局);执行权限 禁用(节点写明);回边上限 3 次(gate → modify)、5 次(gate → modify)、9 次(gate → modify)',
      '- solve/verify:会话 reuse(再次进入时续接上次会话);inputs:无',
      '  生效配置:单次会话时限 25 分钟(iter 未写,宿主缺省);每模型最多尝试 4 次(子图写明);弹性策略 watchdog-rotate(iter 全局);执行权限 docker/shell(节点写明)',
    ]);
  });
  it('宿主没注入缺省值:对应项写「缺省值未知」,不猜', () => {
    const l = agentConfigLines(iter)[3]!;   // verify:时限没人写
    expect(l).toContain('单次会话时限 缺省值未知(缺省值未知)');
    expect(l).toContain('弹性策略 watchdog-rotate(iter 全局)');
    expect(agentConfigLines({}, D)).toEqual(['(该代没有 iter,节点配置未知)']);
    expect(agentConfigLines({ iterator: { graph: { nodes: [{ id: 'x', kind: 'check' }] } } }, D)).toEqual(['(没有 agent 节点)']);
  });
  it('真实种子图(seed-min)+ seed 宿主缺省:输出与方案 doc 的示例一致', () => {
    const seed = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..', 'iters', 'v3', 'seed', 'seed-min.iter.json'), 'utf8'));
    const lines = agentConfigLines(seed, D);
    const i = lines.findIndex((l) => l.startsWith('- solve/modify:'));
    expect(i).toBeGreaterThan(-1);
    expect(lines[i + 1]).toBe('  生效配置:单次会话时限 25 分钟(iter 未写,宿主缺省);每模型最多尝试 2 次(iter 全局);弹性策略 watchdog-rotate(iter 全局);执行权限 禁用(节点写明);回边上限 3 次(gate → modify)');
  });
});
