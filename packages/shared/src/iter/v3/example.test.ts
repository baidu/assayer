// docs/iter-format.md 的例子必须能跑:载入 iters/v3/examples/draft-check-fix.iter.json,注册它要的一个 runner,
// 用假 LLM 跑 live,再用录制回放。
import { describe, it, expect, beforeAll } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerRun, runCategoryOf } from './runtime.js';
import { validateV3Iter } from './validate.js';
import { runGraph3 } from './interpret.js';
import type { V3Iter } from './schema.js';

const FILE = join(dirname(fileURLToPath(import.meta.url)), '../../../../../iters/v3/examples/draft-check-fix.iter.json');
let it0: V3Iter;
beforeAll(async () => {
  registerRun('registry://example/check-add@1', { category: 'score', run: (i) => {
    const code = String(i.code ?? '');
    if (!/function\s+add\s*\(/.test(code)) return { pass: false, feedback: '上一版没有定义 add 函数。' };
    if (!/return\s+a\s*\+\s*b/.test(code)) return { pass: false, feedback: '上一版 add 没有返回 a + b。' };
    return { pass: true, feedback: '' };
  } });
  const v = validateV3Iter(JSON.parse(await readFile(FILE, 'utf8')), { categoryOf: runCategoryOf, requireRegistered: true });
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  it0 = v.iter!;
});
const llm = (answers: string[], seen: string[]) => async ({ messages }: { messages: { content: string }[] }) => {
  seen.push(messages[messages.length - 1]!.content); return answers[seen.length - 1] ?? 'oops';
};

describe('手写示例 draft-check-fix', () => {
  it('第一版不对 → 带检查意见重写 → 过;录制回放逐步一致', async () => {
    const seen: string[] = [];
    const r = await runGraph3({ graph: it0.iterator.graph, iterConfig: it0.iterator.config, mode: 'live', defaultModel: 'M',
      live: { rawLlm: llm(['function add(a, b) { return a - b; }', 'function add(a, b) { return a + b; }'], seen) as never } });
    expect(r.exit).toMatchObject({ kind: 'return', status: 'ok' });
    expect(r.exit.set?.code).toContain('a + b');
    expect(seen[1]).toContain('上一版 add 没有返回 a + b。');
    const rp = await runGraph3({ graph: it0.iterator.graph, iterConfig: it0.iterator.config, mode: 'replay', recorded: r.tape.events, defaultModel: 'M' });
    expect(rp.trace.map((s) => s.path + s.route)).toEqual(r.trace.map((s) => s.path + s.route));
    expect(rp.tape.divergences).toEqual([]);
  });
  it('一直不对 → 重写 maxRewrites 次后交人工(共 maxRewrites+1 稿)', async () => {
    const seen: string[] = [];
    const r = await runGraph3({ graph: it0.iterator.graph, iterConfig: it0.iterator.config, mode: 'live', defaultModel: 'M', live: { rawLlm: llm([], seen) as never } });
    expect(r.exit.kind).toBe('escalated');
    expect(seen.length).toBe(Number(it0.iterator.config!.maxRewrites) + 1);
  });
});
