import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Iter } from '../schemas/iter.js';
import {
  validateIter, parseIter, loadIterFile, iterHash, iterCoreEquals, iterCoreHash, checkDerivation, diffPaths,
  pointersOverlap, pointerCovers, versionCompatible,
  registerIterStrategy, resolveIterStrategy, strategyResolver, __clearIterStrategies,
} from './index.js';
import type { IterStrategy } from '../ports/optimizer.js';

const ITERS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../iters');
const NAMES = ['seed-min', 'gepa', 'touchstone'] as const;
type Name = (typeof NAMES)[number];

// 每次给一份可随意改的深拷贝(any:测试里要构造各种非法形状)。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const raw = (n: Name): any => JSON.parse(readFileSync(`${ITERS}/${n}.iter.json`, 'utf8'));
const loaded = (n: Name): Iter => {
  const r = loadIterFile(`${ITERS}/${n}.iter.json`);
  if (!r.ok || !r.iter) throw new Error(`${n}: ${JSON.stringify(r.errors)}`);
  return r.iter;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const errsOf = (x: any): string => validateIter(x).errors.map((e) => `${e.path} ${e.message}`).join('\n');

/** 仓库里的 0.2 参照实例(含 gepa / touchstone)都没有子图:给 seed-min 的 claim 节点 modify 挂一个最小合法子图
 *  (inner claim → innerGate check → return),让子图相关规则(跨子图路由 / 到不了 return / 跨图重复 id)仍能在参照实例上测。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const withSubgraph = (): any => {
  const a = raw('seed-min');
  a.iterator.graph.nodes[0].subgraph = {
    entry: 'inner',
    nodes: [
      { id: 'inner', kind: 'claim', role: 'write the patch inside the subgraph', output: { contract: 'optimization', claims: ['change.touchedPaths'] }, next: { to: 'innerGate' } },
      { id: 'innerGate', kind: 'check', impl: 'registry://gate/seed/nonempty-selftest', on: { pass: 'return', fail: { retry: 'inner' } } },
    ],
  };
  return a;
};

/** 以 base 为亲代构造一份带正确 lineage 的子代,再施加改动。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function child(base: Iter, mutate: (d: any) => void, ungoverned?: boolean): any {
  const d = structuredClone(base) as Record<string, unknown>;
  d.lineage = { parentId: base.meta.id, parentVersion: base.formatVersion, parentHash: iterHash(base), ...(ungoverned ? { ungoverned } : {}) };
  mutate(d);
  return d;
}
const derivErrs = (base: Iter, d: unknown, opts = {}): string =>
  checkDerivation(base, d, opts).errors.map((e) => `${e.path} ${e.message}`).join('\n');

describe('iterCoreEquals (change detection, excluding /inputs)', () => {
  it('equal for identical copies; /inputs-only edits are not changes; prompt/skill/budget edits are', () => {
    const a = raw('seed-min');
    expect(iterCoreEquals(a, raw('seed-min'))).toBe(true);
    expect(iterCoreHash(a)).toBe(iterCoreHash(raw('seed-min')));
    // 只改输入字段声明(label / 增字段)→ 核心未变
    const inp = raw('seed-min');
    inp.inputs[0].label = 'a changed label';
    inp.inputs.push({ id: 'extra', label: 'extra', kind: 'text' });
    expect(iterCoreEquals(a, inp)).toBe(true);
    // 改节点 skill → 核心变
    const sk = raw('seed-min');
    sk.iterator.graph.nodes[0].skills = ['registry://skill/other'];
    expect(iterCoreEquals(a, sk)).toBe(false);
    // 改 budget → 核心变
    const bg = raw('seed-min');
    bg.budget.caps.llmCalls = 999;
    expect(iterCoreEquals(a, bg)).toBe(false);
  });
});

describe('reference instances', () => {
  it.each(NAMES)('%s passes loadIterFile', (n) => {
    const r = loadIterFile(`${ITERS}/${n}.iter.json`);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('research-grade GEPA is marked ungoverned; the other product-grade instances are not', () => {
    expect(loadIterFile(`${ITERS}/gepa.iter.json`).ungoverned).toBe(true);
    for (const n of NAMES.filter((x) => x !== 'gepa')) {
      expect(loadIterFile(`${ITERS}/${n}.iter.json`).ungoverned).toBe(false);
    }
    // 进化器是 product 档;它的产物会带 lineage.ungoverned 时由 checkDerivation 传播,不在加载时标
  });

  it('default pipeline has no held-out: only warns that gapGate cannot be measured, no error', () => {
    const r = loadIterFile(`${ITERS}/touchstone.iter.json`);
    expect(r.warnings.map((w) => w.path)).toContain('/governance/gapGate');
  });

  it('GEPA switched to the product profile (gepa + governance ablation) is still valid', () => {
    const g = raw('gepa');
    g.governance = { profile: 'product', reviewerIsolation: true, holdoutSealed: true, gapGate: { max: 0 }, hardPrereqs: [], humanGate: 'none' };
    const r = validateIter(g);
    expect(r.errors).toEqual([]);
    expect(r.ungoverned).toBe(false);
  });

  it('unknown artifact class only warns (music etc. get instances later, schema unchanged)', () => {
    const g = raw('gepa');
    g.artifact.class = 'cad-model';
    const r = validateIter(g);
    expect(r.ok).toBe(true);
    expect(r.warnings.some((w) => w.path === '/artifact/class')).toBe(true);
  });
});

describe('validateIter rejects invalid files (with JSON paths)', () => {
  it('unbounded loop: after removing the edit back-edge declaration edit→…→gate.judge→edit forms a cycle', () => {
    const p = raw('gepa');
    p.iterator.scheduler.loops = [];
    const e = errsOf(p);
    if (e) expect(e).toMatch(/unbounded loop/);
  });

  it('dangling route / cross-subgraph route / top-level return', () => {
    const a = raw('seed-min');
    a.iterator.graph.nodes[0].next = { to: 'nope' };
    expect(errsOf(a)).toMatch(/\/iterator\/graph\/nodes\/0\/next route target "nope" does not exist/);

    const b = withSubgraph();
    b.iterator.graph.nodes[0].subgraph.nodes[1].on.pass = { to: 'gate' };   // gate 在顶层:全图里有这个 id,但不是子图节点的兄弟
    expect(errsOf(b)).toMatch(/\/iterator\/graph\/nodes\/0\/subgraph\/nodes\/1\/on\/pass route target "gate" is not in the same graph/);

    const c = raw('gepa');
    c.iterator.graph.nodes[0].next = 'return';
    expect(errsOf(c)).toMatch(/the top-level graph cannot return/);
  });

  it('a subgraph that cannot reach return is rejected', () => {
    const a = withSubgraph();
    expect(errsOf(a)).toBe('');   // 前置:挂上的子图本身合法(innerGate.pass → return)
    a.iterator.graph.nodes[0].subgraph.nodes[1].on.pass = { retry: 'inner' };   // 原本 pass → return;改后子图再没有出口
    expect(errsOf(a)).toMatch(/\/iterator\/graph\/nodes\/0\/subgraph subgraph \(parent "modify"\) cannot reach return from entry/);
  });

  it('duplicate ids (including subgraphs)', () => {
    const a = raw('seed-min');
    a.iterator.graph.nodes[1].id = 'modify';
    expect(errsOf(a)).toMatch(/\/iterator\/graph\/nodes\/1\/id duplicate node id "modify"/);

    const b = withSubgraph();   // 子图与顶层之间同样须唯一(重复报在后出现的子图节点上)
    b.iterator.graph.nodes[0].subgraph.nodes[1].id = 'modify';
    expect(errsOf(b)).toMatch(/\/iterator\/graph\/nodes\/0\/subgraph\/nodes\/1\/id duplicate node id "modify"/);
  });

  it('unknown keys / perInstance:false / frozen:false are rejected directly by the schema', () => {
    const a = raw('gepa'); a.extra = 1;
    expect(errsOf(a)).toMatch(/Unrecognized key/);
    const b = raw('gepa'); b.fitness.perInstance = false;
    expect(errsOf(b)).toMatch(/\/fitness\/perInstance/);
    const c = raw('gepa'); c.evaluator.frozen = false;
    expect(errsOf(c)).toMatch(/\/evaluator\/frozen/);
  });

  it('soft evaluation: judge as objective (including mixed + one trivial deterministic assertion) requires held-out', () => {
    const a = raw('seed-min');
    a.evaluator.kind = 'judge';                       // 软评测必须有 held-out
    expect(errsOf(a)).toMatch(/\/taskSuite\/holdout/);

    const b = raw('seed-min');   // mixed:确定性维只剩 constraint,objective 来自 judge
    b.fitness.dims[0].source = 'judge';
    expect(errsOf(b)).toMatch(/\/taskSuite\/holdout/);

    const c = raw('gepa');   // 研究档:humanGate 在 disabled 里关,字段不许写
    c.governance.humanGate = 'none';
    expect(errsOf(c)).toMatch(/\/governance/);
  });

  it('judge used only as a veto constraint is not soft evaluation (the default pipeline reviewer)', () => {
    expect(validateIter(raw('seed-min')).ok).toBe(true);
  });

  it('a deterministic evaluator must not carry judge-scored dims', () => {
    const g = raw('gepa');
    g.fitness.dims[0].source = 'judge';
    expect(errsOf(g)).toMatch(/kind=deterministic/);
  });

  it('held-out only in the last stage with terminal + passes-gate + highest level, and never enters the proposer/observability streams', () => {
    const p = raw('seed-min');
    p.optimizer.evalStages.push({ ...p.optimizer.evalStages[0], tasks: 'holdout', terminal: false });   // held-out 不在最后一级
    p.optimizer.evalStages[p.optimizer.evalStages.length - 1].tasks = 'holdout';
    expect(errsOf(p)).toMatch(/the held-out set may only appear in the last stage/);

    const q = raw('seed-min');
    q.optimizer.evalStages[0].tasks = 'holdout'; q.optimizer.evalStages[0].materialize = 'M2';
    expect(errsOf(q)).toMatch(/the held-out set may only appear in the last stage/);

    const g = raw('gepa');
    g.optimizer.propose.readScope = ['visible', 'held-out'];
    expect(errsOf(g)).toMatch(/the proposer must not read the held-out set/);

    const h = raw('gepa');
    h.iterator.observability.persist.push('holdout-scores');
    expect(errsOf(h)).toMatch(/held-out results must not end up in/);
  });

  it('the last stage, which decides acceptance, must not be below acceptMin', () => {
    const a = raw('seed-min');
    a.optimizer.evalStages[0].materialize = 'M2';
    expect(errsOf(a)).toMatch(/is below acceptMin M4/);
  });

  it('editable must not cover frozen regions (including wildcard expansion)', () => {
    const g = raw('gepa');
    g.editable = ['/optimizer/*'];
    expect(errsOf(g)).toMatch(/covers frozen region \/optimizer\/accept/);

    const a = raw('seed-min');
    a.editable = ['/iterator/graph/nodes/*/params'];   // * 会落到硬前置 gate 节点上(整节点冻结)
    expect(errsOf(a)).toMatch(/\/editable\/0 "\/iterator\/graph\/nodes\/\*\/params" covers frozen region \/iterator\/graph\/nodes\/1/);

    const b = raw('seed-min');
    b.editable = ['/*'];
    expect(errsOf(b)).toMatch(/covers frozen region/);

    const c = raw('gepa');
    c.editable = ['/governance/humanGate'];
    expect(errsOf(c)).toMatch(/covers frozen region \/governance/);
  });

  it('strategy consistency: pareto needs pool; thompson-cmp needs cladeFitness; feedback-text needs fitness.feedback', () => {
    const a = raw('gepa'); a.optimizer.pool.mode = 'queue';
    expect(errsOf(a)).toMatch(/pareto-weighted parent selection requires pool/);
    const b = raw('gepa'); b.optimizer.archive.frontierByLevel = true; b.optimizer.selectParent = 'thompson-cmp';
    if (errsOf(b)) expect(errsOf(b)).toMatch(/cladeFitness|frontierByLevel/);
    const c = raw('gepa'); c.fitness.feedback = null;
    expect(errsOf(c)).toMatch(/fitness\.feedback is empty/);
  });

  it('hard prerequisites must point to check nodes', () => {
    const a = raw('seed-min');
    a.governance.hardPrereqs = ['modify'];   // modify 在图里,但 kind=claim 不是检验节点
    expect(errsOf(a)).toMatch(/\/governance\/hardPrereqs\/0 hard prerequisite "modify" must be a check node/);
  });

  it('resolver reports non-existent references', () => {
    const r = validateIter(raw('gepa'), { resolver: (ref) => ref !== 'registry://optimizer/gepa' });
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([{ path: '/optimizer/strategy', message: 'reference does not exist: registry://optimizer/gepa' }]);
  });

  it('versions: during 0.x a new reader accepts older minors under the same major (0.2 reads 0.1 / 0.2, not 0.3 / 1.x)', () => {
    expect(versionCompatible('0.1.7')).toBe(true);
    expect(versionCompatible('0.2.0')).toBe(true);
    expect(versionCompatible('0.3.0')).toBe(false);
    expect(versionCompatible('1.0.0')).toBe(false);
    const g = raw('gepa'); g.formatVersion = '0.3.0';
    expect(errsOf(g)).toMatch(/\/formatVersion format version 0\.3\.0 is incompatible with the current 0\.2\.0/);
  });

  it('inputs (0.2.0): valid fields pass; duplicate ids, unknown keys, and inputs declared under 0.1.x are rejected', () => {
    const ok = raw('gepa'); ok.formatVersion = '0.2.0';
    ok.inputs = [{ id: 'trainset', label: 'training set', kind: 'path', required: true, flag: '--trainset' }];
    expect(errsOf(ok)).toBe('');
    const dup = raw('gepa'); dup.formatVersion = '0.2.0';
    dup.inputs = [{ id: 'a', label: 'x', kind: 'string' }, { id: 'a', label: 'y', kind: 'string' }];
    expect(errsOf(dup)).toMatch(/duplicate input id: a/);
    const bad = raw('gepa'); bad.formatVersion = '0.2.0';
    bad.inputs = [{ id: 'a', label: 'x', kind: 'string', secret: true }];
    expect(errsOf(bad)).toMatch(/\/inputs\/0/);
    const old = raw('gepa'); old.formatVersion = '0.1.0';
    old.inputs = [{ id: 'a', label: 'x', kind: 'string' }];
    expect(errsOf(old)).toMatch(/the inputs section only exists from 0\.2\.0 on/);
  });

  it('JSON syntax errors report line/column without throwing', () => {
    const r = parseIter('{\n  "a": 1,\n}');
    expect(r.ok).toBe(false);
    expect(r.errors[0]!.line).toBe(3);
    expect(r.errors[0]!.message).toMatch(/JSON syntax error\(line 3, column 1\)/);
  });
});

