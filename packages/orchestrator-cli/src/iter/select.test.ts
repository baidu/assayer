import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v3IterPathOf } from './select.js';

function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'iter-select-'));
  for (const [rel, version] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), JSON.stringify({ formatVersion: version }));
  }
  return root;
}

describe('v3IterPathOf: find the 0.3 graph file of an iter id', () => {
  it('one match under iters/v3 → its path; files of another format version are not candidates', () => {
    const root = repoWith({ 'iters/v3/seed/seed-min.iter.json': '0.3.0', 'iters/v3/old/seed-min.iter.json': '0.2.0' });
    try {
      const errors: string[] = [];
      expect(v3IterPathOf(root, 'seed-min', errors)).toBe(join(root, 'iters/v3/seed/seed-min.iter.json'));
      expect(errors).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('the reference copy kept under _src/ by a pinned iter does not make its seed ambiguous', () => {
    const root = repoWith({
      'iters/v3/seed/seed-min.iter.json': '0.3.0',
      'iters/v3/pinned-v1/pinned-v1.iter.json': '0.3.0',
      'iters/v3/pinned-v1/_src/seed-min.iter.json': '0.3.0',
    });
    try {
      const errors: string[] = [];
      expect(v3IterPathOf(root, 'seed-min', errors)).toBe(join(root, 'iters/v3/seed/seed-min.iter.json'));
      expect(v3IterPathOf(root, 'pinned-v1', errors)).toBe(join(root, 'iters/v3/pinned-v1/pinned-v1.iter.json'));
      expect(errors).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('none, or two real ones → an error naming the candidates', () => {
    const root = repoWith({ 'iters/v3/a/dup.iter.json': '0.3.0', 'iters/v3/b/dup.iter.json': '0.3.0' });
    try {
      const errors: string[] = [];
      v3IterPathOf(root, 'missing', errors);
      v3IterPathOf(root, 'dup', errors);
      expect(errors).toHaveLength(2);
      expect(errors[0]).toMatch(/no 0\.3 graph file/);
      expect(errors[1]).toMatch(/multiple 0\.3 graph files/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
