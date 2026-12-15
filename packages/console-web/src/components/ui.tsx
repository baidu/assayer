// 通用展示组件:状态胶囊、提示条、键值表、空态、加载、分段控件。
import { tr, useLanguage } from '../i18n';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'run' | 'mut';

export function Pill({ tone, children }: { tone: Tone; children: ReactNode }): JSX.Element {
    return <span className={`pill ${tone}`}>{children}</span>;
}

export function Alert({ tone, title, children }: { tone: 'err' | 'good' | 'info'; title?: ReactNode; children?: ReactNode }): JSX.Element {
    return (
        <div className={`alert ${tone}`}>
            <div className="body">
                {title ? <b>{title}</b> : null}
                {title && children ? ' ' : null}
                {children}
            </div>
        </div>
    );
}

export function KV({ rows }: { rows: Array<[ReactNode, ReactNode]> }): JSX.Element {
    return (
        <dl className="kv">
            {rows.map(([k, v], i) => (
                <div key={i} style={{ display: 'contents' }}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                </div>
            ))}
        </dl>
    );
}

export function Empty({ children }: { children: ReactNode }): JSX.Element {
    return (
        <div className="empty">{children}</div>
    );
}

export function Spinner(): JSX.Element {
    return <span className="spinner" />;
}

/** 首次加载的灰条骨架(代替「加载中…」文字);宽度错落,读屏只读一句 */
export function Skeleton({ lines = 4, label = tr('Loading') }: { lines?: number; label?: string }): JSX.Element {
    const widths = ['92%', '78%', '85%', '60%', '88%', '70%'];
    return (
        <div className="skel" role="status" aria-label={label}>
            {Array.from({ length: lines }, (_, i) => <span key={i} className="skel-line" style={{ width: widths[i % widths.length] }} />)}
        </div>
    );
}

/** on 持续 ms 毫秒后才变 true;变回 false 立即生效(短暂抖动不提示) */
export function useLagged(on: boolean, ms: number): boolean {
    const [v, setV] = useState(false);
    useEffect(() => {
        if (!on) { setV(false); return undefined; }
        const t = window.setTimeout(() => setV(true), ms);
        return () => window.clearTimeout(t);
    }, [on, ms]);
    return v;
}

/** 实时连接断开超过 2 秒时的细提示条 */
export function ConnLost({ dropped, what = tr('Connection') }: { dropped: boolean; what?: string }): JSX.Element | null {
    const show = useLagged(dropped, 2000);
    return show ? <div className="conn-lost" role="status">{what} {tr('lost, reconnecting…')}</div> : null;
}

/**
 * 行内两步确认:点触发按钮后原地换成「提示 + 确定 / 取消」。代替 window.confirm ——
 * IDE 内嵌 webview 里原生 confirm 常不阻塞 / 恒返回 false,点「好」没反应。
 * Esc、点别处或 8 秒无操作复原;onConfirm 抛错时在原地显示错误(不用 alert)。
 */
