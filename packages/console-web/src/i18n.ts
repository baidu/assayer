import { useSyncExternalStore } from 'react';
import { zhCN } from './zhCN';

export type Language = 'zh-CN' | 'en';
export type Message = keyof typeof zhCN;
const KEY = 'assayer-language';

export function resolveLanguage(saved: string | null, browser: string): Language {
    if (saved === 'en' || saved === 'zh-CN') return saved;
    return /^zh(-|$)/i.test(browser) ? 'zh-CN' : 'en';
}

function initialLanguage(): Language {
    if (typeof window === 'undefined') return 'en';
    let saved = null;
    try { saved = window.localStorage.getItem(KEY); } catch { /* Private browsing */ }
    return resolveLanguage(saved, window.navigator.language);
}

let language = initialLanguage();
const listeners = new Set<() => void>();
const subscribe = (notify: () => void): (() => void) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
};
const snapshot = (): Language => language;

// The workspace subscribes once for the whole route. Memoized views that cache
// formatted strings also include the language in their dependency list.
export const useLanguage = (): Language => useSyncExternalStore(subscribe, snapshot);

export function setLanguage(value: Language): void {
    try { window.localStorage.setItem(KEY, value); } catch { /* Keep the in-memory choice */ }
    if (value === language) return;
    language = value;
    listeners.forEach((notify) => notify());
}

export function tr(key: Message, ...values: unknown[]): string {
    const text = language === 'zh-CN' ? zhCN[key] : key;
    // A callback keeps user input such as "$&" or "{1}" literal.
    return values.length ? text.replace(/\{(\d+)\}/g, (_, n: string) => String(values[Number(n)])) : text;
}

// Only for known UI labels supplied by a table or the console API.
// Never pass project names, chat messages, paths or logs through this lookup.
export function translateLabel(label: string): string {
    return Object.hasOwn(zhCN, label) ? tr(label as Message) : label;
}

/** Prefer the supplied localized workflow name, falling back to the existing title or id. */
export function iterTitle(item: { id: string; name?: string; nameEn?: string }): string {
    return (language === 'en' ? item.nameEn : item.name) || item.name || item.nameEn || item.id;
}
