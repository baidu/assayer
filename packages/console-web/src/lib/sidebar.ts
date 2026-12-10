// 左栏:搜索过滤与按时间分组(console-polish 3.6)。纯函数,便于单测。

/** 按空白拆成几个词,标题里每个词都出现(不分大小写)才算匹配;空查询全匹配 */
export function matchTitle(title: string, q: string): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const t = title.toLowerCase();
  return terms.every((x) => t.includes(x));
}

export type TimeGroup = 'Today' | 'Yesterday' | 'Last 7 days' | 'Earlier';
const ORDER: TimeGroup[] = ['Today', 'Yesterday', 'Last 7 days', 'Earlier'];

export function timeGroupOf(at: number, now = Date.now()): TimeGroup {
  const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
  const today = d0.getTime();
  if (at >= today) return 'Today';
  if (at >= today - 86_400_000) return 'Yesterday';
  if (at >= today - 7 * 86_400_000) return 'Last 7 days';
  return 'Earlier';
}

/** 新的在前分组;组内保持传入顺序;空组不出现 */
export function groupByTime<T>(items: T[], at: (x: T) => number, now = Date.now()): Array<{ label: TimeGroup; items: T[] }> {
  const m = new Map<TimeGroup, T[]>();
  for (const x of items) {
    const g = timeGroupOf(at(x), now);
    m.set(g, [...(m.get(g) ?? []), x]);
  }
  return ORDER.filter((g) => m.has(g)).map((label) => ({ label, items: m.get(label)! }));
}

/** 快捷键:⌘/Ctrl + Shift + O 新对话、⌘/Ctrl + Shift + S 收起左栏、⌘/Ctrl + K 搜索 */
export function shortcutOf(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): 'new' | 'toggle' | 'search' | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return null;
  const k = e.key.toLowerCase();
  if (e.shiftKey && k === 'o') return 'new';
  if (e.shiftKey && k === 's') return 'toggle';
  if (!e.shiftKey && k === 'k') return 'search';
  return null;
}
