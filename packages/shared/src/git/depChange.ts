// 依赖/包源变更的【确定性】检测器:不判对错,只把这类改动挑出来强制点名。
//
// 为什么要确定性版本(实测教训):base 修复为了让 build 通过,把 Dockerfile 里
// `e2b==1.11.2`(私有 fork)降级成公共源 `e2b==1.11.1`,并把 `--index-url` 从
// 内部 pip 源换成 pypi.org。这两条会随 CR 合进产品仓、影响所有人的构建与运行时,
// 属于最危险的一类"顺带改动"。那次是 ④ 的模型注意到了 —— 但靠模型注意力就意味着下次可能漏。
// 这类模式完全可以正则抓,抓到就强制列进 concerns 要 owner 确认,零成本、100% 复现。
//
// 定位:分类器,不是判官。它不给 pass/fail,只回答"这个 diff 里有没有动依赖或包源"。

export type DepChangeKind =
  | 'pkg-version'     // 依赖版本变了(含私有 fork 后缀被去掉)
  | 'pkg-source'      // 包源/registry/index-url 变了
  | 'apt-source';     // apt 源清单变了

export interface DepChange {
  kind: DepChangeKind;
  /** 触发的行(去掉 +/- 前缀) */
  line: string;
  /** 人读的一句话:改了什么 */
  what: string;
}

const RULES: Array<{ kind: DepChangeKind; re: RegExp; what: (m: RegExpExecArray) => string }> = [
  // pip:e2b==1.11.2 / package==1.2.3
  { kind: 'pkg-version', re: /^([A-Za-z0-9._-]+)==([A-Za-z0-9._+-]+)/, what: (m) => `pip dependency ${m[1]} version changed to ${m[2]}` },
  // npm/pnpm:"pkg": "^1.2.3" 或 pkg@1.2.3
  { kind: 'pkg-version', re: /"([A-Za-z0-9@/._-]+)"\s*:\s*"([~^>=<]*[0-9][A-Za-z0-9._-]*)"/, what: (m) => `npm dependency ${m[1]} version changed to ${m[2]}` },
  { kind: 'pkg-version', re: /\b(?:npm|pnpm|yarn)\s+(?:install|add)\s+-?g?\s*([A-Za-z0-9@/._-]+)@([0-9][A-Za-z0-9._-]*)/, what: (m) => `installs ${m[1]}@${m[2]}` },
  // maven:<version>1.2.3</version>
  { kind: 'pkg-version', re: /<version>\s*([^<\s]+)\s*<\/version>/, what: (m) => `maven version changed to ${m[1]}` },
  // 直接用 curl/wget 从 URL 取包(实测 base 修复就是这样引入 npm-11.3.0.tgz 的:
  // 没有 `npm install pkg@ver` 也没有 `==`,只有一个 tarball URL,前面几条规则都抓不到)
  { kind: 'pkg-version', re: /(?:curl|wget)\s[^\n]*?\/([A-Za-z0-9._-]+?)-(\d+\.\d+(?:\.\d+)?[A-Za-z0-9._+-]*)\.(?:tgz|tar\.gz|tar\.xz|whl|zip)/, what: (m) => `fetches package ${m[1]} ${m[2]} directly from a URL` },
  // 包源:--index-url / --registry / registry= / extra-index-url
  { kind: 'pkg-source', re: /--(?:extra-)?index-url[=\s]+(\S+)/, what: (m) => `pip package source changed to ${m[1]}` },
  { kind: 'pkg-source', re: /--registry[=\s]+(\S+)/, what: (m) => `npm registry changed to ${m[1]}` },
  { kind: 'pkg-source', re: /\bregistry\s*=\s*(\S+)/, what: (m) => `registry config changed to ${m[1]}` },
  // apt 源
  { kind: 'apt-source', re: /^deb\s+(?:\[[^\]]*\]\s*)?(\S+)/, what: (m) => `apt source changed to ${m[1]}` },
  { kind: 'apt-source', re: /sources\.list(?:\.d)?[^\s]*\s*(?:>|>>)/, what: () => 'apt source list was rewritten' },
];

/** 扫 diff 的【新增行】(+):命中即记一条。只看 + 行 —— 删除旧依赖不算引入风险,换成什么才算。
 *  同一行可能同时改了版本和包源(实测:`npm install -g pnpm@11.3.0 --registry=<私有源>`),
 *  所以按【每行每类各记一条】而不是"一行只记一条",否则先命中版本规则就会把包源变更吞掉。 */
export function detectDependencyChanges(diff: string): DepChange[] {
  const out: DepChange[] = [];
  const seen = new Set<string>();
  for (const raw of diff.split('\n')) {
    if (!raw.startsWith('+') || raw.startsWith('+++')) continue;
    const line = raw.slice(1).trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const kindsThisLine = new Set<DepChangeKind>();
    for (const r of RULES) {
      if (kindsThisLine.has(r.kind)) continue;
      const m = r.re.exec(line);
      if (!m) continue;
      const key = `${r.kind}|${line}`;
      if (seen.has(key)) { kindsThisLine.add(r.kind); continue; }
      seen.add(key);
      kindsThisLine.add(r.kind);
      out.push({ kind: r.kind, line: line.slice(0, 240), what: r.what(m) });
    }
  }
  return out;
}

/** 转成 concerns 文案:统一措辞,② 与 ④ 用同一份,避免两处口径漂。 */
export function depChangeConcerns(changes: DepChange[]): string[] {
  return changes.map((c) => {
    const head = c.kind === 'pkg-source' ? 'package source/registry changed'
      : c.kind === 'apt-source' ? 'apt source changed' : 'dependency version changed';
    return `${head} (requires owner confirmation): ${c.what}. Such changes affect everyone's build/runtime once merged via CR. If the original value was an internal fork (e.g. ),`
      + `replacing it with the same-named version from a public source is not equivalent; please confirm there is no functional difference. Triggering line: ${c.line}`;
  });
}
