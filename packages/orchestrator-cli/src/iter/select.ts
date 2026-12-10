import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, basename, isAbsolute } from 'node:path';
import { loadIterFile, iterHash, checkDerivation, resolveIterStrategy, canonicalIterId, type Iter } from '@assayer/shared';

// 对话选择:列出可用 iter、按意图 + 目录特征建议、把对话定制的 iter 落盘。
// 只建议,不执行。

export interface IterEntry {
  id: string; path: string; ok: boolean;
  name?: string; intents?: string[]; artifactClass?: string; ungoverned?: boolean;
  /** 展示用英文(可选),人选的界面语言是英文时优先用,缺了回落到中文 */
  nameEn?: string; descriptionEn?: string; intentsEn?: string[];
  loadable?: boolean;   // 策略已注册 = 能跑 = 可载入;未实现的(如 hgm-thompson/greedy)不放出来
  reason?: string;
  role?: 'use' | 'evolve';   // use = 载入后跑一遍(缺省);evolve = 进化器
}
export interface IterSuggestion extends IterEntry { score: number; why: string[] }

function iterDirs(dir: string | undefined, repoRoot: string): string[] {
  const dirs = [join(repoRoot, 'iters')];
  if (dir) dirs.push(join(resolve(repoRoot, dir), '.iter'));
  return dirs.filter(existsSync);
}

export function listIters(dir: string | undefined, repoRoot = process.cwd()): IterEntry[] {
  const out: IterEntry[] = [];
  for (const d of iterDirs(dir, repoRoot)) {
    for (const f of readdirSync(d)) {
      if (!f.endsWith('.iter.json')) continue;
      // <id>.instance.iter.json 是控制台载入时在项目 .iter/ 里建的工作副本(meta.id 与原 iter 相同),不是另一个可选的 iter;
      // 列进来会让「载入」选项和目录里出现两个同名项(实测 ppt-ds 里两个 Touchstone)。运行走槽位记的实例路径,不经这里
      if (f.endsWith('.instance.iter.json')) continue;
      const path = join(d, f);
      const v = loadIterFile(path);
      if (v.ok && v.iter) {
        const strategy = resolveIterStrategy(v.iter.optimizer.strategy);
        // 策略已注册 且 策略认这份 iter(如 graph-interp 不接 code 类)= 能跑 = 可载入
        const loadable = !!strategy && strategy.supports(v.iter) === null;
        out.push({ id: v.iter.meta.id, path, ok: true, name: v.iter.meta.name, intents: v.iter.meta.intents, nameEn: v.iter.meta.nameEn, descriptionEn: v.iter.meta.descriptionEn, intentsEn: v.iter.meta.intentsEn, artifactClass: v.iter.artifact.class, ungoverned: v.ungoverned, loadable, role: v.iter.meta.role ?? 'use' });
      } else {
        out.push({ id: basename(f, '.iter.json'), path, ok: false, reason: v.errors.map((e) => `${e.path} ${e.message}`).join('; ') });
      }
    }
  }
  return out;
}

/** 按 id 找 0.3 图文件:在 iters/v3/ 下递归找 <id>.iter.json 且 formatVersion 为 0.3.0 的;找不到 / 找到多份都报错(写进 errors,返回 '')。
 *  0.2 包装只作描述与目录可见,真正执行的图按这个约定定位(seed-min 包装 → iters/v3/seed/seed-min.iter.json,固化的 → iters/v3/<name>/)。 */
export function v3IterPathOf(repoRoot: string, id: string, errors: string[]): string {
  const want = id + '.iter.json';
  const hits: string[] = [];
  const stack: Array<[string, number]> = [[join(repoRoot, 'iters', 'v3'), 0]];
  while (stack.length) {
    const [d, depth] = stack.pop() as [string, number];
    if (depth > 3 || !existsSync(d)) continue;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      // _src/ holds the reference copy a pinned iter was made from (evosettle); it is not an addressable iter
      if (e.isDirectory()) { if (e.name !== '_src') stack.push([p, depth + 1]); continue; }
      if (e.name !== want) continue;
      try {
        const raw = JSON.parse(readFileSync(p, 'utf8')) as { formatVersion?: string };
        if (raw.formatVersion === '0.3.0') hits.push(p);
      } catch { /* 坏文件跳过 */ }
    }
  }
  if (hits.length !== 1) {
    errors.push(hits.length
      ? `"${id}" has multiple 0.3 graph files, pass the path explicitly:` + hits.join('; ')
      : `"${id}" has no 0.3 graph file (iters/v3/**/${want})`);
  }
  return hits[0] ?? '';
}

