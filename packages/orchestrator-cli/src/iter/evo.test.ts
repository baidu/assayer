import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { evoFinal, evoGen, evoSettle } from './evo.js';
import { iterV3 } from '@assayer/shared';
import { copyIterWithRefs } from './v3/touchstone/state.js';

// Evolution output inspect / settle: per-generation detail aggregation (change / analysis / decision), settling the final pick as an in-repo iter.

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..');
const SEED = join(REPO, 'iters', 'v3', 'seed', 'seed-min.iter.json');
const W = (p: string, v: unknown): void => { writeFileSync(p, JSON.stringify(v, null, 2)); };

function run(): string {
  const root = mkdtempSync(join(tmpdir(), 'evo-run-'));
  copyIterWithRefs(SEED, join(root, 'gens', 'gen-0', 'iter'));
  W(join(root, 'gens', 'gen-0', 'entry.json'), { gen: 'gen-0', status: 'evaluated' });
  W(join(root, 'gens', 'gen-0', 'eval.json'), { gen: 'gen-0', runs: [{ a: 'D', b: 'B' }], effs: [{ a: { wallSec: 60, tokens: { input: 500, cacheRead: 0, output: 500, total: 1000 }, byNode: null }, b: null }] });
  // gen-1: edit the prompt of the first node in the solve template
  copyIterWithRefs(SEED, join(root, 'gens', 'gen-1', 'iter'));
  const f = join(root, 'gens', 'gen-1', 'iter', 'seed-min.iter.json');
  const raw = JSON.parse(readFileSync(f, 'utf8'));
  raw.iterator.templates.solve.nodes[0].prompt = { template: 'modified prompt {{issue}}' };
  W(f, raw);
  W(join(root, 'gens', 'gen-1', 'entry.json'), { gen: 'gen-1', parent: 'gen-0', status: 'evaluated', proposal: { parent: 'gen-0', change: 'edit prompt', expected: 'fewer misreleases' },
    actual: { nodes: ['/iterator/templates/solve/nodes/0'], files: [] }, costAnalysis: { parent: 'gen-0', required: ['a'], items: [], missing: ['a'], incomplete: true } });
  W(join(root, 'gens', 'gen-1', 'eval.json'), { gen: 'gen-1', parent: 'gen-0', runs: [{ a: 'D', b: 'D' }] });
  mkdirSync(join(root, 'gens', 'gen-1', 'work', 'notes'), { recursive: true });
  writeFileSync(join(root, 'gens', 'gen-1', 'work', 'notes', 'notes.md'), '# analysis notes\nlooked at census\n');
  W(join(root, 'gens', 'gen-1', 'goldaudit.json'), { round: 1, blocked: ['b'], tests: 'base' });
  W(join(root, 'spec.json'), { seedIter: SEED, suite: { name: 't' }, goal: 'Write course handouts: read the material first, then plan; cover the facts and figures in it' });
  W(join(root, 'final.json'), { final: 'gen-1', iterPath: f });
  return root;
}

