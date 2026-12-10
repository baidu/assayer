import type { LooseJson } from '../../util/json.js';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateV3Iter } from './validate.js';
import { runGraph3 } from './interpret.js';
import { v3IterHash, checkDerivationV3 } from './files.js';
import type { V3Iter } from './schema.js';

const base = (): Record<string, LooseJson> => ({
  formatVersion: '0.3.0', meta: { id: 'demo', name: 'demo', intents: ['x'] },
  artifact: { class: 'code', target: 'registry://target/x' },
  iterator: { config: { model: 'M' }, graph: { entry: 'a', nodes: [
    { id: 'a', kind: 'agent', backend: 'llm', prompt: { system: 'file:p/sys.md', template: 'file:p/ask.md', skills: ['file:s/one.md'] },
      inputs: { who: { lit: 'world' } }, models: { chain: ['M'] }, next: 'done' },
  ] } },
  governance: { profile: 'research', disabled: [] },
  editable: ['/iterator/config', 'file:p/*.md'],
});
function dir(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'iterfiles-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); }
  return d;
}
const FILES = { 'p/sys.md': 'You are an assistant.', 'p/ask.md': 'Hello, {{who}}', 's/one.md': 'Skill one' };

describe('iter referencing text files', () => {
  it('loading: reads files and records hashes; running: template and skills come from the files', async () => {
    const d = dir(FILES);
    const v = validateV3Iter(base(), { baseDir: d });
    expect(v.ok).toBe(true);
    expect(Object.keys(v.fileHashes!).sort()).toEqual(['file:p/ask.md', 'file:p/sys.md', 'file:s/one.md']);
    const seen: unknown[] = [];
    const r = await runGraph3({ graph: v.iter!.iterator.graph, files: v.files, mode: 'live', defaultModel: 'M',
      live: { rawLlm: (async (q: { messages: unknown }) => { seen.push(q.messages); return 'ok'; }) as never } });
    expect(r.exit.kind).toBe('done');
    expect(seen[0]).toEqual([{ role: 'system', content: 'You are an assistant.\n\nSkill one' }, { role: 'user', content: 'Hello, world' }]);
  });
  it('missing files and paths outside the directory both error; without baseDir the run says the file is not loaded', async () => {
    const d = dir({ 'p/sys.md': 'x', 's/one.md': 'y' });
    expect(validateV3Iter(base(), { baseDir: d }).errors.map((e) => e.message).join()).toContain('file does not exist');
    const b = base(); b.iterator.graph.nodes[0].prompt.template = 'file:../etc/passwd';
    expect(validateV3Iter(b, { baseDir: dir(FILES) }).errors.map((e) => e.message).join()).toContain('may only reference files inside the directory of the iter');
    const v = validateV3Iter(base());
    const r = await runGraph3({ graph: v.iter!.iterator.graph, mode: 'live', defaultModel: 'M', live: { rawLlm: (async () => 'x') as never } });
    expect(String(r.vars.a ? (r.vars.a as { error?: string }).error : r.exit.terminal)).toContain('is not loaded');
  });
  it('the content hash includes files: changing one prompt file changes the hash', () => {
    const a = validateV3Iter(base(), { baseDir: dir(FILES) });
    const b = validateV3Iter(base(), { baseDir: dir({ ...FILES, 'p/ask.md': 'Hello there, {{who}}' }) });
    expect(v3IterHash(a.iter!, a.fileHashes!)).not.toBe(v3IterHash(b.iter!, b.fileHashes!));
  });
  it('derivation check: changes inside editable pass; outside editable, frozen regions and lineage mismatches are rejected', () => {
    const p = validateV3Iter(base(), { baseDir: dir(FILES) });
    const parent = p.iter! as V3Iter; const ph = p.fileHashes!;
    const child = (mut: (x: Record<string, LooseJson>) => void, files = FILES) => {
      const x = base(); mut(x); x.lineage = { parentId: 'demo', parentVersion: '1', parentHash: v3IterHash(parent, ph) };
      const v = validateV3Iter(x, { baseDir: dir(files) }); return checkDerivationV3(parent, ph, v.iter!, v.fileHashes!);
    };
    const ok = child((x) => { x.iterator.config.model = 'N'; }, { ...FILES, 'p/ask.md': 'changed, {{who}}' });
    expect(ok.ok).toBe(true);
    expect(ok.changedPaths).toEqual(['/iterator/config/model']);
    expect(ok.changedFiles).toEqual(['file:p/ask.md']);
    expect(child(() => {}, { ...FILES, 's/one.md': 'skill changed' }).errors.map((e) => e.message)).toContain('file change is not within editable');
    expect(child((x) => { x.iterator.graph.nodes[0].models.chain = ['Z']; }).errors[0]!.message).toBe('change is not within editable');
    expect(child((x) => { x.governance.disabled = ['humanGate']; }).errors[0]!.message).toContain('frozen region');
    const bad = base(); bad.lineage = { parentId: 'demo', parentVersion: '1', parentHash: '0'.repeat(64) };
    const vb = validateV3Iter(bad, { baseDir: dir(FILES) });
    expect(checkDerivationV3(parent, ph, vb.iter!, vb.fileHashes!).errors[0]!.path).toBe('/lineage/parentHash');
  });
  it('derivation check: a child no longer referencing a file (template inlined) is not a file change; the change lands on the prompt/template path and is checked against editable', () => {
    const withGraph = () => { const x = base(); x.editable = [...x.editable, '/iterator/graph']; return x; };
    const p = validateV3Iter(withGraph(), { baseDir: dir(FILES) });
    const parent = p.iter! as V3Iter; const ph = p.fileHashes!;
    const mk = (files: Record<string, string>) => {
      const x = withGraph(); x.iterator.graph.nodes[0].prompt.template = 'inline, {{who}}';
      x.lineage = { parentId: 'demo', parentVersion: '1', parentHash: v3IterHash(parent, ph) };
      const v = validateV3Iter(x, { baseDir: dir(files) }); return checkDerivationV3(parent, ph, v.iter!, v.fileHashes!);
    };
    const r = mk({ ...FILES, 'p/ask.md': 'change me all you want, nobody references me' });
    expect(r.ok).toBe(true);
    expect(r.changedPaths).toEqual(['/iterator/graph/nodes/0/prompt/template']);
    expect(r.changedFiles).toEqual([]);
  });
});

