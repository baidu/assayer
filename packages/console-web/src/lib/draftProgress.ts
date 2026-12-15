// 开跑前对话(delete-session spec 二):把一个分析会话的条目流整理成右栏「进度」要的摘要。纯函数,便于单测。
import { tr } from '../i18n';
import type { Entry, TaskCard } from '../api/decide';

export interface DraftProgress {
    /** 最近一轮的轮次(没有轮次为 0) */
    turn: number;
    /** 最近一轮还没结束 */
    running: boolean;
    /** 最近一轮最新的若干条工具调用(旧 → 新) */
    tools: string[];
    /** 最近一轮的工具调用总数 */
    toolCount: number;
    /** 整个会话的工具调用总数 */
    totalTools: number;
    /** 最近一轮智能体最新说的一段话(回答中取流式 message,结束后取 reply) */
    lastText: string;
    /** 最后一次回答的时间(ms);还没回答过为 null */
    lastReplyAt: number | null;
    /** 最近一次失败的原因(最近一轮没完成时) */
    error: string | null;
    /** 最新一张任务说明卡 */
    task: TaskCard | null;
}

const TOOLS_SHOWN = 8;
const TEXT_MAX = 200;
const TOOL_MAX = 160;
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
/** 工具调用一行:去掉 `/bin/bash -lc "…"` 外壳,截到 160 字(列表里再按宽度省略,悬停看全文) */
export function toolLine(s: string): string {
    let t = oneLine(s);
    const m = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/.exec(t);
    if (m) t = m[2]!.replace(/\\(["'\\])/g, '$1').trim();
    return t.length > TOOL_MAX ? `${t.slice(0, TOOL_MAX)}…` : t;
}

export function draftProgress(entries: Entry[]): DraftProgress {
    let turn = 0;
    let running = false;
    let totalTools = 0;
    let lastReplyAt: number | null = null;
    let task: TaskCard | null = null;
    let error: string | null = null;
    for (const e of entries) {
        if (e.t === 'turn_start') { turn = e.turn; running = true; error = null; }
        else if (e.t === 'turn_end') { running = false; error = e.ok ? null : e.error ?? tr('Unknown reason'); }
        else if (e.t === 'event' && e.kind === 'tool') totalTools++;
        else if (e.t === 'reply') { lastReplyAt = e.at; if (e.task) task = e.task; }
    }
    const cur = entries.filter((e) => 'turn' in e && e.turn === turn);
    const tools = cur.filter((e): e is Extract<Entry, { t: 'event' }> => e.t === 'event' && e.kind === 'tool').map((e) => toolLine(e.text));
    const reply = cur.find((e): e is Extract<Entry, { t: 'reply' }> => e.t === 'reply');
    const msg = [...cur].reverse().find((e): e is Extract<Entry, { t: 'event' }> => e.t === 'event' && e.kind === 'message');
    const text = oneLine(reply?.text ?? msg?.text ?? '');
    return {
        turn, running, tools: tools.slice(-TOOLS_SHOWN), toolCount: tools.length, totalTools,
        lastText: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text,
        lastReplyAt, error, task,
    };
}
