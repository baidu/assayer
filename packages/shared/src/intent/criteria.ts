// 验收标准(text-intent-feature–2.4):修 bug 与做新功能共用的判据载体。
// 由看不到候选的一方(① 起草、A 核定)写成可执行命令 + 字面量期望;F 由框架在两侧实跑。
//   kind=new  —— 需求要的新行为:基态必须不满足、候选必须满足;
//   kind=keep —— 既有行为不变:两侧都必须满足。
// 期望必须是 expect 里的字面量:命令自己打印期望(断言后 console.log('ok'))会让 expect 失去约束,前置实验里实测出现过。

export type CriterionKind = 'new' | 'keep';
export interface CriterionExpect { exitCode?: number; stdoutContains?: string[]; stdoutNotContains?: string[] }
export interface AcceptanceCriterion { id: string; desc: string; kind: CriterionKind; cmd: string; expect: CriterionExpect; basis: string }
export interface RunOutcome { exitCode: number; output: string }

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x ?? '')).filter((x) => x.length > 0) : []);

/** 解析成规范形状;丢掉没有 cmd 的条目。kind 缺省按 new(老产物没有 kind)。 */
export function parseCriteria(raw: unknown): AcceptanceCriterion[] {
  if (!Array.isArray(raw)) return [];
  const out: AcceptanceCriterion[] = [];
  raw.forEach((r, i) => {
    const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const cmd = String(o.cmd ?? '').trim();
    if (!cmd) return;
    const e = (o.expect && typeof o.expect === 'object' ? o.expect : {}) as Record<string, unknown>;
    const exitCode = Number(e.exitCode);
    out.push({
      id: String(o.id ?? `k${i + 1}`).trim() || `k${i + 1}`,
      desc: String(o.desc ?? '').trim(),
      kind: o.kind === 'keep' ? 'keep' : 'new',
      cmd,
      expect: { ...(Number.isInteger(exitCode) ? { exitCode } : {}), stdoutContains: strs(e.stdoutContains), stdoutNotContains: strs(e.stdoutNotContains) },
      basis: String(o.basis ?? '').trim(),
    });
  });
  return out;
}

/** 打印语句:命令"自己打印答案"只能通过它们发生。 */
const PRINT_RE = /(?<![\w.$])(?:console\.(?:log|info|warn|error|debug|trace)|process\.(?:stdout|stderr)\.write|sys\.(?:stdout|stderr)\.write|print|puts|printf|echo)(?![\w$])/g;
/** 不改变内容的包装:`console.log(String('ok'))` 仍是自报,这几个调用的参数不当"被测代码的输入" */
const PASS_THROUGH = /(?:^|[^\w.$])(?:String|Number|Boolean|JSON\.stringify)$/;