export function Confirm({ trigger, prompt, yes = tr('OK'), no = tr('Cancel'), danger = false, onConfirm, className = '' }: {
    trigger: (arm: () => void) => ReactNode;
    prompt?: ReactNode; yes?: string; no?: string; danger?: boolean;
    onConfirm: () => void | Promise<void>; className?: string;
}): JSX.Element {
    const [armed, setArmed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);
    const ref = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (!armed || busy) return undefined;
        const t = window.setTimeout(() => setArmed(false), 8000);
        const onDown = (e: MouseEvent): void => { if (ref.current && !ref.current.contains(e.target as Node)) setArmed(false); };
        const onKey = (e: globalThis.KeyboardEvent): void => { if (e.key === 'Escape') setArmed(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        ref.current?.querySelector<HTMLButtonElement>('.confirm-yes')?.focus();
        return () => { window.clearTimeout(t); document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
    }, [armed, busy]);
    const go = async (): Promise<void> => {
        setBusy(true); setErr(null);
        try { await onConfirm(); setArmed(false); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
    };
    if (!armed) return <>{trigger(() => { setErr(null); setArmed(true); })}{err ? <span className="confirm-err" role="alert">{err}</span> : null}</>;
    return (
        <span ref={ref} className={`confirm-inline ${className}`} role="group" aria-label={tr('Confirm action')}>
            {prompt ? <span className="confirm-q">{prompt}</span> : null}
            <button type="button" className={`confirm-yes${danger ? ' danger' : ''}`} disabled={busy} onClick={() => void go()}>{busy ? '…' : yes}</button>
            <button type="button" className="confirm-no" disabled={busy} onClick={() => setArmed(false)}>{no}</button>
            {err ? <span className="confirm-err" role="alert">{err}</span> : null}
        </span>
    );
}

export interface SegItem { id: string; label: ReactNode; disabled?: boolean; title?: string }

/**
 * 分段控件:选中项下面垫一块会滑动的底板(位置按实际按钮尺寸量出来,文字宽度不同也能对齐)。
 * kind=tabs:页签语义(tablist / tab / aria-controls,面板 id 为 `${idPrefix}-panel-${id}`);
 * kind=radio:二选一的模式开关(radiogroup / radio)。两种都是漫游 tabIndex + 方向键 / Home / End 切换,跳过禁用项。
 */
export function Segmented({ items, active, onChange, label, kind = 'tabs', idPrefix = 'seg', className = '' }: {
    items: SegItem[]; active: string; onChange: (id: string) => void; label: string;
    kind?: 'tabs' | 'radio'; idPrefix?: string; className?: string;
}): JSX.Element {
    const language = useLanguage();
    const ref = useRef<HTMLDivElement>(null);
    const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
    useLayoutEffect(() => {
        const root = ref.current;
        if (!root) return undefined;
        const measure = (): void => {
            const el = root.querySelector<HTMLButtonElement>(`[data-seg="${CSS.escape(active)}"]`);
            setThumb(el ? { x: el.offsetLeft, w: el.offsetWidth } : null);
        };
        measure();
        const ro = new ResizeObserver(measure);
        ro.observe(root);
        return () => ro.disconnect();
    }, [active, items.length, language]);

    const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
        const enabled = items.filter((x) => !x.disabled);
        const i = enabled.findIndex((x) => x.id === active);
        const next = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? enabled[(i + 1) % enabled.length]
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? enabled[(i - 1 + enabled.length) % enabled.length]
                : e.key === 'Home' ? enabled[0] : e.key === 'End' ? enabled[enabled.length - 1] : undefined;
        if (!next) return;
        e.preventDefault();
        onChange(next.id);
        ref.current?.querySelector<HTMLButtonElement>(`[data-seg="${CSS.escape(next.id)}"]`)?.focus();
    };

    const tabs = kind === 'tabs';
    return (
        <div ref={ref} className={`seg ${className}`} role={tabs ? 'tablist' : 'radiogroup'} aria-label={label} onKeyDown={onKey}>
            {thumb ? <span className="seg-thumb" style={{ transform: `translateX(${thumb.x}px)`, width: thumb.w }} aria-hidden="true" /> : null}
            {items.map((it) => {
                const on = active === it.id;
                return (
                    <button
                        key={it.id} type="button" data-seg={it.id}
                        role={tabs ? 'tab' : 'radio'}
                        {...(tabs ? { 'aria-selected': on, id: `${idPrefix}-tab-${it.id}`, 'aria-controls': `${idPrefix}-panel-${it.id}` } : { 'aria-checked': on })}
                        tabIndex={on ? 0 : -1}
                        className={on ? 'on' : ''}
                        disabled={it.disabled} title={it.title}
                        onClick={() => onChange(it.id)}
                    >
                        {it.label}
                    </button>
                );
            })}
        </div>
    );
}
