// gold 模式:用候选 iter 跑一道 train 题,但门禁看到的始终是 gold 补丁。
// 宿主在每个 agent 节点返回后把工作区已跟踪的源文件复原为"base + gold 补丁(去掉测试文件)",agent 新建的未跟踪文件
// (如 verify 写的裁决文件)保留。产出类 agent 照跑,不改图、不按角色特判;结果只看 gold 被放行还是被拦(不判分)。
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TEST_PATH = /(^|\/)(tests?|testing)\/|(^|\/)test_[^/]*\.py$|_tests?\.py$|(^|\/)conftest\.py$/;
/** 过程文件:.evo_ 前缀是宿主(.evo_base_image / .evo_scratch)与 agent(复现脚本、验证命令)的过程文件,不属于补丁。
 *  试跑发现:亲代 model_patch 夹带的 .evo_base_image 被复原进工作区,盖掉了本题的镜像别名 → 反例审计里容器全起不来、依赖执行的门全部 fail-open。 */
export const PROCESS_PATH = /(^|\/)\.evo_/;
export const isProcessPath = (p: string): boolean => PROCESS_PATH.test(p);

/** 按文件切分 unified diff。 */
export function splitPatch(patch: string): Array<{ path: string; text: string; isNew: boolean }> {
  const parts = patch.split(/^(?=diff --git )/m).filter((x) => x.startsWith('diff --git '));
  return parts.map((text) => {
    const m = text.match(/^diff --git a\/(\S+) b\/(\S+)/);
    return { path: m?.[2] ?? '', text, isNew: /^new file mode /m.test(text) };
  });
}

export const isTestPath = (p: string): boolean => TEST_PATH.test(p);

/** 去掉测试文件与过程文件的 gold 补丁(维护者顺带改的测试不属于"修法",verify 自己写判别测试;.evo_* 是宿主环境文件,不能被补丁覆盖)。 */
export function srcOnlyPatch(patch: string): { patch: string; files: string[]; newFiles: string[] } {
  const keep = splitPatch(patch).filter((f) => f.path && !TEST_PATH.test(f.path) && !isProcessPath(f.path));
  return { patch: keep.map((f) => f.text).join(''), files: keep.map((f) => f.path), newFiles: keep.filter((f) => f.isNew).map((f) => f.path) };
}
/** gold 补丁里的测试文件部分(tests=gold 时用)。 */
export function testOnlyPatch(patch: string): { patch: string; files: string[]; newFiles: string[] } {
  const keep = splitPatch(patch).filter((f) => f.path && TEST_PATH.test(f.path) && !isProcessPath(f.path));
  return { patch: keep.map((f) => f.text).join(''), files: keep.map((f) => f.path), newFiles: keep.filter((f) => f.isNew).map((f) => f.path) };
}

/** 审计时测试文件怎么处理:keep = 保留候选流程里 agent 对测试的改动(缺省,最接近正式评测);
 *  base = 测试文件也复原为 base;gold = 测试文件复原为 base 再打上维护者的测试更新(只作诊断)。 */
export type GoldTestsMode = 'keep' | 'base' | 'gold';
export const GOLD_TESTS_MODES: readonly GoldTestsMode[] = ['keep', 'base', 'gold'];

/** 复原器:每次调用都把源码恢复成 "base + gold 源码部分";测试文件按 tests 方式处理。
 *  agent 若 add / commit 过,先 soft 回到 base 提交(工作区不动),再按文件复原。未跟踪的非测试文件(如裁决文件)保留。 */
export function makeGoldRestorer(repoDir: string, baseCommit: string, goldPatch: string, scratchDir: string, tests: GoldTestsMode = 'keep'):
  { restore(): { ok: boolean; error?: string }; files: string[]; tests: GoldTestsMode } {
  const src = srcOnlyPatch(goldPatch);
  const tst = testOnlyPatch(goldPatch);
  const pf = join(scratchDir, 'gold.src.patch'); writeFileSync(pf, src.patch);
  const tf = join(scratchDir, 'gold.tests.patch'); writeFileSync(tf, tst.patch);
  const git = (...a: string[]) => spawnSync('git', ['-C', repoDir, ...a], { encoding: 'utf8' });
  return {
    files: src.files, tests,
    restore() {
      const rs = git('reset', '-q', '--soft', baseCommit);
      if (rs.status !== 0) return { ok: false, error: `git reset failed: ${rs.stderr}` };
      git('reset', '-q');                                                   // 暂存区回到 base,工作区不动
      // 相对 base 改动过的已跟踪文件 + 新建的未跟踪文件
      const changed = (git('diff', '--name-only', baseCommit).stdout + git('ls-files', '--others', '--exclude-standard').stdout)
        .split('\n').map((x) => x.trim()).filter(Boolean);
      const tracked = new Set(git('ls-tree', '-r', '--name-only', baseCommit).stdout.split('\n').filter(Boolean));
      const restoreFile = (f: string): void => { if (tracked.has(f)) git('checkout', baseCommit, '--', f); else rmSync(join(repoDir, f), { force: true }); };
      for (const f of changed) {
        const test = TEST_PATH.test(f);
        if (!test && !tracked.has(f) && !src.newFiles.includes(f)) continue;  // 未跟踪的非测试文件(裁决文件等)保留
        if (test && tests === 'keep') continue;                             // 保留 agent 对测试的改动
        restoreFile(f);
      }
      for (const f of src.newFiles) rmSync(join(repoDir, f), { force: true });
      if (tests === 'gold') for (const f of tst.newFiles) rmSync(join(repoDir, f), { force: true });
      if (src.patch) { const ap = git('apply', '--whitespace=nowarn', pf); if (ap.status !== 0) return { ok: false, error: `Failed to apply the gold patch: ${ap.stderr}` }; }
      if (tests === 'gold' && tst.patch) { const ap = git('apply', '--whitespace=nowarn', tf); if (ap.status !== 0) return { ok: false, error: `Failed to apply the gold test patch: ${ap.stderr}` }; }
      return { ok: true };
    },
  };
}
