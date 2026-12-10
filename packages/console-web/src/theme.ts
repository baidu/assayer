import { useCallback, useEffect, useState } from 'react';

export type Theme = 'dark' | 'light';
/** 主题档位:浅色 / 深色 / 跟随系统(默认) */
export type ThemeMode = Theme | 'system';

const KEY = 'assayer-theme-mode';
// 旧版只存过 light / dark(而且每次打开都会写入 light),只把明确选过的 dark 迁过来,其余按跟随系统
const OLD_KEY = 'assayer-theme';

function readMode(): ThemeMode {
    try {
        const m = localStorage.getItem(KEY);
        if (m === 'light' || m === 'dark' || m === 'system') return m;
        if (localStorage.getItem(OLD_KEY) === 'dark') return 'dark';
    } catch { /* ignore */ }
    return 'system';
}

const systemDark = (): boolean => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
export const resolveTheme = (m: ThemeMode, dark = systemDark()): Theme => (m === 'system' ? (dark ? 'dark' : 'light') : m);

function apply(t: Theme): void {
    const run = (): void => document.documentElement.setAttribute('data-theme', t);
    if (document.documentElement.getAttribute('data-theme') === t) return;
    // 整页一次性淡变(View Transition);不支持或开了减弱动态效果时直接切
    const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
    if (doc.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) doc.startViewTransition(run);
    else run();
}

const NEXT: Record<ThemeMode, ThemeMode> = { system: 'light', light: 'dark', dark: 'system' };
export const THEME_LABEL: Record<ThemeMode, string> = { system: 'System', light: 'Light', dark: 'Dark' };

/** 主题:跟随系统时监听系统明暗变化;选择持久化到 localStorage(首屏由 index.html 的内联脚本预先应用,避免闪一下)。 */
export function useTheme(): { mode: ThemeMode; theme: Theme; cycle: () => void } {
    const [mode, setMode] = useState<ThemeMode>(readMode);
    const [dark, setDark] = useState(systemDark);
    useEffect(() => {
        const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
        if (!mq) return undefined;
        const on = (e: MediaQueryListEvent): void => setDark(e.matches);
        mq.addEventListener('change', on);
        return () => mq.removeEventListener('change', on);
    }, []);
    const theme = resolveTheme(mode, dark);
    useEffect(() => {
        apply(theme);
        try { localStorage.setItem(KEY, mode); } catch { /* ignore */ }
    }, [theme, mode]);
    const cycle = useCallback(() => setMode((m) => NEXT[m]), []);
    return { mode, theme, cycle };
}
