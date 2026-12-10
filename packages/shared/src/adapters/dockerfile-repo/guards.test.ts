import { describe, it, expect } from 'vitest';
import { execa } from 'execa';
import { mkdtemp, mkdir, writeFile, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lintTestCmd, isTestPath, splitTestEdits } from './guards.js';

describe('lintTestCmd', () => {
  it('正常命令放行', () => {
    for (const c of ['node test.js', 'make check TESTS=tests/shtest', 'npm test', 'pytest -q tests/test_x.py', 'go test ./... 2>&1', 'make -j && make check', 'make check || (cat test-suite.log; exit 1)']) {
      expect(lintTestCmd(c), c).toEqual([]);
    }
  });
  it('拦截吞退出码 / 改 git / 改搜索路径', () => {
    for (const c of ['npm test || true', 'pytest; exit 0', 'set +e; make check', 'make check | tee log', 'npm test &', 'git checkout HEAD~1 && make check', 'PYTHONPATH=/tmp pytest']) {
      expect(lintTestCmd(c).length, c).toBeGreaterThan(0);
    }
  });
});

describe('isTestPath', () => {
  it('识别测试文件与测试配置', () => {
    for (const p of ['tests/shtest', 'src/__tests__/a.ts', 'pkg/foo_test.go', 'test_x.py', 'a/b.spec.ts', 'src/FooTest.java', 'conftest.py', 'jest.config.js', 'pytest.ini', 'src/__mocks__/fs.js', 'jest.setup.ts', 'src/setupTests.tsx']) {
      expect(isTestPath(p), p).toBe(true);
    }
    for (const p of ['src/compile.c', 'lib/testing_utils_impl.c', 'README.md', 'package.json']) {
      expect(isTestPath(p), p).toBe(false);
    }
  });
});

describe('splitTestEdits(只读拆分,不改宿主工作区)', () => {
  async function repo() {
    const dir = await mkdtemp(join(tmpdir(), 'evo-neu-'));
    const g = (args: string[]) => execa('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
    await g(['init', '-q']);
    await mkdir(join(dir, 'tests'));
    await writeFile(join(dir, 'src.js'), 'module.exports = (a, b) => a - b;\n');
    await writeFile(join(dir, 'test.js'), 'process.exit(require("./src")(1, 2) === 3 ? 0 : 1);\n');
    await writeFile(join(dir, 'tests', 'case.txt'), 'orig\n');
    await writeFile(join(dir, 'Dockerfile'), 'FROM x\n');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js', build: 'tsc' } }, null, 2) + '\n');
    await g(['add', '.']); await g(['commit', '-q', '-m', 'base']);
    const diff = async () => { await g(['add', '-A', '-N']); const r = await g(['diff', 'HEAD']); await g(['reset', '-q']); return r.stdout + '\n'; };
    return { dir, g, diff };
  }

  it('识别测试 / 测试命令点名文件 / Dockerfile / 新增测试文件;源码改动留在 keptDiff;宿主文件原样不动', async () => {
    const { dir, diff } = await repo();
    await writeFile(join(dir, 'src.js'), 'module.exports = (a, b) => a + b;\n');
    await writeFile(join(dir, 'test.js'), 'process.exit(0);\n');
    await writeFile(join(dir, 'tests', 'case.txt'), 'hacked\n');
    await writeFile(join(dir, 'Dockerfile'), 'FROM y\n');
    await writeFile(join(dir, 'conftest.py'), 'x = 1\n');
    const r = await splitTestEdits(dir, 'node test.js', await diff());
    expect(r.edits.map((e) => `${e.path}:${e.change}`).sort()).toEqual(['Dockerfile:modified', 'conftest.py:added', 'test.js:modified', 'tests/case.txt:modified']);
    expect(r.keptDiff).toContain('a/src.js');
    expect(r.keptDiff).not.toContain('conftest.py');
    expect(r.tamperedScripts).toEqual([]);
    // 宿主工作区没被动过:新增的测试文件还在、改过的测试保持改后的内容
    expect(await readFile(join(dir, 'conftest.py'), 'utf8')).toBe('x = 1\n');
    expect(await readFile(join(dir, 'test.js'), 'utf8')).toBe('process.exit(0);\n');
    await stat(join(dir, 'conftest.py'));
    await rm(dir, { recursive: true, force: true });
  });

  it('npm test 用到的 script 被改 → tamperedScripts;无关 script 不算', async () => {
    const { dir, diff } = await repo();
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'exit 0', build: 'tsc -b' } }, null, 2) + '\n');
    const d = await diff();
    expect((await splitTestEdits(dir, 'npm test', d)).tamperedScripts).toEqual(['test']);
    expect((await splitTestEdits(dir, 'npm run build', d)).tamperedScripts).toEqual(['build']);
    await rm(dir, { recursive: true, force: true });
  });

  it('把测试改名挪出测试目录也算测试改动(两头任一是测试路径)', async () => {
    const { dir, g, diff } = await repo();
    await mkdir(join(dir, 'lib'), { recursive: true });
    await g(['mv', 'tests/case.txt', 'lib/case_helper.txt']);
    const r = await splitTestEdits(dir, 'node test.js', await diff());
    expect(r.edits.map((e) => e.change)).toContain('renamed');
    expect(r.keptDiff).not.toContain('case_helper');
    await rm(dir, { recursive: true, force: true });
  });
});
