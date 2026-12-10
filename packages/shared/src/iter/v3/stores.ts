// 内置 store 后端:counter / kv / archive / rng。都支持 snapshot / restore / version(约定 8)。
import type { StoreHandle } from './runtime.js';
import { resolveStoreImpl } from './runtime.js';

const clone = <T>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

function make(state: { v: unknown }, ops: Record<string, (...a: unknown[]) => unknown>): StoreHandle {
  let version = 0;
  return {
    op(name, ...args) {
      const f = ops[name];
      if (!f) throw new Error(`store does not support operation ${name}`);
      const r = f(...args);
      if (!/^(get|all|list|size|peek|state)$/.test(name)) version++;
      return r;
    },
    snapshot: () => clone(state.v),
    restore: (s) => { state.v = clone(s); version++; },
    version: () => version,
  };
}

export function counterStore(init = 0): StoreHandle {
  const st = { v: init as unknown };
  return make(st, {
    get: () => st.v,
    add: (n = 1) => { st.v = (st.v as number) + (n as number); return st.v; },
    set: (n) => { st.v = n; return st.v; },
  });
}

export function kvStore(): StoreHandle {
  const st = { v: {} as unknown };
  const m = () => st.v as Record<string, unknown>;
  return make(st, {
    get: (k) => clone(m()[String(k)]),
    set: (k, val) => { m()[String(k)] = clone(val); return val; },
    all: () => clone(m()),
  });
}

/** archive:候选档案 = 有序条目列表;条目是任意 JSON。选择 / 前沿等算法在 run operator 里做,这里只存。 */
export function archiveStore(): StoreHandle {
  const st = { v: [] as unknown };
  const a = () => st.v as unknown[];
  return make(st, {
    append: (e) => { a().push(clone(e)); return a().length - 1; },
    list: () => clone(a()),
    get: (i) => clone(a()[i as number]),
    update: (i, patch) => { a()[i as number] = { ...(a()[i as number] as object), ...(patch as object) }; return i; },
    size: () => a().length,
  });
}

/** rng:可复现的随机源(sfc32);状态可快照(约定 2、8)。 */
export function rngStore(seed = 0): StoreHandle {
  const st = { v: seedState(seed) as unknown };
  const next = (): number => {
    const s = st.v as number[];
    let [a, b, c, d] = s as [number, number, number, number];
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (a + b) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0; const r = (t + d) | 0; c = (c + r) | 0;
    st.v = [a, b, c, d];
    return (r >>> 0) / 4294967296;
  };
  return make(st, {
    next: () => next(),
    int: (n) => Math.floor(next() * (n as number)),
    choice: (arr) => { const xs = arr as unknown[]; return xs[Math.floor(next() * xs.length)]; },
    state: () => clone(st.v),
  });
}
function seedState(seed: number): number[] {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  const out: number[] = [];
  for (let i = 0; i < 4; i++) { h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0; h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0; out.push((h ^= h >>> 16) >>> 0); }
  return out;
}

export function openStore(backend: string, impl: string | undefined, params: Record<string, unknown> = {}): StoreHandle {
  if (impl) {
    const f = resolveStoreImpl(impl);
    if (!f) throw new Error(`store implementation ${impl} is not registered`);
    return f(params);
  }
  switch (backend) {
    case 'counter': return counterStore((params.init as number) ?? 0);
    case 'kv': return kvStore();
    case 'archive': return archiveStore();
    case 'rng': return rngStore((params.seed as number) ?? 0);
    default: throw new Error(`unknown store backend ${backend}`);
  }
}