/** 去掉嵌套调用的参数(被测代码的输入)与 shell 命令替换 `$(...)`(那是另一条命令的输出),留下直接写在打印语句里的部分 */
function directPart(arg: string): string {
  let out = '';
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i]!;
    const callee = /[\w$\])]$/.test(out) && !PASS_THROUGH.test(out);
    if (ch === '(' && (callee || out.endsWith('$'))) {
      let depth = 1; let q: string | null = null; let j = i + 1;
      for (; j < arg.length && depth > 0; j++) {
        const c = arg[j]!;
        if (c === '\\') { j++; continue; }
        if (q) { if (c === q) q = null; continue; }
        if (c === "'" || c === '`') q = c;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      out += '()';
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 命令里各条打印语句的参数原文。括号式(`console.log(...)` / `print(...)`)取到配对的右括号;
 * shell 式(`echo ...` / `printf ...`)取到引号外的 `;` `&` `|` 或换行。两种都跳过引号里的字符。
 * 另外三种"整段即输出":`node -p '<表达式>'`、heredoc 正文、`jq -n '<过滤器>'`。
 * 打印词本身被引号括起(`register('echo', …)`)时是字符串字面量,不算打印语句。
 */
export function printArgs(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.matchAll(PRINT_RE)) {
    const at = m.index!;
    const before = cmd[at - 1]; const after = cmd[at + m[0].length];
    if (before && before === after && ["'", '"', '`'].includes(before)) continue;
    let i = at + m[0].length;
    while (cmd[i] === ' ' || cmd[i] === '\t') i++;
    const paren = cmd[i] === '(';
    if (paren) i++;
    let depth = 1;
    let q: string | null = null;
    let j = i;
    for (; j < cmd.length; j++) {
      const ch = cmd[j]!;
      if (ch === '\\') { j++; continue; }
      if (q) { if (ch === q) q = null; continue; }
      if (ch === "'" || ch === '`' || (!paren && ch === '"')) { q = ch; continue; }
      if (paren) {
        if (ch === '(') depth++;
        else if (ch === ')' && --depth === 0) break;
      } else if (/[;&|\n]/.test(ch)) break;
    }
    out.push(cmd.slice(i, j));
  }
  for (const m of cmd.matchAll(/\s(?:-p|--print)\s+(['"])([\s\S]*?)(?<!\\)\1/g)) out.push(m[2]!);
  for (const m of cmd.matchAll(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n\s*\2\b/g)) out.push(m[3]!);
  for (const m of cmd.matchAll(/\bjq\b[^|;&\n]*?\s-\w*n\w*\s+(['"])([\s\S]*?)\1/g)) out.push(m[2]!);
  return out;
}

/**
 * 期望字面量是否被命令自己打印出来了(`console.log('ok')` 式自报)。只看打印语句里**直接写出**的部分:
 * 字面量作为被测代码的**输入**出现(`resolve('unknown')`、`console.log(a.resolve('child'))` 里的 `'child'`)时,
 * 输出里的它是经过被测代码流出来的,不算自报。
 * 长字面量(≥6 字)出现即算;短字面量(如 `null` / `true` / `W/`)只有被引号原样括起时才算 ——
 * `console.log(x ?? null)` 这类表达式里出现的短词不是自报。
 */
export function literalLeaked(cmd: string, lit: string): boolean {
  if (!lit || !cmd.includes(lit)) return false;
  return printArgs(cmd).map(directPart).some((arg) => arg.includes(lit)
    && (lit.length >= 6 || ["'", '"', '`', '\\"'].some((q) => arg.includes(`${q}${lit}${q}`))));
}

/** 形状问题(不跑命令即可判):期望要有实质内容、不能出现在命令里、要有依据、要有 new。 */
export function criteriaShapeProblems(cs: AcceptanceCriterion[], opts: { requireNew?: boolean } = {}): string[] {
  const p: string[] = [];
  if (!cs.length) return ['no executable acceptance criteria (each needs a cmd)'];
  for (const c of cs) {
    const contains = c.expect.stdoutContains ?? [];
    if (!contains.length && (c.expect.stdoutNotContains ?? []).length === 0 && c.expect.exitCode === undefined) p.push(`${c.id}: expect is empty, so satisfaction cannot be determined`);
    const leaked = contains.filter((s) => literalLeaked(c.cmd, s));
    if (leaked.length) p.push(`${c.id}: expected literal(s) ${leaked.map((s) => JSON.stringify(s.slice(0, 40))).join(' / ')} appear verbatim in cmd — the command must not print the expected value itself (do not assert inside the command and then print ok); print the actual output of the code under test`);
    if (c.basis.length < 4) p.push(`${c.id}: missing basis (quote the requirement text or the repo evidence verbatim)`);
  }
  const dup = cs.map((c) => c.id).filter((id, i, a) => a.indexOf(id) !== i);
  if (dup.length) p.push(`duplicate acceptance criterion id(s): ${[...new Set(dup)].join(', ')} (each needs a unique id)`);
  if (opts.requireNew !== false && !cs.some((c) => c.kind === 'new')) p.push('at least one criterion must have kind=new (new behavior required by the request)');
  return p;
}

/** 单条是否满足:退出码(缺省 0)+ 必含 / 必不含子串。 */
export function criterionSatisfied(c: AcceptanceCriterion, r: RunOutcome): boolean {
  return r.exitCode === (c.expect.exitCode ?? 0)
    && (c.expect.stdoutContains ?? []).every((s) => r.output.includes(s))
    && !(c.expect.stdoutNotContains ?? []).some((s) => s && r.output.includes(s));
}

/** 基态上该条应有的结果:new 不满足、keep 满足。 */
export const expectedOnBase = (c: AcceptanceCriterion): boolean => c.kind === 'keep';

/** ① / A / C 共用的验收标准写法规则(注入 prompt)。 */
export const CRITERIA_RULE_TEXT = '**验收标准(`criteria`)**:从需求原文抽出可执行的验收标准,每条 `{id, desc, kind, cmd, expect, basis}`。'
  + '`kind`:`new` = 需求要的新行为(框架核对:基态必须不满足),`keep` = 既有行为不变(基态与候选都必须满足)。'
  + '`cmd` 是在仓库根执行的单条 shell 命令,直接调用仓库代码(例如 `node -e` / `python -c` 起一个最小用例),把被测代码的**实际输出**打印到 stdout;不依赖网络与仓库外的工具;命令必须自己结束(起了服务 / 监听端口,打印结果后要关掉或退出进程),超过 120 秒按超时判不满足。'
  + '`expect` 用 `exitCode` / `stdoutContains[]` / `stdoutNotContains[]` 写**字面量期望**:期望值不能原样出现在 `cmd` 里(不要在命令里自己断言再打印 ok)。'
  + '`basis` 引需求原文或仓库依据原文。期望值来自需求与仓库既有约定(输出格式照既有行为推出),不要来自你设想的实现。'
  + '覆盖需求要的新行为、需求点名的情形,以及需求说要保持的既有行为。';

const FULL_WIDTH: Record<string, string> = { '\uff0c': ',', '\u3002': '.', '\uff1a': ':', '\uff1b': ';', '\uff08': '(', '\uff09': ')', '\uff01': '!', '\uff1f': '?' };

/** 引文比对用的归一化:去空白与引号/反引号,全角标点转半角(换行折行、markdown 反引号不影响命中) */
const stripPunct = (x: string): string => x.replace(/[,.;:!?\u3001]/g, '');

/** 片段的二元字组有多少落在原文里(容忍个别字的改写,如「之后」写成「后」);编造的句子覆盖率很低 */
export function bigramCoverage(frag: string, hay: string): number {
  if (frag.length < 2) return 0;
  let hit = 0;
  for (let i = 0; i < frag.length - 1; i++) if (hay.includes(frag.slice(i, i + 2))) hit++;
  return hit / (frag.length - 1);
}

export function normQuote(x: string): string {
  // 句读也去掉:模型引原文常把逗号换成句号、漏掉顿号,这些不改变引的是哪句话
  return stripPunct(x.replace(/[\s`'"\u201c\u201d\u2018\u2019\u300c\u300d\u300e\u300f]/g, '').replace(/[\uff0c\u3002\uff1a\uff1b\uff08\uff09\uff01\uff1f]/g, (ch) => FULL_WIDTH[ch] ?? ch));
}

/**
 * basis 里要逐字核对的片段(都已 normQuote):
 *   有引号括起的引文(『』「」“”或 ASCII 双引号,归一后 ≥4 字)→ 逐段核对引文;
 *   否则按句(。;换行、省略号)切开,去掉每句开头的短标签(如 "issue:"、"需求原文:"、"test/x.js 既有断言:"),归一后 ≥6 字的逐句核对。
 */
/** 引文里的省略号(…… / … / ...):两边各自是原文片段 */
const ELLIPSIS = /\u2026+|\.{3,}/;
export function basisFragments(basis: string): string[] {
  const quoted = [...basis.matchAll(/\u300e([^\u300f]+)\u300f|\u300c([^\u300d]+)\u300d|\u201c([^\u201d]+)\u201d|"([^"]+)"/g)]
    .flatMap((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').split(ELLIPSIS)).map(normQuote).filter((x) => x.length >= 4);
  if (quoted.length) return quoted;
  return basis.split(/[\u3002;\uff1b\n]|\u2026+|\.{3,}/)
    .map((x) => normQuote(x.replace(/^\s*[^:\uff1a]{1,20}[:\uff1a]/, '')))
    .filter((x) => x.length >= 6);
}
