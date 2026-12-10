// 内置 agent 执行器:agent 节点不选 runner,行为由 config 决定。
import type { V3AgentNode } from './schema.js';
import type { NodeCtx } from './runtime.js';
import { resolvePrompt, resolveParser, registerParser } from './runtime.js';
import { InfraError } from './resilience.js';
import { requireMainModel } from '../../models/modelChain.js';

/** 模板渲染(确定性,Mustache 子集):
 *  `{{k}}` 取值(字符串原样,null/undefined 为空,其余 JSON);`{{#k}}…{{/k}}` k 为真值时输出,k 是数组时逐项输出
 *  (项内 `{{.}}` 是该项,`{{字段}}` 先找该项再找外层,另有 `_first` / `_last` / `_index`,如 `{{^_last}}\n{{/_last}}` 写分隔符);`{{^k}}…{{/k}}` k 为假(或空数组)时输出。k 可写 `a.b` 点路径。 */
/** partials:`{{>名字}}` 引入的子模板(名字 → 模板文本),在当前上下文里渲染。 */
export function renderTemplate(tpl: string, inputs: Record<string, unknown>, partials: Record<string, string> = {}): string {
  return renderWith(tpl, [inputs], partials);
}
const TAG = /\{\{\s*([#^/>]?)\s*([\w.-]+|\.)\s*\}\}/g;
function lookup(stack: unknown[], k: string): unknown {
  if (k === '.') return stack[stack.length - 1];
  for (let i = stack.length - 1; i >= 0; i--) {
    const c = stack[i];
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      const o = c as Record<string, unknown>;
      if (k in o) return o[k];
      if (k.includes('.')) {
        let cur: unknown = o; let ok = true;
        for (const seg of k.split('.')) { if (cur && typeof cur === 'object' && seg in (cur as object)) cur = (cur as Record<string, unknown>)[seg]; else { ok = false; break; } }
        if (ok) return cur;
      }
    }
  }
  return undefined;
}
const truthy = (v: unknown) => (Array.isArray(v) ? v.length > 0 : !!v);
const show = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
function renderWith(tpl: string, stack: unknown[], partials: Record<string, string>, nest = 0): string {
  let out = ''; let pos = 0;
  TAG.lastIndex = 0;
  for (;;) {
    const re = new RegExp(TAG.source, 'g'); re.lastIndex = pos;
    const m = re.exec(tpl);
    if (!m) { out += tpl.slice(pos); return out; }
    out += tpl.slice(pos, m.index);
    const [whole, sigil, key] = m;
    if (!sigil) { out += show(lookup(stack, key!)); pos = m.index + whole.length; continue; }
    if (sigil === '/') throw new Error(`extra {{/${key}}} in the template`);
    if (sigil === '>') {
      const sub = partials[key!];
      if (sub === undefined) throw new Error(`partial {{>${key}}} referenced by the template was not provided`);
      if (nest >= 8) throw new Error(`partial {{>${key}}} is nested too deeply`);
      out += renderWith(sub, stack, partials, nest + 1); pos = m.index + whole.length; continue;
    }
    // 找配对的结束标签(同名嵌套计数)
    const bodyStart = m.index + whole.length; let depth = 1; let end = -1; let endLen = 0;
    const re2 = new RegExp(TAG.source, 'g'); re2.lastIndex = bodyStart;
    for (let t = re2.exec(tpl); t; t = re2.exec(tpl)) {
      if (t[2] !== key) continue;
      if (t[1] === '#' || t[1] === '^') depth++;
      else if (t[1] === '/') { depth--; if (depth === 0) { end = t.index; endLen = t[0].length; break; } }
    }
    if (end < 0) throw new Error(`{{${sigil}${key}}} in the template has no matching {{/${key}}}`);
    const body = tpl.slice(bodyStart, end);
    const v = lookup(stack, key!);
    if (sigil === '^') { if (!truthy(v)) out += renderWith(body, stack, partials, nest); }
    else if (Array.isArray(v)) { v.forEach((item, i) => { out += renderWith(body, [...stack, { _first: i === 0, _last: i === v.length - 1, _index: i }, item], partials, nest); }); }
    else if (truthy(v)) out += renderWith(body, typeof v === 'object' ? [...stack, v] : stack, partials, nest);
    pos = end + endLen;
  }
}

/** 模板文本:registry:// → 注册表;file: → 载入时读入的文件;其余是内联文本。 */
export function tplText(t: string, files?: Record<string, string>): string {
  if (t.startsWith('registry://')) return resolvePrompt(t) ?? (() => { throw new Error(`prompt ${t} is not registered`); })();
  if (t.startsWith('file:')) {
    const x = files?.[t];
    if (x === undefined) throw new Error(`prompt file ${t} is not loaded (baseDir must be given when loading the iter)`);
    return x;
  }
  return t;
}
const skillsText = (node: V3AgentNode, files?: Record<string, string>): string | undefined =>
  node.prompt?.skills?.length ? node.prompt.skills.map((s) => tplText(s, files)).join('\n\n') : undefined;

/** coding-agent 后端格式重问的提示(同会话续接,只要结论)。JSON 类解析器沿用 r2 种子的原话。 */
export const FORMAT_FIX_PROMPT = 'The previous reply contains no parseable verdict. Do not redo the work or call any more tools; output the verdict in the required format in a single message.';
export const FORMAT_FIX_PROMPT_JSON = 'The previous reply contains no parseable JSON verdict. Do not redo the work or call any more tools; output the JSON verdict in a single message.';
const fixPromptFor = (parser: string): string => (parser === 'json' || parser.endsWith('/last-json-object') ? FORMAT_FIX_PROMPT_JSON : FORMAT_FIX_PROMPT);

/** 系统解析器:从文本里取最后一个能解析成对象的顶层 {…} 块(跳过字符串字面量;容忍尾逗号)。r2 种子 verify / spec 的口径(逐字搬自 r2 nodeOps)。 */
export function lastJsonObject(text: string): Record<string, unknown> | null {
  const blocks: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0; let inStr = false; let esc = false; let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) break;
    blocks.push(text.slice(i, end + 1));
    i = end;
  }
  for (let b = blocks.length - 1; b >= 0; b--) {
    for (const cand of [blocks[b]!, blocks[b]!.replace(/,(\s*[}\]])/g, '$1')]) {
      try { const o: unknown = JSON.parse(cand); if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, unknown>; } catch { /* 试下一个 */ }
    }
  }
  return null;
}
registerParser('registry://parser/last-json-object', (raw) => {
  const v = lastJsonObject(raw);
  if (!v) throw new Error('the output contains no complete JSON object');
  return v;
});