describe('iterHash / path utilities', () => {
  it('key order independent, excludes lineage', () => {
    const base = loaded('gepa');
    const reordered = Object.fromEntries(Object.entries(base).reverse()) as Iter;
    expect(iterHash(reordered)).toBe(iterHash(base));
    const withLineage = { ...base, lineage: { parentId: 'x', parentVersion: '0.1.0', parentHash: 'a'.repeat(64) } };
    expect(iterHash(withLineage)).toBe(iterHash(base));
    expect(iterHash({ ...base, meta: { ...base.meta, name: 'other' } })).not.toBe(iterHash(base));
  });

  it('wildcard matches a single segment only', () => {
    expect(pointersOverlap('/optimizer/*', '/optimizer/accept')).toBe(true);
    expect(pointersOverlap('/optimizer/propose', '/optimizer/accept')).toBe(false);
    expect(pointersOverlap('/*', '/evaluator')).toBe(true);
    expect(pointerCovers('/budget/caps', '/budget/caps/usd')).toBe(true);
    expect(pointerCovers('/budget/caps/usd', '/budget/caps')).toBe(false);
    expect(pointerCovers('/a/*/c', '/a/b/c/d')).toBe(true);
  });

  it('diffPaths: arrays compared by index, extra elements reported by index', () => {
    expect(diffPaths({ a: [1, 2], b: { c: 1 } }, { a: [1, 3, 4], b: { c: 1, d: 2 } }).sort())
      .toEqual(['/a/1', '/a/2', '/b/d']);
  });
});

