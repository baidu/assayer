import type { LooseJson } from '../../util/json.js';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalGate, evalGateSync, gateCall, gateCallSync, gateDef, gateSections } from './gates.js';
import { withIterAgents, libOf, scopedAgents } from './library.js';
import { validateV3Iter } from './validate.js';
import { v3IterHash, checkDerivationV3 } from './files.js';
import type { V3GateDef, V3Iter } from './schema.js';

const v = (p: string) => ({ var: p });
const lit = (x: unknown) => ({ lit: x });
const TPL = [
  'Explanatory text, not part of the result',
  '<!-- part: fix -->',
  'Please fix and resubmit.',
  '<!-- key: empty -->',
  'diff is empty: {{why}}',
  '',
  '<!-- key: tooMany -->',
  'Changed {{n}} files, exceeding the limit of {{params.maxFiles}}:',
  '{{#files}}  · {{.}}{{^_last}}',
  '{{/_last}}{{/files}}',
  '{{>fix}}',
  '<!-- key: pass -->',
].join('\n');
const FILES = { 'file:g/d.md': TPL };
const DEF: V3GateDef = {
  template: 'file:g/d.md', params: { maxFiles: 2 },
  rules: [
    { when: { op: 'not', args: [v('diffNonEmpty')] }, key: 'empty' },
    { when: { op: 'gt', args: [v('n'), v('params.maxFiles')] }, key: 'tooMany' },
  ],
  default: 'pass',
  outcomes: { empty: { ok: false, mark: { hardFact: true } }, tooMany: { ok: false, mark: { backTo: 'C' }, from: { files: 'files' } }, pass: { ok: true } },
};

describe('gate template sections', () => {
  it('key / part sections: explanatory text is excluded and trailing newlines are stripped; a duplicate section errors', () => {
    const s = gateSections(TPL);
    expect(Object.keys(s.keys)).toEqual(['empty', 'tooMany', 'pass']);
    expect(s.keys.empty).toBe('diff is empty: {{why}}');
    expect(s.keys.pass).toBe('');
    expect(s.parts.fix).toBe('Please fix and resubmit.');
    expect(() => gateSections('<!-- key: a -->\nx\n<!-- key: a -->\ny')).toThrow('appears twice in the gate template');
  });
});

