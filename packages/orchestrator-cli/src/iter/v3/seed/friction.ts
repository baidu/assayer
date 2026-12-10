//环境摩擦统计。从会话记录(claude-code stream-json)数被宿主拒绝的工具调用。
import type { LooseJson } from '@assayer/shared';
import type { Friction } from '../touchstone/census.js';

/** 两类被拒:Bash 命令需要审批("… requires approval");文件读 / 写越出沙箱("Claude requested permissions to read|write …") */
const DENIED_RE = /requires approval|requested permissions to (read|write)/;
const labelOf = (c: LooseJson, fallback = ''): string => {
  const i = c?.input ?? {};
  const what = String(i.command ?? i.path ?? i.file_path ?? i.pattern ?? fallback).replace(/\s+/g, ' ').trim().slice(0, 40);
  return what ? `${String(c?.name ?? '').toLowerCase()} ${what}`.trim() : '(no command)';
};
const usageOf = (u: LooseJson): number => Number(u?.input_tokens ?? 0) + Number(u?.cache_read_input_tokens ?? 0) + Number(u?.output_tokens ?? 0);
const parse = (line: string): LooseJson => { try { return JSON.parse(line); } catch { return undefined; /* 坏行 */ } };

/** 被拒调用,两处出处都算:
 *  - `user` 消息里 is_error 的 tool_result,内容含 "requires approval"(Bash 白名单之外的命令)或 "requested permissions to read|write"(文件读写越出沙箱);
 *  - `result` 行的 permission_denials(会话结束时仍未获批的)。
 *  deniedTokens = 发出这些调用的 assistant 轮的用量(同一轮多个被拒调用只算一次)。底座不报逐轮用量时
 *  (GLM 经网关:assistant 消息 usage 全 0),按该会话 result 行的总用量 / 轮数估,并标 estimated = true。
 *  topDenied = 被拒调用的标签(工具名 + 命令 / 路径前 40 字符),按次数取前 3。没有被拒调用返回 undefined。 */
export function frictionFromLog(log: string): Friction | undefined {
  const lines = log.split('\n').filter((x) => x.trim());
  // 第一遍:收被拒的 tool_use_id(工具结果在 assistant 轮之后才出现,所以要分两遍)
  const denied = new Map<string, string>();
  for (const line of lines) {
    const o = parse(line);
    const content = o?.message?.content;
    if (o?.type === 'user' && Array.isArray(content)) {
      for (const c of content) {
        if (c?.type !== 'tool_result' || !c.is_error || !c.tool_use_id) continue;
        const txt = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x: LooseJson) => String(x?.text ?? '')).join(' ') : '';
        if (DENIED_RE.test(txt)) denied.set(String(c.tool_use_id), '');
      }
    } else if (o?.type === 'result' && Array.isArray(o.permission_denials)) {
      for (const d of o.permission_denials) if (d?.tool_use_id) denied.set(String(d.tool_use_id), labelOf({ name: d.tool_name, input: d.tool_input }));
    }
  }
  if (!denied.size) return undefined;
  // 第二遍:按会话段(init → result)记被拒轮与段的用量
  const turns: Array<{ ids: string[]; cmds: string[]; tokens: number | null; seg: number }> = [];
  const segTotals: Array<{ tokens: number; turns: number } | null> = []; const seen = new Set<string>();
  let seg = -1;
  for (const line of lines) {
    const o = parse(line);
    if (o?.type === 'system' && o?.subtype === 'init') { seg++; segTotals.push(null); continue; }
    if (seg < 0) { seg = 0; segTotals.push(null); }
    const content = o?.message?.content;
    if (o?.type === 'assistant' && Array.isArray(content)) {
      const ids = content.filter((c: LooseJson) => c?.type === 'tool_use' && denied.has(String(c.id)) && !seen.has(String(c.id))).map((c: LooseJson) => String(c.id));
      if (!ids.length) continue;
      for (const id of ids) seen.add(id);
      const t = usageOf(o.message.usage);
      turns.push({ ids, cmds: content.filter((c: LooseJson) => c?.type === 'tool_use' && ids.includes(String(c.id))).map((c: LooseJson) => { const own = labelOf(c); return own === '(no command)' ? (denied.get(String(c.id)) || own) : own; }), tokens: t > 0 ? t : null, seg });
    } else if (o?.type === 'result' && Number(o?.num_turns) > 0) segTotals[seg] = { tokens: usageOf(o.usage), turns: Number(o.num_turns) };
  }
  const cnt = new Map<string, number>(); let deniedTokens = 0; let estimated = false;
  for (const t of turns) {
    if (t.tokens !== null) deniedTokens += t.tokens;
    else { const st = segTotals[t.seg]; if (st && st.turns > 0) { deniedTokens += st.tokens / st.turns; estimated = true; } }
    for (const c of t.cmds) cnt.set(c, (cnt.get(c) ?? 0) + 1);
  }
  // 结果行里列出、但会话里找不到对应轮的(会话被截断):只计次
  const orphan = [...denied.keys()].filter((id) => !seen.has(id));
  for (const id of orphan) { const k = denied.get(id)?.slice(0, 40) || '(no command)'; cnt.set(k, (cnt.get(k) ?? 0) + 1); }
  const deniedToolCalls = seen.size + orphan.length;
  if (!deniedToolCalls) return undefined;
  return { deniedToolCalls, deniedTokens: Math.round(deniedTokens), topDenied: [...cnt].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map((x) => x[0]), ...(estimated ? { estimated: true } : {}) };
}
