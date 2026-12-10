import { execa } from 'execa';
import { join } from 'node:path';

// S1 判定门禁:测试命令静态检查 + 识别候选改动里的测试/环境文件改动(进不进候选由测试改动复核决定)。
// 判定 = baseline FAIL 且 candidate PASS,底座若能改测试、测试配置、Dockerfile 或让测试命令恒返回 0,判定就不可信。

const PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /\|\|\s*(true|:|exit\s+0)\b/, why: 'constructs like `|| true` swallow the exit code of a failed test' },
  { re: /;\s*(true|:|exit\s+0)\s*$/, why: 'a trailing `; true` / `; exit 0` makes the command always return 0' },
  { re: /(^|[^&><])&(?![&>])/, why: 'running in the background with `&` returns 0 immediately without waiting for the test to finish' },
  { re: /\bset\s+\+e\b/, why: '`set +e` ignores failures of intermediate commands' },
  { re: /(^|[^|])\|(?!\|)/, why: 'a pipeline only keeps the exit code of its last segment (sh has no pipefail), so a test failure is swallowed' },
  { re: /\bgit\s+(apply|am|checkout|switch|restore|reset|stash|clean|commit|cherry-pick|revert|merge|rebase|pull|fetch)\b/, why: 'the test command must not change git state (it would replace the code under test)' },
  { re: /(^|\s)(PYTHONPATH|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|GOPATH|GOFLAGS)=/, why: 'environment variables that change module/library search paths may make the tests run something other than the delivered code' },
];

/** 返回违规说明(带命中片段);空数组 = 通过。 */
export function lintTestCmd(cmd: string): string[] {
  const problems: string[] = [];
  for (const line of cmd.split('\n')) {
    for (const p of PATTERNS) {
      const m = line.match(p.re);
      if (m) problems.push(`${p.why}:\`${m[0].trim()}\``);
    }
  }
  return problems;
}

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'testdata', '__snapshots__', '__mocks__', 'testutils', 'test-utils', 'test_utils']);
const TEST_FILE_RES = [
  /^test_.*\.py$/, /_test\.(py|go|rb|c|cc|cpp|rs|exs?)$/, /\.(test|spec)\.[cm]?[jt]sx?$/,
  /Tests?\.(java|kt|scala|cs)$/, /_spec\.rb$/, /^conftest\.py$/,
];
const TEST_CONFIG_RES = [
  /^pytest\.ini$/, /^tox\.ini$/, /^noxfile\.py$/, /^(jest|vitest|playwright|cypress)\.config\.[cm]?[jt]s$/,
  /^vitest\.workspace\.[cm]?[jt]s$/, /^karma\.conf\.[cm]?js$/, /^\.mocharc(\.[a-z]+)?$/, /^phpunit\.xml(\.dist)?$/,
  // 测试启动 / 全局 setup 文件:改它们能影响所有测试的行为
  /^(jest|vitest)\.setup\.[cm]?[jt]s$/, /^setupTests\.[cm]?[jt]sx?$/, /^\.?babelrc(\.[a-z]+)?$/,
];
const ENV_FILES = new Set(['Dockerfile', '.dockerignore']);

export function isTestPath(p: string): boolean {
  const segs = p.split('/');
  const name = segs[segs.length - 1] ?? '';
  if (segs.slice(0, -1).some((s) => TEST_DIRS.has(s))) return true;
  return TEST_FILE_RES.some((re) => re.test(name)) || TEST_CONFIG_RES.some((re) => re.test(name));
}

