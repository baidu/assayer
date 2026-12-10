// 同一进程内串行化项目文件与任务草稿的读-改-写:两个请求同时往一个项目里加任务、
// 或"直接开跑"与后台分诊同时改同一份 draft.json 时,不能互相覆盖。
// 单独成模块:projects.ts 与 draft.ts 都要用它,放在任何一边都会形成循环引用。
let chain: Promise<unknown> = Promise.resolve();

/** 不可重入:fn 内部不能再调 withProjectLock(会等自己,死锁) */
export function withProjectLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
}
