import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { IterSchema } from '../schemas/iter.js';
import { V3IterSchema } from './v3/schema.js';

// meta.role:use(缺省)/ evolve(进化器);两代 schema 都认,非法值拒绝。

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const load = (rel: string): Record<string, unknown> => JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8'));

describe('meta.role', () => {
  it('0.2 包装 iter:不写 role 等于 use;evolve 通过;非法值拒绝', () => {
    const raw = load('iters/seed-min.iter.json') as { meta: Record<string, unknown> };
    expect(IterSchema.safeParse(raw).success).toBe(true);
    expect(IterSchema.safeParse({ ...raw, meta: { ...raw.meta, role: 'evolve' } }).success).toBe(true);
    expect(IterSchema.safeParse({ ...raw, meta: { ...raw.meta, role: 'optimizer' } }).success).toBe(false);
  });
  it('0.3 iter:同样认 role', () => {
    const raw = load('iters/v3/gepa.iter.json') as { meta: Record<string, unknown> };
    expect(V3IterSchema.safeParse(raw).success).toBe(true);
    expect(V3IterSchema.safeParse({ ...raw, meta: { ...raw.meta, role: 'evolve' } }).success).toBe(true);
    expect(V3IterSchema.safeParse({ ...raw, meta: { ...raw.meta, role: 'nope' } }).success).toBe(false);
  });
});