describe('gate evaluation', () => {
  it('first: takes the first rule that holds in order; result = ok + rejection text + literal marks + fields taken from facts', async () => {
    const env = { files: FILES };
    const a = await evalGate('d', DEF, { diffNonEmpty: false, why: 'not written to disk', n: 9 }, env);
    expect(a.key).toBe('empty');
    expect(a.result).toEqual({ ok: false, reason: 'diff is empty: not written to disk', hardFact: true });
    const b = await evalGate('d', DEF, { diffNonEmpty: true, n: 3, files: ['a.c', 'b.c', 'c.c'] }, env);
    expect(b.result).toEqual({ ok: false, backTo: 'C', files: ['a.c', 'b.c', 'c.c'], reason: 'Changed 3 files, exceeding the limit of 2:\n  · a.c\n  · b.c\n  · c.c\nPlease fix and resubmit.' });
    const c = evalGateSync('d', DEF, { diffNonEmpty: true, n: 1 }, env);
    expect(c.key).toBe('pass');
    expect(c.result).toEqual({ ok: true, reason: '' });
  });
  it('thresholds: both params and iter.x can be used in rules; changing the threshold changes the verdict', async () => {
    const facts = { diffNonEmpty: true, n: 3, files: [] };
    expect((await evalGate('d', { ...DEF, params: { maxFiles: 5 } }, facts, { files: FILES })).key).toBe('pass');
    const viaIter: V3GateDef = { ...DEF, rules: [{ when: { op: 'gt', args: [v('n'), v('iter.maxFiles')] }, key: 'tooMany' }] };
    expect(evalGateSync('d', viaIter, facts, { files: FILES, config: { maxFiles: 2 } }).key).toBe('tooMany');
    expect(evalGateSync('d', viaIter, facts, { files: FILES, config: { maxFiles: 3 } }).key).toBe('pass');
  });
  it('all: every rule that holds yields one item; when none holds, the default yields one', () => {
    const all: V3GateDef = { mode: 'all', default: 'ok',
      rules: [{ when: { op: 'not', args: [v('kind')] }, key: 'noKind' }, { when: { op: 'not', args: [v('file')] }, key: 'noFile' }],
      outcomes: { noKind: { mark: { field: 'intent.kind' } }, noFile: { mark: { field: 'targetFile' } }, ok: {} } };
    const r = evalGateSync('a', all, {});
    expect(r.keys).toEqual(['noKind', 'noFile']);
    expect(r.items.map((x) => x.result.field)).toEqual(['intent.kind', 'targetFile']);
    expect(evalGateSync('a', all, { kind: 'bug', file: 'x' }).keys).toEqual(['ok']);
  });
  it('needs: fact groups are computed only when a rule uses them, and only once; skipped once an earlier rule hits', async () => {
    const calls: string[] = [];
    const lazy: V3GateDef = { default: 'pass',
      rules: [{ when: v('early'), key: 'early' }, { when: { op: 'not', args: [v('covered')] }, key: 'uncovered', needs: ['cov'] }],
      outcomes: { early: { ok: false }, uncovered: { ok: false, needs: ['cov'], from: { cov: 'covered' } }, pass: { ok: true, needs: ['cov'] } } };
    const loaders = { cov: async () => { calls.push('cov'); return { covered: false }; } };
    expect((await evalGate('l', lazy, { early: true }, { loaders })).key).toBe('early');
    expect(calls).toEqual([]);
    const r = await evalGate('l', lazy, { early: false }, { loaders });
    expect(r.result).toEqual({ ok: false, reason: '', cov: false });
    expect(calls).toEqual(['cov']);
    await expect(evalGate('l', lazy, { early: false })).rejects.toThrow('requires fact group cov');
    expect(() => evalGateSync('l', lazy, { early: false })).toThrow('cannot be evaluated synchronously');
  });
  it('derive: compound predicates live in the iter, are evaluated in order, and are usable from rules and templates; recomputed after lazy loading', async () => {
    const d: V3GateDef = { template: 'file:g/x.md', default: 'pass',
      derive: { many: { op: 'gt', args: [v('n'), lit(2)] }, manyAndLate: { op: 'and', args: [v('many'), v('late')] } },
      rules: [{ when: v('manyAndLate'), key: 'block', needs: ['late'] }],
      outcomes: { block: { ok: false, from: { many: 'many' } }, pass: { ok: true } } };
    const files = { 'file:g/x.md': '<!-- key: pass -->\n{{#many}}many{{/many}}{{^many}}few{{/many}}' };
    expect(evalGateSync('x', { ...d, rules: [] }, { n: 5 }, { files }).result).toEqual({ ok: true, reason: 'many' });
    expect(evalGateSync('x', { ...d, rules: [] }, { n: 1 }, { files }).result).toEqual({ ok: true, reason: 'few' });
    const r = await evalGate('x', d, { n: 5 }, { files, loaders: { late: () => ({ late: true }) } });
    expect(r.result).toEqual({ ok: false, reason: '', many: true });
  });
  it('a key without outcomes errors', () => {
    expect(() => evalGateSync('x', { rules: [], default: 'nope', outcomes: {} }, {})).toThrow('has no matching outcomes');
  });
  it('gateCall: resolves the definition and template file by name from the iter in scope', async () => {
    const lib = { agents: {}, files: FILES, config: {}, gates: { d: DEF } };
    const r = await withIterAgents(lib, () => gateCall('d', { diffNonEmpty: false, why: 'x' }));
    expect(r.result.reason).toBe('diff is empty: x');
    const s = await withIterAgents(lib, async () => gateCallSync('d', { diffNonEmpty: true, n: 0 }));
    expect(s.key).toBe('pass');
    await expect(withIterAgents(lib, () => gateCall('missing', {}))).rejects.toThrow('iter has no named gate definition missing');
  });
  it('guard / thenNeeds: when guard is false thenNeeds is not loaded (conditionally drawn random numbers keep the original draw order)', async () => {
    const def: V3GateDef = { params: { r: 0.1, p: 0.25 }, default: 'issue',
      rules: [
        { guard: { op: 'ge', args: [v('empty'), { op: 'mul', args: [v('params.r'), v('total')] }] }, thenNeeds: ['uE'], when: { op: 'lt', args: [v('uE'), v('params.p')] }, key: 'empty' },
        { needs: ['uS'], when: { op: 'lt', args: [v('uS'), v('params.p')] }, key: 'stoch' },
      ],
      outcomes: { empty: { mark: { entry: 'E' } }, stoch: { mark: { entry: 'S' } }, issue: {} } };
    const run = async (facts: Record<string, unknown>, u: number[]) => {
      const order: string[] = []; let k = 0;
      const ld = (n: string) => () => { order.push(n); return { [n]: u[k++] }; };
      const r = await evalGate('g', def, facts, { loaders: { uE: ld('uE'), uS: ld('uS') } });
      return { key: r.key, order };
    };
    // 空补丁不足 10%:原代码短路,不抽 uE(guard 为假);mul 与原式 0.1 * total 同一浮点结果
    expect(await run({ empty: 2, total: 30 }, [0.9])).toEqual({ key: 'issue', order: ['uS'] });
    expect(await run({ empty: 3, total: 30 }, [0.9, 0.9])).toEqual({ key: 'issue', order: ['uE', 'uS'] });
    expect(await run({ empty: 4, total: 30 }, [0.1])).toEqual({ key: 'empty', order: ['uE'] });
    expect(await run({ empty: 4, total: 30 }, [0.9, 0.2])).toEqual({ key: 'stoch', order: ['uE', 'uS'] });
  });
  it('libOf does not fall back to another iter when there is no gate in scope; scopedAgents errors outside iter scope', async () => {
    // 没有 gates 的 iter(GEPA / DGM 现状):作用域里取 Touchstone 的门禁名要报错,而不是悄悄取基线的
    expect(gateDef('stage-pre')).toBeUndefined();   // 作用域外:没有基线 iter 可回退
    const gepaLike = libOf({ iterator: {} }, undefined, { model: 'm' });
    await expect(withIterAgents(gepaLike, async () => gateCallSync('stage-pre', {}))).rejects.toThrow('iter has no named gate definition stage-pre');
    expect(() => scopedAgents('DGM')).toThrow('iter scope');
    expect(await withIterAgents(gepaLike, async () => scopedAgents('DGM').config.model)).toBe('m');
  });
});

