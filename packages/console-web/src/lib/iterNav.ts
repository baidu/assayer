// 从对话里的运行卡片跳到右栏「迭代」页的某一段、某一次运行。右栏可能还没挂载,所以先记下请求,挂载时再取。
export type IterSeg = 'result' | 'process' | 'config' | 'log';
export interface IterOpen { seg: IterSeg; runId?: string }
export const ITER_OPEN_EVENT = 'assayer-iter-open';

let pending: IterOpen | null = null;
export function requestIterOpen(o: IterOpen): void {
  pending = o;
  window.dispatchEvent(new CustomEvent<IterOpen>(ITER_OPEN_EVENT, { detail: o }));
}
/** 右栏挂载 / 收到事件时取走请求(只取一次) */
export function takeIterOpen(): IterOpen | null { const p = pending; pending = null; return p; }
