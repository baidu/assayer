//:gold 模式的工作区复原
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { srcOnlyPatch, testOnlyPatch, makeGoldRestorer, isProcessPath } from './goldMode.js';
import { excludeProcessFiles } from './runSeed.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });

function repo(): { dir: string; base: string; gold: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gold-')); dirs.push(dir);
  git(dir, 'init', '-q'); git(dir, 'config', 'user.email', 't@t'); git(dir, 'config', 'user.name', 't');
  mkdirSync(join(dir, 'pkg')); mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'pkg/a.py'), 'def f():\n    return 1\n');
  writeFileSync(join(dir, 'tests/test_a.py'), 'def test_f():\n    pass\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
  const base = git(dir, 'rev-parse', 'HEAD').trim();
  // gold:改源文件、新增源文件、改测试文件
  writeFileSync(join(dir, 'pkg/a.py'), 'def f():\n    return 2\n');
  writeFileSync(join(dir, 'pkg/b.py'), 'X = 1\n');
  writeFileSync(join(dir, 'tests/test_a.py'), 'def test_f():\n    assert True\n');
  git(dir, 'add', '-A');
  const gold = git(dir, 'diff', '--cached', base);
  git(dir, 'reset', '-q', '--hard', base);
  return { dir, base, gold };
}