describe('evoGen: per-generation detail aggregation', () => {
  it('change / analysis / decision are all assembled from the per-generation files; diff is unified; the graph diff marks the edited template node', () => {
    const d = evoGen(run(), 'gen-1');
    expect('error' in d).toBe(false);
    if ('error' in d) return;
    expect([d.gen, d.parent, d.status, d.reason]).toEqual(['gen-1', 'gen-0', 'evaluated', undefined]);
    expect((d.proposal as { change: string }).change).toBe('edit prompt');
    expect(d.actual?.nodes).toEqual(['/iterator/templates/solve/nodes/0']);
    expect(d.eval?.cases.map((c) => [c.id, c.outcomes.join('')])).toEqual([['a', 'D'], ['b', 'D']]);
    expect(d.eval?.fitness).toBe(2 - 0 - 5);   // delivered 2 − misrelease 0 − max(0, 7 − 2): floor 7 not reached
    expect(d.goldAudit).toEqual({ round: 1, blocked: ['b'], tests: 'base' });
    expect(d.notes).toContain('looked at census');
    expect(d.diff).toMatch(/^--- /m);
    expect(d.diff).toContain('modified prompt');
    expect(d.graph?.changed).toEqual(['solve/modify']);          // the prompt of the first template node (modify) changed
    expect(d.graph?.nodes.every((n) => 'state' in n)).toBe(true);
    expect(d.actualMismatch).toBe(false);
  });
  it('artifact topic: fit = mean judge score − misreleases, each case carries its judge score; finalTest hangs only on the final generation; the fitness mode is restored afterwards', () => {
    const root = run();
    W(join(root, 'spec.json'), { seedIter: SEED, topic: 'artifact', artifact: 'ppt' });
    W(join(root, 'gens', 'gen-1', 'eval.json'), { gen: 'gen-1', parent: 'gen-0', runs: [{ a: 'D', b: 'M' }], scores: [{ a: 0.9, b: 0.5 }] });
    const ft = { final: 'gen-1', ids: ['t1'], outcomes: { t1: 'D' }, scores: { t1: 0.8 }, meanScore: 0.8, delivered: 1, misrelease: 0, blocked: 0, misblock: 0, error: 0, fitness: 0.8 };
    W(join(root, 'final_test.json'), ft);
    const d = evoGen(root, 'gen-1');
    if ('error' in d) throw new Error(d.error);
    expect([d.eval?.fitness, d.eval?.cases.map((c) => c.score), d.finalTest?.meanScore]).toEqual([-0.3, [0.9, 0.5], 0.8]);   // (0.9 + 0.5) / 2 − 1 misrelease
    expect(evoGen(root, 'gen-0')).toHaveProperty('finalTest', null);
    // the next code-topic run uses the SWE formula again
    const d2 = evoGen(run(), 'gen-1');
    expect('error' in d2 ? 'error' : d2.eval?.fitness).toBe(2 - 0 - 5);
  });
  it('gen-0 has no parent: diff null, graph all unchanged; a generation without a candidate yet reports an error', () => {
    const root = run();
    const d = evoGen(root, 'gen-0');
    if ('error' in d) throw new Error(d.error);
    expect(d.diff).toBeNull();
    expect(d.graph?.nodes.every((n) => n.state === 'unchanged')).toBe(true);
    expect(evoGen(root, 'gen-7')).toHaveProperty('error');
  });
});

