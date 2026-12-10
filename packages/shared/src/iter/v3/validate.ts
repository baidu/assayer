// 0.3 跨字段校验:schema 之外的规则。错误 = 不能跑;告警 = 能跑但要注意。
import { loadIterFiles, isFileRef } from './files.js';
import { gateSections } from './gateTemplate.js';
import { V3IterSchema, V3GraphSchema, FILE_RUNNER_CATEGORIES, type V3Graph, type V3Node, type V3Route, type V3Iter } from './schema.js';

export interface V3Issue { path: string; message: string }
export interface V3ValidateResult { ok: boolean; errors: V3Issue[]; warnings: V3Issue[]; iter?: V3Iter;
  /** 给了 baseDir 时:引用文件的文本与 sha256(引用串为键)。 */
  files?: Record<string, string>; fileHashes?: Record<string, string> }
export interface V3ValidateOptions {
  /** 查 run 的 impl 注册在哪个类别(不传则不查注册)。 */
  categoryOf?: (impl: string) => string | undefined;
  /** 运行前校验:impl 未注册算错误(只做格式校验 / 转换时保持警告) */
  requireRegistered?: boolean;
  /** 查执行档名是否已注册(不传则不查);配合 requireRegistered 决定报错还是告警。 */
  execTierKnown?: (name: string) => boolean;
  /** iter 文件所在目录:给了就读入并校验全部 `file:` 引用。 */
  baseDir?: string;
  maxDepthError?: number;   // 默认 16:超过报错(Touchstone 真实深度:T0→T1→③→T4→TBC→各轮→TCR→TCO ≈ 10 层)
  maxDepthWarn?: number;    // 默认 12:超过告警
}

const routeTarget = (r: V3Route | undefined): string | undefined =>
  r && typeof r === 'object' && 'to' in r ? r.to : undefined;

/** 某个 check 节点按其判定方式会产生的路由键。 */
export function checkKeys(n: Extract<V3Node, { kind: 'check' }>): string[] | undefined {
  switch (n.eval) {
    case 'rule': return [...new Set([...n.rules.map((r) => r.key), n.default])];
    case 'route-on': return n.map ? [...new Set([...Object.values(n.map), ...(n.default ? [n.default] : [])])] : undefined;
    case 'limit': return ['under', 'over'];
    case 'budget': return ['has', 'exhausted'];
    default: return undefined;   // legacy:键由旧实现决定,无法静态得知
  }
}

