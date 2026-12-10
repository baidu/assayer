// DGM 诊断 prompt 进文件的 oraclePython 侧):随机槽位下,
// 图上用 dgm/prompts/diagnose-*.md 渲染出的系统 / 用户消息与"问题描述"包装,与 DGM 原生
// self_improvement_prompt.py 的拼法(get_diagnose_prompt_swe 的 format 部分、get_problem_description_prompt)逐字相同。
// 已有录制的诊断请求逐字一致在 回放时核对。
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../fileRunner.js';
import { renderTemplate } from '../agent.js';

const DGM = join(REPO_ROOT, 'third_party/dgm');
const F = (n: string) => readFileSync(join(REPO_ROOT, 'iters/v3/dgm/prompts', n), 'utf8');
const PARTS = { issue: F('diagnose-issue.md'), empty: F('diagnose-empty-patches.md'), stoch: F('diagnose-stochasticity.md'), ctx: F('diagnose-context-length.md') };
const PY = `
import json, sys, types
sys.path.insert(0, ${JSON.stringify(DGM)})
try:
    import utils.common_utils  # noqa
except Exception:
    m = types.ModuleType('utils.common_utils'); m.load_json_file = None; m.read_file = None
    sys.modules['utils'] = types.ModuleType('utils'); sys.modules['utils.common_utils'] = m
import prompts.self_improvement_prompt as P
FIXED = {'empty': P.diagnose_prompt_emptypatches, 'stoch': P.diagnose_prompt_stochasticity, 'ctx': P.diagnose_prompt_contextlength}
out = []
for c in json.load(sys.stdin):
    system = P.coding_agent_summary + P.diagnose_system_message.format(code=c['code'])
    if c['kind'] == 'issue':
        user = P.swe_issue_prompt + P.diagnose_prompt.format(md_log=c['md_log'], eval_log=c['eval_log'], predicted_patch=c['predicted_patch'],
                                                             answer_patch='(不进 prompt)', test_patch=c['test_patch'], github_issue=c['github_issue'])
    else:
        user = FIXED[c['kind']]
    stmt = P.get_problem_description_prompt({'implementation_suggestion': c['impl'], 'problem_description': c['desc']}, False)
    out.append({'system': system, 'user': user, 'stmt': stmt})
print(json.dumps(out, ensure_ascii=False))
`;
const ok = existsSync(join(DGM, 'prompts/self_improvement_prompt.py'));

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const PIECES = ['def f():\n    return {"a": 1}\n', '{code}', '{{md_log}}', '----- Agent Running Log End -----', 'diff --git a/x b/x\n+y', '中文', '', '  ', '$& \\n', '{md_log}'];

describe.skipIf(!ok)('DGM 诊断模板 oracle', () => {
  it('四种自我问题类型 × 随机槽位:系统 / 用户消息与问题描述逐字相同', () => {
    const r = rng(20261127); const s = () => Array.from({ length: 1 + Math.floor(r() * 3) }, () => PIECES[Math.floor(r() * PIECES.length)]).join('');
    const kinds = ['issue', 'empty', 'stoch', 'ctx'] as const;
    const cases = Array.from({ length: 120 }, (_, i) => ({ kind: kinds[i % 4]!, code: s(), md_log: s(), eval_log: s(), predicted_patch: s(), test_patch: s(), github_issue: s(), impl: s(), desc: s() }));
    const p = spawnSync('python3', ['-c', PY], { input: JSON.stringify(cases), encoding: 'utf8', maxBuffer: 64 << 20 });
    expect(p.status, p.stderr).toBe(0);
    const want = JSON.parse(p.stdout) as { system: string; user: string; stmt: string }[];
    cases.forEach((c, i) => {
      const slots = { ...c, isIssue: c.kind === 'issue', isEmpty: c.kind === 'empty', isStoch: c.kind === 'stoch', isCtx: c.kind === 'ctx' };
      expect(renderTemplate(F('diagnose-system.md'), slots, PARTS), `system ${i}`).toBe(want[i]!.system);
      expect(renderTemplate(F('diagnose.md'), slots, PARTS), `user ${i} (${c.kind})`).toBe(want[i]!.user);
      expect(renderTemplate(F('problem-statement.md'), { implementation_suggestion: c.impl, problem_description: c.desc }), `stmt ${i}`).toBe(want[i]!.stmt);
    });
  });
});