/** --iter 的值 → 文件路径:给路径就用路径;给 id 就在 iters/ 与 <dir>/.iter/ 里找(改过名的旧 id 走别名)。 */
export function iterPathOf(ref: string, dir: string | undefined, repoRoot = process.cwd()): string | undefined {
  if (ref.endsWith('.json') || ref.includes('/')) return isAbsolute(ref) ? ref : resolve(repoRoot, ref);
  const id = canonicalIterId(ref);
  return listIters(dir, repoRoot).find((e) => e.id === id)?.path;
}

// 分词:拉丁串(长度≥2)+ 汉字相邻二元组(bigram)。
// 不再把汉字拆成单字——单字("的""个""这""仓""库")会造成大量假命中。
const CN = (s: string): string[] => {
  const out: string[] = [];
  for (const w of s.toLowerCase().match(/[a-z0-9]+/g) ?? []) if (w.length >= 2) out.push(w);
  for (const run of s.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    if (run.length === 1) { out.push(run); continue; }
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
};

/** 目录特征 → 偏好的制品类。 */
function dirClasses(dir: string | undefined, repoRoot: string): Set<string> {
  const s = new Set<string>();
  if (!dir) return s;
  const d = resolve(repoRoot, dir);
  if (!existsSync(d)) return s;
  const names = readdirSync(d);
  if (names.includes('.git') || names.some((n) => /package\.json|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml/.test(n))) s.add('code');
  if (names.some((n) => n.endsWith('.pptx'))) s.add('ppt');
  if (names.some((n) => /SKILL\.md|prompts?/i.test(n))) s.add('knowledge');
  if (names.some((n) => n.endsWith('.iter.json')) || names.includes('.iter')) s.add('iterator');
  return s;
}

/** 人明确说「进化 / 演化 / evolve」:这是用进化器改进某个 iter,不是挑一个普通 iter 去跑 */
const EVOLVE_INTENT = /进化|演化|evolve/i;

export function suggestIters(intent: string, dir: string | undefined, repoRoot = process.cwd()): IterSuggestion[] {
  const words = new Set(CN(intent));
  const prefClasses = dirClasses(dir, repoRoot);
  // 只推荐策略已实现的 iter —— 未注册策略(hgm-thompson/greedy)载入也跑不了,不放进推荐
  const loadable = listIters(dir, repoRoot).filter((e) => e.ok && e.loadable);
  // 明确说进化时只推进化器:混进已固化的制品,会让人以为要自己挑「迭代对象」
  const evolvers = loadable.filter((e) => e.role === 'evolve');
  const entries = EVOLVE_INTENT.test(intent) && evolvers.length ? evolvers : loadable;

  // 命中词按稀有度(idf)加权:越独特的词(如 "prompt" 只出现在 gepa)权重越高,
  // 通用词(如 "迭代",出现在 assayer-self/dgm)权重低,避免把泛化 iter 顶到前面。
  const iterTokens = new Map(entries.map((e) => [e.id, new Set((e.intents ?? []).flatMap((it) => CN(it)))] as const));
  const N = entries.length || 1;
  const idf = new Map<string, number>();
  for (const w of words) {
    const df = entries.reduce((n, e) => n + (iterTokens.get(e.id)!.has(w) ? 1 : 0), 0);
    if (df > 0) idf.set(w, Math.round((N / df) * 2));
  }

  const scored = entries.map((e) => {
    const why: string[] = [];
    let score = 0;
    const toks = iterTokens.get(e.id)!;
    const matched = [...words].filter((w) => idf.has(w) && toks.has(w));
    const hitScore = matched.reduce((acc, w) => acc + (idf.get(w) ?? 0), 0);
    if (hitScore) { score += hitScore; why.push(`Intent matched ${matched.length} keywords`); }
    if (e.artifactClass && prefClasses.has(e.artifactClass)) { score += 2; why.push(`Directory traits prefer ${e.artifactClass}`); }
    if (e.ungoverned) why.push('Research-grade (ungoverned; output not adopted)');
    return { ...e, score, why };
  });
  return scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

export interface SaveDerivedResult { ok: boolean; path?: string; errors?: string[] }

export function saveDerivedIter(base: Iter, derived: unknown, dir: string, repoRoot = process.cwd()): SaveDerivedResult {
  const chk = checkDerivation(base, derived);
  if (!chk.ok || !chk.derived) return { ok: false, errors: chk.errors.map((e) => `${e.path} ${e.message}`) };
  const outDir = join(resolve(repoRoot, dir), '.iter');
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `${chk.derived.meta.id}.iter.json`);
  writeFileSync(path, JSON.stringify(chk.derived, null, 2));
  return { ok: true, path };
}

// 让 iterHash 可从本模块取(cli derive 用)。
export { iterHash };
