import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProgress, currentGen, phaseOf, readProgress, writeProgress, PHASES, type Progress } from './progress.js';
import type { ArchiveEntry } from './state.js';
import type { GenEval } from './census.js';

// 进度快照:相位映射、当前代推导、从磁盘拼代列表(fit / Δ / 开销 / 改动数)、原子写与回读。

const W = (p: string, v: unknown): void => { writeFileSync(p, JSON.stringify(v)); };
function gen(root: string, g: string, o: { parent?: string; entry?: ArchiveEntry; eval?: GenEval }): string {
  const d = join(root, 'gens', g, 'iter');
  mkdirSync(d, { recursive: true });
  W(join(d, 'x.iter.json'), { formatVersion: '0.3.0', meta: { id: 'x', name: 'x', intents: ['i'] } });
  if (o.entry) W(join(root, 'gens', g, 'entry.json'), o.entry);
  if (o.eval) W(join(root, 'gens', g, 'eval.json'), o.eval);
  return d;
}
const eff = (tokens: number, wallSec: number) => ({ wallSec, tokens: { input: tokens / 2, cacheRead: 0, output: tokens / 2, total: tokens }, byNode: null });

describe('phaseOf:节点路径 → 相位', () => {
  it('run 节点与它后面的 check 归同一相位;未知节点 null', () => {
    expect(phaseOf('generation/propose')).toBe('propose');
    expect(phaseOf('generation/badAudit')).toBe('badAudit');
    expect(phaseOf('generation/badCheck')).toBe('badAudit');
    expect(phaseOf('generation/proposeOk')).toBe('propose');
    expect(phaseOf('generation/mat')).toBe('derive');
    expect(phaseOf('generation/matCheck')).toBe('derive');
    expect(phaseOf('generation/eval')).toBe('evaluate');
    expect(phaseOf('generation/recheck')).toBe('evaluate');
    expect(phaseOf('generation/admit')).toBe('admit');
    expect(phaseOf('genGate')).toBe('admit');
    expect(phaseOf('final')).toBe('final');
    expect(phaseOf('workspace')).toBe('read');
    expect(phaseOf('ws')).toBe('read');
    expect(phaseOf('whatever')).toBeNull();
  });
});

describe('currentGen:有目录未入档 = 当代;都在档 = 下一下标', () => {
  it('空目录 → gen-1?不,gen-0 还没建 → gen-0;gen-0 在档 → gen-1;gen-1 有目录无 entry → gen-1', () => {
    const root = mkdtempSync(join(tmpdir(), 'prog-'));
    expect(currentGen(root)).toBe('gen-0');
    gen(root, 'gen-0', { entry: { gen: 'gen-0', status: 'evaluated' } });
    expect(currentGen(root)).toBe('gen-1');
    gen(root, 'gen-1', {});
    expect(currentGen(root)).toBe('gen-1');
    W(join(root, 'gens', 'gen-1', 'entry.json'), { gen: 'gen-1', parent: 'gen-0', status: 'rejected', reason: 'interrupted' } satisfies ArchiveEntry);
    expect(currentGen(root)).toBe('gen-2');
  });
});

describe('buildProgress:从磁盘拼代列表', () => {
  it('fit / Δ / 开销 / 改动数 / 状态都来自各代文件;final 读 final.json;cases 透传', () => {
    const root = mkdtempSync(join(tmpdir(), 'prog-'));
    const ids = ['a', 'b', 'c', 'd'];
    gen(root, 'gen-0', { entry: { gen: 'gen-0', status: 'evaluated' },
      eval: { gen: 'gen-0', runs: [{ a: 'D', b: 'D', c: 'B', d: 'X' }], effs: [{ a: eff(1000, 60), b: eff(3000, 60), c: eff(2000, 120), d: eff(4000, 120) }] } });
    gen(root, 'gen-1', { entry: { gen: 'gen-1', parent: 'gen-0', status: 'rejected', reason: '带内', actual: { nodes: ['templates/solve/nodes/0'], files: ['prompts/a.md'] } },
      eval: { gen: 'gen-1', parent: 'gen-0', runs: [{ a: 'D', b: 'D', c: 'D', d: 'X' }] } });
    gen(root, 'gen-2', {});
    const p = buildProgress({ root, ids, maxGens: 9, phase: 'evaluate', cases: { done: 1, total: 4, outcomes: { a: 'D' } } });
    expect([p.maxGens, p.gen, p.phase, p.phases, p.noise]).toEqual([9, 'gen-2', 'evaluate', PHASES, 1]);
    expect(p.gens.map((g) => [g.gen, g.parent, g.status, g.nodes])).toEqual([
      ['gen-0', null, 'evaluated', 0], ['gen-1', 'gen-0', 'rejected', 1], ['gen-2', null, 'running', 0]]);
    expect(p.gens[1]!.reason).toBe('带内');
    expect(p.gens[1]!.fit).toBeGreaterThan(p.gens[0]!.fit!);          // 少一个 B、多一个 D
    expect(p.gens[1]!.delta).toBe(Number((p.gens[1]!.fit! - p.gens[0]!.fit!).toFixed(2)));
    expect(p.gens[0]!.delta).toBeNull();
    expect(p.gens[0]!.tok).toBe(2500);
    expect(p.gens[0]!.min).toBe(1.5);                                     // (60+60+120+120)/4 秒 = 90 秒
    expect(p.gens[2]!.fit).toBeNull();
    expect(p.gens[0]!.iterRel).toBe('gens/gen-0/iter/x.iter.json');
    expect(p.cases).toEqual({ done: 1, total: 4, outcomes: { a: 'D' } });
    expect(p.final).toBeNull();
    W(join(root, 'final.json'), { final: 'gen-1', iterPath: '/x' });
    expect(buildProgress({ root, ids, maxGens: 9, phase: 'done' }).final).toBe('gen-1');
  });
});

describe('writeProgress / readProgress', () => {
  it('原子写后能回读;目录不存在也能写;坏文件回读 null', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'prog-')), 'deep');
    const p: Progress = { maxGens: 3, gen: 'gen-0', phase: 'read', phases: PHASES, noise: 1, gens: [], cases: null, final: null, budget: null, test: null };
    writeProgress(p, root);
    expect(existsSync(join(root, 'progress.json'))).toBe(true);
    expect(readProgress(root)).toEqual(p);
    expect(existsSync(join(root, 'progress.json.tmp'))).toBe(false);
    writeFileSync(join(root, 'progress.json'), '{bad');
    expect(readProgress(root)).toBeNull();
  });
});