describe('evoGen / evoFinal: referenced files, topic-specific scoring, post-interrupt backfill', () => {
  it('a generation that only changed prompts/*.md: diff includes that file, the node referencing it is marked changed', () => {
    const root = run();
    const gd = join(root, 'gens', 'gen-1', 'iter');
    const f = join(gd, 'seed-min.iter.json');
    const raw = JSON.parse(readFileSync(f, 'utf8'));
    raw.iterator.templates.solve.nodes[0].prompt = { template: 'file:prompts/modify.md' };
    W(f, raw);
    // the parent references the same file with different content: node JSON identical, only the file changed
    const p0 = join(root, 'gens', 'gen-0', 'iter', 'seed-min.iter.json');
    W(p0, raw);
    mkdirSync(join(gd, 'prompts'), { recursive: true }); mkdirSync(join(root, 'gens', 'gen-0', 'iter', 'prompts'), { recursive: true });
    writeFileSync(join(root, 'gens', 'gen-0', 'iter', 'prompts', 'modify.md'), 'old prompt\n');
    writeFileSync(join(gd, 'prompts', 'modify.md'), 'new prompt\n');
    const d = evoGen(root, 'gen-1');
    if ('error' in d) throw new Error(d.error);
    expect(d.diff).toContain('+new prompt');
    expect(d.graph?.changed).toEqual(['solve/modify']);
  });
  it('topics like image editing (evaluate = artifact, name not artifact) also use judge-score scoring', () => {
    const root = run();
    W(join(root, 'spec.json'), { seedIter: SEED, topic: 'image' });
    W(join(root, 'gens', 'gen-1', 'eval.json'), { gen: 'gen-1', parent: 'gen-0', runs: [{ a: 'D', b: 'D' }], scores: [{ a: 0.9, b: 0.7 }] });
    const d = evoGen(root, 'gen-1');
    expect('error' in d ? 'error' : d.eval?.fitness).toBe(0.8);
  });
  it('an entry backfilled after an interrupt has no parent: taken from eval.json', () => {
    const root = run();
    W(join(root, 'gens', 'gen-1', 'entry.json'), { gen: 'gen-1', status: 'rejected', reason: 'interrupted' });
    const d = evoGen(root, 'gen-1');
    expect('error' in d ? 'error' : d.parent).toBe('gen-0');
  });
  it('evoFinal: final vs gen-0 train comparison, test per case (judge reasons + artifacts) against gen-0, lineage and cumulative diff', () => {
    const root = run();
    W(join(root, 'spec.json'), { seedIter: SEED, topic: 'artifact', artifact: 'ppt' });
    W(join(root, 'gens', 'gen-0', 'eval.json'), { gen: 'gen-0', runs: [{ a: 'D', b: 'D' }], scores: [{ a: 0.8, b: 0.8 }], effs: [{ a: { wallSec: 100, tokens: { input: 0, cacheRead: 0, output: 0, total: 4000 }, byNode: null }, b: null }] });
    W(join(root, 'gens', 'gen-1', 'eval.json'), { gen: 'gen-1', parent: 'gen-0', runs: [{ a: 'D', b: 'D' }], scores: [{ a: 0.85, b: 0.85 }], effs: [{ a: { wallSec: 50, tokens: { input: 0, cacheRead: 0, output: 0, total: 1000 }, byNode: null }, b: null }] });
    W(join(root, 'final.json'), { final: 'gen-1', decidedBy: 'tokens', step: 3 });
    W(join(root, 'progress.json'), { noise: 0.1, gens: [{ gen: 'gen-0', fit: 0.8 }, { gen: 'gen-1', fit: 0.85 }] });
    const ev = (g: string): string => { const d = join(root, 'eval', g, 't1'); mkdirSync(join(d, 'artifact'), { recursive: true }); writeFileSync(join(d, 'artifact', 'deck.pptx'), 'x'); return d; };
    const e1 = ev('final_test'); const e0 = ev('final_test_gen-0');
    W(join(e1, 'judge.json'), { judge: { reasons: ['A content 0.9'] } });
    W(join(root, 'final_test.json'), { final: 'gen-1', ids: ['t1'], outcomes: { t1: 'D' }, scores: { t1: 0.9 }, evidence: { t1: e1 }, meanScore: 0.9, delivered: 1, misrelease: 0, blocked: 0, misblock: 0, error: 0, fitness: 0.9,
      baseline: { final: 'gen-0', ids: ['t1'], outcomes: { t1: 'D' }, scores: { t1: 0.8 }, evidence: { t1: e0 }, meanScore: 0.8, delivered: 1, misrelease: 0, blocked: 0, misblock: 0, error: 0, fitness: 0.8 } });
    const v = evoFinal(root);
    if ('error' in v) throw new Error(v.error);
    expect([v.final, v.decidedBy, v.noise]).toEqual(['gen-1', 'tokens', 0.1]);
    expect([v.train.final?.fitness, v.train.base?.fitness, v.train.final?.tokensMean, v.train.base?.tokensMean]).toEqual([0.85, 0.8, 1000, 4000]);
    expect(v.test?.base?.meanScore).toBe(0.8);
    expect(v.test?.cases[0]).toMatchObject({ id: 't1', score: 0.9, reasons: ['A content 0.9'], artifacts: ['eval/final_test/t1/artifact/deck.pptx'], base: { score: 0.8, artifacts: ['eval/final_test_gen-0/t1/artifact/deck.pptx'] } });
    expect(v.lineage.map((x) => [x.gen, x.parent, x.change])).toEqual([['gen-0', null, null], ['gen-1', 'gen-0', 'edit prompt']]);
    expect(v.diff).toContain('modified prompt');
    expect(v.files).toEqual(['seed-min.iter.json']);
    W(join(root, 'final.json'), {});
    expect(evoFinal(root)).toHaveProperty('error');
  });
});

