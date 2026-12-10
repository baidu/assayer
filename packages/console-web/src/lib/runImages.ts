// 迭代页产物文件:去掉 agent 独立 HOME(logs/.home/,skill 图标、会话库等)并把产物图排在前面。

/** codingAgent 的 agentHome 落在运行目录 logs/.home/ 下,对看产物的人是噪音 */
const AGENT_HOME = 'logs/.home/';

/** 任意一层的 agent HOME / 缓存目录(制品 topic 每题工作区各有一份 logs/.home/);新服务端已在 /tree 跳过,这里兜旧服务端 */
const NOISE_SEG = /(^|\/)(\.home|\.resumer-home|\.resumer-tmp|__pycache__|\.tmp|\.prev_artifact)\//;

export function splitRunFiles<T extends { path: string }>(entries: T[]): { shown: T[]; hiddenCount: number } {
    const shown = entries.filter((f) => !f.path.startsWith(AGENT_HOME) && !NOISE_SEG.test(f.path));
    return { shown, hiddenCount: entries.length - shown.length };
}

const rank = (p: string): number => (p.startsWith('artifact/') ? 0 : p.startsWith('input/') ? 1 : 2);

/** artifact/ → input/ → 其余;组内按路径名 */
export function sortImages<T extends { path: string }>(entries: T[]): T[] {
    return [...entries].sort((a, b) => rank(a.path) - rank(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
