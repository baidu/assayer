import type { Iter } from '../schemas/iter.js';
import { ITER_LEVELS, type IterLevel } from '../schemas/iter.js';
import { iterHash } from './load.js';
import {
  validateIter, collectNodes, forbiddenPaths, pointerCovers, pointersOverlap, pointerSegments,
  type IterIssue, type IterValidateOptions,
} from './validate.js';

// 派生检查(spec):对话定制 / 进化提案产出的 .iter 必须过这里才能存盘。
// 四道:改动落在 base.editable、不触冻结区、只朝更严方向改(非削弱)、血统哈希对得上 + 污点继承。

export interface IterDeriveOptions extends IterValidateOptions {
  /** 证明把 oldRef 换成 newRef 不会更弱;不给时,门控位置的 Ref 改动一律拒。 */
  noWeakerThan?: (oldRef: string, newRef: string) => boolean;
}

export interface IterDerivation {
  ok: boolean;
  derived?: Iter;
  errors: IterIssue[];
  warnings: IterIssue[];
  changedPaths: string[];
  ungoverned: boolean;
}

const isPlainObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** 两个 JSON 值的改动路径(JSON Pointer)。数组按下标比,多出/缺少的元素报其下标。 */
export function diffPaths(a: unknown, b: unknown, path = ''): string[] {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, p: string): void => {
    if (x === y) return;
    if (Array.isArray(x) && Array.isArray(y)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if (i >= x.length || i >= y.length) out.push(`${p}/${i}`);
        else walk(x[i], y[i], `${p}/${i}`);
      }
      return;
    }
    if (isPlainObject(x) && isPlainObject(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (x[k] === undefined || y[k] === undefined) { if (x[k] !== y[k]) out.push(`${p}/${k}`); }
        else walk(x[k], y[k], `${p}/${k}`);
      }
      return;
    }
    out.push(p || '/');
  };
  walk(a, b, path);
  return out;
}

function getAt(obj: unknown, ptr: string): unknown {
  let cur: unknown = obj;
  for (const s of pointerSegments(ptr)) {
    if (Array.isArray(cur)) cur = cur[Number(s)];
    else if (isPlainObject(cur)) cur = cur[s];
    else return undefined;
  }
  return cur;
}

const withoutLineage = (it: Iter): Record<string, unknown> => {
  const r: Record<string, unknown> = { ...it };
  delete r.lineage;
  return r;
};

const levelIdx = (l: unknown): number => ITER_LEVELS.indexOf(l as IterLevel);

// "数值只许变小"的预算/上限字段;"档位只许变高"的物化字段。
const CAP_DOWN = [/^\/budget\/caps\/[^/]+$/, /^\/iterator\/scheduler\/(retryBudget|backtrackBudget)$/, /^\/iterator\/scheduler\/loops\/\d+\/maxIter$/];
const LEVEL_UP = [/^\/optimizer\/evalStages\/\d+\/materialize$/, /^\/materialization\/acceptMin$/];
// 门控位置的引用:换实现可能悄悄变弱,须 noWeakerThan 证明。
const GATING_REF = [/^\/fitness\//, /^\/materialization\/route$/, /^\/taskSuite\//, /^\/artifact\//];

export function checkDerivation(base: Iter, derived: unknown, opts: IterDeriveOptions = {}): IterDerivation {
  const errors: IterIssue[] = [];
  const warnings: IterIssue[] = [];
  const err = (path: string, message: string): void => { errors.push({ path, message }); };

  const v = validateIter(derived, opts);
  warnings.push(...v.warnings);
  if (!v.ok || !v.iter) {
    for (const e of v.errors) errors.push({ ...e, message: `invalid derived: ${e.message}` });
    return { ok: false, errors, warnings, changedPaths: [], ungoverned: v.ungoverned };
  }
  const d = v.iter;

  // 血统 + 污点。
  const baseTainted = base.governance.profile === 'research' || base.lineage?.ungoverned === true;
  if (!d.lineage) {
    err('/lineage', 'a derived .iter must carry lineage');
  } else {
    if (d.lineage.parentId !== base.meta.id) err('/lineage/parentId', `parentId "${d.lineage.parentId}" ≠ parent meta.id "${base.meta.id}"`);
    const h = iterHash(base);
    if (d.lineage.parentHash !== h) err('/lineage/parentHash', `parentHash does not match the parent content hash (expected ${h})`);
    if (baseTainted && d.lineage.ungoverned !== true) err('/lineage/ungoverned', 'parent is research-grade or tainted, so the child must inherit ungoverned=true');
  }

  const changedPaths = diffPaths(withoutLineage(base), withoutLineage(d));
  const forbidden = forbiddenPaths(base);
  const checkNodes = [...collectNodes(base).values()].filter((n) => n.node.kind === 'check');

  for (const c of changedPaths) {
    const frozen = forbidden.find((f) => pointersOverlap(c, f));
    if (frozen) { err(c, `change touches frozen region ${frozen}`); continue; }
    if (!base.editable.some((e) => pointerCovers(e, c))) { err(c, 'change is not within the parent editable allowlist'); continue; }

    const before = getAt(base, c);
    const after = getAt(d, c);

    if (CAP_DOWN.some((re) => re.test(c))) {
      if (after === undefined) err(c, 'removing a budget/loop limit counts as loosening; rejected');
      else if (typeof before === 'number' && typeof after === 'number' && after > before) err(c, `limits may only decrease (${before} → ${after})`);
      continue;
    }
    if (LEVEL_UP.some((re) => re.test(c))) {
      if (levelIdx(after) < levelIdx(before)) err(c, `materialization level may only increase (${String(before)} → ${String(after)})`);
      continue;
    }

    // 检验节点内部:params 须按声明方向;方向声明与路由本身不许改;impl 换实现须证明不更弱。
    const node = checkNodes.find((n) => pointerCovers(n.ptr, c));
    if (node && node.node.kind === 'check') {
      const rel = pointerSegments(c).slice(pointerSegments(node.ptr).length);
      if (rel[0] === 'params' && rel.length === 2) {
        const dir = node.node.monotone?.[rel[1]!];
        if (!dir) err(c, `gate parameter ${rel[1]} declares no stricter direction (monotone); the change requires human review`);
        else if (typeof before !== 'number' || typeof after !== 'number') err(c, `gate parameter ${rel[1]}: direction cannot be determined (non-numeric or added/removed); the change requires human review`);
        else if ((dir === 'up' && after < before) || (dir === 'down' && after > before)) err(c, `gate parameter ${rel[1]} may only be tightened toward ${dir} (${before} → ${after})`);
        continue;
      }
      if (rel[0] === 'impl') {
        if (!(typeof before === 'string' && typeof after === 'string' && opts.noWeakerThan?.(before, after))) {
          err(c, 'replacing the implementation of a check node requires a noWeakerThan proof');
        }
        continue;
      }
      err(c, 'routes / direction declarations / structure of a check node must not be changed in a derivation');
      continue;
    }

    if (GATING_REF.some((re) => re.test(c)) && typeof before === 'string' && typeof after === 'string'
      && before.startsWith('registry://') && after.startsWith('registry://')) {
      if (!opts.noWeakerThan?.(before, after)) err(c, 'replacing the implementation referenced at a gate position requires a noWeakerThan proof');
    }
  }

  const ungoverned = v.ungoverned || baseTainted;
  return { ok: errors.length === 0, derived: errors.length === 0 ? d : undefined, errors, warnings, changedPaths, ungoverned };
}
