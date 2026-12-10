// 这个对话上次是否载入着 iter(本机记一下):打开对话时槽位还没取回,右栏 / iter 条带据此第一帧就按「有 iter」占好位,
// 不在内容画好后再展开、把对话往下推
const KEY = (issueId: string): string => `assayer-iter-loaded:${issueId}`;
export const iterHint = (issueId: string): boolean => { try { return localStorage.getItem(KEY(issueId)) === '1'; } catch { return false; } };
export const setIterHint = (issueId: string, on: boolean): void => { try { if (on) localStorage.setItem(KEY(issueId), '1'); else localStorage.removeItem(KEY(issueId)); } catch { /* ignore */ } };
