import { describe, expect, it } from 'vitest';
import { gapText, stepWindow, type WinNode } from './stepWindow';

const mk = (ids: string[], done: number, running = -1): WinNode[] =>
  ids.map((id, i) => ({ id, state: i === running ? 'running' : i < done ? 'done' : 'pending', visits: i < done || i === running ? 1 : 0 }));
const shape = (xs: ReturnType<typeof stepWindow>): string[] => xs.map((x) => (x.t === 'gap' ? `…${x.ids.length}` : `${x.node.id}${x.next ? `(${x.next})` : ''}`));

describe('stepWindow', () => {
  const ids = ['A', 'B', 'C', 'D', 'V', 'E', 'F', 'G', 'H', 'L', 'M', 'N'];

  it('Not over the threshold: everything is shown (outgoing edges still tagged)', () => {
    const n = mk(['a', 'b', 'c'], 1, 1);
    expect(shape(stepWindow(n, ['a', 'b'], 'b', [{ to: 'c' }]))).toEqual(['a', 'b', 'c(forward)']);
  });

  it('Linear: last 2 steps + current + next; both ends collapse into gaps', () => {
    const n = mk(ids, 5, 5);
    const w = stepWindow(n, ['A', 'B', 'C', 'D', 'V', 'E'], 'E', [{ to: 'F' }]);
    expect(shape(w)).toEqual(['…3', 'D', 'V', 'E', 'F(forward)', '…5']);
    expect(gapText(w[0] as { done: number; pending: number })).toBe('…3 steps done');
    expect(gapText(w[5] as { done: number; pending: number })).toBe('…5 more steps');
  });

  it('With back edges: nodes to return to on failure are kept even if earlier, tagged back; the most recently run ones are taken in execution order', () => {
    const n = mk(ids, 4, 4);
    // 修改(A)→ 门禁 B C D 逐个过,V 没过退回 A:当前 V,出边 A(回边)与 E
    const w = stepWindow(n, ['A', 'B', 'C', 'D', 'V'], 'V', [{ to: 'E' }, { to: 'A', back: true }]);
    expect(shape(w)).toEqual(['A(back)', '…1', 'C', 'D', 'V', 'E(forward)', '…6']);
  });

  it('Re-entered nodes are drawn once; recently run nodes are deduped by trace', () => {
    const n = mk(ids, 3, 0).map((x) => (x.id === 'A' ? { ...x, visits: 3 } : x));
    const w = stepWindow(n, ['A', 'B', 'C', 'A', 'B', 'C', 'A'], 'A', [{ to: 'B' }]);
    expect(shape(w)).toEqual(['A', 'B(forward)', 'C', '…9']);
    expect((w[0] as { node: WinNode }).node.visits).toBe(3);
  });

  it('Not started: the first max-1 steps + a gap; finished: the last few steps run', () => {
    expect(shape(stepWindow(mk(ids, 0), [], null, []))).toEqual(['A', 'B', 'C', 'D', 'V', 'E', '…6']);
    expect(shape(stepWindow(mk(ids, 12), ids, null, []))).toEqual(['…9', 'L', 'M', 'N']);
  });

  it('Gap that mixes done and not-yet-reached steps', () => {
    expect(gapText({ done: 2, pending: 1 })).toBe('…3 more steps');
  });
});
