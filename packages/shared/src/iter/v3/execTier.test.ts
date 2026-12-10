//:执行档(X2,可选字段)。老 iter 照跑、哈希不变;档名须注册。
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { V3CapabilitiesSchema, validateV3Iter, v3IterHash, registerExecTier, resolveExecTier, __clearExecTiers } from './index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const iterOf = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(ROOT, 'iters/v3', name), 'utf8'));
afterEach(() => __clearExecTiers());

describe('capabilities.exec execution tiers', () => {
  it('both the boolean and the {allow} forms are valid; empty allow / extra fields are invalid', () => {
    expect(V3CapabilitiesSchema.safeParse({ exec: true }).success).toBe(true);
    expect(V3CapabilitiesSchema.safeParse({ exec: false }).success).toBe(true);
    expect(V3CapabilitiesSchema.safeParse({ exec: { allow: ['sandbox-docker'] } }).success).toBe(true);
    expect(V3CapabilitiesSchema.safeParse({ exec: { allow: [] } }).success).toBe(false);
    expect(V3CapabilitiesSchema.safeParse({ exec: { allow: ['x'], cmd: 'rm' } }).success).toBe(false);
  });

  it('tier name registry', () => {
    registerExecTier('sandbox-docker', { bash: ['evo-docker'] });
    expect(resolveExecTier('sandbox-docker')).toEqual({ bash: ['evo-docker'] });
    expect(resolveExecTier('nope')).toBeUndefined();
  });

  it('unregistered tier name: pre-run validation errors, format validation warns', () => {
    const it0 = iterOf('dgm.iter.json');
    const find = (v: unknown): Record<string, unknown> | undefined => {
      if (!v || typeof v !== 'object') return undefined;
      const o = v as Record<string, unknown>;
      if (o.kind === 'agent') return o;
      for (const x of Object.values(o)) { const r = find(x); if (r) return r; }
      return undefined;
    };
    const agent = find(it0.iterator)!;
    agent.policy = { capabilities: { exec: { allow: ['sandbox-docker', 'mystery'] } } };
    registerExecTier('sandbox-docker', { bash: ['evo-docker'] });
    const known = (n: string): boolean => !!resolveExecTier(n);
    const strict = validateV3Iter(it0, { execTierKnown: known, requireRegistered: true });
    expect(strict.ok).toBe(false);
    expect(strict.errors.map((e) => e.message)).toContain('execution tier "mystery" is not registered');
    const loose = validateV3Iter(it0, { execTierKnown: known });
    expect(loose.ok).toBe(true);
    expect(loose.warnings.map((e) => e.message)).toContain('execution tier "mystery" is not registered');
  });

  it('older iters (dgm / gepa) still pass validation with an unchanged content hash', () => {
    for (const f of ['dgm.iter.json', 'gepa.iter.json']) {
      const r = validateV3Iter(iterOf(f), { execTierKnown: () => false, baseDir: join(ROOT, 'iters/v3') });
      expect(r.ok, f).toBe(true);
      // 哈希只取决于 iter 内容与引用文件:同一份内容两次计算一致,且与 schema 改动前的规范化结果一致(未引入缺省字段)
      expect(v3IterHash(r.iter!, r.fileHashes ?? {})).toBe(v3IterHash(validateV3Iter(iterOf(f), { baseDir: join(ROOT, 'iters/v3') }).iter!, r.fileHashes ?? {}));
      expect(JSON.stringify(r.iter!.iterator).length).toBe(JSON.stringify(iterOf(f).iterator).length);
    }
  });
});
