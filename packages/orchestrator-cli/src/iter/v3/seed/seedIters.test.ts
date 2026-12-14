//:v0.3 种子 iter 校验、派生边界、prompt 与 r2 逐字一致
import type { LooseJson } from '@assayer/shared';
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterV3 } from '@assayer/shared';
import { registerSeedRunners, renderUpstream } from './runners.js';
import { registerSweEvaluator } from './evaluator.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const SEED = join(ROOT, 'iters/v3/seed');
const R2 = join(ROOT, '..', '.reference-iters', 'iters');
const load = (f: string): Record<string, unknown> => JSON.parse(readFileSync(join(SEED, f), 'utf8'));
beforeAll(() => {
  registerSeedRunners(); registerSweEvaluator();
  iterV3.registerExecTier('shell', { bash: 'all' }); iterV3.registerExecTier('sandbox-docker', { bash: ['evo-docker'] });
});
const opts = () => ({ baseDir: SEED, requireRegistered: true, categoryOf: iterV3.runCategoryOf, execTierKnown: (n: string) => !!iterV3.resolveExecTier(n) });
const FILES = ['seed-min.iter.json', 'seed-1a.iter.json', 'seed-gen4.iter.json', 'seed-gen9.iter.json'];

/** r2 nodeOps.claimPromptForRole 原样复刻(对照用) */
function r2Prompt(role: string | undefined, problem: string): string {
  const r = role?.trim();
  if (r?.startsWith('[[RAW]]')) { const body = r.slice('[[RAW]]'.length).trim(); return [body, '# 问题描述\n' + problem].filter(Boolean).join('\n\n'); }
  const promptText = r ? `# 角色 / 提示词\n${r}` : '';
  return [promptText, '# 任务\n按下面的问题描述修改代码库源文件使其满足要求;只改源码,不改测试,不联网。', '# 问题描述\n' + problem].filter(Boolean).join('\n\n');
}

