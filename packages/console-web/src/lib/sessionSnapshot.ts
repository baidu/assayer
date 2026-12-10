// 决策工位会话的页面内快照:切到别的对话再切回来、新对话交接到真实会话时,先用它画出上次看到的样子
// (会话信息、对话记录、输入框草稿、滚动位置),随后的请求 / 对话流重放再覆盖。只在内存里,刷新页面即清。
import type { Entry, SessionMeta } from '../api/decide';

export interface ScrollPos { top: number; atBottom: boolean }
interface Snap { meta?: SessionMeta; entries?: Entry[]; scroll?: ScrollPos }

const CAP = 50;
const snaps = new Map<string, Snap>();
const latest = new Map<string, string>();      // issueId → 最近打开的 sid(路由没带 sid 时用)
const drafts = new Map<string, string>();      // 草稿键 → 输入框里没发出去的字

const k = (issueId: string, sid: string): string => `${issueId}\u0000${sid}`;

function put(key: string, patch: Snap): void {
  const cur = snaps.get(key) ?? {};
  snaps.delete(key);
  snaps.set(key, { ...cur, ...patch });
  while (snaps.size > CAP) snaps.delete(snaps.keys().next().value as string);
}

export function getSessionSnap(issueId: string, sid: string | null | undefined): Snap | null {
  return sid ? snaps.get(k(issueId, sid)) ?? null : null;
}
export function putSessionMeta(meta: SessionMeta): void {
  put(k(meta.issueId, meta.sid), { meta });
  latest.set(meta.issueId, meta.sid);
}
export function putSessionEntries(issueId: string, sid: string, entries: Entry[]): void { put(k(issueId, sid), { entries }); }
export function putSessionScroll(issueId: string, sid: string, scroll: ScrollPos): void { put(k(issueId, sid), { scroll }); }
export function latestSid(issueId: string): string | null { return latest.get(issueId) ?? null; }
export function dropSession(issueId: string, sid: string): void {
  snaps.delete(k(issueId, sid));
  if (latest.get(issueId) === sid) latest.delete(issueId);
}

export function getDraft(key: string): string { return drafts.get(key) ?? ''; }
export function putDraft(key: string, text: string): void {
  drafts.delete(key);
  if (text) drafts.set(key, text);
  while (drafts.size > CAP) drafts.delete(drafts.keys().next().value as string);
}

/**
 * 新对话交接:服务端建会话时第一轮是异步起的,带回的记录里可能还没有这句话和 turn_start。
 * 补上,让跳过去的第一帧就是「这句话 + 思考中」,和跳之前看到的一样;等对话流重放到了再整体替换。
 */
export function handoffEntries(entries: Entry[], text: string | null, at = Date.now()): Entry[] {
  if (!text) return entries;
  const turn = Math.max(0, ...entries.map((e) => ('turn' in e && typeof e.turn === 'number' ? e.turn : 0))) || 1;
  const out = [...entries];
  if (!out.some((e) => e.t === 'user')) out.push({ t: 'user', at, turn, text });
  if (!out.some((e) => e.t === 'turn_start')) out.push({ t: 'turn_start', at, turn });
  return out;
}
