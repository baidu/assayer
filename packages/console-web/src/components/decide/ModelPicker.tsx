// 决策工位的模型选择器(decide-model-picker):输入框右下角一个小按钮,显示当前模型 + 类型(能读图 / 只文本),
// 点开按 能读图 / 只文本 / 不可用 / 未探测 分组;选中写进会话,下一轮生效。探测冷启动(1–2 分钟)时先显示当前模型,菜单里转圈。
import { tr } from '../../i18n';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { decideApi, type DecideModelInfo } from '../../api/decide';
import type { SessionMeta } from '../../api/decide';
import { IconChevron, IconImage } from '../icons';

type List = { agentKind: string; default: string; models: DecideModelInfo[]; probing: boolean };

/** 能读图的模型后面带个图片标志(只文本 / 未探测的不标;分组标题里已经写明) */
function VisionMark(): JSX.Element {
  return <span className="model-vis" title={tr('Vision')} aria-label={tr('Vision')} role="img"><IconImage size={14} /></span>;
}

// 页面内缓存最近一次的清单:切换对话 / 新对话交接时选择器重挂,不再先闪一下「默认模型」、没有读图标签
let cachedList: List | null = null;

let inflight: Promise<List> | null = null;
/** 同一时刻多个选择器 / 页头一起要清单时只发一次请求 */
function fetchList(): Promise<List> {
  inflight ??= decideApi.models().finally(() => { inflight = null; });
  return inflight;
}

/** 拉模型清单:探测中(probing)每 3s 重拉,最多 2 分钟 */
export function useModelList(issueId: string): { list: List | null; error: string | null } {
  const [list, setList] = useState<List | null>(cachedList);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true; let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    const tick = async (): Promise<void> => {
      try {
        const r = await fetchList();
        if (!alive) return;
        setError(null); setList(r); cachedList = r;
        if (r.probing && Date.now() - started < 120_000) timer = setTimeout(() => void tick(), 3000);
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : String(e)); }
    };
    void tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [issueId]);
  return { list, error };
}

/**
 * session=null 时可给 draft(新对话页,还没建会话):显示 draft.value,选了只改本地值,随第一句话一起发给服务端。
 */
export function ModelPicker({ issueId, session, readonly, onPicked, draft }: {
  issueId: string; session: SessionMeta | null; readonly?: boolean; onPicked?: () => void;
  draft?: { value: string; onChange: (model: string) => void };
}): JSX.Element | null {
  const { list, error } = useModelList(issueId);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const picked = session ? (session.modelPicked ? session.model : undefined) : draft?.value || undefined;   // 旧会话创建时记了当时的全局模型,不算人选的
  const current = picked || list?.default || '';
  const curInfo = list?.models.find((m) => m.id.toLowerCase() === current.toLowerCase());
  const isDefault = !picked;

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e: MouseEvent): void => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc); window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onKey); };
  }, [open]);

  const pick = async (model: string): Promise<void> => {
    if (!session) { setOpen(false); draft?.onChange(model); return; }
    setOpen(false); setBusy(true); setNote(null);
    try { const r = await decideApi.setModel(issueId, session.sid, model); setNote(r.message ?? tr('Takes effect next turn')); onPicked?.(); }
    catch (e) { setNote(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); setTimeout(() => setNote(null), 2500); }
  };

  // 打开菜单时焦点落到当前选中项;↑ / ↓ / Home / End 在可选项之间移动,Enter / 空格就是按钮本身的点击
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
  const models = list?.models ?? [];
  const groups: Array<{ title: string; items: DecideModelInfo[]; disabled?: boolean }> = [
    { title: tr('Vision'), items: models.filter((m) => m.vision === 'vision') },
    { title: tr('Text only'), items: models.filter((m) => m.vision === 'text') },
    { title: tr('Not probed'), items: models.filter((m) => m.vision === 'unknown') },
    { title: tr('Unavailable'), items: models.filter((m) => m.vision === 'unavailable'), disabled: true },
  ].filter((g) => g.items.length);
  const mark = (id: string): string => (id.toLowerCase() === current.toLowerCase() ? ' ✓' : '');
  return (
    <div className="model-picker" ref={rootRef}>
      {note ? <span className="note model-note" role="status">{note}</span> : null}
      <button type="button" className={`model-btn${open ? ' on' : ''}`} onClick={() => setOpen((o) => !o)} disabled={readonly || busy}
        title={readonly ? tr('The model cannot be changed in a read-only session') : session ? tr('Choose the model for this chat (takes effect next turn)') : tr('Choose the model for this chat (used from the first message)')} aria-haspopup="listbox" aria-expanded={open}>
        <span className="model-name">{busy ? tr('Switching…') : (current || tr('Default model'))}</span>
        {curInfo?.vision === 'vision' ? <VisionMark /> : null}
        {readonly ? null : <IconChevron size={12} className={`chev${open ? ' open' : ''}`} />}
      </button>
      {open ? (
        <div className="model-menu" role="listbox" aria-label={tr('Model')} ref={menuRef} onKeyDown={onMenuKey}>
          <div className="model-menu-head">{list?.agentKind ?? session?.agentKind ?? ''}{isDefault ? ' ' + tr('· Default model') : ''}</div>
          <button type="button" role="option" aria-selected={isDefault} className="model-item" onClick={() => void pick('')} title={list?.default || tr('Globally configured model')}>
            <span>{tr('Default')}{list?.default ? `(${list.default})` : ''}</span>{isDefault ? <span>✓</span> : null}
          </button>
          {error ? <div className="model-menu-note">{tr('Could not fetch the model list:')} {error}</div> : null}
          {list?.probing && !models.length ? <div className="model-menu-note"><span className="spinner" /> {tr('Probing which models support vision (about 1–2 minutes the first time); you can keep using the current model meanwhile')}</div> : null}
          {groups.map((g) => (
            <div key={g.title} className="model-group">
              <div className="model-group-title">{g.title}</div>
              {g.items.map((m) => (
                <button key={m.id} type="button" role="option" aria-selected={m.id.toLowerCase() === current.toLowerCase()} className="model-item" disabled={g.disabled}
                  onClick={() => void pick(m.id)} title={m.detail || m.id}>
                  <span>{m.id}{mark(m.id)}</span>
                  {m.vision === 'vision' ? <VisionMark /> : null}
                </button>
              ))}
            </div>
          ))}
          {list && !models.length && !list.probing ? <div className="model-menu-note">{tr('No model list is available (probing failed); the current model still works as usual.')}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
