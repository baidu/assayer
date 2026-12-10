// 决策工位正在生成的思考 / 回复:服务端 delta 事件拼起来的(不在对话记录里),完整事件到了就清掉对应部分。纯函数,便于单测。
import type { Entry } from '../api/decide';

/** 正在生成的思考 / 回复(服务端 delta 事件拼起来的,不在对话记录里);完整事件到了就清掉对应部分 */
export interface LiveStream { turn: number; thinking: string; thinkingSince: number | null; text: string }
export interface DeltaMsg { turn: number; kind: 'thinking' | 'text'; text: string; start?: boolean }

/** 纯函数:把一帧增量 / 一条完整条目折进当前的实时流 */
export function foldLive(cur: LiveStream | null, m: { delta: DeltaMsg } | { entry: Entry }, now = Date.now()): LiveStream | null {
    if ('delta' in m) {
        const d = m.delta;
        const base: LiveStream = cur && cur.turn === d.turn ? cur : { turn: d.turn, thinking: '', thinkingSince: null, text: '' };
        if (d.kind === 'thinking') {
            const fresh = d.start || base.thinkingSince === null;
            return { ...base, thinking: (d.start ? '' : base.thinking) + d.text, thinkingSince: fresh ? now : base.thinkingSince, ...(d.start ? { text: '' } : {}) };
        }
        return { ...base, text: (d.start ? '' : base.text) + d.text };
    }
    const e = m.entry;
    if (!cur) return null;
    if (e.t === 'turn_end' || e.t === 'reply') return null;
    if (e.t !== 'event' || e.turn !== cur.turn) return cur;
    if (e.kind === 'reasoning') return { ...cur, thinking: '', thinkingSince: null };
    if (e.kind === 'message') return { ...cur, text: '' };
    if (e.kind === 'tool') return { ...cur, thinking: '', thinkingSince: null, text: '' };
    return cur;
}


/** 流式回复里的结构化块(```choice / iter / iterinputs / task / proposal):定稿时服务端会把它们收成卡片、从正文去掉;
 *  流式时原样显示的话,先冒出一段 JSON 代码块、定稿那一刻又消失,正文跳一下。这里先藏掉(写到一半的也藏) */
const STRUCT_BLOCK = /```(?:choice|iter|iterinputs|task|proposal)[ \t]*\n[\s\S]*?(?:```|$)/g;
export function hideStructBlocks(text: string): string {
    return text.replace(STRUCT_BLOCK, '').replace(/\n{3,}/g, '\n\n');
}
