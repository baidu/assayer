// 目录项目「+ 新对话」的本地外壳:还没建对话时显示的条目与建好后的跳转路径。
import type { Entry } from '../api/decide';

/** 与服务端 shared/src/diagnose/briefing.ts 的 dirGreeting 同文案(console-web 不依赖 shared,改一处要同步另一处) */
export function dirGreeting(access: 'write' | 'read'): string {
    return access === 'write'
        ? 'I\'m the coding agent for this repository, currently in writable mode. You can ask me to read code, edit files, run tests, fix bugs, add features, or answer questions. Just tell me what you need.'
        : 'I\'m the coding agent for this repository, currently in read-only mode (I can only read code and run read-only commands). To let me edit files, switch to writable mode above.';
}

/** 问候语;发送中的第一句话接在后面乐观显示 */
export function newChatEntries(access: 'write' | 'read', pending: string | null, at = 0): Entry[] {
    const out: Entry[] = [{ t: 'reply', at, turn: 0, text: dirGreeting(access) }];
    if (pending) out.push({ t: 'user', at, turn: 1, text: pending });
    return out;
}

export function chatPath(pid: string, r: { issueId: string; sid?: string }): string {
    const enc = encodeURIComponent;
    const base = `/p/${enc(pid)}/i/${enc(r.issueId)}`;
    return r.sid ? `${base}/s/${enc(r.sid)}` : base;
}
