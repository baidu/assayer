import type { CaseResult } from '../../ports/target-kit.js';

// 逐用例解析:仓库自带测试只查回退(base PASS 的用例 cand 仍 PASS),
// 因此必须能把测试输出拆到用例粒度;解析不了才退回整体退出码。
// 覆盖 go test -json / JUnit XML(pytest --junitxml、jest、surefire)/ TAP。纯函数,便于单测。

/** go test -json: 每行一个 {Action,Test,Package}。只取叶子用例(有 Test 字段)。 */
export function parseGoTestJson(out: string): CaseResult[] | null {
  const seen = new Map<string, boolean>();
  let any = false;
  for (const line of out.split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let j: Record<string, unknown>;
    try { j = JSON.parse(s) as Record<string, unknown>; } catch { continue; }
    const test = typeof j.Test === 'string' ? j.Test : '';
    const action = typeof j.Action === 'string' ? j.Action : '';
    if (!test || !['pass', 'fail', 'skip'].includes(action)) continue;
    any = true;
    const pkg = typeof j.Package === 'string' ? j.Package : '';
    const name = pkg ? `${pkg}::${test}` : test;
    if (action === 'skip') { if (!seen.has(name)) seen.set(name, true); continue; }   // skip 不算失败
    seen.set(name, action === 'pass');
  }
  return any ? [...seen].map(([name, pass]) => ({ name, pass })) : null;
}

/** JUnit XML: <testcase classname name> 内含 <failure|error> 即失败;<skipped> 视为通过(未回退)。 */
export function parseJUnitXml(xml: string): CaseResult[] | null {
  if (!/<testsuite/i.test(xml)) return null;
  const out: CaseResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/gi;
  for (const m of xml.matchAll(re)) {
    const attrs = m[1] ?? '';
    const body = m[3] ?? '';
    const cls = attrs.match(/\bclassname\s*=\s*"([^"]*)"/i)?.[1] ?? '';
    const nm = attrs.match(/\bname\s*=\s*"([^"]*)"/i)?.[1] ?? '';
    if (!nm) continue;
    out.push({ name: cls ? `${cls}::${nm}` : nm, pass: !/<(failure|error)\b/i.test(body) });
  }
  return out.length ? out : null;
}

/** TAP: `ok 1 - name` / `not ok 2 - name`;`# SKIP` 视为通过。 */
export function parseTap(out: string): CaseResult[] | null {
  const res: CaseResult[] = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^(not\s+ok|ok)\b\s*(\d+)?\s*-?\s*(.*)$/i);
    if (!m) continue;
    const pass = !/^not/i.test(m[1]!) || /#\s*(skip|todo)/i.test(m[3] ?? '');
    const name = (m[3] ?? '').replace(/#\s*(skip|todo).*$/i, '').trim() || `case-${m[2] ?? res.length + 1}`;
    res.push({ name, pass });
  }
  return res.length ? res : null;
}

/** pytest 精简行格式: `tests/test_x.py::test_a PASSED`。-q 默认不给,但 -v / -rA 会给。 */
export function parsePytestVerbose(out: string): CaseResult[] | null {
  const res: CaseResult[] = [];
  for (const m of out.matchAll(/^(\S+::\S+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b/gim)) {
    const st = (m[2] ?? '').toUpperCase();
    res.push({ name: m[1]!, pass: st === 'PASSED' || st === 'SKIPPED' || st === 'XFAIL' });
  }
  return res.length ? res : null;
}

/**
 * 按顺序试各解析器。先 XML(结构最强)→ go json → pytest 行 → TAP。
 * 全部不中返回 null,调用方退回整体退出码判定。
 */
export function parseCases(out: string): CaseResult[] | null {
  return parseJUnitXml(out) ?? parseGoTestJson(out) ?? parsePytestVerbose(out) ?? parseTap(out);
}

/**
 * 失败点指纹:当两侧都失败、又无法逐用例比对时,用它判"**失败点有没有变**"。
 *
 * 为什么需要:原判据只认 pass→fail,于是 `base fail → cand fail` 一律记成"回退 0 条 / inconclusive"放行。
 * 但"两侧都失败"有两种截然不同的含义:
 *   · 失败点**相同** —— 缺陷没被修掉,或该测试与本次改动无关;确实无从判断回退,记 inconclusive 合理。
 *   · 失败点**不同** —— 原失败模式消失了、换成了新的失败模式。这通常意味着"行为改对了但产物不合规":
 *     退出码、诊断文案、报错次数、输出格式与仓库既有约定(或仓库自带测试的期望)不符。
 *     红绿只走了一半,是最该拦住的信号 —— 而原判据对它完全不可见。
 *
 * 口径:优先取逐程序行(automake 风格 `FAIL: x` / `ERROR: x`);取不到就退回"失败特征行"。
 * 归一化掉临时路径与数字串,避免每次运行的随机 tmp 目录/耗时把指纹冲散。
 */
export function failFingerprint(out: string): string[] {
  const norm = (s: string) => s
    .replace(/\/tmp\/\S+/g, '/tmp/X')
    .replace(/\b\d+\b/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
  const lines = String(out || '').split('\n');
  const perCase = lines
    .map((l) => /^(?:FAIL|ERROR):\s+(.+)$/.exec(l.trim())?.[1])
    .filter((x): x is string => !!x)
    .map(norm);
  // 两个粒度都要:逐程序行(粗)+ 失败明细行(细)。
  // 只取粗粒度会漏掉最关键的一类 —— 实测两侧都是 `FAIL: tests/shtest`(指纹相同),
  // 但失败原因一个是"该报错却没报"、另一个是"报错文案/次数不符期望",真正的差异全在明细里。
  const FEAT = /(assertion|assert\b|expected|FAILED|FAIL\b|error:|Error\b|panic|Segmentation fault|core dumped|Traceback)/i;
  const feats = lines.filter((l) => FEAT.test(l)).map(norm).filter(Boolean);
  return [...new Set([...perCase, ...feats])].sort().slice(0, 60);
}
