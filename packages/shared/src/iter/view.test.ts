import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { v3GraphView, v3LoopSteps } from './view.js';
import type { V3Graph } from './v3/schema.js';

// The image seed shipped with the repository: an agent node, two run nodes, three checks and one store node,
// with a back edge from the budget check to the producing node.
const seed = JSON.parse(readFileSync(fileURLToPath(new URL('../../../../iters/v3/image-seed/image-seed.iter.json', import.meta.url)), 'utf8')) as {
  iterator: { graph: V3Graph };
};

describe('views of the graph the runtime executes', () => {
  const g = seed.iterator.graph;

  it('lists the steps the runtime records, without the store node', () => {
    const steps = v3LoopSteps(g);
    expect(steps.map((s) => s.id)).toEqual(['produce', 'selfCheck', 'selfGate', 'judge', 'scoreGate', 'budget']);
    expect(steps.map((s) => s.note)).toEqual(['agent', 'Run', 'Check', 'Run', 'Check', 'Check']);
  });

  it('keeps the store node in the graph and draws the routes between the nodes', () => {
    const view = v3GraphView(g);
    expect(view.nodes.map((n) => n.id)).toEqual(['tries', 'produce', 'selfCheck', 'selfGate', 'judge', 'scoreGate', 'budget']);
    expect(view.nodes.every((n) => n.parent === null)).toBe(true);
    const edge = (from: string, label: string) => view.edges.find((e) => e.from === from && e.label === label);
    expect(edge('produce', 'next')).toMatchObject({ to: 'selfCheck', kind: 'to' });
    expect(edge('selfGate', 'bad')).toMatchObject({ to: 'budget', kind: 'to' });
    expect(edge('scoreGate', 'pass')).toMatchObject({ to: '∎done', kind: 'done' });
    expect(edge('budget', 'under')).toMatchObject({ to: 'produce', kind: 'to', loop: 'retry' });
    expect(edge('budget', 'over')).toMatchObject({ kind: 'escalate' });
    // the store node has no outgoing route
    expect(view.edges.some((e) => e.from === 'tries')).toBe(false);
  });
});
