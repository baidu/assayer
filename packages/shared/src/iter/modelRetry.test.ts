import { describe, expect, it } from 'vitest';
import { derivePerModelAttempts, totalModelAttempts } from './modelRetry.js';

// iter 只写 perModel(单模型上限)+ total(整链合计上限);系统据"两者都满足"算每个模型试几次。
describe('derivePerModelAttempts:单模型上限 + 整链合计上限 → 每模型次数', () => {
  it('total 够摊:每个模型拿满 perModel', () => {
    expect(derivePerModelAttempts(2, 6, 3)).toEqual([2, 2, 2]);
    expect(totalModelAttempts(2, 6, 3)).toBe(6);
  });
  it('total 不够摊:按链顺序摊到用完,尾部模型分不到', () => {
    expect(derivePerModelAttempts(2, 3, 3)).toEqual([2, 1]);   // 2+1=3=total,第 3 个模型 0 次
    expect(totalModelAttempts(2, 3, 3)).toBe(3);
  });
  it('链比 total 还长:合计被 perModel*chainLen 以及 total 双重夹住', () => {
    expect(derivePerModelAttempts(2, 100, 2)).toEqual([2, 2]);  // perModel*chainLen=4 < total
    expect(totalModelAttempts(2, 100, 2)).toBe(4);
  });
});
