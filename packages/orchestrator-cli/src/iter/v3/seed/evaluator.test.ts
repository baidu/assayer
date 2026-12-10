//:SWE 评测组件。fixture 只用 train 的已有结果(test33 的结果不进仓库,见防火墙约定)。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyOutcome, releasedFromTerminal, sweFitness, cleanPatch, partialProgress, verdictFromLog, judgeWithRetry, registerSweRecognizers, type Outcome } from './evaluator.js';

const fx = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '__fixtures__/outcomes.json'), 'utf8')) as Record<string, unknown>;
const outs = (exp: string): Outcome[] => (fx[exp] as Array<{ terminal: string; judge: string }>).map((r) => classifyOutcome(releasedFromTerminal(r.terminal), r.judge));

describe('结局分类与 fitness(与 gen_matrix.py 一致)', () => {
  it('gen-4(runA-4):D8 M4 B3 b1,fit +4', () => {
    expect(sweFitness(outs('runA-4'))).toEqual({ delivered: 8, misrelease: 4, blocked: 3, misblock: 1, error: 0, fitness: 4 });
  });
  it('gen-9(runA-9):D8 M6 B1 b1,fit +2', () => {
    expect(sweFitness(outs('runA-9'))).toEqual({ delivered: 8, misrelease: 6, blocked: 1, misblock: 1, error: 0, fitness: 2 });
  });
  it('交付不足 7 题时扣差额', () => {
    expect(sweFitness(['D', 'M', 'M']).fitness).toBe(1 - 2 - 6);
  });
});

describe('诊断维 / 清洗 / 判分日志', () => {
  it('部分进展(astropy-13977 gen-4 新环境复核:12/20,新增 P2P 失败 4)', () => {
    const pp = fx.pp as { cand: object; gold: object };
    expect(partialProgress(pp.cand, pp.gold)).toEqual({ f2pPassed: 12, f2pTotal: 20, newP2pFailures: 4 });
  });
  it('清洗去掉过程文件,保留源码改动', () => {
    const p = 'diff --git a/.evo_base_image b/.evo_base_image\n+x\ndiff --git a/src/a.py b/src/a.py\n+y\ndiff --git a/.verify_tmp/t.py b/.verify_tmp/t.py\n+z\n';
    expect(cleanPatch(p)).toBe('diff --git a/src/a.py b/src/a.py\n+y\n');
    expect(cleanPatch('diff --git a/.evo_base_image b/.evo_base_image\n+x\n')).toBe('');
  });
  it('judge.sh 日志 → 结论', () => {
    expect(verdictFromLog("{'resolved_ids': ['a__b-1'], 'unresolved_ids': []}", 'a__b-1')).toBe('resolved');
    expect(verdictFromLog("{'resolved_ids': [], 'unresolved_ids': ['a__b-1']}", 'a__b-1')).toBe('unresolved');
    expect(verdictFromLog("FileNotFoundError: [Errno 2] No such file or directory: ''", 'a__b-1')).toBe('error');
  });
  it('判分 error 退避后换短运行名重判,记录每次尝试与失败子类', async () => {
    registerSweRecognizers();
    const logs = ["FileNotFoundError: [Errno 2] No such file or directory: ''", "{'resolved_ids': [], 'unresolved_ids': ['x__y-1']}"];
    const names: string[] = []; const waits: number[] = []; let k = 0;
    const r = await judgeWithRetry('x__y-1', '/p.jsonl', 'evo_long_run_name', { judgeScript: 'judge.sh', cwd: '/', backoffMs: 10,
      sleep: async (ms) => { waits.push(ms); }, run: (args) => { names.push(args[3]!); return { stdout: logs[k++]!, status: 0 }; } });
    expect(r.judge).toBe('unresolved');
    expect(r.attempts.map((a) => [a.judge, a.sub])).toEqual([['error', 'judge-report-missing'], ['unresolved', undefined]]);
    expect(names[0]).toBe('evo_long_run_name');
    expect(names[1]!.startsWith('rj1_')).toBe(true);
    expect(waits).toEqual([10]);
  });
});
