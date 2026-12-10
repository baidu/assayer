import { describe, expect, it } from 'vitest';
import { foldSteps } from './steps.js';

const L = (...rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const HEAD = { t: 'graph', nodes: [{ id: 'produce', kind: 'agent' }, { id: 'selfCheck', kind: 'run' }, { id: 'judge', kind: 'run' }, { id: 'budget', kind: 'check' }] };
const enter = (path: string, kind = 'run'): unknown => ({ t: 'enter', path, node: path.split('/').at(-1), kind });
const exit = (path: string, route = 'to:x'): unknown => ({ t: 'exit', path, node: path.split('/').at(-1), route });

describe('foldSteps', () => {
  it('No graph header / empty file → null', () => {
    expect(foldSteps('')).toBeNull();
    expect(foldSteps(L(enter('produce')))).toBeNull();
  });
  it('Running: exited nodes are done, the current node is running, the rest pending', () => {
    const s = foldSteps(L(HEAD, enter('produce', 'agent'), exit('produce', 'to:selfCheck'), enter('selfCheck')))!;
    expect(s.current).toBe('selfCheck');
    expect(s.ended).toBe(false);
    expect(s.nodes.map((n) => n.state)).toEqual(['done', 'running', 'pending', 'pending']);
    expect(s.nodes[0]).toMatchObject({ visits: 1, lastRoute: 'to:selfCheck' });
  });
  it('Re-entering via a back edge accumulates visits', () => {
    const s = foldSteps(L(HEAD, enter('produce'), exit('produce'), enter('selfCheck'), exit('selfCheck', 'to:produce'), enter('produce')))!;
    expect(s.nodes[0]).toMatchObject({ state: 'running', visits: 2 });
    expect(s.current).toBe('produce');
  });
  it('Nodes inside a subgraph are attributed to the top-level node and not counted as extra visits', () => {
    const s = foldSteps(L(HEAD, enter('produce', 'subgraph'), enter('produce/a'), exit('produce/a'), enter('produce/b')))!;
    expect(s.nodes[0]).toMatchObject({ state: 'running', visits: 1 });
    expect(s.current).toBe('produce');
    expect(s.nodes).toHaveLength(4);
  });
  it('end released=true: nothing running, current cleared', () => {
    const s = foldSteps(L(HEAD, enter('produce'), exit('produce'), enter('judge'), exit('judge'), { t: 'end', released: true, terminal: 'done' }))!;
    expect(s).toMatchObject({ ended: true, released: true, current: null });
    expect(s.nodes.map((n) => n.state)).toEqual(['done', 'pending', 'done', 'pending']);
  });
  it('end released=false: the last node entered is marked failed', () => {
    const s = foldSteps(L(HEAD, enter('produce'), exit('produce'), enter('budget', 'check'), exit('budget', 'escalate'), { t: 'end', released: false, terminal: 'human' }))!;
    expect(s.nodes.find((n) => n.id === 'budget')!.state).toBe('failed');
    expect(s.terminal).toBe('human');
  });
  it('A trailing partial line (still being written) is skipped', () => {
    const s = foldSteps(L(HEAD, enter('produce')) + '{"t":"exit","pa')!;
    expect(s.current).toBe('produce');
  });
});

describe('foldSteps · timing and execution order (console-polish 12.1)', () => {
  const T = (s: number): string => new Date(Date.UTC(2026, 11, 3, 12, 0, s)).toISOString();
  const row = (o: Record<string, unknown>, s: number): string => JSON.stringify({ ...o, at: T(s) });
  it('Node enter / exit times and accumulated duration; execution order of top level and subgraphs; run start and end', () => {
    const text = [
      row({ t: 'graph', nodes: [{ id: 'a', kind: 'run' }, { id: 'm', kind: 'subgraph' }] }, 0),
      row({ t: 'enter', path: 'a' }, 0), row({ t: 'exit', path: 'a', route: 'to:m' }, 5),
      row({ t: 'enter', path: 'm' }, 5), row({ t: 'enter', path: 'm/x' }, 5), row({ t: 'exit', path: 'm/x' }, 7),
      row({ t: 'enter', path: 'm/g' }, 7), row({ t: 'exit', path: 'm/g' }, 8), row({ t: 'enter', path: 'm/x' }, 8),
    ].join('\n');
    const s = foldSteps(text)!;
    expect(s.startedAt).toBe(Date.parse(T(0)));
    expect(s.trace).toEqual(['a', 'm']);
    const a = s.nodes[0]!; const m = s.nodes[1]!;
    expect([a.ms, a.exitedAt]).toEqual([5000, Date.parse(T(5))]);
    expect([m.state, m.visits, m.enteredAt]).toEqual(['running', 1, Date.parse(T(5))]);
    expect(m.subTrace).toEqual(['x', 'g', 'x']);
    expect(m.subs).toEqual([{ id: 'x', state: 'running', visits: 2 }, { id: 'g', state: 'done', visits: 1 }]);
    const done = foldSteps(`${text}\n${row({ t: 'end', released: true }, 9)}`)!;
    expect(done.endedAt).toBe(Date.parse(T(9)));
    expect(done.nodes[1]!.subs!.every((x) => x.state === 'done')).toBe(true);
  });
});
