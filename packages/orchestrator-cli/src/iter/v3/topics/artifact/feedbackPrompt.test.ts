// 制品 / 修图种子的 produce 提示词:打回意见每条只出现一次(之前外层又套了一层 {{#feedback}},N 条意见会把标题与列表重复 N 遍)。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderTemplate } from '@assayer/shared/iter/v3/agent.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../../..');
const PROMPTS = ['iters/v3/topics/image/prompts/produce.md', 'iters/v3/image-seed/prompts/produce.md', 'iters/v3/topics/artifact/prompts/produce.md', 'iters/v3/ppt-seed/prompts/produce.md', 'iters/v3/ppt-evolved/prompts/produce.md'];
const HEAD = '## 上一版被评审打回';

describe('produce 提示词的打回意见', () => {
  for (const rel of PROMPTS) {
    const t = readFileSync(join(ROOT, rel), 'utf8');
    it(`${rel}:两条意见各出现一次、标题一次;没有意见时整节不出现`, () => {
      const out = renderTemplate(t, { feedback: ['边缘有白边', '亮度过高'], goal: 'g', case: { image: 'a.png', workDir: '/w' } });
      expect(out.split(HEAD).length - 1).toBe(1);
      expect(out.split('- 边缘有白边').length - 1).toBe(1);
      expect(out.split('- 亮度过高').length - 1).toBe(1);
      expect(renderTemplate(t, { feedback: [], goal: 'g', case: {} })).not.toContain(HEAD);
    });
  }
});
