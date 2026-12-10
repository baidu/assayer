import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadIterFile, registerIterStrategy } from '@assayer/shared';
import { buildEvolverSpec, parseSplit, touchstoneEvolverStrategy } from './touchstone.js';
import { runIter } from '../runIter.js';

const countOf = (f: string): number => readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).length;

// evolver strategy (4): field → Spec mapping, seedIter resolved by id to the 0.3 file, missing fields / bad paths blocked, dry-run plan.

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..', '..');
const ITER = join(REPO, 'iters', 'touchstone.iter.json');
const SEED_V3 = join(REPO, 'iters', 'v3', 'seed', 'seed-min.iter.json');

function harness(): { root: string; argv: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'evo-strat-'));
  mkdirSync(join(root, 'harness', 'scripts'), { recursive: true });
  writeFileSync(join(root, 'harness', 'scripts', 'batch.sh'), '#!/bin/bash\n');
  writeFileSync(join(root, 'ids.txt'), 'a-1\na-2\n');
  writeFileSync(join(root, 'ds.jsonl'), '{"instance_id":"a-1"}\n{"instance_id":"a-2"}\n');
  const argv = ['--seed-iter', 'seed-min', '--harness', join(root, 'harness'), '--suite-ids', join(root, 'ids.txt'),
    '--suite-name', 'train2', '--dataset', join(root, 'ds.jsonl'), '--max-gens', '3', '--conc', '2'];
  return { root, argv };
}

