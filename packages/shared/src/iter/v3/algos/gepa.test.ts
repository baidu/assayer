// GEPA 反思 prompt 进文件的 oracle:
// 随机反思数据集下,图上用 gepa/prompts/reflect.md 渲染(槽位取自桥的 side_info)与 GEPA 原生 prompt_renderer(默认模板)逐字相同。
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../fileRunner.js';
import { renderTemplate } from '../agent.js';

const BRIDGE = join(REPO_ROOT, 'scripts/iter/gepa/bridge.py');
const TPL = readFileSync(join(REPO_ROOT, 'iters/v3/gepa/prompts/reflect.md'), 'utf8');
const PY = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gepa_bridge", ${JSON.stringify(BRIDGE)})
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
out = []
for c in json.load(sys.stdin):
    native = b.InstructionProposalSignature.prompt_renderer(
        {"current_instruction_doc": c["curr"], "dataset_with_feedback": c["ds"], "prompt_template": None})
    out.append({"native": native, "side_info": b.side_info(c["ds"])})
print(json.dumps(out, ensure_ascii=False))
`;
const hasGepa = existsSync(BRIDGE) && spawnSync('python3', ['-c', 'import sys; sys.path.insert(0, "third_party/gepa/src"); import gepa'], { cwd: REPO_ROOT }).status === 0;

/** 确定性伪随机(mulberry32):失败可复现。 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const PIECES = ['answer', '42', '  空白前后  ', '{{side_info}}', '{{curr_param}}', '```code```', 'line1\nline2', '中文反馈', '$1 & <tag>', '', '\\n'];
function value(r: () => number, depth: number): unknown {
  const k = Math.floor(r() * (depth > 2 ? 3 : 6));
  const s = () => PIECES[Math.floor(r() * PIECES.length)]!;
  if (k === 0) return s();
  if (k === 1) return Math.floor(r() * 100) / 10;
  if (k === 2) return r() < 0.5;
  if (k === 3) return Array.from({ length: Math.floor(r() * 3) }, () => value(r, depth + 1));
  return Object.fromEntries(Array.from({ length: Math.floor(r() * 3) }, (_, i) => [`${s() || 'k'}${i}`, value(r, depth + 1)]));
}
function cases(n: number) {
  const r = rng(20261127);
  return Array.from({ length: n }, () => ({
    curr: PIECES[Math.floor(r() * PIECES.length)]! + (r() < 0.5 ? '\nFollow the format.' : ''),
    ds: Array.from({ length: 1 + Math.floor(r() * 3) }, () => ({ Inputs: value(r, 0), 'Generated Outputs': value(r, 0), Feedback: value(r, 0) })),
  }));
}

describe.skipIf(!hasGepa)('GEPA 反思模板 oracle', () => {
  it('随机反思数据集:reflect.md 渲染与原生 prompt_renderer 逐字相同', () => {
    const cs = cases(200);
    const p = spawnSync('python3', ['-c', PY], { cwd: REPO_ROOT, input: JSON.stringify(cs), encoding: 'utf8', maxBuffer: 64 << 20 });
    expect(p.status, p.stderr).toBe(0);
    const got = JSON.parse(p.stdout) as { native: string; side_info: string }[];
    expect(got).toHaveLength(cs.length);
    got.forEach((g, i) => expect(renderTemplate(TPL, { curr_param: cs[i]!.curr, side_info: g.side_info }), `case ${i}`).toBe(g.native));
  }, 60_000);
});
