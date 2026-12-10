// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { EvoFinalView } from '../../api/iter';
import { decisionText } from './EvoResult';

// 结果页的「为什么选它」:token / 改动量选出来的终选要明确说「质量打平」,不能读成质量提升
describe('decisionText', () => {
  const v = (final: string, decidedBy: string | null): Pick<EvoFinalView, 'final' | 'decidedBy' | 'noise'> => ({ final, decidedBy, noise: 0.1 });
  it('Chosen by tokens: says quality is tied, not improved', () => {
    expect(decisionText(v('gen-2', 'tokens'))).toBe('Quality tied (±0.1); chose the one with fewer tokens, which does not mean higher quality');
  });
  it('Chosen by fitness / val: says the gap exceeds the noise band', () => {
    expect(decisionText(v('gen-3', 'fit'))).toContain('train fitness');
    expect(decisionText(v('gen-3', 'val'))).toContain('val fitness');
  });
  it('Final pick is the seed: says there is no better candidate', () => {
    expect(decisionText(v('gen-0', null))).toBe('No candidate beat the seed; keeping seed gen-0');
    expect(decisionText(v('gen-0', 'change'))).toBe('No candidate beat the seed; keeping seed gen-0');
  });
});
