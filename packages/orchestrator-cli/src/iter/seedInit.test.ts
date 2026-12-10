//:Seed init —— renders a 0.3 graph + 0.2 wrapper (graph-interp) from the topic's generic seed graph, reuses if present; the built-in artifact topic loads.
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { iterV3, loadIterFile, strategyResolver } from '@assayer/shared';
import { loadTopic, TOPICS_DIR } from './v3/topics/index.js';
import { buildArtifactWrapper, seedInit } from './seedInit.js';
import { listIters } from './select.js';
import { registerBuiltinStrategies, graphInterpStrategy } from './strategies/index.js';

const REPO = join(import.meta.dirname, '../../../..');
const tmps: string[] = [];
const repo = (): string => { const d = mkdtempSync(join(tmpdir(), 'seedinit-')); mkdirSync(join(d, 'iters')); writeFileSync(join(d, 'iters', 'seed-min.iter.json'), readFileSync(join(REPO, 'iters', 'seed-min.iter.json'))); tmps.push(d); return d; };
process.on('exit', () => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
beforeAll(registerBuiltinStrategies);

describe('built-in artifact topic', () => {
  it('topic.json is valid: llm judge, score fitness, generic seed graph and resumer hints all present', () => {
    const t = loadTopic('artifact');
    expect([t.kind, t.evaluate, t.judge, t.fitness.kind, t.caseIdField]).toEqual(['artifact', 'artifact', { kind: 'llm', k: 1 }, 'score', 'id']);
    expect(t.caseSchema.map((f) => [f.id, f.type, f.required])).toEqual([['brief', 'string', true], ['material', 'path', false]]);
    expect(t.seed && existsSync(join(TOPICS_DIR, 'artifact', t.seed))).toBe(true);
    expect(t.resumerHints && existsSync(join(TOPICS_DIR, 'artifact', t.resumerHints))).toBe(true);
    expect(existsSync(join(TOPICS_DIR, 'artifact', 'judge.md'))).toBe(true);
    expect(existsSync(join(TOPICS_DIR, 'artifact', 'prompts', 'produce.md'))).toBe(true);
  });
  it('the template seed graph itself is valid (produce → selfCheck → gate → judge → scoreGate / budget)', () => {
    const dir = join(TOPICS_DIR, 'artifact');
    const v = iterV3.validateV3Iter(JSON.parse(readFileSync(join(dir, 'seed.iter.json'), 'utf8')), { baseDir: dir, categoryOf: iterV3.runCategoryOf });
    expect(v.errors, JSON.stringify(v.errors)).toEqual([]);
    expect(v.iter!.iterator.graph.nodes.map((n) => n.id)).toEqual(['tries', 'produce', 'selfCheck', 'selfGate', 'judge', 'scoreGate', 'budget']);
  });
});

describe('seedInit', () => {
  it('renders the 0.3 graph (id / class / goal) + prompts/produce.md, the wrapper (graph-interp, inputs = caseSchema); both are valid; evo iter list can load it', () => {
    const root = repo();
    const r = seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'make a 10-slide tech-talk deck', name: 'ppt-seed', repoRoot: root });
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (!r.ok) return;
    expect([r.reused, r.name]).toEqual([false, 'ppt-seed']);
    const g = JSON.parse(readFileSync(r.graphFile, 'utf8')) as { meta: { id: string; intents: string[]; description: string }; artifact: { class: string }; iterator: { config: Record<string, unknown> } };
    expect([g.meta.id, g.meta.intents, g.artifact.class, g.iterator.config.goal, g.iterator.config.threshold]).toEqual(['ppt-seed', ['produce a ppt'], 'ppt', 'make a 10-slide tech-talk deck', 0.6]);
    expect(g.meta.description).toContain('Evolution goal: make a 10-slide tech-talk deck');
    expect(g.iterator.config.topic).toBe('artifact');   // the graph remembers its own topic; graph-interp picks judge / caseSchema from it
    expect(existsSync(join(r.graphDir, 'prompts', 'produce.md'))).toBe(true);
    expect(existsSync(join(r.graphDir, 'seed.iter.json'))).toBe(false);   // the template's same-named file is not kept; the main file uses the new name
    const v = iterV3.validateV3Iter(JSON.parse(readFileSync(r.graphFile, 'utf8')), { baseDir: r.graphDir, categoryOf: iterV3.runCategoryOf });
    expect(v.errors, JSON.stringify(v.errors)).toEqual([]);
    const w = loadIterFile(r.wrapperFile, { resolver: (ref) => ref === 'registry://optimizer/graph-interp' || strategyResolver(ref) });
    expect(w.errors, JSON.stringify(w.errors)).toEqual([]);
    expect(w.iter!.optimizer.strategy).toBe('registry://optimizer/graph-interp');
    expect(w.iter!.artifact.class).toBe('ppt');
    expect(w.iter!.inputs).toEqual([
      { id: 'model', label: 'Model (optional; defaults to the iter\'s own configuration; for image artifacts pick a vision-capable model — run evo iter models --vision first)', kind: 'text', required: false, flag: '--model', detect: 'For image artifacts run the model probe first (evo iter models --vision) and pick a model that can read images' },
      { id: 'brief', label: 'Requirements / outline', kind: 'text', flag: '--brief', detect: 'Take it from the user request' },
      { id: 'material', label: 'Reference material paths (optional)', kind: 'path', required: false, flag: '--material', detect: 'Absolute path on this machine; leave empty if none' },
    ]);
    expect(w.iter!.meta.role).toBeUndefined();
    expect(w.iter!.iterator.graph.nodes.map((n) => n.id)).toEqual(['produce', 'selfCheck', 'judge']);
    const e = listIters(undefined, root).find((x) => x.id === 'ppt-seed')!;
    expect([e.ok, e.loadable, e.artifactClass]).toEqual([true, true, 'ppt']);
  });
  it('reuses if it already exists (no overwrite); graph present but wrapper missing → error', () => {
    const root = repo();
    expect(seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'g1', name: 'doc-seed', repoRoot: root }).ok).toBe(true);
    const before = readFileSync(join(root, 'iters', 'v3', 'doc-seed', 'doc-seed.iter.json'), 'utf8');
    const again = seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'a different goal does not re-render either', name: 'doc-seed', repoRoot: root });
    expect(again.ok && again.reused).toBe(true);
    expect(readFileSync(join(root, 'iters', 'v3', 'doc-seed', 'doc-seed.iter.json'), 'utf8')).toBe(before);
    rmSync(join(root, 'iters', 'doc-seed.iter.json'));
    const broken = seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'g', name: 'doc-seed', repoRoot: root });
    expect(broken.ok === false && /wrapper is missing/.test(broken.error)).toBe(true);
  });
  it('invalid name / missing goal / topic is not artifact → reports the reason', () => {
    const root = repo();
    expect(seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'g', name: 'Ppt Seed', repoRoot: root })).toMatchObject({ ok: false, error: expect.stringContaining('kebab-case') });
    expect(seedInit({ topic: 'artifact', artifact: 'ppt', goal: '  ', name: 'ppt-seed', repoRoot: root })).toMatchObject({ ok: false, error: expect.stringContaining('goal') });
    expect(seedInit({ topic: 'seed', artifact: 'ppt', goal: 'g', name: 'ppt-seed', repoRoot: root })).toMatchObject({ ok: false, error: expect.stringContaining('is not an artifact topic') });
    expect(seedInit({ topic: 'nope', artifact: 'ppt', goal: 'g', name: 'ppt-seed', repoRoot: root })).toMatchObject({ ok: false, error: expect.stringContaining('No such topic') });
  });
  it('buildArtifactWrapper: with a custom --out graph dir the wrapper still lands in iters/; input ids with uppercase become kebab flags', () => {
    const root = repo();
    const tpl = loadIterFile(join(root, 'iters', 'seed-min.iter.json'), { resolver: () => true }).iter!;
    const topic = loadTopic('artifact');
    const w = buildArtifactWrapper(tpl, { name: 'x-seed', artifact: 'doc', goal: 'g', topic: { ...topic, caseSchema: [{ id: 'briefText', label: 'Requirements', type: 'string' }, { id: 'refs', label: 'References', type: 'path', required: false }] } });
    expect(w.inputs!.map((i) => [i.id, i.flag, i.required])).toEqual([['model', '--model', false], ['briefText', '--brief-text', undefined], ['refs', '--refs', false]]);
    expect(w.artifact.class).toBe('doc');
    expect((w.iterator as unknown as { scheduler: { loops: unknown[] } }).scheduler.loops).toEqual([{ id: 'retry', label: 'Self-check failed / reviewer rejected → redo', from: 'judge', to: 'produce', maxIter: 2 }]);
    const r = seedInit({ topic: 'artifact', artifact: 'doc', goal: 'g', name: 'y-seed', repoRoot: root, out: 'iters/v3/custom/y' });
    expect(r.ok && r.graphFile === join(root, 'iters', 'v3', 'custom', 'y', 'y-seed.iter.json') && r.wrapperFile === join(root, 'iters', 'y-seed.iter.json')).toBe(true);
  });
  it('graphInterp strategy: code class unsupported (seed-min still not loadable), artifact classes supported', () => {
    const seedMin = loadIterFile(join(REPO, 'iters', 'seed-min.iter.json'), { resolver: () => true }).iter!;
    expect(graphInterpStrategy.supports(seedMin)).toMatch(/only serves non-code artifacts/);
    expect(listIters(undefined, REPO).find((x) => x.id === 'seed-min')!.loadable).toBe(false);
    const root = repo(); seedInit({ topic: 'artifact', artifact: 'ppt', goal: 'g', name: 'ppt-seed', repoRoot: root });
    expect(graphInterpStrategy.supports(loadIterFile(join(root, 'iters', 'ppt-seed.iter.json'), { resolver: () => true }).iter!)).toBeNull();
  });
});

describe('instance working copies under a directory\'s .iter/ do not count as another iter', () => {
  it('<id>.instance.iter.json does not appear in the list (the same iter is not listed twice), the project\'s own iters are listed as usual', () => {
    const root = repo();
    const proj = mkdtempSync(join(tmpdir(), 'proj-')); tmps.push(proj);
    mkdirSync(join(proj, '.iter'));
    const raw = readFileSync(join(root, 'iters', 'seed-min.iter.json'));
    writeFileSync(join(proj, '.iter', 'seed-min.instance.iter.json'), raw);
    const mine = JSON.parse(raw.toString()); mine.meta.id = 'my-seed';
    writeFileSync(join(proj, '.iter', 'my-seed.iter.json'), JSON.stringify(mine));
    const ids = listIters(proj, root).map((x) => x.id);
    expect(ids.filter((x) => x === 'seed-min')).toHaveLength(1);
    expect(ids).toContain('my-seed');
  });
});
