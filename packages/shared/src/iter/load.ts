import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Iter } from '../schemas/iter.js';
import { validateIter, type IterValidateOptions, type IterValidation } from './validate.js';

/** 解析 .iter.json 文本:语法错返回行列,不抛异常;语法对则交 validateIter。 */
export function parseIter(text: string, opts: IterValidateOptions = {}): IterValidation {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const pos = /position (\d+)/.exec(msg);
    let line: number | undefined;
    let column: number | undefined;
    if (pos) {
      const before = text.slice(0, Number(pos[1]));
      line = before.split('\n').length;
      column = before.length - before.lastIndexOf('\n');
    }
    const where = line !== undefined ? `(line ${line}, column ${column})` : '';
    return { ok: false, errors: [{ path: '', message: `JSON syntax error${where}: ${msg}`, line, column }], warnings: [], ungoverned: false };
  }
  return validateIter(obj, opts);
}

export function loadIterFile(path: string, opts: IterValidateOptions = {}): IterValidation {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return { ok: false, errors: [{ path: '', message: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}` }], warnings: [], ungoverned: false };
  }
  return parseIter(text, opts);
}

/** 规范形:键按字典序、丢 undefined;数字交给 JSON.stringify(1.0 与 1 同形)。 */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = canonical(x);
    }
    return out;
  }
  return v;
}

/**
 * 内容哈希:对校验后的对象取规范形、**排除 lineage**,再 sha256。
 * 排除 lineage 是为了让子代能在写 parentHash 之前就算出亲代哈希,且亲代哈希不随自身血统变化。
 */
export function iterHash(iter: Iter): string {
  const rest: Record<string, unknown> = { ...iter };
  delete rest.lineage;
  return createHash('sha256').update(JSON.stringify(canonical(rest))).digest('hex');
}

/** 剥掉输入/输出声明(/inputs),只留 iter 的核心配置(门禁、编排、节点 prompt/skill、optimizer、scheduler、budget 等)。 */
function coreOnly(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const { inputs: _inputs, ...rest } = v as Record<string, unknown>;
    return rest;
  }
  return v;
}

/** 核心配置哈希:规范形 + 排除 /inputs 后 sha256。用于判「实例相对基线模版核心是否改过」(填输入值不影响)。 */
export function iterCoreHash(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(coreOnly(v)))).digest('hex');
}

/** 核心配置是否相等:排除 /inputs(输入/输出声明)后比较;prompt/skill/门禁/编排任一不同即不等。 */
export function iterCoreEquals(a: unknown, b: unknown): boolean {
  return iterCoreHash(a) === iterCoreHash(b);
}