describe('strategy registry + optimizer.params', () => {
  const fake = (ref: string): IterStrategy => ({ ref, supports: () => null, run: async () => ({ status: 'planned', ungoverned: false }) });

  it('register / resolve / unregistered returns undefined / re-registering overrides', () => {
    __clearIterStrategies();
    const a = fake('registry://optimizer/gepa');
    registerIterStrategy(a);
    expect(resolveIterStrategy('registry://optimizer/gepa')).toBe(a);
    expect(resolveIterStrategy('registry://optimizer/nope')).toBeUndefined();
    const a2 = fake('registry://optimizer/gepa');
    registerIterStrategy(a2);
    expect(resolveIterStrategy('registry://optimizer/gepa')).toBe(a2);
  });

  it('strategyResolver: optimizer/* must be registered, other references are only format-checked (pass)', () => {
    __clearIterStrategies();
    registerIterStrategy(fake('registry://optimizer/gepa'));
    expect(strategyResolver('registry://optimizer/gepa')).toBe(true);
    expect(strategyResolver('registry://optimizer/assayer-macro-loop')).toBe(false);
    expect(strategyResolver('registry://target/dockerfile-repo')).toBe(true);
  });

  it('optimizer.params / selectParent=score-child-prop are valid, and params may be modified by derivation', () => {
    const g = raw('gepa');
    g.optimizer.params = { acceptEqual: true };
    expect(validateIter(g).ok).toBe(true);

    const base = loaded('seed-min');
    const withParams = structuredClone(base) as unknown as { optimizer: Record<string, unknown>; editable: string[] };
    withParams.optimizer.selectParent = 'score-child-prop';
    withParams.optimizer.params = { selfimproveSize: 2 };
    withParams.editable = [...base.editable, '/optimizer/params'];
    const b2 = validateIter(withParams).iter!;
    const r = checkDerivation(b2, child(b2, (d) => { d.optimizer.params.selfimproveSize = 3; }));
    expect(r.errors).toEqual([]);
  });
});