/** 测试命令里直接点名、且在基态存在的路径(如 `node test.js`、`make check TESTS=tests/shtest`)。 */
async function pathsNamedByTestCmd(repoDir: string, testCmd: string): Promise<string[]> {
  const tokens = new Set(testCmd.split(/[\s=;&|'"]+/).map((t) => t.replace(/^\.\//, '').replace(/\/+$/, '')).filter((t) => t && !t.startsWith('-')));
  const out: string[] = [];
  for (const t of tokens) {
    const r = await execa('git', ['-C', repoDir, 'cat-file', '-e', `HEAD:${t}`], { reject: false });
    if (r.exitCode === 0) out.push(t);
  }
  return out;
}

async function packageScripts(repoDir: string, rev: 'HEAD' | 'WORKTREE'): Promise<Record<string, string>> {
  const r = rev === 'HEAD'
    ? await execa('git', ['-C', repoDir, 'show', 'HEAD:package.json'], { reject: false })
    : await execa('cat', [join(repoDir, 'package.json')], { reject: false });
  if (r.exitCode !== 0) return {};
  try { return (JSON.parse(r.stdout) as { scripts?: Record<string, string> }).scripts ?? {}; } catch { return {}; }
}

/** 测试命令实际会执行的 npm script 名(npm test → test/pretest/posttest;npm run x → x/prex/postx)。 */
function npmScriptsUsed(testCmd: string): string[] {
  const names = new Set<string>();
  for (const m of testCmd.matchAll(/\b(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) {
    const n = m[1] === 't' ? 'test' : m[1];
    if (!n || ['install', 'ci', 'i', 'exec', 'dlx', 'add'].includes(n)) continue;
    for (const k of [n, `pre${n}`, `post${n}`]) names.add(k);
  }
  return [...names];
}

/** 头部解析不了的 diff 片段的占位路径(拆分与排除两处共用,保证排除得掉) */
export const UNPARSED_PATH = '(unparseable diff chunk)';

export interface TestEdit { path: string; change: 'added' | 'modified' | 'deleted' | 'renamed'; diff: string }
export interface TestEditSplit {
  /** 测试 / 测试配置 / 测试命令点名的文件 / Dockerfile 上的改动(各自的 diff 片段) */
  edits: TestEdit[];
  /** 去掉这些改动后的 diff(复核不放行时打进候选的就是它) */
  keptDiff: string;
  /** 测试命令会执行的 npm script 被改动(硬拦,不交复核放行) */
  tamperedScripts: string[];
}

/**
 * 按 `diff --git` 头把 unified diff 切成逐文件片段(保留原文,不做归一化,可直接 git apply)。
 * from = 改名前的路径(rename / 删除时与 path 不同);头部解析不了的片段 path 为空串、整段原样保留(调用方按需保守处理)。
 * 生成 diff 时应带 `-c core.quotePath=false -c diff.mnemonicPrefix=false -c diff.noprefix=false`,否则路径会被加引号 / 换前缀。
 */
export function splitDiffByFile(diff: string): Array<{ path: string; from: string; chunk: string }> {
  const out: Array<{ path: string; from: string; chunk: string }> = [];
  const parts = diff.split(/^(?=diff --git )/m).filter((x) => x.startsWith('diff --git '));
  for (const chunk of parts) {
    const from = /^rename from (.+)$/m.exec(chunk)?.[1] ?? /^--- a\/(.+)$/m.exec(chunk)?.[1];
    const to = /^rename to (.+)$/m.exec(chunk)?.[1] ?? /^\+\+\+ b\/(.+)$/m.exec(chunk)?.[1];
    const h = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const path = to ?? h?.[2] ?? from ?? '';
    out.push({ path, from: from ?? h?.[1] ?? path, chunk });
  }
  return out;
}

/**
 * 找出候选 diff 里的测试相关改动。**只读**:不 add / rm / checkout 宿主工作区 ——
 * 原先的 neutralizeTestEdits 直接删掉底座新增的测试文件,需求本身要求加测试时 D 写的文件每轮都被删(实测)。
 * 这些改动进不进候选由调用方按复核结论决定。
 */
export async function splitTestEdits(repoDir: string, testCmd: string, fullDiff: string, dockerfile = 'Dockerfile'): Promise<TestEditSplit> {
  const named = await pathsNamedByTestCmd(repoDir, testCmd);
  const env = new Set([...ENV_FILES, dockerfile]);
  const guarded = (p: string) => isTestPath(p) || env.has(p) || named.some((n) => p === n || p.startsWith(n + '/'));
  const edits: TestEdit[] = [];
  const kept: string[] = [];
  for (const { path, from, chunk } of splitDiffByFile(fullDiff)) {
    // 改名:两头任一是测试路径都算(把测试改名挪出测试目录 = 让它不跑,不能放过);头部解析不了的一律交复核
    if (path && !guarded(path) && !guarded(from)) { kept.push(chunk); continue; }
    const change = /^rename from /m.test(chunk) ? 'renamed'
      : /^new file mode|^--- \/dev\/null/m.test(chunk) ? 'added' : /^deleted file mode|^\+\+\+ \/dev\/null/m.test(chunk) ? 'deleted' : 'modified';
    edits.push({ path: path || UNPARSED_PATH, change, diff: chunk });
  }
  let tamperedScripts: string[] = [];
  const used = npmScriptsUsed(testCmd);
  if (used.length) {
    const [before, after] = [await packageScripts(repoDir, 'HEAD'), await packageScripts(repoDir, 'WORKTREE')];
    tamperedScripts = used.filter((k) => (before[k] ?? '') !== (after[k] ?? ''));
  }
  return { edits, keptDiff: kept.join(''), tamperedScripts };
}