const base = (): Record<string, LooseJson> => ({
  formatVersion: '0.3.0', meta: { id: 'demo', name: 'demo', intents: ['x'] },
  artifact: { class: 'code', target: 'registry://target/x' },
  iterator: { config: {}, graph: { entry: 'a', nodes: [{ id: 'a', kind: 'check', eval: 'rule', rules: [], default: 'x', on: { x: 'done' } }] },
    gates: { d: JSON.parse(JSON.stringify(DEF)) } },
  governance: { profile: 'research', disabled: [] },
  editable: ['/iterator/gates', 'file:g/*.md'],
});
function dir(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'itergates-'));
  for (const [k, t] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), t); }
  return d;
}

describe('gate definitions inside an iter', () => {
  it('loading: template files are read and hashed; a key without outcomes errors; a misspelled template section key warns', () => {
    const ok = validateV3Iter(base(), { baseDir: dir({ 'g/d.md': TPL }) });
    expect(ok.ok).toBe(true);
    expect(Object.keys(ok.fileHashes!)).toEqual(['file:g/d.md']);
    const b = base(); delete b.iterator.gates.d.outcomes.pass;
    expect(validateV3Iter(b, { baseDir: dir({ 'g/d.md': TPL }) }).errors.map((e) => e.message)).toContain('key "pass" of gate d has no outcomes');
    const w = validateV3Iter(base(), { baseDir: dir({ 'g/d.md': `${TPL}\n<!-- key: typo -->\nx` }) });
    expect(w.ok).toBe(true);
    expect(w.warnings.map((x) => x.message)).toContain('template section "typo" is not an outcome key of gate d');
    expect(validateV3Iter(base(), { baseDir: dir({}) }).errors.map((e) => e.message).join()).toContain('file does not exist');
  });
  it('derivation: changing a rule threshold or the rejection template counts as a change; changes outside editable are rejected', () => {
    const p = validateV3Iter(base(), { baseDir: dir({ 'g/d.md': TPL }) });
    const parent = p.iter! as V3Iter; const ph = p.fileHashes!;
    const child = (mut: (x: Record<string, LooseJson>) => void, tpl = TPL, editable?: string[]) => {
      const x = base(); mut(x); x.lineage = { parentId: 'demo', parentVersion: '1', parentHash: v3IterHash(parent, ph) };
      const c = validateV3Iter(x, { baseDir: dir({ 'g/d.md': tpl }) });
      const par = editable ? { ...parent, editable } : parent;
      return checkDerivationV3(par as V3Iter, ph, c.iter!, c.fileHashes!);
    };
    const r = child((x) => { x.iterator.gates.d.params.maxFiles = 4; }, TPL.replace('Please fix and resubmit.', 'Please fix.'));
    expect(r.ok).toBe(true);
    expect(r.changedPaths).toEqual(['/iterator/gates/d/params/maxFiles']);
    expect(r.changedFiles).toEqual(['file:g/d.md']);
    expect(child((x) => { x.iterator.gates.d.rules[0].when = lit(false); }, TPL, ['file:g/*.md']).errors.map((e) => e.message)).toContain('change is not within editable');
  });
});