export function validateV3Graph(
  root: V3Graph, templates: Record<string, V3Graph> = {}, opts: V3ValidateOptions = {},
): { errors: V3Issue[]; warnings: V3Issue[] } {
  const errors: V3Issue[] = []; const warnings: V3Issue[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  const warn = (path: string, message: string) => warnings.push({ path, message });
  const maxErr = opts.maxDepthError ?? 16; const maxWarn = opts.maxDepthWarn ?? 12;

  /** 取值路径的头:task / iter / config / item / index,或作用域链上(本层与外层)的节点 id。 */
  const BUILTIN = new Set(['task', 'iter', 'config', 'item', 'index']);
  const exprVars = (e: unknown, out: string[]) => {
    if (!e || typeof e !== 'object') return;
    const x = e as { var?: unknown; args?: unknown[] };
    if (typeof x.var === 'string') out.push(x.var);
    for (const a of x.args ?? []) exprVars(a, out);
  };
  const walk = (g: V3Graph, path: string, depth: number, outerStores: Set<string>, isTop: boolean, seenTpl: string[], outerNames: Set<string> = new Set()) => {
    if (depth > maxErr) { err(path, `subgraph nesting depth ${depth} exceeds the limit of ${maxErr}`); return; }
    if (depth > maxWarn) warn(path, `subgraph nesting depth ${depth} exceeds the recommended ${maxWarn}`);
    const ids = new Set<string>();
    for (const n of g.nodes) {
      if (ids.has(n.id)) err(`${path}/${n.id}`, `duplicate node id: ${n.id}`);
      ids.add(n.id);
    }
    if (!ids.has(g.entry)) err(path, `entry "${g.entry}" is not among the nodes of this layer`);
    // 可达性:从 entry 沿 next / on / onExhausted 走不到的节点(store 除外)是死节点,读它输出的绑定只会取到 undefined
    {
      const seen = new Set<string>(); const todo = [g.entry];
      while (todo.length) {
        const id = todo.pop()!; if (seen.has(id)) continue; seen.add(id);
        const n = g.nodes.find((x) => x.id === id) as { next?: V3Route; on?: Record<string, V3Route>; onExhausted?: V3Route } | undefined;
        if (!n) continue;
        for (const r of [n.next, n.onExhausted, ...Object.values(n.on ?? {})]) { const t = routeTarget(r); if (t !== undefined) todo.push(t); }
      }
      for (const n of g.nodes) if (n.kind !== 'store' && !seen.has(n.id)) err(`${path}/${n.id}`, `node "${n.id}" is unreachable from entry "${g.entry}"`);
    }
    const stores = new Set([...outerStores, ...g.nodes.filter((n) => n.kind === 'store').map((n) => n.id)]);
    const names = new Set([...outerNames, ...ids]);
    // 绑定 / 判据里引用的取值路径:头必须是内置名或作用域里的节点(拼错或引用不存在的节点,运行时只会悄悄取到 undefined)
    const checkPaths = (at: string, paths: string[]) => {
      for (const p of paths) { const head = p.split('.')[0]!; if (!BUILTIN.has(head) && !names.has(head)) err(at, `in value path "${p}", "${head}" is not a node in scope (nor task / iter / config / item / index)`); }
    };
    const bindPaths = (b: unknown): string[] => (typeof b === 'string' ? [b] : []);
    const routePaths = (r: V3Route | undefined): string[] => {
      const set = r && typeof r === 'object' && 'return' in r ? (r.return as { set?: Record<string, unknown> }).set : undefined;
      return Object.values(set ?? {}).flatMap(bindPaths);
    };
    const isStore = (id: string) => stores.has(id);
    const checkRoute = (at: string, r: V3Route | undefined) => {
      const t = routeTarget(r);
      if (t !== undefined && !ids.has(t)) err(at, `to target "${t}" is not in the same layer (edges cannot cross layers)`);
      if (t !== undefined && g.nodes.find((x) => x.id === t)?.kind === 'store') err(at, `to target "${t}" is a store, and a store cannot be routed to`);
      if (r && typeof r === 'object' && 'escalate' in r && !isTop) warn(at, 'escalate is used inside a subgraph (it terminates the whole run immediately); a subgraph should hand off to a human with return status=needs_human');
    };
    for (const n of g.nodes) {
      const at = `${path}/${n.id}`;
      for (const s of [...('reads' in n && n.reads ? n.reads : []), ...('writes' in n && n.writes ? n.writes : [])]) {
        if (!isStore(s)) err(at, `store "${s}" referenced by reads/writes does not exist (in this layer or an outer layer)`);
      }
      if (n.kind === 'store') continue;
      {
        const ps: string[] = [];
        const nn = n as unknown as { inputs?: Record<string, unknown>; args?: Record<string, unknown>; over?: { items?: unknown }; next?: V3Route; on?: Record<string, V3Route>;
          rules?: { when: unknown }[]; var?: unknown; max?: unknown };
        for (const v of Object.values(nn.inputs ?? {})) ps.push(...bindPaths(v));
        for (const v of Object.values(nn.args ?? {})) ps.push(...bindPaths(v));
        ps.push(...bindPaths(nn.over?.items));
        ps.push(...routePaths(nn.next));
        for (const r of Object.values(nn.on ?? {})) ps.push(...routePaths(r));
        if (n.kind === 'check') { for (const r of nn.rules ?? []) exprVars(r.when, ps); ps.push(...bindPaths(nn.var)); if (n.eval === 'budget' || n.eval === 'limit') ps.push(...bindPaths(nn.max)); }
        checkPaths(at, ps);
      }
      if (n.kind === 'check') {
        const keys = checkKeys(n);
        if (keys) for (const k of keys) if (!(k in n.on)) err(at, `check may produce route key "${k}", but on has no entry for it`);
        for (const [k, r] of Object.entries(n.on)) checkRoute(`${at}/on/${k}`, r);
        if (n.eval === 'limit' && !isStore(n.counter)) err(at, `counter store "${n.counter}" of limit does not exist`);
        if (n.eval === 'legacy') warn(at, `check uses eval: legacy (${n.impl}), a transitional form; split it into a run that computes the facts + a rule`);
        continue;
      }
      if ('next' in n) checkRoute(`${at}/next`, n.next);
      if (n.kind === 'run' && isFileRef(n.impl)) {
        // 进化器新建的 runner:不查注册表;只能是纯计算类别,文件是否存在由载入(给了 baseDir 时)报
        if (!(FILE_RUNNER_CATEGORIES as readonly string[]).includes(n.category)) err(at, `file: runner ${n.impl} may only declare ${FILE_RUNNER_CATEGORIES.join(' / ')}, not ${n.category}`);
      } else if (n.kind === 'run' && opts.categoryOf) {
        const cat = opts.categoryOf(n.impl);
        if (cat === undefined) (opts.requireRegistered ? err : warn)(at, `run impl ${n.impl} is not registered`);
        else if (cat !== n.category) err(at, `run declares category ${n.category}, but ${n.impl} is registered as ${cat}`);
      }
      if ((n.kind === 'run' || n.kind === 'agent' || n.kind === 'subgraph') && n.over?.gather && !isStore(n.over.gather)) {
        err(at, `store "${n.over.gather}" of over.gather does not exist`);
      }
      if (n.kind === 'subgraph') {
        checkRoute(`${at}/onExhausted`, n.onExhausted);
        if (!!n.graph === !!n.template) { err(at, 'a subgraph node must specify exactly one of graph or template'); continue; }
        if (n.template) {
          const t = templates[n.template];
          if (!t) { err(at, `template "${n.template}" does not exist`); continue; }
          if (seenTpl.includes(n.template)) { err(at, `template "${n.template}" references itself recursively`); continue; }
          walk(t, `${at}<${n.template}>`, depth + 1, stores, false, [...seenTpl, n.template], names);
        } else walk(n.graph!, at, depth + 1, stores, false, seenTpl, names);
      }
    }
  };
  walk(root, '', 0, new Set(), true, []);
  return { errors, warnings };
}

export function validateV3Iter(raw: unknown, opts: V3ValidateOptions = {}): V3ValidateResult {
  const p = V3IterSchema.safeParse(raw);
  if (!p.success) {
    return { ok: false, warnings: [], errors: p.error.issues.map((i) => ({ path: '/' + i.path.join('/'), message: i.message })) };
  }
  const it = p.data;
  const tpls = it.iterator.templates ?? {};
  const { errors, warnings } = validateV3Graph(it.iterator.graph, tpls, opts);
  if (it.governance.profile === 'product') {
    const all = new Set<string>();
    const collect = (g: V3Graph) => { for (const n of g.nodes) { all.add(n.id); if (n.kind === 'subgraph' && n.graph) collect(n.graph); } };
    collect(it.iterator.graph); Object.values(tpls).forEach(collect);
    for (const id of it.governance.hardPrereqs) if (!all.has(id)) errors.push({ path: '/governance/hardPrereqs', message: `hard prerequisite "${id}" is not a node in the graph` });
  }
  if (opts.execTierKnown) {
    // 执行档名必须已注册(X2):扫 iterator 下所有 capabilities.exec.allow
    const scan = (v: unknown, path: string): void => {
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v)) { v.forEach((x, k) => scan(x, `${path}/${k}`)); return; }
      const o = v as Record<string, unknown>;
      const ex = (o.capabilities as { exec?: unknown } | undefined)?.exec;
      if (ex && typeof ex === 'object' && Array.isArray((ex as { allow?: unknown }).allow)) {
        for (const name of (ex as { allow: string[] }).allow) {
          if (!opts.execTierKnown!(name)) (opts.requireRegistered ? errors : warnings).push({ path: `${path}/capabilities/exec`, message: `execution tier "${name}" is not registered` });
        }
      }
      for (const [k, x] of Object.entries(o)) if (k !== 'capabilities') scan(x, `${path}/${k}`);
    };
    scan(it.iterator, '/iterator');
  }
  let files: Record<string, string> | undefined; let fileHashes: Record<string, string> | undefined;
  if (opts.baseDir !== undefined) {
    const f = loadIterFiles(it, opts.baseDir);
    errors.push(...f.errors); files = f.files; fileHashes = f.hashes;
  }
  // 具名门禁:规则键与 default 都要有 outcomes;模板里的分段键要是 outcomes 里的键(拼错的段永远不会被用到)
  for (const [name, g] of Object.entries(it.iterator.gates ?? {})) {
    const at = `/iterator/gates/${name}`;
    for (const k of new Set([...g.rules.map((r) => r.key), g.default])) if (!(k in g.outcomes)) errors.push({ path: at, message: `key "${k}" of gate ${name} has no outcomes` });
    const t = g.template ? files?.[g.template] : undefined;
    if (t !== undefined) {
      try {
        for (const k of Object.keys(gateSections(t).keys)) if (!(k in g.outcomes)) warnings.push({ path: `${at}/template`, message: `template section "${k}" is not an outcome key of gate ${name}` });
      } catch (e) { errors.push({ path: `${at}/template`, message: String((e as Error).message) }); }
    }
  }
  return { ok: errors.length === 0, errors, warnings, iter: errors.length ? undefined : it, ...(files ? { files, fileHashes } : {}) };
}

/** 只校验一张图(测试与工具用)。 */
export function validateV3GraphRaw(raw: unknown, opts: V3ValidateOptions = {}) {
  const p = V3GraphSchema.safeParse(raw);
  if (!p.success) return { ok: false, errors: p.error.issues.map((i) => ({ path: '/' + i.path.join('/'), message: i.message })), warnings: [] };
  const r = validateV3Graph(p.data, {}, opts);
  return { ok: r.errors.length === 0, ...r };
}