describe('gold 模式', () => {
  it('去掉测试文件,保留源文件与新增文件', () => {
    const { gold } = repo();
    const s = srcOnlyPatch(gold);
    expect(s.files.sort()).toEqual(['pkg/a.py', 'pkg/b.py']);
    expect(s.newFiles).toEqual(['pkg/b.py']);
    expect(s.patch).not.toContain('tests/test_a.py');
  });

  it('tests=base:agent 改坏源文件、暂存甚至提交后,复原为 base + gold;未跟踪文件(裁决文件)保留;可反复复原', () => {
    const { dir, base, gold } = repo();
    const scratch = mkdtempSync(join(tmpdir(), 'gold-s-')); dirs.push(scratch);
    const g = makeGoldRestorer(dir, base, gold, scratch, 'base');
    expect(g.restore().ok).toBe(true);
    expect(readFileSync(join(dir, 'pkg/a.py'), 'utf8')).toContain('return 2');
    // 模拟产出 agent:改源文件并提交,verify 写裁决文件
    writeFileSync(join(dir, 'pkg/a.py'), 'def f():\n    return 99\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'agent');
    writeFileSync(join(dir, '.evo_verify_verdict'), 'pass\n');
    expect(g.restore().ok).toBe(true);
    expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(base);
    expect(readFileSync(join(dir, 'pkg/a.py'), 'utf8')).toContain('return 2');
    expect(readFileSync(join(dir, 'pkg/b.py'), 'utf8')).toBe('X = 1\n');
    expect(readFileSync(join(dir, 'tests/test_a.py'), 'utf8')).toContain('pass');      // 测试文件不带 gold 的改动
    expect(existsSync(join(dir, '.evo_verify_verdict'))).toBe(true);
    expect(g.restore().ok).toBe(true);                                                  // 再来一次也成立(新增文件先删再打)
    expect(git(dir, 'diff', base, '--stat')).toContain('pkg/a.py');
  });
  it('tests=keep(缺省):源码复原为 gold,agent 对测试的改动保留', () => {
    const { dir, base, gold } = repo();
    const scratch = mkdtempSync(join(tmpdir(), 'gold-s-')); dirs.push(scratch);
    const g = makeGoldRestorer(dir, base, gold, scratch);
    expect(g.tests).toBe('keep');
    writeFileSync(join(dir, 'pkg/a.py'), 'def f():\n    return 99\n');
    writeFileSync(join(dir, 'tests/test_a.py'), 'def test_f():\n    assert f() == 2\n');   // agent 更新过时测试
    writeFileSync(join(dir, 'tests/test_new.py'), 'def test_new():\n    pass\n');          // agent 新建测试
    expect(g.restore().ok).toBe(true);
    expect(readFileSync(join(dir, 'pkg/a.py'), 'utf8')).toContain('return 2');
    expect(readFileSync(join(dir, 'tests/test_a.py'), 'utf8')).toContain('f() == 2');
    expect(existsSync(join(dir, 'tests/test_new.py'))).toBe(true);
    expect(g.restore().ok).toBe(true);
  });

  it('tests=gold:测试文件复原后打上维护者的测试更新(agent 的测试改动被替换)', () => {
    const { dir, base, gold } = repo();
    const scratch = mkdtempSync(join(tmpdir(), 'gold-s-')); dirs.push(scratch);
    const g = makeGoldRestorer(dir, base, gold, scratch, 'gold');
    writeFileSync(join(dir, 'tests/test_a.py'), 'def test_f():\n    assert False\n');
    expect(g.restore().ok).toBe(true);
    expect(readFileSync(join(dir, 'tests/test_a.py'), 'utf8')).toContain('assert True');
    expect(readFileSync(join(dir, 'pkg/a.py'), 'utf8')).toContain('return 2');
    expect(g.restore().ok).toBe(true);
    expect(readFileSync(join(dir, 'tests/test_a.py'), 'utf8')).toContain('assert True');
  });
});

describe('过程文件(.evo_*)不进补丁、不被复原覆盖(Task39.7)', () => {
  it('srcOnlyPatch / testOnlyPatch 丢掉 .evo_* 路径(含子目录)', () => {
    const { gold } = repo();
    const withProc = gold + 'diff --git a/.evo_base_image b/.evo_base_image\nnew file mode 100644\n--- /dev/null\n+++ b/.evo_base_image\n@@ -0,0 +1 @@\n+evo_sbx_other_base:base\n'
      + 'diff --git a/pkg/.evo_repro.py b/pkg/.evo_repro.py\nnew file mode 100644\n--- /dev/null\n+++ b/pkg/.evo_repro.py\n@@ -0,0 +1 @@\n+print(1)\n';
    const s = srcOnlyPatch(withProc);
    expect(s.files.sort()).toEqual(['pkg/a.py', 'pkg/b.py']);
    expect(s.patch).not.toContain('.evo_');
    expect(testOnlyPatch(withProc).patch).not.toContain('.evo_');
    expect(isProcessPath('.evo_base_image')).toBe(true);
    expect(isProcessPath('pkg/.evo_x.py')).toBe(true);
    expect(isProcessPath('pkg/evo_x.py')).toBe(false);
  });
  it('反例审计场景:亲代补丁夹带 .evo_base_image(别的跑的别名)→ 复原后工作区里仍是宿主写的本题别名', () => {
    const { dir, base } = repo();
    // 亲代误放时的 model_patch:源码改动 + 夹带的 .evo_base_image / .evo_scratch
    writeFileSync(join(dir, '.evo_base_image'), 'evo_sbx_c81db43a_repo__repo-1_base:base\n');
    writeFileSync(join(dir, '.evo_scratch'), '/scratch/parent\n');
    writeFileSync(join(dir, 'pkg/a.py'), 'def f():\n    return 3\n');
    git(dir, 'add', '-A');
    const parentPatch = git(dir, 'diff', '--cached', base);
    git(dir, 'reset', '-q', '--hard', base);
    expect(parentPatch).toContain('.evo_base_image');
    // 宿主为这次审计运行写的本题环境文件
    writeFileSync(join(dir, '.evo_base_image'), 'evo_sbx_44dc7581_repo__repo-1_base:base\n');
    const scratch = mkdtempSync(join(tmpdir(), 'gold-s-')); dirs.push(scratch);
    const g = makeGoldRestorer(dir, base, parentPatch, scratch, 'keep');
    expect(g.files).toEqual(['pkg/a.py']);
    expect(g.restore().ok).toBe(true);
    expect(readFileSync(join(dir, '.evo_base_image'), 'utf8')).toBe('evo_sbx_44dc7581_repo__repo-1_base:base\n');
    expect(readFileSync(join(dir, 'pkg/a.py'), 'utf8')).toContain('return 3');
    expect(existsSync(join(dir, '.evo_scratch'))).toBe(false);
  });
  it('excludeProcessFiles:.evo_* 加进 .git/info/exclude 后不进 add -A -N 的 diff 与 ls-files --others;幂等', () => {
    const { dir, base } = repo();
    writeFileSync(join(dir, 'pkg/a.py'), 'def f():\n    return 5\n');
    writeFileSync(join(dir, '.evo_base_image'), 'x\n');
    writeFileSync(join(dir, 'pkg/new.py'), 'Y = 1\n');
    expect(excludeProcessFiles(dir)).toBe(true);
    expect(excludeProcessFiles(dir)).toBe(false);
    git(dir, 'add', '-A', '-N');
    const diff = git(dir, 'diff', 'HEAD');
    git(dir, 'reset', '-q');
    expect(diff).toContain('pkg/new.py');
    expect(diff).toContain('pkg/a.py');
    expect(diff).not.toContain('.evo_base_image');
    expect(git(dir, 'ls-files', '--others', '--exclude-standard')).not.toContain('.evo_base_image');
    expect(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')).toContain('.evo_*');
    expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(base);
  });
});
