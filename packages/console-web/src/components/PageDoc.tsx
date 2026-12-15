// 多页文档(pptx / docx / xlsx / pdf)按页预览:按 ChatGPT 网页版的交互——
// 列表里是文档卡片(第 1 页缩略图 + 「N 页」角标),点开在右栏里的查看器翻页(‹ ›、页码、适应 / 原图、下载、放大);
// 放大进全屏灯箱。页图由服务端 LibreOffice 真渲染并缓存(首次渲染几秒,期间显示转圈)。
import { tr } from '../i18n';
import { useEffect, useState } from 'react';
import { IconClose, IconDownload } from './icons';

export const PAGE_DOC_RE = /\.(pptx|ppt|docx|xlsx|pdf)$/i;
export const isPageDoc = (p: string): boolean => PAGE_DOC_RE.test(p);

export interface PageDocInfo { pages: { n: number; src: string }[]; total: number; truncated: boolean }
export interface PageDocState { info: PageDocInfo | null; rendering: boolean; error: string | null }

/** 拉页列表:服务端首次回 `{ rendering: true }`,每 2s 轮询,最多等 90s;出错(渲染失败 / 没镜像)原样给 error */
export function usePageDoc(pagesUrl: string | null): PageDocState {
  const [info, setInfo] = useState<PageDocInfo | null>(null);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setInfo(null); setError(null);
    if (!pagesUrl) return undefined;
    let alive = true;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      try {
        const r = await fetch(pagesUrl, { cache: 'no-store' });
        const j = (await r.json()) as Partial<PageDocInfo> & { rendering?: boolean; error?: string };
        if (!alive) return;
        if (j.pages) { setInfo({ pages: j.pages, total: j.total ?? j.pages.length, truncated: !!j.truncated }); setRendering(false); return; }
        if (j.rendering && Date.now() - started < 90_000) { setRendering(true); timer = setTimeout(() => void tick(), 2000); return; }
        setRendering(false); setError(j.error ?? (j.rendering ? tr('Rendering has not finished after 90 seconds') : tr('Failed to get the page list')));
      } catch (e) { if (alive) { setRendering(false); setError(e instanceof Error ? e.message : String(e)); } }
    };
    void tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [pagesUrl]);
  return { info, rendering, error };
}

const isTyping = (): boolean => { const a = document.activeElement; return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || (a as HTMLElement).isContentEditable); };

/** 方向键翻页(焦点在输入框时不抢);Esc 关闭 */
function usePageKeys(enabled: boolean, onNav: (d: number) => void, onEsc: () => void): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const h = (e: KeyboardEvent): void => {
      if (isTyping()) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); onNav(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); onNav(1); }
      else if (e.key === 'Escape') onEsc();
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [enabled, onNav, onEsc]);
}

/** 当前页图 + 适应 / 原图切换(灯箱与右栏查看器共用) */
function PageStage({ pages, index, actual, onSize, onImgError }: { pages: PageDocInfo['pages']; index: number; actual: boolean; onSize?: () => void; onImgError: () => void }): JSX.Element {
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const cur = pages[index]!;
  return (
    <>
      <img key={cur.src} src={cur.src} alt={tr('Page {0}', cur.n)} className={actual ? 'actual' : undefined}
        onLoad={(e) => { setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight }); }} onError={onImgError} onClick={onSize} />
      {natural ? <span className="pagedoc-dim">{natural.w} × {natural.h}</span> : null}
    </>
  );
}

function PageStrip({ pages, index, onPick }: { pages: PageDocInfo['pages']; index: number; onPick: (i: number) => void }): JSX.Element | null {
  if (pages.length <= 1) return null;
  return (
    <div className="deck-strip" role="tablist" aria-label={tr('Page thumbnails')}>
      {pages.map((p, i) => (
        <button key={p.n} type="button" role="tab" aria-selected={i === index} className={`deck-cell${i === index ? ' on' : ''}`} onClick={() => onPick(i)} title={tr('Page {0}', p.n)}><img src={p.src} alt="" loading="lazy" /></button>
      ))}
    </div>
  );
}

/** 列表里的文档卡片:第 1 页缩略图 + 角标;渲染中转圈;失败退回文件名 + 下载 */
export function PageDocThumb({ pagesUrl, name, caption, onClick, download }: { pagesUrl: string; name: string; caption?: string; onClick: () => void; download?: string }): JSX.Element {
  const { info, rendering, error } = usePageDoc(pagesUrl);
  const [broken, setBroken] = useState(false);
  return (
    <div className="thumb pagedoc-thumb">
      <button type="button" className="thumb-btn" onClick={onClick} disabled={!info || broken} title={name} aria-label={info ? tr('View {0} ({1} pages)', name, info.total) : name}>
        {info && !broken ? (
          <>
            <img src={info.pages[0]!.src} alt={name} loading="lazy" onError={() => setBroken(true)} />
            <span className="pagedoc-badge">{info.total} {tr('pages')}</span>
          </>
        ) : (
          <span className="thumb-fallback">
            {rendering ? <><span className="spinner" /><span className="note">{tr('Rendering…')}</span></> : <><span className="thumb-name">{name}</span><span className="note">{error ? tr('Preview unavailable') : tr('Loading…')}</span></>}
          </span>
        )}
      </button>
      <span className="thumb-cap" title={name}>{caption ?? name}{error && download ? <> · <a className="link-btn" href={download}>{tr('Download')}</a></> : null}</span>
    </div>
  );
}

