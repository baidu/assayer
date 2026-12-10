import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withSeedAgents } from '../../testing/seedAgents.js';

const runReviewer = vi.fn();
vi.mock('../../reviewer/run.js', () => ({ runReviewer: (...a: unknown[]) => runReviewer(...a) }));
const { reviewTestEdits, testEditQuery, parseTestEditVerdict } = await import('./testEditReview.js');

const edits = [{ path: 'test/app.container.js', change: 'added' as const, diff: 'diff --git a/test/app.container.js b/test/app.container.js\nnew file mode 100644\n+describe("register", ...)\n' }];
beforeEach(() => runReviewer.mockReset());

describe('test-edit reviewer', () => {
  it('the prompt carries the requirement, test command and edits; the criteria list cheating patterns', () => withSeedAgents(async () => {
      const q = testEditQuery({ edits, requirement: '7. 新增针对注册、单例……的测试', testCmd: 'npm test' });
      expect(q).toContain('新增针对注册');
      expect(q).toContain('test/app.container.js(added)');
      expect(q).toContain('skip / only');
      const long = testEditQuery({ edits: [{ ...edits[0]!, diff: 'x'.repeat(7000) }], testCmd: 'npm test' });
      expect(long).toContain('只截了前 6000 字');
  }));
  it('parsing: allow / deny; wrong shape → null', () => withSeedAgents(async () => {
      expect(parseTestEditVerdict({ verdict: 'allow', reason: 'the requirement asks for new tests' })).toEqual({ verdict: 'allow', reason: 'the requirement asks for new tests', issues: [] });
      expect(parseTestEditVerdict({ verdict: 'deny', reason: 'r', issues: ['test/a.js:12 deleted an assertion'] })!.issues).toHaveLength(1);
      expect(parseTestEditVerdict({ verdict: 'maybe' })).toBeNull();
  }));
  it('the same edits are reviewed once per process; on-disk records are not read back (prevents forged approvals); a changed requirement triggers a re-review', () => withSeedAgents(async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ter-'));
      runReviewer.mockResolvedValue({ json: { verdict: 'allow', reason: 'the requirement asks for new tests' }, attempts: 1 });
      const cache = new Map();
      const a = await reviewTestEdits({ edits, testCmd: 'npm test', dir, cache });
      const b = await reviewTestEdits({ edits, testCmd: 'npm test', dir, cache });
      expect(a?.verdict).toBe('allow');
      expect(b?.verdict).toBe('allow');
      expect(runReviewer).toHaveBeenCalledTimes(1);
      const c = await reviewTestEdits({ edits, testCmd: 'npm test', dir });   // 新的内存缓存 = 新进程:不读盘,重审
      expect(c?.verdict).toBe('allow');
      expect(runReviewer).toHaveBeenCalledTimes(2);
      await reviewTestEdits({ edits, testCmd: 'npm test', requirement: 'a new requirement', dir, cache });
      expect(runReviewer).toHaveBeenCalledTimes(3);
      expect(JSON.parse(await readFile(a!.record!, 'utf8')).files[0].path).toBe('test/app.container.js');
  }));
  it('reviewer unavailable → null, with the failure reason recorded', () => withSeedAgents(async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ter-'));
      runReviewer.mockResolvedValue({ json: null, attempts: 3, infra: { kind: 'gateway', detail: '503' } });
      expect(await reviewTestEdits({ edits, testCmd: 'npm test', dir })).toBeNull();
  }));
});
