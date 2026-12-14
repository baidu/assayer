import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { iterV3 } from '@assayer/shared';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { caseIdOf, listTopics, loadTopic, TOPICS_DIR } from './index.js';

// Topic adapter: the built-in code topic loads; every invalid shape reports a clear reason; referenced files must exist.

describe('loadTopic', () => {
  it('built-in seed topic: harness evaluation, swe fitness, no judge / seed', () => {
    const t = loadTopic('seed');
    expect([t.kind, t.evaluate, t.fitness.kind, t.judge, t.seed, t.caseIdField]).toEqual(['code', 'harness', 'swe', null, null, 'instance_id']);
    expect(listTopics()).toContain('seed');
    expect(caseIdOf(t, { instance_id: 'jq-3458', other: 1 })).toBe('jq-3458');
  });
  it('invalid name / missing topic / bad JSON / bad enum / artifact without judge or seed / missing referenced file: each reports its own reason', () => {
    expect(() => loadTopic('Bad Name')).toThrow(/Invalid topic name: Bad Name/);
    expect(() => loadTopic('nope')).toThrow(/No such topic: nope \(available: .*seed/);
    const dir = mkdtempSync(join(tmpdir(), 'topics-'));
    const mk = (name: string, obj: unknown): string => { mkdirSync(join(dir, name), { recursive: true }); writeFileSync(join(dir, name, 'topic.json'), typeof obj === 'string' ? obj : JSON.stringify(obj)); return name; };
    expect(() => loadTopic(mk('badjson', '{x'), dir)).toThrow(/is not valid JSON/);
    const base = { kind: 'artifact', evaluate: 'artifact', fitness: { kind: 'score' }, caseSchema: [], lintWords: [], caseIdField: 'id' };
    expect(() => loadTopic(mk('k', { ...base, kind: 'music' }), dir)).toThrow(/kind must be code \/ artifact/);
    expect(() => loadTopic(mk('e', { ...base, evaluate: 'vibe' }), dir)).toThrow(/evaluate must be harness \/ artifact/);
    expect(() => loadTopic(mk('f', { ...base, fitness: { kind: 'vibes' } }), dir)).toThrow(/fitness\.kind/);
    expect(() => loadTopic(mk('j', { ...base }), dir)).toThrow(/artifact evaluation requires a judge/);
    expect(() => loadTopic(mk('s', { ...base, judge: { kind: 'llm' } }), dir)).toThrow(/must provide seed/);
    const good = { ...base, judge: { kind: 'llm', k: 3 }, seed: 'seed.iter.json', resumerHints: 'r.md' };
    expect(() => loadTopic(mk('r', good), dir)).toThrow(/Referenced file does not exist: seed\.iter\.json/);
    writeFileSync(join(dir, 'r', 'seed.iter.json'), '{}'); writeFileSync(join(dir, 'r', 'r.md'), 'x');
    expect(loadTopic('r', dir).judge).toEqual({ kind: 'llm', k: 3 });
    expect(() => loadTopic(mk('h', { ...base, kind: 'code', evaluate: 'harness', judge: { kind: 'llm' }, seed: null }), dir)).toThrow(/harness evaluation lets the harness decide the outcome/);
    expect(listTopics(dir).sort()).toEqual(['badjson', 'e', 'f', 'h', 'j', 'k', 'r', 's']);
  });
  it('built-in image topic (image editing): image / brief inputs, llm judge, score fitness, seed graph plus judge.md / resumer notes all present', () => {
    const t = loadTopic('image');
    expect([t.kind, t.evaluate, t.fitness.kind, t.judge, t.caseIdField]).toEqual(['artifact', 'artifact', 'score', { kind: 'llm', k: 1 }, 'id']);
    expect(t.caseSchema.map((f) => [f.id, f.type, f.required])).toEqual([['image', 'path', false], ['brief', 'string', true]]);
    expect(listTopics()).toEqual(expect.arrayContaining(['artifact', 'seed', 'image']));
    const dir = join(TOPICS_DIR, 'image');
    for (const f of ['resumer-topic.md', 'CATALOG.md']) expect(existsSync(join(dir, f))).toBe(true);
    // 制品类 topic 共用一份单 agent 种子(只有 produce 一个节点);topic 名由宿主在 init 时写进 gen-0
    expect(t.seed).toBe('../artifact/seed.iter.json');
    const seedDir = join(TOPICS_DIR, 'artifact');
    const seed = JSON.parse(readFileSync(join(dir, t.seed!), 'utf8')) as { iterator: { config: Record<string, unknown>; graph: { nodes: { id: string }[] } } };
    expect([seed.iterator.graph.nodes.map((n) => n.id), seed.iterator.config.topic, typeof seed.iterator.config.model]).toEqual([['produce'], 'artifact', 'string']);
    const v = iterV3.validateV3Iter(seed, { baseDir: seedDir, categoryOf: iterV3.runCategoryOf });
    expect(v.errors, JSON.stringify(v.errors)).toEqual([]);
  });
  it('TOPICS_DIR points at the repo iters/v3/topics', () => { expect(TOPICS_DIR.replace(/\/$/, '').endsWith('iters/v3/topics')).toBe(true); });
});