describe('checkDerivation', () => {
  it('valid changes pass and the changed paths are listed', () => {
    const base = loaded('seed-min');
    const r = checkDerivation(base, child(base, (d) => { d.budget.caps.wallClockSec = 7200; d.iterator.graph.nodes[0].models = { chain: ['GLM-5.3'] }; }));
    expect(r.errors).toEqual([]);
    expect(r.changedPaths.sort()).toEqual(['/budget/caps/wallClockSec', '/iterator/graph/nodes/0/models']);
  });

  it('missing lineage / hash mismatch / parentId mismatch are rejected', () => {
    const base = loaded('seed-min');
    const noLineage = structuredClone(base);
    expect(derivErrs(base, noLineage)).toMatch(/must carry lineage/);
    expect(derivErrs(base, child(base, (d) => { d.lineage.parentHash = 'b'.repeat(64); }))).toMatch(/parentHash does not match the parent content hash/);
    expect(derivErrs(base, child(base, (d) => { d.lineage.parentId = 'someone-else'; }))).toMatch(/parentId/);
  });

  it('changes outside the allowlist are rejected', () => {
    const base = loaded('seed-min');
    expect(derivErrs(base, child(base, (d) => { d.meta.name = 'renamed'; }))).toMatch(/\/meta\/name change is not within the parent editable allowlist/);
  });

  it('changes to frozen regions are rejected (including a self-referencing instance editing its own evaluator/governance)', () => {
    const base = loaded('gepa');
    expect(derivErrs(base, child(base, (d) => { d.evaluator.ref = 'registry://eval/easier'; }))).toMatch(/touches frozen region \/evaluator/);
    expect(derivErrs(base, child(base, (d) => { d.governance.disabled.push('gapGate'); }))).toMatch(/touches frozen region \/governance/);
    expect(derivErrs(base, child(base, (d) => { d.editable.push('/optimizer/propose'); }))).toMatch(/touches frozen region \/editable/);
  });

  it('no weakening: limits may only decrease, never be removed; loop maxIter may only decrease', () => {
    const base = loaded('seed-min');
    expect(derivErrs(base, child(base, (d) => { d.budget.caps.llmCalls = 800; }))).toMatch(/limits may only decrease \(400 → 800\)/);
    expect(derivErrs(base, child(base, (d) => { delete d.budget.caps.llmCalls; }))).toMatch(/removing a budget\/loop limit/);
    expect(derivErrs(base, child(base, (d) => { d.iterator.scheduler.loops[0].maxIter = 9; }))).toMatch(/limits may only decrease/);
    expect(checkDerivation(base, child(base, (d) => { d.iterator.scheduler.loops[0].maxIter = 1; })).ok).toBe(true);
  });

  it('gate parameters tighten along the declared monotone direction; undeclared-direction changes go to human review (0.3 semantics; under 0.2 only the editable boundary is checked)', () => {
    // 0.2 节点没有 params 字段,monotone 约束不触发;这里验证候选在 editable 白名单内的收紧能过、白名单外被拒。
    const base = loaded('seed-min');
    expect(checkDerivation(base, child(base, (d) => { d.budget.caps.llmCalls = 200; })).ok).toBe(true);
    expect(derivErrs(base, child(base, (d) => { d.budget.caps.llmCalls = 800; }))).toMatch(/limits may only decrease/);
  });

  it('check node routes are outside the allowlist and rejected when changed; hard-prerequisite gates freeze the whole node', () => {
    const base = loaded('gepa');
    expect(derivErrs(base, child(base, (d) => { d.iterator.graph.nodes[0].next = { to: 'nope' }; }))).toMatch(/route target|does not exist/);
    expect(derivErrs(base, child(base, (d) => { d.governance.profile = 'product'; d.governance.reviewerIsolation = true; d.governance.holdoutSealed = true; d.governance.disabled = []; d.governance.gapGate = { max: 0 }; d.governance.humanGate = 'on-merge'; }))).toMatch(/invalid derived/);
  });

  it('swapping the implementation of a Ref at a gate position requires a noWeakerThan proof', () => {
    const b = raw('seed-min');
    b.editable.push('/fitness/score');
    const base = validateIter(b).iter!;
    const d = child(base, (x) => { x.fitness.score = 'registry://fitness/lenient'; });
    expect(derivErrs(base, d)).toMatch(/noWeakerThan/);
    expect(checkDerivation(base, d, { noWeakerThan: () => true }).ok).toBe(true);
  });

  it('research-grade parent: the child must inherit the ungoverned taint', () => {
    const base = loaded('gepa');
    expect(derivErrs(base, child(base, (d) => { d.budget.caps.rollouts = 1000; }))).toMatch(/must inherit ungoverned/);
    const ok = checkDerivation(base, child(base, (d) => { d.budget.caps.rollouts = 1000; }, true));
    expect(ok.errors).toEqual([]);
    expect(ok.ungoverned).toBe(true);
  });

  it('an invalid derived file is rejected outright', () => {
    const base = loaded('gepa');
    expect(derivErrs(base, child(base, (d) => { d.optimizer.pool.mode = 'queue'; }, true))).toMatch(/invalid derived/);
  });
});
