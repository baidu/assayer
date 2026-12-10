import { describe, expect, it } from 'vitest';
import { resolveStability, registerStability, type StabilityRunner, type StabilityAttempt } from './stability.js';

// 稳定性层:系统库 watchdog-rotate = 模型链轮换 + infra 失败兜底(质量失败交回 gate)。
describe('stability: watchdog-rotate', () => {
  const sr = (): StabilityRunner => { const r = resolveStability('registry://stability/watchdog-rotate'); if (!r) throw new Error('未注册'); return r; };

  it('首个非 infra 结果直接返回,不多试', async () => {
    const seen: string[] = [];
    const out = await sr().run<string>(
      (a: StabilityAttempt) => { seen.push(a.model); return Promise.resolve(`ok-${a.model}`); },
      (r) => r.startsWith('infra'),
      { chain: ['m1', 'm2', 'm3'], perModel: 2, total: 6 },
    );
    expect(out).toBe('ok-m1');
    expect(seen).toEqual(['m1']);        // 第一次就非 infra → 停
  });

  it('infra 失败则沿链轮换,返回首个非 infra', async () => {
    const seen: string[] = [];
    const out = await sr().run<string>(
      (a: StabilityAttempt) => { seen.push(`${a.model}#${a.perModelAttempt}`); return Promise.resolve(a.model === 'm2' ? 'good' : 'infra'); },
      (r) => r === 'infra',
      { chain: ['m1', 'm2', 'm3'], perModel: 2, total: 6 },
    );
    expect(out).toBe('good');
    // m1 两次(perModel=2)都 infra → 换 m2 第一次 good
    expect(seen).toEqual(['m1#1', 'm1#2', 'm2#1']);
  });

  it('全 infra:耗尽 derivePerModelAttempts 次数后返回最后一个结果', async () => {
    let n = 0;
    const out = await sr().run<string>(
      () => { n++; return Promise.resolve('infra'); },
      (r) => r === 'infra',
      { chain: ['m1', 'm2'], perModel: 2, total: 3 },   // 合计 min(3, 2*2)=3 次
    );
    expect(out).toBe('infra');
    expect(n).toBe(3);
  });

  it('抛错也算 infra,继续轮换;最终无结果则抛', async () => {
    await expect(sr().run<string>(
      () => Promise.reject(new Error('boom')),
      () => false,
      { chain: ['m1'], perModel: 1, total: 1 },
    )).rejects.toThrow('boom');
  });

  it('可注册自带实现(自带优先/覆盖)', async () => {
    registerStability('registry://stability/test-noop', { run: async (call) => call({ model: 'x', attempt: 1, perModelAttempt: 1 }) });
    const r = resolveStability('registry://stability/test-noop');
    expect(r).toBeTruthy();
    expect(await r!.run<string>(() => Promise.resolve('z'), () => false, { chain: ['x'], perModel: 1, total: 1 })).toBe('z');
  });
});
