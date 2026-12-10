import { describe, it, expect, afterEach } from 'vitest';
import { withRunSwitches, sw, runEnv, inRunScope } from './runSwitches.js';

afterEach(() => { delete process.env.EVO_T_A; delete process.env.EVO_T_B; delete process.env.EVO_T_HOST; });

describe('运行作用域开关', () => {
  it('作用域外读 process.env;作用域内声明过的开关只读 iter 配置', async () => {
    process.env.EVO_T_A = 'env'; process.env.EVO_T_B = 'envB'; process.env.EVO_T_HOST = 'h';
    expect(sw('EVO_T_A')).toBe('env'); expect(inRunScope()).toBe(false);
    await withRunSwitches({ EVO_T_A: 1, EVO_T_B: null }, async () => {
      expect(inRunScope()).toBe(true);
      expect(sw('EVO_T_A')).toBe('1');
      expect(sw('EVO_T_B')).toBeUndefined();          // 声明了但没给值 → 模块默认,不回落到 env
      expect(sw('EVO_T_HOST')).toBe('h');             // 没声明的(宿主类)照旧读 env
      const e = runEnv();
      expect([e.EVO_T_A, e.EVO_T_B, e.EVO_T_HOST]).toEqual(['1', undefined, 'h']);
      expect('EVO_T_B' in e).toBe(false);
    });
    expect(sw('EVO_T_A')).toBe('env');
  });
  it('并发两个作用域互不串,跨 await 保持', async () => {
    const run = (v: string) => withRunSwitches({ EVO_T_A: v }, async () => {
      const a = sw('EVO_T_A'); await new Promise((r) => setTimeout(r, 5)); return [a, sw('EVO_T_A')];
    });
    expect(await Promise.all([run('x'), run('y')])).toEqual([['x', 'x'], ['y', 'y']]);
  });
  it('嵌套:内层覆盖外层', async () => {
    await withRunSwitches({ EVO_T_A: 'out' }, async () => {
      await withRunSwitches({ EVO_T_A: 'in' }, async () => { expect(sw('EVO_T_A')).toBe('in'); });
      expect(sw('EVO_T_A')).toBe('out');
    });
  });
});
