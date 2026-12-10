// 从文本(可能含 ```json 代码块)中抽取并解析 JSON;失败返回 null。
// 通用工具,与具体 coding agent 无关。
//
// expectKeys:调用方期望的字段名(任一命中即可)。只作用于最后那级【括号配对兜底】——
// 那级会从脏正文里截出"第一个闭合块",对任意脏输入都有误命中风险:实测把底座的原始事件流喂进来时,
// 它会截出 `{"type":"thread.started","thread_id":"..."}` 并因 keys 非空被上层当成复核结论,
// 把下游 fail-closed / fail-open 两类保护一起绕过去。给了 expectKeys 就能把这类误命中挡住。
export function extractJson<T = unknown>(body: string, expectKeys?: string[]): T | null {
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/);
  const text = ((fence ? fence[1] : body) ?? '').trim();
  try {
    return JSON.parse(text) as T;
  } catch {
    // 容错一次:模型很常见地在最后一个成员后多写一个逗号(`"x": 1,\n}`),
    // 严格 JSON.parse 直接失败 → 调用方白烧一次重试(实测 ① 首次尝试就是这么废掉的)。
    // 只补这一种、且【只在严格解析失败后】才试,不放宽其它语法。
    // 已知取舍:正则不解析字符串字面量,若某个字符串里正好含 `,]` / `,}` 会被一起改掉。
    // 因为只作用于"本来就解析不了"的输入,最坏情况仍是返回 null 或错值,不会影响正常可解析的报告。
    try {
      return JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as T;
    } catch {
      // 再容错一次:正文里【包着】一个完整 JSON,但首尾有多余字符 —— 开头夹叙述("好的,我先试跑:"),
      // 或结尾多一截残片(实测 E 探针:模型回了完整 `{...}}` 之后又尾随了 `"}`,整体 JSON.parse 直接失败)。
      // 原实现要求【整段正文就是纯 JSON】,一个多余字符就返回 null,调用方只能白烧一轮重试。
      // 做法:从第一个 { 或 [ 起做括号配对扫描(跳过字符串字面量与转义),截出第一个闭合块再解析。
      // 给了 expectKeys 则截出的块必须命中其中任一字段,否则按误命中丢弃(见文件头注释)。
      // 第一个代码块不是要的 JSON(常见:先贴一段 shell 再给结论)→ 再在整段正文里找。
      // 围栏被 JSON 字符串里的 ``` 提前截断(H-15:需求讲代码块时,底座在分析文字里引用 ```js 这类写法,
      // 非贪婪正则在字符串中间就停了,截出半段 JSON)→ 从开头围栏之后做括号配对扫描,扫描跳过字符串字面量,
      // 不受字符串里 ``` 的影响。这一步不依赖 expectKeys:起点就是围栏内容的起点,没有叙述误命中的风险。
      const afterOpen = fence
        ? body.slice((fence.index ?? 0) + (/^```(?:json)?\s*/.exec(body.slice(fence.index ?? 0))?.[0].length ?? 3))
        : '';
      return firstJsonBlock<T>(text, expectKeys)
        ?? (fence ? firstJsonBlock<T>(afterOpen, expectKeys) : null)
        ?? (fence && expectKeys?.length ? firstJsonBlock<T>(body, expectKeys) : null);
    }
  }
}

/**
 * 从文本里截出括号配对闭合的 JSON 块并解析(扫描时跳过字符串字面量与 \ 转义);失败返回 null。
 * 给了 expectKeys 时逐个候选起点尝试:第一个 `{`/`[` 常出现在叙述里(实测讨论 agent 的开场白写了
 * "`f(0;…;{N-1})`",只试第一个起点就整段判无 JSON,后面完整的结论 JSON 被丢掉)。
 * 解析成功但被 expectKeys 拒掉的块整体跳过,不钻进它内部找子对象。
 * 没给 expectKeys 时保持原语义:只认第一个闭合块(没有字段约束,往后扫只会增加误命中)。
 */
function firstJsonBlock<T>(text: string, expectKeys?: string[]): T | null {
  const accept = (v: unknown): T | null => {
    if (!expectKeys?.length) return v as T;
    if (!v || typeof v !== 'object') return null;
    const keys = Object.keys(v as object);
    return expectKeys.some((k) => keys.includes(k)) ? (v as T) : null;
  };
  const scanOn = !!expectKeys?.length;
  let from = 0;
  for (;;) {
    const rel = text.slice(from).search(/[{[]/);
    if (rel < 0) return null;
    const start = from + rel;
    const end = closingIndex(text, start);
    if (end < 0) { if (!scanOn) return null; from = start + 1; continue; }
    const block = text.slice(start, end + 1);
    let parsed: { v: unknown } | null = null;
    try { parsed = { v: JSON.parse(block) }; } catch {
      try { parsed = { v: JSON.parse(block.replace(/,(\s*[}\]])/g, '$1')) }; } catch { /* 不是 JSON */ }
    }
    if (parsed) {
      const ok = accept(parsed.v);
      if (ok !== null || !scanOn) return ok;
      from = end + 1;
    } else {
      if (!scanOn) return null;
      from = start + 1;
    }
  }
}

/** 从 start 处的括号起做配对扫描,返回与之闭合的下标;不闭合返回 -1。 */
function closingIndex(text: string, start: number): number {
  const open = text[start] as '{' | '[';
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}
