// 决策工位的命令执行权限选择器:输入框右下角一个小按钮,两档。
// ask = 白名单外的命令停下来出审批卡等人批准(默认);auto = Bash 全部自动执行(最高权限,按钮标琥珀色)。
// 模型与样式沿用 ModelPicker 的 model-picker / model-menu 一套,免得两处下拉长得不一样。
import { tr, translateLabel } from '../../i18n';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { decideApi } from '../../api/decide';
import type { SessionMeta } from '../../api/decide';
import { IconChevron } from '../icons';

type Perm = 'ask' | 'auto';

const ITEMS: Array<{ id: Perm; label: string; hint: string }> = [
  { id: 'ask', label: 'Ask first', hint: 'Commands outside the allowlist pause and wait for your approval; read-only sessions cannot run commands' },
  { id: 'auto', label: 'Full access', hint: 'Run commands automatically, including file changes outside the workspace (highest privilege)' },
];

/** 目录对话、可写、且是 claude-code 底座时才显示(claude-code 才有命令级审批) */
export function PermPicker({ issueId, session, readonly, draft, onPicked }: {
  issueId: string; session: SessionMeta | null; readonly?: boolean; onPicked?: () => void;
  /** 新对话页还没有会话:用本地值显示,选中只回调不请求(随第一句话一起发给 createChat) */
  draft?: { value: Perm; onChange: (p: Perm) => void };
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const current: Perm = draft ? draft.value : session?.perm === 'auto' ? 'auto' : 'ask';

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e: MouseEvent): void => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc); window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onKey); };
  }, [open]);

  const pick = async (perm: Perm): Promise<void> => {
    setOpen(false);
    if (draft) { draft.onChange(perm); return; }
    if (!session || perm === current) return;
    setBusy(true); setNote(null);
    try { const r = await decideApi.setPerm(issueId, session.sid, perm); setNote(r.message ?? tr('Takes effect next turn')); onPicked?.(); }
    catch (e) { setNote(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); setTimeout(() => setNote(null), 3000); }
  };

  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('.model-item:not([disabled])') ?? [])];
    (items.find((b) => b.getAttribute('aria-selected') === 'true') ?? items[0])?.focus();
  }, [open]);
  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('.model-item:not([disabled])') ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? items[(i + 1) % items.length] : e.key === 'ArrowUp' ? items[(i - 1 + items.length) % items.length]
      : e.key === 'Home' ? items[0] : e.key === 'End' ? items[items.length - 1] : undefined;
    if (next) { e.preventDefault(); next.focus(); }
  };

  if (!session && !draft) return null;
  const cur = ITEMS.find((x) => x.id === current)!;
  return (
    <div className="model-picker" ref={rootRef}>
      {note ? <span className="note model-note" role="status">{note}</span> : null}
      <button type="button" className={`model-btn perm-btn${current === 'auto' ? ' auto' : ''}${open ? ' on' : ''}`}
        onClick={() => setOpen((o) => !o)} disabled={readonly || busy}
        title={readonly ? tr('Read-only') : translateLabel(cur.hint)} aria-haspopup="listbox" aria-expanded={open}>
        <span className="model-name">{busy ? tr('Switching…') : translateLabel(cur.label)}</span>
        {readonly ? null : <IconChevron size={12} className={`chev${open ? ' open' : ''}`} />}
      </button>
      {open ? (
        <div className="model-menu" role="listbox" aria-label={tr('Command permissions')} ref={menuRef} onKeyDown={onMenuKey}>
          <div className="model-menu-head">{tr('Command permissions · Takes effect next turn')}</div>
          {ITEMS.map((it) => (
            <button key={it.id} type="button" role="option" aria-selected={it.id === current} className="model-item" disabled={busy}
              onClick={() => void pick(it.id)} title={translateLabel(it.hint)}>
              <span>{translateLabel(it.label)}{it.id === current ? ' ✓' : ''}</span>
            </button>
          ))}
          <div className="model-menu-note">{translateLabel(cur.hint)}</div>
        </div>
      ) : null}
    </div>
  );
}
