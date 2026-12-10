import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendDecision, autoDecideEnabled, decisionComplete, decisionsSection, loadDecisions, MAX_DECISIONS } from './decisions.js';

const d = (question: string) => ({
  by: 'resumer' as const, question, options: ['A:按服务定义 + 依赖所在容器缓存', 'B:父子应用各自隔离'],
  chosen: 'A:按服务定义 + 依赖所在容器缓存', rationale: '与 NestJS / ASP.NET Core 的作用域容器一致',
});

describe('design-choice decision records (review-evidence-fit R8)', () => {
  it('switch: off by default, on for 1/true/on', () => {
    expect(autoDecideEnabled({})).toBe(false);
    expect(autoDecideEnabled({ EVO_AUTO_DECIDE: 'on' })).toBe(true);
    expect(autoDecideEnabled({ EVO_AUTO_DECIDE: '0' })).toBe(false);
  });
  it('completeness: question, ≥2 options, chosen among the options, a rationale', () => {
    expect(decisionComplete(d('请求作用域在父子应用间怎么缓存'))).toBe(true);
    expect(decisionComplete({ ...d('q'), options: ['A'] })).toBe(false);
    expect(decisionComplete({ ...d('q'), chosen: 'C' })).toBe(false);
    expect(decisionComplete({ ...d('q'), rationale: '' })).toBe(false);
    expect(decisionComplete(null)).toBe(false);
  });
  it('append, reuse for the same question, refuse past the limit; section text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dec-'));
    const r1 = await appendDecision(dir, d('请求作用域服务在父子应用同一请求内怎么缓存'));
    expect(r1).toMatchObject({ ok: true, reused: false, decision: { id: 'D1' } });
    const r2 = await appendDecision(dir, d('父子应用同一请求内请求作用域服务怎么缓存?'));
    expect(r2).toMatchObject({ ok: true, reused: true, decision: { id: 'D1' } });
    for (let k = 2; k <= MAX_DECISIONS; k++) expect((await appendDecision(dir, d(`independent${k}x question${k}y topic${k}z alpha${k}w`))).ok).toBe(true);
    const over = await appendDecision(dir, d('another distinct overflow question about logging format'));
    expect(over.ok).toBe(false);
    const all = await loadDecisions(dir);
    expect(all).toHaveLength(MAX_DECISIONS);
    expect(decisionsSection(all)).toContain('D1:请求作用域服务在父子应用同一请求内怎么缓存 → selected "A:按服务定义 + 依赖所在容器缓存"');
    expect(decisionsSection([])).toBe('');
  });
  it('unrelated questions are not merged; a corrupt file refuses appends', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dec-'));
    await appendDecision(dir, d('请求作用域服务在父子应用同一请求内怎么缓存'));
    expect((await appendDecision(dir, d('应用级服务注册时重复名字怎么处理'))).ok && (await loadDecisions(dir)).length).toBe(2);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'decisions.json'), '{broken');
    expect((await appendDecision(dir, d('完全新的问题关于日志格式输出'))).ok).toBe(false);
    expect(decisionComplete({ ...d('q'), options: ['option A', 'option B'], chosen: 'option' })).toBe(false);
  });
});
