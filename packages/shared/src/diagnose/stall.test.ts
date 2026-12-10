import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withSeedAgents } from '../testing/seedAgents.js';

const run = vi.fn();
vi.mock('../ports/registry.js', () => ({ getCodingAgent: () => ({ run }) }));
const { stallThreshold, parseStallReply, stallQuery, checkStall } = await import('./stall.js');

const input = { tag: 'repro-cand', cmd: "sh '/tmp/evo-repro-i1.sh'", script: 'node -e "server.listen(0)"', elapsedMs: 130_000,
  other: { exitCode: 1, durationMs: 326, outputTail: 'Error: HTTP 404' }, outputTail: 'Error: HTTP 404', processes: '1 sleep infinity\n57 node -e ...' };

beforeEach(() => run.mockReset());

describe('Duration check', () => {
  it('Suspected-hang threshold: the larger of the control side ×10 and 120s; 300s without a control; environment variable override', () => withSeedAgents(async () => {
      expect(stallThreshold({ otherSideMs: 326 }, {})).toBe(120_000);
      expect(stallThreshold({ otherSideMs: 60_000 }, {})).toBe(600_000);
      expect(stallThreshold({}, {})).toBe(300_000);
      expect(stallThreshold({ otherSideMs: 326 }, { EVO_STALL_CHECK_MS: '5000' })).toBe(5000);
  }));
  it('Parsing: hung carries advice; an invalid start stage falls back to E; slow carries no advice; wrong structure → null', () => withSeedAgents(async () => {
      expect(parseStallReply('```json\n{"verdict":"hung","reason":"Service not closed after 404","fromStage":"e","direction":"close in finally"}\n```'))
        .toEqual({ hung: true, reason: 'Service not closed after 404', advice: { fromStage: 'E', direction: 'close in finally' } });
      expect(parseStallReply('{"verdict":"hung","reason":"r","fromStage":"F"}')!.advice!.fromStage).toBe('E');
      expect(parseStallReply('{"verdict":"slow","reason":"Still compiling"}')).toEqual({ hung: false, reason: 'Still compiling' });
      expect(parseStallReply('{"verdict":"maybe"}')).toBeNull();
  }));
  it('The prompt carries the control-side result, this side\'s output and the process list', () => withSeedAgents(async () => {
      const q = stallQuery(input);
      expect(q).toContain('已运行 130 秒');
      // wording rendered by stall.md (host prompt template, out of scope for the English translation)
      expect(q).toContain('exit=1,耗时 0 秒');
      expect(q).toContain('57 node -e');
      expect(stallQuery({ ...input, processes: '57 node\0-e\0x' })).not.toContain('\0');
  }));
  it('checkStall: persists the verdict; a backend failure returns null but still leaves a record', () => withSeedAgents(async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stall-'));
      run.mockResolvedValueOnce({ body: '{"verdict":"hung","reason":"Service not closed","fromStage":"E","direction":"Close the service"}' });
      const s = await checkStall(input, { dir, seq: 1, cwd: dir });
      expect(s).toMatchObject({ hung: true, elapsedMs: 130_000, advice: { fromStage: 'E' } });
      expect(JSON.parse(await readFile(s!.record!, 'utf8')).verdict.hung).toBe(true);
      run.mockResolvedValueOnce({ body: '', infra: { kind: 'gateway' } });
      expect(await checkStall(input, { dir, seq: 2, cwd: dir })).toBeNull();
      expect(JSON.parse(await readFile(join(dir, 'stall-repro-cand-2.json'), 'utf8')).failed).toMatch(/^gateway/);
  }));
});
