import { describe, it, expect } from 'vitest';
import { parseCases, parseGoTestJson, parseJUnitXml, parseTap, parsePytestVerbose, failFingerprint } from './caseParse.js';

describe('parseGoTestJson', () => {
  it('取叶子用例;skip 视为通过(不算回退)', () => {
    const out = [
      '{"Action":"run","Test":"TestA","Package":"p"}',
      '{"Action":"pass","Test":"TestA","Package":"p"}',
      '{"Action":"fail","Test":"TestB","Package":"p"}',
      '{"Action":"skip","Test":"TestC","Package":"p"}',
      '{"Action":"fail","Package":"p"}',
    ].join('\n');
    expect(parseGoTestJson(out)).toEqual([
      { name: 'p::TestA', pass: true }, { name: 'p::TestB', pass: false }, { name: 'p::TestC', pass: true },
    ]);
  });
  it('无 JSON 行 → null', () => {
    expect(parseGoTestJson('ok  p  0.1s')).toBeNull();
  });
});

describe('parseJUnitXml', () => {
  it('failure/error 判失败;skipped 判通过;自闭合 testcase 判通过', () => {
    const xml = `<testsuite name="s">
      <testcase classname="t.A" name="a"/>
      <testcase classname="t.A" name="b"><failure message="x">boom</failure></testcase>
      <testcase classname="t.B" name="c"><error>err</error></testcase>
      <testcase classname="t.B" name="d"><skipped/></testcase>
    </testsuite>`;
    expect(parseJUnitXml(xml)).toEqual([
      { name: 't.A::a', pass: true }, { name: 't.A::b', pass: false },
      { name: 't.B::c', pass: false }, { name: 't.B::d', pass: true },
    ]);
  });
  it('非 XML → null', () => expect(parseJUnitXml('PASS')).toBeNull());
});

describe('parseTap', () => {
  it('not ok 判失败;SKIP 视为通过', () => {
    expect(parseTap('ok 1 - alpha\nnot ok 2 - beta\nnot ok 3 - gamma # SKIP')).toEqual([
      { name: 'alpha', pass: true }, { name: 'beta', pass: false }, { name: 'gamma', pass: true },
    ]);
  });
});

describe('parsePytestVerbose', () => {
  it('PASSED/SKIPPED/XFAIL 通过,FAILED/ERROR 失败', () => {
    const out = 'tests/t.py::test_a PASSED\ntests/t.py::test_b FAILED\ntests/t.py::test_c SKIPPED\ntests/t.py::test_d ERROR';
    expect(parsePytestVerbose(out)).toEqual([
      { name: 'tests/t.py::test_a', pass: true }, { name: 'tests/t.py::test_b', pass: false },
      { name: 'tests/t.py::test_c', pass: true }, { name: 'tests/t.py::test_d', pass: false },
    ]);
  });
});

describe('parseCases', () => {
  it('XML 优先于其他格式', () => {
    const mixed = '<testsuite><testcase name="x"/></testsuite>\nok 1 - y';
    expect(parseCases(mixed)).toEqual([{ name: 'x', pass: true }]);
  });
  it('都不认 → null(调用方退回整体退出码)', () => {
    expect(parseCases('make: *** [test] Error 1')).toBeNull();
  });
});

describe('failFingerprint · 两侧都失败时判"失败点有没有变"', () => {
  it('逐程序行 + 失败明细行都收,且归一化掉 tmp 路径与数字', () => {
    const a = 'PASS: tests/jqtest\nFAIL: tests/shtest\n# TOTAL: 9\n';
    const b = 'PASS: tests/jqtest\nFAIL: tests/shtest\n# TOTAL: 9\n';
    expect(failFingerprint(a)).toContain('tests/shtest');     // 粗粒度:逐程序名
    expect(failFingerprint(a)).toEqual(failFingerprint(b));   // 同失败点 → 指纹相同
  });
  it('逐程序行相同但失败明细不同 → 必须判出位移(只取粗粒度会漏掉这类,实测如此)', () => {
    const base = 'FAIL: tests/shtest\n+ echo Expected compile error for too many parameters\n+ exit 1\n';
    const cand = 'FAIL: tests/shtest\n< jq: error: too many subfunctions\n> jq: error: too many function parameters (max 4095)\n';
    const fb = failFingerprint(base); const fc = failFingerprint(cand);
    expect(fb).toContain('tests/shtest');
    expect(fc).toContain('tests/shtest');                     // 粗粒度一样
    expect(fb.join('|')).not.toBe(fc.join('|'));              // 但整体指纹不同
  });
  it('失败点不同 → 指纹不同(原失败模式消失、换成新失败模式:典型是"行为改对了但产物不合规")', () => {
    const base = '+ echo Expected compile error for too many parameters\nExpected compile error for too many parameters\n+ exit 1\n';
    const cand = '< jq: error: jq: error: too many subfunctions\n> jq: error: too many function parameters or local function definitions (max 4095)\n';
    const fb = failFingerprint(base); const fc = failFingerprint(cand);
    expect(fb.length).toBeGreaterThan(0);
    expect(fb.join('|')).not.toBe(fc.join('|'));
  });
  it('随机 tmp 目录/耗时不把指纹冲散', () => {
    const x = 'FAIL tests/shtest (exit status: 1)\nrm -rf /tmp/jqAAAA\n123 ms\n';
    const y = 'FAIL tests/shtest (exit status: 1)\nrm -rf /tmp/jqBBBB\n987 ms\n';
    expect(failFingerprint(x)).toEqual(failFingerprint(y));
  });
  it('没有失败特征 → 空指纹(调用方据此不判位移)', () => {
    expect(failFingerprint('all good\nPASS: tests/jqtest\n')).toEqual([]);
  });
});