/** 右栏里的查看器:工具行 + 当前页 + 底部缩略图条 */
export function PageViewer({ pagesUrl, name, sub, download, onClose, renderFallback }: { pagesUrl: string; name: string; sub?: string; download?: string; onClose?: () => void; renderFallback?: JSX.Element }): JSX.Element {
  const { info, rendering, error } = usePageDoc(pagesUrl);
  const [index, setIndex] = useState(0);
  const [actual, setActual] = useState(false);
  const [big, setBig] = useState(false);
  const [imgErr, setImgErr] = useState(false);
  const nav = (d: number): void => setIndex((i) => (info ? Math.min(info.pages.length - 1, Math.max(0, i + d)) : i));
  usePageKeys(!!info && !big, nav, () => { if (onClose) onClose(); });
  if (rendering) return <div className="page-viewer"><div className="pagedoc-wait"><span className="spinner" /> {tr('Rendering')} {name} {tr('(the first render takes a few to a dozen seconds)…')}</div></div>;
  // 第一次请求还没回:占位(否则先闪一下「不能按页预览」的错误条)
  if (!info && !error) return <div className="page-viewer"><div className="pagedoc-wait"><span className="spinner" /> {tr('Loading')} {name}…</div></div>;
  if (error || !info) return renderFallback ?? <div className="page-viewer"><div className="note">{error ?? tr('No pages to display')}</div>{download ? <a className="link-btn" href={download}>{tr('Download')}</a> : null}</div>;
  const total = info.pages.length;
  return (
    <div className="page-viewer">
      <div className="page-viewer-bar">
        <button type="button" className="btn ghost small" onClick={() => nav(-1)} disabled={index === 0} title={tr('Previous page (←)')}>‹</button>
        <span className="pagedoc-pos">{index + 1} / {total}{info.truncated ? tr('(first 80 pages only)') : ''}</span>
        <button type="button" className="btn ghost small" onClick={() => nav(1)} disabled={index >= total - 1} title={tr('Next page (→)')}>›</button>
        <span className="spacer" />
        <button type="button" className={`btn ghost small${actual ? '' : ' on'}`} onClick={() => setActual(false)} title={tr('Fit to panel width')}>{tr('Fit')}</button>
        <button type="button" className={`btn ghost small${actual ? ' on' : ''}`} onClick={() => setActual(true)} title={tr('Show at original pixels (scrollable)')}>{tr('Source image')}</button>
        <button type="button" className="btn ghost small" onClick={() => setBig(true)} title={tr('View fullscreen')}>{tr('Zoom')}</button>
        {download ? <a className="icon-btn" href={download} download={name} title={tr('Download')} aria-label={tr('Download')}><IconDownload /></a> : null}
        {onClose ? <button type="button" className="icon-btn" onClick={onClose} title={tr('Close (Esc)')} aria-label={tr('Close')}><IconClose /></button> : null}
      </div>
      <div className={`page-viewer-stage${actual ? ' actual' : ''}`}>
        {imgErr ? <div className="note">{tr('Page {0}', info.pages[index]!.n)}{tr(': image failed to load')}</div> : <PageStage pages={info.pages} index={index} actual={actual} onSize={() => setBig(true)} onImgError={() => setImgErr(true)} />}
      </div>
      <PageStrip pages={info.pages} index={index} onPick={(i) => { setIndex(i); setImgErr(false); }} />
      {sub ? <div className="note pagedoc-sub" title={sub}>{sub}</div> : null}
      {big ? <DeckLightbox pages={info.pages} index={index} onNav={nav} onPick={(i) => { setIndex(i); setImgErr(false); }} sub={sub} onClose={() => setBig(false)} /> : null}
    </div>
  );
}

/** 全屏灯箱(带翻页):复用图片灯箱的遮罩样式 */
export function DeckLightbox({ pages, index, onNav, onPick, sub, onClose }: { pages: PageDocInfo['pages']; index: number; onNav: (d: number) => void; onPick: (i: number) => void; sub?: string; onClose: () => void }): JSX.Element {
  const [actual, setActual] = useState(false);
  const esc = (): void => onClose();
  usePageKeys(true, onNav, esc);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);
  const total = pages.length;
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={tr('Document viewer')} onClick={onClose}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="btn ghost small" onClick={() => onNav(-1)} disabled={index === 0} title={tr('Previous page (←)')}>‹</button>
        <span className="pagedoc-pos">{index + 1} / {total}</span>
        <button type="button" className="btn ghost small" onClick={() => onNav(1)} disabled={index >= total - 1} title={tr('Next page (→)')}>›</button>
        <span className="lightbox-title">{sub ?? ''}</span>
        <button type="button" className={`btn ghost small${actual ? '' : ' on'}`} onClick={() => setActual(false)}>{tr('Fit')}</button>
        <button type="button" className={`btn ghost small${actual ? ' on' : ''}`} onClick={() => setActual(true)}>{tr('Source image')}</button>
        <a className="icon-btn" href={pages[index]!.src} download title={tr('Download this page')} aria-label={tr('Download')}><IconDownload /></a>
        <button type="button" className="icon-btn" onClick={onClose} title={tr('Close (Esc)')} aria-label={tr('Close')}><IconClose /></button>
      </div>
      <div className={`lightbox-stage${actual ? ' actual' : ''}`} onClick={(e) => e.stopPropagation()}>
        <img key={pages[index]!.src} src={pages[index]!.src} alt={tr('Page {0}', pages[index]!.n)} className={actual ? 'actual' : undefined} />
      </div>
      <div className="deck-strip dark" onClick={(e) => e.stopPropagation()}>
        {pages.map((p, i) => <button key={p.n} type="button" className={`deck-cell${i === index ? ' on' : ''}`} onClick={() => onPick(i)} title={tr('Page {0}', p.n)}><img src={p.src} alt="" loading="lazy" /></button>)}
      </div>
    </div>
  );
}