describe('file: runner (runners newly created by the optimizer)', () => {
  const withRunner = (impl = 'file:r/pick.py', category = 'operator'): Record<string, LooseJson> => {
    const x = base();
    x.iterator.graph = { entry: 'r', nodes: [{ id: 'r', kind: 'run', category, impl, inputs: { n: { lit: 1 } }, next: 'done' }] };
    x.editable = ['/iterator/config', 'file:r/**'];
    return x;
  };
  const RF = { 'r/pick.py': 'def run(inputs, config):\n    return {"n": inputs["n"] + 1}\n' };
  it('loading and hashing; the registry is not consulted (no unregistered error even with categoryOf + requireRegistered)', () => {
    const v = validateV3Iter(withRunner(), { baseDir: dir(RF), categoryOf: () => undefined, requireRegistered: true });
    expect(v.errors).toEqual([]);
    expect(Object.keys(v.fileHashes!)).toEqual(['file:r/pick.py']);
    expect(v.files!['file:r/pick.py']).toContain('def run');
  });
  it('missing file, path outside the directory, category other than operator / score, or wrong extension all error', () => {
    expect(validateV3Iter(withRunner(), { baseDir: dir({}) }).errors.map((e) => e.message).join()).toContain('file does not exist');
    expect(validateV3Iter(withRunner('file:../x.py'), { baseDir: dir(RF) }).errors.map((e) => e.message).join()).toContain('may only reference files inside the directory of the iter');
    expect(validateV3Iter(withRunner('file:r/pick.py', 'exec'), { baseDir: dir(RF) }).errors.map((e) => e.message).join()).toContain('may only declare operator / score');
    expect(validateV3Iter(withRunner('file:r/pick.sh'), { baseDir: dir(RF) }).ok).toBe(false);
  });
  it('file: runners inside inline subgraphs are collected too; a changed runner file is recorded in changedFiles by the derivation check', () => {
    const sub = (): Record<string, LooseJson> => {
      const x = withRunner();
      x.iterator.graph = { entry: 's', nodes: [{ id: 's', kind: 'subgraph', graph: x.iterator.graph, next: 'done' }] };
      return x;
    };
    const p = validateV3Iter(sub(), { baseDir: dir(RF) });
    expect(Object.keys(p.fileHashes!)).toEqual(['file:r/pick.py']);
    const c = sub(); c.lineage = { parentId: 'demo', parentVersion: '1', parentHash: v3IterHash(p.iter!, p.fileHashes!) };
    const vc = validateV3Iter(c, { baseDir: dir({ 'r/pick.py': RF['r/pick.py'].replace('+ 1', '+ 2') }) });
    const d = checkDerivationV3(p.iter! as V3Iter, p.fileHashes!, vc.iter!, vc.fileHashes!);
    expect(d).toMatchObject({ ok: true, changedFiles: ['file:r/pick.py'], changedPaths: [] });
  });
});