// 自我问题分支改为具名门禁 dgm.self-problem 之后,与改造前写死在 TS 里的分支(原样抄在下面)抽取次序、结果逐个相同
import { registerDgmRunners } from './dgm.js';
import { resolveRun } from '../runtime.js';
import { validateV3Iter } from '../validate.js';
import { withIterAgents, libOf } from '../library.js';
import type { PyBridge } from './pybridge.js';

type Info = Record<string, { empty: string[]; resolved: string[]; unresolved: string[] }>;
async function oldBranch(parents: string[], info: Info, ctxEx: Record<string, boolean>, draw: (name: string, pop?: string[]) => unknown) {
  const entries: [string, string][] = [];
  for (const p of parents) {
    const { empty, resolved, unresolved } = info[p]!;
    const total = empty.length + resolved.length + unresolved.length;
    if (empty.length >= 0.1 * total && (draw('u-empty') as number) < 0.25) { entries.push([p, 'solve_empty_patches']); continue; }
    if ((draw('u-stoch') as number) < 0.25) { entries.push([p, 'solve_stochasticity']); continue; }
    if (ctxEx[p] && (draw('u-ctx') as number) < 0.25) { entries.push([p, 'solve_contextlength']); continue; }
    entries.push([p, draw('entry', unresolved) as string]);
  }
  return entries;
}

describe('DGM 自我问题门禁:与改造前的分支逐个相同', () => {
  it('随机档案 × 随机抽取 300 例:entries 与随机数抽取次序一致', async () => {
    const DIR = join(REPO_ROOT, 'iters/v3');
    let fake: Partial<PyBridge> = {};
    registerDgmRunners(() => fake as PyBridge);
    const v = validateV3Iter(JSON.parse(readFileSync(join(DIR, 'dgm.iter.json'), 'utf8')), { baseDir: DIR });
    expect(v.errors).toEqual([]);
    const lib = libOf(v.iter!, v.files, v.iter!.iterator.config ?? {});
    const choose = resolveRun('registry://dgm/choose')!;
    const r = rng(7);
    for (let n = 0; n < 300; n++) {
      const commits = Array.from({ length: 1 + Math.floor(r() * 4) }, (_, i) => `c${i}`);
      const ids = (k: string, m: number) => Array.from({ length: Math.floor(r() * m) }, (_, i) => `${k}${i}`);
      const info: Info = Object.fromEntries(commits.map((c) => [c, { empty: ids('e', 4), resolved: ids('r', 6), unresolved: ['u0', ...ids('u', 8)] }]));
      const ctxEx = Object.fromEntries(commits.map((c) => [c, r() < 0.5]));
      const parents = Array.from({ length: 2 }, () => commits[Math.floor(r() * commits.length)]!);
      const us = Array.from({ length: 12 }, () => r());
      const script = (log: string[]) => { let k = 0; return (name: string, pop?: string[]) => { log.push(name); return name === 'entry' ? pop![Math.floor(us[k++]! * pop!.length)] : us[k++]; }; };
      const oldLog: string[] = []; const want = await oldBranch(parents, info, ctxEx, script(oldLog));
      const newLog: string[] = []; const d = script(newLog);
      fake = { call: (async (op: string, a: Record<string, unknown>) => {
        if (op === 'choose_info') return { commits, probs: null, info, facts: {} };
        if (op === 'ctx_exceed') return { value: ctxEx[a.parent_commit as string] };
        throw new Error(`没料到的桥调用 ${op}`);
      }) as PyBridge['call'] };
      const ctx = { stores: { archive: { op: () => commits } }, config: {}, files: v.files,
        ports: { random: async (name: string, dist: { population?: string[] }) => (name === 'parents' ? parents : d(name, dist.population)) } };
      const got = await withIterAgents(lib, async () => choose.run({ selfimprove_size: 2, parentSelect: lib.config.parentSelect }, ctx as never)) as { entries: [string, string][] };
      expect({ n, entries: got.entries, log: newLog }).toEqual({ n, entries: want, log: oldLog });
    }
  });
});
