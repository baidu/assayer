// 门禁打回模板的分段(doc R2b.1):按 `<!-- key: 键 -->` 分段,`<!-- part: 名 -->` 是共用子模板(`{{>名}}`);
// 第一个标记之前的文字是说明,不进结果;每段末尾的换行去掉。单独成文件:validate 与 gates 都用,避免循环引用。
const MARK = /^<!--\s*(key|part):\s*([\w.-]+)\s*-->\s*$/;
export interface GateSections { keys: Record<string, string>; parts: Record<string, string> }
const cache = new Map<string, GateSections>();
export function gateSections(text: string): GateSections {
  const hit = cache.get(text);
  if (hit) return hit;
  const out: GateSections = { keys: {}, parts: {} };
  let cur: { kind: 'key' | 'part'; name: string } | null = null; let buf: string[] = [];
  const flush = () => {
    if (!cur) return;
    const tgt = cur.kind === 'key' ? out.keys : out.parts;
    if (cur.name in tgt) throw new Error(`${cur.kind} ${cur.name} appears twice in the gate template`);
    tgt[cur.name] = buf.join('\n').replace(/\n+$/, '');
  };
  for (const line of text.split('\n')) {
    const m = MARK.exec(line);
    if (m) { flush(); cur = { kind: m[1] as 'key' | 'part', name: m[2]! }; buf = []; } else if (cur) buf.push(line);
  }
  flush();
  cache.set(text, out);
  return out;
}