describe('evoSettle: settling the final pick as an in-repo iter', () => {
  it('writes iters/v3/<name>/ + the 0.2 wrapper; meta renamed, role removed, origin written; same name → 409; no final → error', () => {
    const root = run();
    const repo = mkdtempSync(join(tmpdir(), 'evo-repo-'));
    mkdirSync(join(repo, 'iters'), { recursive: true });
    cpSync(join(REPO, 'iters', 'seed-min.iter.json'), join(repo, 'iters', 'seed-min.iter.json'));
    const r = evoSettle(root, 'my-seed-v2', repo);
    if (!r.ok) throw new Error(r.error);
    expect(r.ok).toBe(true);
    expect(existsSync(join(repo, 'iters', 'my-seed-v2.iter.json')), 'wrapper').toBe(true);
    expect(existsSync(join(repo, 'iters', 'v3', 'my-seed-v2', 'my-seed-v2.iter.json')), 'graph').toBe(true);
    // file: references are copied along (as many as the source iter references); the original-named copy is kept for reference
    const g = JSON.parse(readFileSync(r.graphPath, 'utf8'));
    for (const ref of iterV3.collectFileRefs(g).keys()) expect(existsSync(join(repo, 'iters', 'v3', 'my-seed-v2', ref.replace(/^file:/, ''))), `ref ${ref}`).toBe(true);
    expect(existsSync(join(repo, 'iters', 'v3', 'my-seed-v2', '_src', 'seed-min.iter.json'))).toBe(true);
    expect([g.meta.id, g.meta.role, g.meta.origin]).toEqual(['my-seed-v2', undefined, 'evolver:seed-min@gen-1']);
    const w = JSON.parse(readFileSync(r.path, 'utf8'));
    expect([w.meta.id, w.meta.role, w.formatVersion]).toEqual(['my-seed-v2', undefined, '0.2.0']);
    // the settled graph carries this run's goal (the candidate graph still has the seed's generic goal); the wrapper description mentions it too
    expect((g.iterator as { config?: Record<string, unknown> }).config?.goal).toBe('Write course handouts: read the material first, then plan; cover the facts and figures in it');
    expect(String(w.meta.description)).toContain('Evolution goal: Write course handouts');   // evo.ts:187 still emits the "进化目标:" prefix in Chinese
    expect(evoSettle(root, 'my-seed-v2', repo)).toMatchObject({ ok: false, error: expect.stringContaining('An iter with this name already exists') });
    expect(evoSettle(root, 'Bad_Name', repo)).toMatchObject({ ok: false });
    W(join(root, 'final.json'), {});
    expect(evoSettle(root, 'another', repo)).toMatchObject({ ok: false, error: expect.stringContaining('has no final pick') });
  });
  it('CLI entry: evogen prints JSON, evosettle writes to the library and evo iter list shows it', { timeout: 120_000 }, () => {
    const root = run();
    const repo = mkdtempSync(join(tmpdir(), 'evo-repo-'));
    mkdirSync(join(repo, 'iters'), { recursive: true });
    cpSync(join(REPO, 'iters', 'seed-min.iter.json'), join(repo, 'iters', 'seed-min.iter.json'));
    cpSync(join(REPO, 'iters', 'touchstone.iter.json'), join(repo, 'iters', 'touchstone.iter.json'));
    const cli = join(REPO, 'packages', 'orchestrator-cli', 'src', 'cli.ts');
    const out = JSON.parse(execFileSync('npx', ['tsx', cli, 'iter', 'evogen', '--run-dir', root, '--gen', 'gen-1'], { cwd: REPO, encoding: 'utf8' }).trim().split('\n').pop()!);
    expect(out.gen).toBe('gen-1');
    expect(out.diff).toContain('modified prompt');
    const st = JSON.parse(execFileSync('npx', ['tsx', cli, 'iter', 'evosettle', '--run-dir', root, '--name', 'cli-v1'], { cwd: repo, encoding: 'utf8' }).trim().split('\n').pop()!);
    expect(st.ok).toBe(true);
    const list = execFileSync('npx', ['tsx', cli, 'iter', 'list'], { cwd: repo, encoding: 'utf8' });
    expect(list).toMatch(/cli-v1/);
    // an id as seedIter finds the 0.3 file
    // when blocked the CLI exits with code 1; use spawnSync to capture stdout
    const dry = spawnSync('npx', ['tsx', cli, 'iter', 'run', '--iter', 'touchstone', '--json', '--', '--seed-iter', 'cli-v1', '--harness', '/nope', '--suite-ids', '/nope', '--suite-name', 't', '--dataset', '/nope'], { cwd: repo, encoding: 'utf8' });
    expect(dry.stdout).toContain('harness not found: /nope');
    expect(dry.stdout).not.toContain('has no 0.3 graph file');
  });
});