describe('evolver strategy: fields → Spec', () => {
  it('seedIter given as an id finds the 0.3 file under iters/v3; numeric fields and sha256 are filled correctly', () => {
    const { argv } = harness();
    const r = buildEvolverSpec(loadIterFile(ITER)!.iter!, argv, { runId: 'ir-x', root: '/tmp/root', repoRoot: REPO });
    expect(r.missing).toEqual([]); expect(r.errors).toEqual([]);
    expect(r.spec.seedIter.endsWith('seed-min.iter.json')).toBe(true);
    expect(r.spec.suite).toEqual({ name: 'train2', idsFile: expect.stringMatching(/ids\.txt$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect([r.spec.maxGens, r.spec.conc, r.spec.runId, r.spec.root, r.spec.touchstoneIter.endsWith('touchstone/resumer.iter.json')]).toEqual([3, 2, 'ir-x', '/tmp/root', true]);
    expect(r.spec.topic).toBeUndefined();                                                     // the default code topic is not written into the spec
    expect(r.spec.budget).toEqual({ gens: 3, train: 2, sessionsPerCase: 2, sessions: 12, threshold: 2000 });
    const bad = buildEvolverSpec(loadIterFile(ITER)!.iter!, [...harness().argv, '--topic', 'nope'], { runId: 'r', root: '/r', repoRoot: REPO });
    expect(bad.errors[0]).toMatch(/^Unknown topic: nope \(available: code \/ artifact/);
    // the code topic also accepts model fields (resumerModel / seedModel)
    const cm = buildEvolverSpec(loadIterFile(ITER)!.iter!, [...harness().argv, '--resumer-model', 'GLM-5.3', '--seed-model', 'Grok-4.7'], { runId: 'r', root: '/r', repoRoot: REPO });
    expect([cm.spec.resumerModel, cm.spec.seedModel, cm.spec.judgeModel]).toEqual(['GLM-5.3', 'Grok-4.7', undefined]);
  });
  it('artifact topic: --split auto-splits → ids files; seedIter missing → seed init (<artifact>-seed, reused if present); test set goes into spec; budget = gens × train × 2', () => {
    const repo = mkdtempSync(join(tmpdir(), 'evo-art-'));
    mkdirSync(join(repo, 'iters')); writeFileSync(join(repo, 'iters', 'seed-min.iter.json'), readFileSync(join(REPO, 'iters', 'seed-min.iter.json')));
    writeFileSync(join(repo, 'ds.jsonl'), Array.from({ length: 12 }, (_, i) => JSON.stringify({ id: `ppt-${i + 1}`, input: { brief: `Deck ${i + 1}` } })).join('\n') + '\n');
    const root = join(repo, 'run');
    const argv = ['--topic', 'artifact', '--artifact', 'ppt', '--goal', 'make tech-talk slides', '--dataset', join(repo, 'ds.jsonl'), '--split', '0.6/0.2/0.2', '--max-gens', '2', '--conc', '3'];
    const iter = loadIterFile(ITER)!.iter!;
    const r = buildEvolverSpec(iter, argv, { runId: 'ev-1', root, repoRoot: repo });
    expect([r.missing, r.errors]).toEqual([[], []]);
    const s = r.spec;
    expect([s.topic, s.artifact, s.goal, s.maxGens, s.conc, s.repoRoot]).toEqual(['artifact', 'ppt', 'make tech-talk slides', 2, 3, repo]);
    expect(s.suite.idsFile).toBe(join(root, 'split', 'train.ids'));
    expect([s.val?.idsFile, s.test?.idsFile]).toEqual([join(root, 'split', 'val.ids'), join(root, 'split', 'test.ids')]);
    expect(s.budget).toEqual({ gens: 2, train: countOf(s.suite.idsFile), sessionsPerCase: 2, sessions: countOf(s.suite.idsFile) * 4, threshold: 2000 });
    expect(s.seedIter).toBe(join(repo, 'iters', 'v3', 'ppt-seed', 'ppt-seed.iter.json'));
    expect(existsSync(join(repo, 'iters', 'ppt-seed.iter.json'))).toBe(true);
    // build again: the seed is reused, no error
    const again = buildEvolverSpec(iter, argv, { runId: 'ev-2', root: join(repo, 'run2'), repoRoot: repo });
    expect(again.errors).toEqual([]);
    expect(again.spec.seedIter).toBe(s.seedIter);
    // an existing ids file takes precedence over --split; when --seed-iter is given no seed init happens
    writeFileSync(join(repo, 'train.ids'), 'ppt-1\nppt-2\n'); writeFileSync(join(repo, 'test.ids'), 'ppt-3\n');
    const own = buildEvolverSpec(iter, ['--topic', 'artifact', '--artifact', 'doc', '--goal', 'g', '--dataset', join(repo, 'ds.jsonl'), '--suite-ids', join(repo, 'train.ids'), '--test-ids', join(repo, 'test.ids'), '--seed-iter', SEED_V3,
      '--judge-model', 'Grok-4.7', '--seed-model', 'Grok-4.7', '--resumer-model', 'GLM-5.3'], { runId: 'r', root: join(repo, 'run3'), repoRoot: repo });
    expect(own.errors).toEqual([]);
    expect([own.spec.judgeModel, own.spec.seedModel, own.spec.resumerModel]).toEqual(['Grok-4.7', 'Grok-4.7', 'GLM-5.3']);
    expect([own.spec.suite.name, own.spec.suite.idsFile, own.spec.test?.idsFile, own.spec.val, own.spec.seedIter === SEED_V3, existsSync(join(repo, 'iters', 'doc-seed.iter.json'))]).toEqual(['doc-train', join(repo, 'train.ids'), join(repo, 'test.ids'), undefined, true, false]);
  });
  it('artifact topic: missing fields / bad --split / no suite given / budget over the threshold requires --confirm-budget', () => {
    const repo = mkdtempSync(join(tmpdir(), 'evo-art-'));
    mkdirSync(join(repo, 'iters')); writeFileSync(join(repo, 'iters', 'seed-min.iter.json'), readFileSync(join(REPO, 'iters', 'seed-min.iter.json')));
    writeFileSync(join(repo, 'train.ids'), Array.from({ length: 600 }, (_, i) => `p-${i}`).join('\n') + '\n');
    writeFileSync(join(repo, 'ds.jsonl'), Array.from({ length: 600 }, (_, i) => JSON.stringify({ id: `p-${i}` })).join('\n') + '\n');
    const iter = loadIterFile(ITER)!.iter!;
    const m = buildEvolverSpec(iter, ['--topic', 'artifact'], { runId: 'r', root: join(repo, 'a'), repoRoot: repo });
    expect(m.missing.map((x) => (x.split('(')[0] ?? '').trim())).toEqual(['--artifact', '--goal', '--dataset']);
    expect(buildEvolverSpec(iter, ['--topic', 'artifact', '--artifact', 'ppt', '--goal', 'g', '--dataset', join(repo, 'ds.jsonl'), '--split', 'x'], { runId: 'r', root: join(repo, 'b'), repoRoot: repo }).errors[0]).toMatch(/Invalid --split: expected 0\.6\/0\.2\/0\.2/);
    expect(buildEvolverSpec(iter, ['--topic', 'artifact', '--artifact', 'ppt', '--goal', 'g', '--dataset', join(repo, 'ds.jsonl')], { runId: 'r', root: join(repo, 'c'), repoRoot: repo }).errors[0]).toMatch(/--suite-ids.*--split/);
    const big = buildEvolverSpec(iter, ['--topic', 'artifact', '--artifact', 'ppt', '--goal', 'g', '--dataset', join(repo, 'ds.jsonl'), '--suite-ids', join(repo, 'train.ids'), '--seed-iter', SEED_V3, '--max-gens', '2'], { runId: 'r', root: join(repo, 'd'), repoRoot: repo });
    expect(big.errors[0]).toMatch(/Estimated budget of 2400 sessions.*--confirm-budget/);
    expect(buildEvolverSpec(iter, ['--topic', 'artifact', '--artifact', 'ppt', '--goal', 'g', '--dataset', join(repo, 'ds.jsonl'), '--suite-ids', join(repo, 'train.ids'), '--seed-iter', SEED_V3, '--max-gens', '2', '--confirm-budget'], { runId: 'r', root: join(repo, 'e'), repoRoot: repo }).errors).toEqual([]);
    expect(parseSplit('0.5/0.5/0', [])).toEqual({ train: 0.5, val: 0.5, test: 0, seed: 0 });
    expect(parseSplit('1/0/0', [])).toEqual({ train: 1, val: 0, test: 0, seed: 0 });
  });
  it('missing required fields are reported first; a missing path / a harness without batch.sh each report an error', () => {
    expect(buildEvolverSpec(loadIterFile(ITER)!.iter!, [], { runId: 'r', root: '/r', repoRoot: REPO }).missing.map((m) => (m.split('(')[0] ?? '').trim()))
      .toEqual(['--seed-iter', '--harness', '--suite-ids', '--suite-name', '--dataset']);
    const bad = buildEvolverSpec(loadIterFile(ITER)!.iter!, ['--seed-iter', 'nope-xyz', '--harness', '/nope', '--suite-ids', '/nope', '--suite-name', 't', '--dataset', '/nope'], { runId: 'r', root: '/r', repoRoot: REPO });
    expect(bad.errors.join('\n')).toMatch(/harness not found/);
    const { root, argv } = harness();
    writeFileSync(join(root, 'harness', 'scripts', 'batch.sh'), '');
    const ok = buildEvolverSpec(loadIterFile(ITER)!.iter!, argv, { runId: 'r', root: '/r', repoRoot: REPO });
    expect(ok.errors).toEqual([]);
  });
  it('only serves iters with meta.role=evolve; dry-run returns a plan and writes nothing', async () => {
    registerIterStrategy(touchstoneEvolverStrategy);
    const iter = loadIterFile(ITER)!.iter!;
    expect(touchstoneEvolverStrategy.supports(iter)).toBeNull();
    expect(touchstoneEvolverStrategy.supports({ ...iter, meta: { ...iter.meta, role: undefined } })).toMatch(/role=evolve/);
    const { argv } = harness();
    const r = await runIter({ iterRef: ITER, taskArgv: argv, live: false, repoRoot: REPO, runId: 'dry-1' });
    expect(r.status).toBe('planned');
    expect(r.outDir).toBeUndefined();
    expect(r.plan?.args.at(-1)).toBe(join(REPO, 'archive', 'iter-runs', 'dry-1', 'spec.json'));
    expect(r.detail).toMatch(/, suite train2, concurrency 2, max 3/);   // touchstone.ts:188 still emits this line in Chinese
  });
});
