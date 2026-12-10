import { describe, it, expect } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHarnessEvaluate, readCase } from './runTouchstone.js';

describe('启动器读每题结局', () => {
  it('放出 × 判分 → 结局;没跑出来 → B', () => {
    const d = mkdtempSync(join(tmpdir(), 'case-'));
    try {
      expect(readCase(d).outcome).toBe('B');
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify({ result: { terminal: 'gate' } }));
      writeFileSync(join(d, 'judgeA.result'), 'unresolved\n');
      expect(readCase(d).outcome).toBe('M');
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify({ result: { terminal: 'loop rework 上限 3 耗尽 @solve/vcheck' } }));
      writeFileSync(join(d, 'judgeA.result'), 'resolved\n');
      expect(readCase(d).outcome).toBe('b');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('通道故障结束的题记 X 并重跑一次(handoff-residuals 6)', () => {
  const infraSummary = { released: false, result: { terminal: 'loop redo 上限 3 耗尽 @solve/gate', trace: [{ node: 'modify', kind: 'agent', status: 'ok' }, { node: 'gate', kind: 'check' }, { node: 'modify', kind: 'agent', status: 'infra' }, { node: 'gate', kind: 'check' }] } };
  it('没放出且最后一个 agent 步骤是 infra → X;中间有过 infra 但最后成功的照旧', () => {
    const d = mkdtempSync(join(tmpdir(), 'case-'));
    try {
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify(infraSummary));
      writeFileSync(join(d, 'judgeA.result'), 'error\n');
      expect(readCase(d).outcome).toBe('X');
      const later = { released: false, result: { terminal: 'loop redo 上限 3 耗尽', trace: [{ kind: 'agent', status: 'infra' }, { kind: 'agent', status: 'ok' }] } };
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify(later));
      writeFileSync(join(d, 'judgeA.result'), 'unresolved\n');
      expect(readCase(d).outcome).toBe('B');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('评测一批后把 X 重跑一次:重跑成功的替换(证据目录换成 _rx),仍是 X 的保留', async () => {
    const h = mkdtempSync(join(tmpdir(), 'harness-'));
    try {
      mkdirSync(join(h, 'scripts'));
      // 假 batch.sh:按题号决定结局;a 首跑 infra、重跑交付;b 两次都 infra;c 直接交付
      writeFileSync(join(h, 'scripts/batch.sh'), `#!/usr/bin/env bash
id=$(head -1 "$2"); d="out/$EVO_EXP/$id"; mkdir -p "$d"
case "$id:$EVO_EXP" in
  a:*_rx|c:*) echo '{"released":true,"result":{"terminal":"gate","trace":[{"kind":"agent","status":"ok"}]}}' > "$d/seed_summary.json"; echo resolved > "$d/judgeA.result";;
  *) echo '${JSON.stringify(infraSummary)}' > "$d/seed_summary.json"; echo error > "$d/judgeA.result";;
esac
`);
      chmodSync(join(h, 'scripts/batch.sh'), 0o755);
      const seen: string[] = [];
      const ev = makeHarnessEvaluate({ runId: 't', harness: h, conc: 3, tail: 0 } as never, { onCase: (id, o) => seen.push(`${id}:${o}`) });
      const r = await ev('/x/seed.iter.json', ['a', 'b', 'c'], 'gen_1_r1');
      expect([r.a!.outcome, r.b!.outcome, r.c!.outcome]).toEqual(['D', 'X', 'D']);
      expect(r.a!.evidenceDir).toBe(join(h, 'out', 't_gen_1_r1_rx', 'a'));
      expect(r.b!.evidenceDir).toBe(join(h, 'out', 't_gen_1_r1', 'b'));
      expect(seen.sort()).toEqual(['a:X', 'b:X', 'c:D']);   // 重跑不重复报进度
    } finally { rmSync(h, { recursive: true, force: true }); }
  });
});

describe('超时未收敛结束的题不记 X、不整题重跑', () => {
  const trace = [{ node: 'modify', kind: 'agent', status: 'infra' }, { node: 'gate', kind: 'check' }, { node: 'modify', kind: 'agent', status: 'infra' }, { node: 'gate', kind: 'check' }];
  const summary = (nonConverged?: { calls: number; sec: number; last: boolean }) => ({ released: false, result: { terminal: 'loop redo 上限 3 耗尽 @solve/gate', trace },
    efficiency: { wallSec: 12000, tokens: null, byNode: { modify: { calls: 4, tokens: null } }, ...(nonConverged ? { nonConverged } : {}) } });
  it('最后一步 infra 且最后一次会话调用是未收敛 → B;last 为 false 或没有该字段 → 仍是 X', () => {
    const d = mkdtempSync(join(tmpdir(), 'case-'));
    try {
      writeFileSync(join(d, 'judgeA.result'), 'error\n');
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify(summary({ calls: 8, sec: 12000, last: true })));
      const r = readCase(d);
      expect(r.outcome).toBe('B'); expect(r.efficiency?.nonConverged).toEqual({ calls: 8, sec: 12000, last: true });
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify(summary({ calls: 3, sec: 4500, last: false })));
      expect(readCase(d).outcome).toBe('X');
      writeFileSync(join(d, 'seed_summary.json'), JSON.stringify(summary()));
      expect(readCase(d).outcome).toBe('X');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('评测一批:未收敛的题记 B、不进重跑名单;同批的通道故障题照旧重跑', async () => {
    const h = mkdtempSync(join(tmpdir(), 'harness-'));
    try {
      mkdirSync(join(h, 'scripts'));
      // 假 batch.sh:n 超时未收敛;x 通道故障(两次都是);c 交付
      writeFileSync(join(h, 'scripts/batch.sh'), `#!/usr/bin/env bash
id=$(head -1 "$2"); d="out/$EVO_EXP/$id"; mkdir -p "$d"
case "$id" in
  n) echo '${JSON.stringify(summary({ calls: 8, sec: 12000, last: true }))}' > "$d/seed_summary.json"; echo error > "$d/judgeA.result";;
  x) echo '${JSON.stringify(summary())}' > "$d/seed_summary.json"; echo error > "$d/judgeA.result";;
  *) echo '{"released":true,"result":{"terminal":"gate","trace":[{"kind":"agent","status":"ok"}]}}' > "$d/seed_summary.json"; echo resolved > "$d/judgeA.result";;
esac
`);
      chmodSync(join(h, 'scripts/batch.sh'), 0o755);
      const ev = makeHarnessEvaluate({ runId: 't', harness: h, conc: 3, tail: 0 } as never);
      const r = await ev('/x/seed.iter.json', ['n', 'x', 'c'], 'val_gen_0_r1');
      expect([r.n!.outcome, r.x!.outcome, r.c!.outcome]).toEqual(['B', 'X', 'D']);
      expect(r.n!.evidenceDir).toBe(join(h, 'out', 't_val_gen_0_r1', 'n'));
      expect(existsSync(join(h, 'out', 't_val_gen_0_r1_rx', 'x'))).toBe(true);
      expect(existsSync(join(h, 'out', 't_val_gen_0_r1_rx', 'n'))).toBe(false);
      // 只有未收敛题时根本不起重跑
      const r2 = await ev('/x/seed.iter.json', ['n', 'c'], 'val_gen_1_r1');
      expect([r2.n!.outcome, r2.c!.outcome]).toEqual(['B', 'D']);
      expect(existsSync(join(h, 'out', 't_val_gen_1_r1_rx'))).toBe(false);
    } finally { rmSync(h, { recursive: true, force: true }); }
  });
});
