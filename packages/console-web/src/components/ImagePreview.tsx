// 图片缩略图与灯箱(image-preview-console):ChatGPT 网页式的克制呈现——
// 缩略图圆角、不描边、hover 轻微提亮,文件名小字在下方;点开是深色遮罩的大图,居中、适应窗口,
// 可切「原图」(100% 缩放,可滚动),Esc / 点遮罩关闭;传了一组图片时 ← / → 切换。
import { tr } from '../i18n';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { IconClose, IconDownload } from './icons';

interface ThumbProps { src: string; alt: string; caption?: ReactNode; onClick?: () => void; download?: string }

/** 缩略图:加载失败退回文件名(下载链接在下方小字里),不留破图 */
export function ImageThumb({ src, alt, caption, onClick, download }: ThumbProps): JSX.Element {
    const [failed, setFailed] = useState(false);
    return (
        <div className="thumb">
            <button type="button" className="thumb-btn" onClick={onClick} disabled={failed} title={alt} aria-label={failed ? alt : tr('View {0}', alt)}>
                {failed
                    ? <span className="thumb-fallback"><span className="thumb-name">{alt}</span><span className="note">{tr('Preview unavailable')}</span></span>
                    : <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />}
            </button>
            <span className="thumb-cap" title={alt}>
                {caption ?? alt}
                {failed && download ? <> · <a className="link-btn" href={download}>{tr('Download')}</a></> : null}
            </span>
        </div>
    );
}

export interface LightboxItem { src: string; alt: string; sub?: string }
interface LightboxProps {
    src: string; alt: string; sub?: string; onClose: () => void;
    /** 同一组图片与当前下标:给了就能 ← / → 切换(到头不循环),标题栏显示 i / n;不给就是单图 */
    items?: LightboxItem[]; index?: number; onIndex?: (i: number) => void;
}

const isTyping = (): boolean => { const a = document.activeElement; return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || (a as HTMLElement).isContentEditable); };

/** 大图:深色遮罩,默认适应窗口;「原图」按像素 1:1 显示(容器可滚动)。翻页条与文档灯箱(DeckLightbox)同样式。 */
export function Lightbox({ src: src0, alt: alt0, sub: sub0, onClose, items, index = 0, onIndex }: LightboxProps): JSX.Element | null {
    const [actual, setActual] = useState(false);
    const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
    const many = !!items && items.length > 1 && !!onIndex;
    const cur = many ? items[Math.min(Math.max(index, 0), items.length - 1)]! : { src: src0, alt: alt0, sub: sub0 };
    const { src, alt, sub } = cur;
    const go = (d: number): void => {
        if (!many) return;
        const next = index + d;
        if (next >= 0 && next < items.length) onIndex(next);
    };
    const goRef = useRef(go);
    goRef.current = go;
    // 切图时回到「适应」,尺寸等新图 onLoad 再量
    useEffect(() => { setActual(false); setNatural(null); }, [src]);
    // 打开时焦点移进灯箱,Tab 只在灯箱里转;关闭后还给打开它的那个元素(缩略图)
    const root = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const prev = document.activeElement as HTMLElement | null;
        root.current?.focus();
        return () => { if (prev && document.contains(prev)) prev.focus(); };
    }, []);
    const trapTab = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
        if (e.key !== 'Tab' || !root.current) return;
        const els = [...root.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')];
        if (!els.length) { e.preventDefault(); return; }
        const first = els[0]!; const last = els[els.length - 1]!;
        if (e.shiftKey && (document.activeElement === first || document.activeElement === root.current)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') onClose();
            else if (isTyping()) return;
            else if (e.key === 'ArrowLeft') { e.preventDefault(); goRef.current(-1); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); goRef.current(1); }
        };
        window.addEventListener('keydown', onKey);
        const prev = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
    }, [onClose]);
    return (
        <div ref={root} tabIndex={-1} className="lightbox" role="dialog" aria-modal="true" aria-label={alt} onClick={onClose} onKeyDown={trapTab}>
            <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
                {many ? (
                    <>
                        <button type="button" className="btn ghost small" onClick={() => go(-1)} disabled={index <= 0} title={tr('Previous image (←)')} aria-label={tr('Previous image')}>‹</button>
                        <span className="pagedoc-pos">{index + 1} / {items.length}</span>
                        <button type="button" className="btn ghost small" onClick={() => go(1)} disabled={index >= items.length - 1} title={tr('Next image (→)')} aria-label={tr('Next image')}>›</button>
                    </>
                ) : null}
                <span className="lightbox-title" title={alt}>{alt}</span>
                {natural ? <span className="lightbox-dim">{natural.w} × {natural.h}</span> : null}
                <button type="button" className={`btn ghost small${actual ? '' : ' on'}`} onClick={() => setActual(false)} title={tr('Fit to window')}>{tr('Fit')}</button>
                <button type="button" className={`btn ghost small${actual ? ' on' : ''}`} onClick={() => setActual(true)} title={tr('Show at original pixels (scrollable)')}>{tr('Source image')}</button>
                <a className="icon-btn" href={src} download={alt} title={tr('Download')} aria-label={tr('Download')}><IconDownload /></a>
                <button type="button" className="icon-btn" onClick={onClose} title={tr('Close (Esc)')} aria-label={tr('Close')}><IconClose /></button>
            </div>
            <div className={`lightbox-stage${actual ? ' actual' : ''}`} onClick={(e) => e.stopPropagation()}>
                <img key={src} src={src} alt={alt} onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
            </div>
            {sub ? <div className="lightbox-sub" onClick={(e) => e.stopPropagation()}>{sub}</div> : null}
        </div>
    );
}
