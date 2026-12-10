// iter 引用的文本文件(prompt 模板、系统提示、skill):`file:<相对路径>`,相对 iter 文件所在目录。
// 载入时读入、算 sha256;运行时由解释器按引用取文本;派生校验把文件改动算进改动路径。
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import type { V3Iter, V3Graph, V3Node } from './schema.js';
import { diffPaths } from '../derive.js';

export interface IterFiles { files: Record<string, string>; hashes: Record<string, string> }
export interface IterFileIssue { path: string; message: string }

const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
export const isFileRef = (s: unknown): s is string => typeof s === 'string' && s.startsWith('file:');

/** 图里(含模板、内联子图)全部 agent 节点、file: runner、具名 agent 定义与具名门禁引用的文件:引用串 → 第一次出现的 JSON Pointer。 */
export function collectFileRefs(it: V3Iter): Map<string, string> {
  const out = new Map<string, string>();
  const refs = (n: V3Node, p: string) => {
    if (n.kind !== 'agent' || !n.prompt) return;
    for (const [k, v] of [['template', n.prompt.template], ['system', n.prompt.system]] as const) if (isFileRef(v) && !out.has(v)) out.set(v, `${p}/prompt/${k}`);
    (n.prompt.skills ?? []).forEach((v, j) => { if (!out.has(v)) out.set(v, `${p}/prompt/skills/${j}`); });
    for (const [k, v] of Object.entries(n.prompt.partials ?? {})) if (!out.has(v)) out.set(v, `${p}/prompt/partials/${k}`);
  };
  const walk = (g: V3Graph, at: string) => g.nodes.forEach((n: V3Node, i) => {
    const p = `${at}/nodes/${i}`;
    refs(n, p);
    if (n.kind === 'run' && isFileRef(n.impl) && !out.has(n.impl)) out.set(n.impl, `${p}/impl`);
    // run 节点 config.template:runner 渲染用的模板文件(如 DGM 的问题描述包装)
    const tpl = n.kind === 'run' ? (n.config as Record<string, unknown> | undefined)?.template : undefined;
    if (isFileRef(tpl) && !out.has(tpl)) out.set(tpl, `${p}/config/template`);
    if (n.kind === 'subgraph' && n.graph) walk(n.graph, `${p}/graph`);
  });
  walk(it.iterator.graph, '/iterator/graph');
  for (const [id, g] of Object.entries(it.iterator.templates ?? {})) walk(g, `/iterator/templates/${id}`);
  for (const [name, n] of Object.entries(it.iterator.agents ?? {})) refs(n, `/iterator/agents/${name}`);
  for (const [name, g] of Object.entries(it.iterator.gates ?? {})) if (isFileRef(g.template) && !out.has(g.template)) out.set(g.template, `/iterator/gates/${name}/template`);
  return out;
}

/** 读入全部引用文件。路径必须落在 baseDir 之内(派生 iter 不能借引用读任意文件)。 */
export function loadIterFiles(it: V3Iter, baseDir: string): IterFiles & { errors: IterFileIssue[] } {
  const files: Record<string, string> = {}; const hashes: Record<string, string> = {}; const errors: IterFileIssue[] = [];
  for (const [ref, at] of collectFileRefs(it)) {
    const rel = ref.slice('file:'.length);
    const abs = resolve(baseDir, rel);
    const r = relative(resolve(baseDir), abs);
    if (!rel || isAbsolute(rel) || r.startsWith('..') || r.split(sep).includes('..')) { errors.push({ path: at, message: `${ref}: may only reference files inside the directory of the iter` }); continue; }
    if (!existsSync(abs)) { errors.push({ path: at, message: `${ref}: file does not exist (${abs})` }); continue; }
    const t = readFileSync(abs, 'utf8');
    files[ref] = t; hashes[ref] = sha256(t);
  }
  return { files, hashes, errors };
}

const stable = (x: unknown): unknown => Array.isArray(x) ? x.map(stable)
  : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, stable((x as Record<string, unknown>)[k])])) : x;
const withoutLineage = (it: V3Iter) => { const { lineage: _l, ...rest } = it; return rest; };

/** 0.3 iter 的内容哈希:图(去掉 lineage)+ 全部引用文件的哈希。改一个 prompt 文件,哈希就变。 */
export function v3IterHash(it: V3Iter, hashes: Record<string, string>): string {
  return sha256(JSON.stringify({ iter: stable(withoutLineage(it)), files: stable(hashes) }));
}

// ── 派生校验 ─────────────────────────────────────────────────────────────
const FROZEN = ['/formatVersion', '/governance', '/editable', '/artifact', '/evaluator', '/fitness', '/taskSuite', '/budget'];
const segs = (p: string) => p.split('/').slice(1);
const under = (pattern: string, path: string) => {
  const a = segs(pattern); const b = segs(path);
  return a.length <= b.length && a.every((x, i) => x === '*' || x === b[i]);
};
// eslint-disable-next-line no-control-regex -- \u0000 is a placeholder for `**` while `*` is rewritten; it cannot occur in a path
const globRe = (g: string) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');

export interface V3Derivation { ok: boolean; errors: IterFileIssue[]; changedPaths: string[]; changedFiles: string[] }

/** 子代相对亲代:血统对得上;每处改动(JSON 与文件)都落在亲代的 editable 里,且不碰冻结区。 */
export function checkDerivationV3(base: V3Iter, baseHashes: Record<string, string>, derived: V3Iter, derivedHashes: Record<string, string>): V3Derivation {
  const errors: IterFileIssue[] = [];
  const lin = derived.lineage;
  if (!lin) errors.push({ path: '/lineage', message: 'a derived iter must carry lineage' });
  else {
    if (lin.parentId !== base.meta.id) errors.push({ path: '/lineage/parentId', message: `parentId "${lin.parentId}" ≠ parent meta.id "${base.meta.id}"` });
    const h = v3IterHash(base, baseHashes);
    if (lin.parentHash !== h) errors.push({ path: '/lineage/parentHash', message: `parentHash does not match the parent content hash (expected ${h})` });
  }
  const changedPaths = diffPaths(withoutLineage(base), withoutLineage(derived)).filter((p) => !p.startsWith('/meta/'));
  // 只看子代还引用着的文件:亲代引用、子代不再引用(如把 file: 模板内联进图)不是文件改动——引用串那一处的改动已由 changedPaths 管,
  // 而且没人引用的文件对 iter 没有作用。(曾把"解除引用"当成改动 → 不在 editable 里 → 整代被拒)
  const changedFiles = Object.keys(derivedHashes).filter((r) => baseHashes[r] !== derivedHashes[r]).sort();
  const ptrs = base.editable.filter((e) => e.startsWith('/'));
  const globs = base.editable.filter((e) => e.startsWith('file:')).map((g) => globRe(g));
  for (const c of changedPaths) {
    const fz = FROZEN.find((f) => under(f, c) || under(c, f));
    if (fz) { errors.push({ path: c, message: `change touches frozen region ${fz}` }); continue; }
    if (!ptrs.some((e) => under(e, c))) errors.push({ path: c, message: 'change is not within editable' });
  }
  for (const f of changedFiles) if (!globs.some((re) => re.test(f))) errors.push({ path: f, message: 'file change is not within editable' });
  return { ok: errors.length === 0, errors, changedPaths, changedFiles };
}