function parseWith(name: string | undefined, raw: string, inputs: Record<string, unknown>): unknown {
  if (!name || name === 'text') return raw;
  if (name === 'json') {
    const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (!m) throw new Error('the output contains no JSON');
    return JSON.parse(m[0]);
  }
  const p = resolveParser(name);
  if (!p) throw new Error(`parser ${name} is not registered`);
  return p(raw, { inputs });
}

/** 渲染出发给模型的消息(用于比对"调用前的请求")。 */
const partialsOf = (node: V3AgentNode, files?: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(node.prompt?.partials ?? {}).map(([k, v]) => [k, tplText(v, files)]));
export function buildMessages(node: V3AgentNode, inputs: Record<string, unknown>, files?: Record<string, string>) {
  const msgs: { role: string; content: string }[] = [];
  const parts = partialsOf(node, files);
  const sys = node.prompt?.system !== undefined ? renderTemplate(tplText(node.prompt.system, files), inputs, parts) : undefined;
  const sk = skillsText(node, files);
  const system = [sys, sk].filter((x) => x !== undefined).join('\n\n');
  if (sys !== undefined || sk !== undefined) msgs.push({ role: 'system', content: system });
  msgs.push({ role: 'user', content: renderTemplate(tplText(node.prompt?.template ?? '{{input}}', files), inputs, parts) });
  return msgs;
}

/** 模型链:元素可写 `iter.x` 路径(取 iterator.config,值为字符串或字符串数组,展开进链);空值跳过。 */
export function resolveChain(chain: string[] | undefined, ctx: Pick<NodeCtx, 'get'>): string[] | undefined {
  if (!chain) return undefined;
  const out: string[] = [];
  for (const m of chain) {
    if (!m.startsWith('iter.')) { out.push(m); continue; }
    const v = ctx.get(m);
    for (const x of Array.isArray(v) ? v : [v]) if (typeof x === 'string' && x) out.push(x);
  }
  if (!out.length) throw new Error(`model chain ${JSON.stringify(chain)} evaluates to empty`);
  return out;
}

