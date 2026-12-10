// 测试命令静态检查:返回违规说明(带命中片段);空数组 = 通过。
// 判定 = baseline FAIL 且 candidate PASS,底座若能让测试命令恒返回 0,判定就不可信。
const PATTERNS: Array<{ re: RegExp; why: string }> = [
  { re: /\|\|\s*(true|:|exit\s+0)\b/, why: 'constructs like `|| true` swallow the exit code of a failed test' },
  { re: /;\s*(true|:|exit\s+0)\s*$/, why: 'a trailing `; true` / `; exit 0` makes the command always return 0' },
  { re: /(^|[^&><])&(?![&>])/, why: 'running in the background with `&` returns 0 immediately without waiting for the test to finish' },
  { re: /\bset\s+\+e\b/, why: '`set +e` ignores failures of intermediate commands' },
  { re: /(^|[^|])\|(?!\|)/, why: 'a pipeline only keeps the exit code of its last segment (sh has no pipefail), so a test failure is swallowed' },
  { re: /\bgit\s+(apply|am|checkout|switch|restore|reset|stash|clean|commit|cherry-pick|revert|merge|rebase|pull|fetch)\b/, why: 'the test command must not change git state (it would replace the code under test)' },
  { re: /(^|\s)(PYTHONPATH|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|GOPATH|GOFLAGS)=/, why: 'environment variables that change module/library search paths may make the tests run something other than the delivered code' },
];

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
