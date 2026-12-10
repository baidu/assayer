import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadIterFile } from '../load.js';
import { convertIter } from './convert.js';
import { validateV3Iter, validateV3GraphRaw } from './validate.js';
import type { Iter } from '../../schemas/iter.js';

const ITERS = join(dirname(fileURLToPath(import.meta.url)), '../../../../../iters');

describe('0.2 → 0.3 conversion', () => {
  for (const f of readdirSync(ITERS).filter((x) => x.endsWith('.iter.json'))) {
    it(`${f} passes 0.3 validation after conversion`, () => {
      const v = loadIterFile(join(ITERS, f));
      expect(v.ok, JSON.stringify(v.errors)).toBe(true);
      const { iter } = convertIter(v.iter!);
      const r = validateV3Iter(iter);
      expect(r.errors, JSON.stringify(r.errors, null, 1)).toEqual([]);
    });
  }

  it('infra.refusal maps to the channel class (refusals are handled as channel failures, like content-filter)', () => {
    const { iter, warnings } = convertIter({
      iterator: { graph: { nodes: [], entry: '' }, scheduler: { infra: { refusal: 'registry://infra/same-model-retry' } } },
    } as unknown as Iter);
    expect(warnings.join('\n')).not.toContain('infra.refusal');
    expect(iter.iterator.policies?.resilience?.actions?.channel).toBe('same-model-retry');
  });
});

describe('0.3 cross-field validation', () => {
  const run = (id: string, next: unknown) => ({ id, kind: 'run', category: 'exec', impl: 'registry://x', next });
  it('a to that crosses layers is an error', () => {
    const r = validateV3GraphRaw({ entry: 's', nodes: [
      { id: 's', kind: 'subgraph', graph: { entry: 'a', nodes: [run('a', { to: 'outside' })] }, next: 'done' },
      run('outside', 'done'),
    ] });
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.message).join()).toMatch(/is not in the same layer/);   // outside is also a dead node; both are reported
  });
  it('every key produced by a rule must have an entry in on', () => {
    const r = validateV3GraphRaw({ entry: 'c', nodes: [
      { id: 'c', kind: 'check', eval: 'rule', rules: [{ when: { lit: true }, key: 'a' }], default: 'b', on: { a: 'done' } },
    ] });
    expect(r.errors.map((e) => e.message).join()).toMatch(/"b"/);
  });
  it('nesting deeper than 16 layers is an error', () => {
    let g: unknown = { entry: 'x', nodes: [run('x', 'return')] };
    for (let i = 0; i < 17; i++) g = { entry: 's', nodes: [{ id: 's', kind: 'subgraph', graph: g, next: 'return' }] };
    const r = validateV3GraphRaw(g);
    expect(r.errors.some((e) => /nesting depth/.test(e.message))).toBe(true);
  });
  it('a run whose declared category differs from the registered category is an error', () => {
    const r = validateV3GraphRaw({ entry: 'a', nodes: [run('a', 'done')] }, { categoryOf: () => 'score' });
    expect(r.errors[0]!.message).toMatch(/is registered as score/);
  });
  it('escalate inside a subgraph warns', () => {
    const r = validateV3GraphRaw({ entry: 's', nodes: [
      { id: 's', kind: 'subgraph', graph: { entry: 'a', nodes: [run('a', { escalate: 'human' })] }, next: 'done' },
    ] });
    expect(r.ok).toBe(true);
    expect(r.warnings.some((w) => /escalate/.test(w.message))).toBe(true);
  });
});