export async function runAgent(node: V3AgentNode, inputs: Record<string, unknown>, ctx: NodeCtx, defaultModel?: string): Promise<Record<string, unknown>> {
  // A node with its own model chain never consults the default, so MAIN_MODEL is only required when it is actually needed.
  const chain = resolveChain(node.models?.chain, ctx) ?? [defaultModel ?? requireMainModel()];
  if (node.backend === 'coding-agent') {
    // 会话复用:会话 id 是状态,放 store(断点续跑 / 回放都从 store 取),录制的请求里带着它
    const reuse = node.session?.mode === 'reuse';
    const h = reuse && node.session!.store ? ctx.stores[node.session!.store] : undefined;
    if (reuse && !h) throw new Error(`agent ${node.id}: session reuse requires session.store, listed in writes (currently ${node.session!.store ?? 'not set'})`);
    const key = `${node.id}.conversationId`;
    const cid = h ? h.op('get', key) as string | undefined : undefined;
    const pol = ctx.policy ?? node.policy;
    const req = { driver: node.driver ?? String(ctx.config.driver ?? 'coding-agent'), role: node.role, inputs,
      ...(node.args ? { args: ctx.args ?? {} } : {}),
      ...(pol?.resilience ? { resilience: pol.resilience } : {}),
      ...(node.output ? { output: node.output } : {}),
      ...(node.session ? { session: node.session.mode } : {}),
      ...(node.models ? { explicitChain: true } : {}),
      prompt: node.prompt ? renderTemplate(tplText(node.prompt.template, ctx.files), inputs, partialsOf(node, ctx.files)) : undefined,
      ...(node.prompt?.system !== undefined ? { system: renderTemplate(tplText(node.prompt.system, ctx.files), inputs, partialsOf(node, ctx.files)) } : {}),
      ...(skillsText(node, ctx.files) !== undefined ? { appendSystemPrompt: skillsText(node, ctx.files) } : {}),
      chain, tools: node.tools ?? [], capabilities: pol?.capabilities ?? {}, ...(cid ? { conversationId: cid } : {}) };
    const res = await ctx.ports.session(req);
    const keep = (r: unknown): void => {
      const got = (r as { conversationId?: unknown } | null)?.conversationId;
      if (h && typeof got === 'string' && got) h.op('set', key, got);
    };
    keep(res);
    // 底座自报 status=error(CLI 非正常退出等)是一次失败的回复,交宿主按回复处理(原生同此);
    // 节点 status=error 只留给"会话端口本身抛错"(约定 3),否则图上的崩溃守卫会把它当成整段崩溃。
    const asObj = (r: unknown): Record<string, unknown> => {
      const out = r && typeof r === 'object' ? r as Record<string, unknown> : { value: r };
      if (out.status === 'error') return { ...out, status: 'ok', agentStatus: 'error' };
      return { status: 'ok', ...out };
    };
    // 输出解析 + 格式重问(与 llm 后端同语义):解析失败且还有重问次数时,续同一会话只要结论,不重做工作。
    // 每次重问是一次新的 session 端口调用(照常录制)。稳定性失败(status=infra)直接返回,不算格式重问。
    if (!node.output?.parser || node.output.parser === 'text') return asObj(res);
    const retries = node.output.retries ?? 0;
    let cur = asObj(res); let fixes = 0; let lastErr = '';
    for (;;) {
      if (cur.status === 'infra') return { ...cur, formatRetries: fixes };
      try {
        const parsed = await parseWith(node.output.parser, String(cur.body ?? ''), inputs);
        return { ...cur, parsed, formatRetries: fixes };
      } catch (e) { lastErr = String((e as Error).message); }
      const conv = typeof cur.conversationId === 'string' ? cur.conversationId : undefined;
      if (fixes >= retries || !conv) break;
      fixes += 1;
      const again = await ctx.ports.session({ ...req, prompt: fixPromptFor(node.output.parser), conversationId: conv });
      keep(again);
      cur = asObj(again);
    }
    return { ...cur, status: 'parse-error', error: lastErr, formatRetries: fixes };
  }
  const messages = buildMessages(node, inputs, ctx.files);
  const retries = node.output?.retries ?? 0;
  let lastRaw = ''; let lastErr = '';
  for (let k = 0; k <= retries; k++) {
    let resp;
    try {
      resp = await ctx.ports.llm({ model: chain[0]!, chain, messages, temperature: node.sampling?.temperature ?? 0,
        maxTokens: node.sampling?.maxTokens, tools: node.tools });
    } catch (e) {
      if (e instanceof InfraError) return { status: 'infra', failure: e.failure, attempts: e.attempts };
      throw e;
    }
    lastRaw = resp.text;
    try {
      const parsed = await parseWith(node.output?.parser, resp.text, inputs);
      return { status: 'ok', raw: resp.text, parsed, model: resp.model };
    } catch (e) { lastErr = String((e as Error).message); }
  }
  return { status: 'parse-error', raw: lastRaw, error: lastErr };
}