describe('v0.3 种子 iter', () => {
  it.each(FILES)('%s 运行前校验通过(runner / 执行档都已注册,prompt 文件可读)', (f) => {
    const r = iterV3.validateV3Iter(load(f), opts());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('派生边界:改外壳 / budget / evaluator 被拒,改 solve 内节点或 prompt 文件放行', () => {
    const base = iterV3.validateV3Iter(load('seed-gen4.iter.json'), opts());
    const derive = (mut: (x: Record<string, LooseJson>) => void, files?: Record<string, string>) => {
      const d = JSON.parse(JSON.stringify(load('seed-gen4.iter.json')));
      d.lineage = { parentId: base.iter!.meta.id, parentVersion: '1', parentHash: iterV3.v3IterHash(base.iter!, base.fileHashes!) };
      mut(d);
      const v = iterV3.validateV3Iter(d, { ...opts() });
      if (!v.ok) throw new Error(v.errors.map((e) => `${e.path} ${e.message}`).join('; '));
      return iterV3.checkDerivationV3(base.iter!, base.fileHashes!, v.iter!, { ...v.fileHashes!, ...(files ?? {}) });
    };
    expect(derive((d) => { d.iterator.graph.nodes[3]!.impl = 'registry://run/seed-gate'; }).ok).toBe(false);          // 外壳的 audit 换掉
    expect(derive((d) => { d.budget.caps.wallClockSec = 99999; }).ok).toBe(false);
    expect(derive((d) => { d.evaluator.kind = 'judge'; }).ok).toBe(false);
    expect(derive((d) => { d.iterator.templates.solve.nodes[3].on.fail.limit = 4; }).ok).toBe(true);           // solve 内回边 limit
    expect(derive((d) => { d.iterator.templates.solve.nodes[0].policy = { capabilities: { exec: true } }; }).ok).toBe(true);
    expect(derive(() => {}, { 'file:prompts/gen4-verify.md': 'f'.repeat(64) }).ok).toBe(true);                 // 改 prompt 文件
  });

  it('seed-1a (single-agent seed): solve has a single agent node; solve and the prompt are editable, the outer probe / leak audit and the budget are not', () => {
    const raw = load('seed-1a.iter.json') as { iterator: { templates: { solve: { nodes: Array<{ id: string; next?: unknown }> } } }; governance: { hardPrereqs: string[] } };
    const tpl = raw.iterator.templates.solve;
    expect(tpl.nodes.map((n) => n.id)).toEqual(['modify']);
    expect(tpl.nodes[0]!.next).toBe('return');   // 做完即返回:没有门禁,放不放出只看 agent 自己有没有正常结束
    expect(raw.governance.hardPrereqs).toEqual([]);
    const base = iterV3.validateV3Iter(raw, opts());
    // the parts of the raw seed file that the mutations below touch
    type RawSeed = { iterator: { templates: { solve: { nodes: Record<string, unknown>[] } }; graph: { nodes: Record<string, unknown>[] } }; budget: { caps: Record<string, unknown> } };
    const derive = (mut: (x: RawSeed) => void, files?: Record<string, string>) => {
      const d = JSON.parse(JSON.stringify(raw)); mut(d);
      d.lineage = { parentId: base.iter!.meta.id, parentVersion: '1', parentHash: iterV3.v3IterHash(base.iter!, base.fileHashes!) };
      const v = iterV3.validateV3Iter(d, { ...opts() });
      if (!v.ok) throw new Error(v.errors.map((e) => `${e.path} ${e.message}`).join('; '));
      return iterV3.checkDerivationV3(base.iter!, base.fileHashes!, v.iter!, { ...v.fileHashes!, ...(files ?? {}) });
    };
    expect(derive((d) => { d.iterator.templates.solve.nodes.push({ id: 'verify', kind: 'agent', backend: 'llm', prompt: { template: 'Check' } }); d.iterator.templates.solve.nodes[0]!.next = { to: 'verify' }; }).ok).toBe(true);   // 进化出的验证步骤
    expect(derive((d) => { d.iterator.graph.nodes[3]!.impl = 'registry://run/seed-gate'; }).ok).toBe(false);          // 外壳的泄漏审计换掉
    expect(derive((d) => { d.iterator.graph.nodes[2]!.next = 'done'; }).ok).toBe(false);                 // 跳过外壳的泄漏审计
    expect(derive((d) => { d.budget.caps.wallClockSec = 99999; }).ok).toBe(false);
    expect(derive(() => {}, { 'file:prompts/gen0-modify.md': 'f'.repeat(64) }).ok).toBe(true);
  });

  // 对照源是本机的参考检出目录;别的机器上没有就跳过(r2equiv.test.ts 的夹具已固化了同样的对照)
    it.skip('prompt 与上游拼法逐字一致(对照源是另一工作树,本仓库不含)', () => {
    const P = '问题 {{不是模板}}\n第二行';
    const cases: Array<[string, string, string, boolean]> = [
      ['seed-min.iter.json', 'modify', 'gen0-modify.md', false],
      ['seed-verify-decoupled.iter.json', 'modify', 'gen4-modify.md', false],
      ['seed-verify-decoupled.iter.json', 'verify', 'gen4-verify.md', false],
      ['seed-gen9-spec.iter.json', 'spec', 'gen9-spec.md', false],
      ['seed-gen9-spec.iter.json', 'modify', 'gen9-modify.md', true],
      ['seed-gen9-spec.iter.json', 'verify', 'gen9-verify.md', true],
    ];
    for (const [r2f, id, pf, withUp] of cases) {
      const role = (JSON.parse(readFileSync(join(R2, r2f), 'utf8')).iterator.graph.nodes as Array<{ id: string; role?: string }>).find((n) => n.id === id)!.role;
      const tpl = readFileSync(join(SEED, 'prompts', pf), 'utf8');
      expect(iterV3.renderTemplate(tpl, { problem: P }), pf).toBe(r2Prompt(role, P));
      if (withUp) {
        const block = renderUpstream([{ from: 'verify', conclusion: 'fail: 漏了分支' }]);
        expect(iterV3.renderTemplate(tpl, { problem: P, upstream: block })).toBe(`${r2Prompt(role, P)}\n\n${block}`);
      }
    }
  });
});
