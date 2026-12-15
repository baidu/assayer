// 目录选择弹窗(open-dir-project):浏览服务器上可打开的目录(只列目录),选中回填到表单。
import { tr } from '../../i18n';
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { Alert, Spinner } from '../ui';
import { IconBack, IconClose } from '../icons';

interface ListState { loading: boolean; error: string | null; data: { path: string; parent: string | null; dirs: { name: string; path: string }[]; truncated: boolean } | null }

const LAST_KEY = 'assayer-dir-picker-last';

export function DirPicker({ onPick, onClose }: { onPick: (dir: string) => void; onClose: () => void }): JSX.Element {
    // 上次浏览到哪就从哪开始;第一次从服务器默认目录(仓库根)开始
    const [cur, setCur] = useState<string | null>(() => { try { return localStorage.getItem(LAST_KEY); } catch { return null; } });
    const [manual, setManual] = useState('');
    const [list, setList] = useState<ListState>({ loading: true, error: null, data: null });
    // cur 为空时先要服务器默认目录;拿到了就当起点
    const [def, setDef] = useState<string | null>(null);
    useEffect(() => {
        if (cur) return;
        let alive = true;
        api.fs.roots()
            .then((d) => { if (alive) setDef(d.default); })
            .catch(() => undefined);
        return () => { alive = false; };
    }, [cur]);

    const path = cur ?? def ?? '/';
    useEffect(() => {
        if (!cur && !def) return;
        setList({ loading: true, error: null, data: null });
        let alive = true;
        api.fs.list(path)
            .then((d) => {
                if (!alive) return;
                setList({ loading: false, error: null, data: d });
                try { localStorage.setItem(LAST_KEY, d.path); } catch { /* ignore */ }
            })
            .catch((e: unknown) => alive && setList({ loading: false, error: e instanceof Error ? e.message : String(e), data: null }));
        return () => { alive = false; };
    }, [path, cur, def]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    return (
        <div className="dir-picker-scrim" onClick={onClose} role="presentation">
            <div className="dir-picker" role="dialog" aria-label={tr('Select directory')} onClick={(e) => e.stopPropagation()}>
                <div className="dir-picker-head">
                    <b>{tr('Select directory')}</b>
                    <span className="spacer" />
                    <button type="button" className="icon-btn" onClick={onClose} title={tr('Close')} aria-label={tr('Close')}><IconClose /></button>
                </div>
                <div className="dir-picker-crumbs">
                    <button type="button" className="icon-btn" disabled={!list.data?.parent} onClick={() => list.data?.parent && setCur(list.data.parent)}
                        title={list.data?.parent ? tr('Up one level') : tr('Already at the root directory')} aria-label={tr('Up one level')}><IconBack size={14} /></button>
                    <span className="mono note">{path}</span>
                </div>
                <div className="dir-picker-body">
                    {list.loading ? <Spinner /> : list.error ? <Alert tone="err">{list.error}</Alert>
                        : !list.data?.dirs.length ? <div className="note">{tr('This directory has no subdirectories (you can select it directly).')}</div>
                            : (
                                <ul className="dir-picker-list">
                                    {list.data.dirs.map((d) => (
                                        <li key={d.path}>
                                            <button type="button" className="dir-picker-dir" onClick={() => setCur(d.path)} title={d.path}>
                                                <span className="dir-picker-name">{d.name}/</span>
                                            </button>
                                        </li>
                                    ))}
                                    {list.data.truncated ? <li className="note">{tr('Too many directories; only the first 500 are listed.')}</li> : null}
                                </ul>
                            )}
                </div>
                <div className="dir-picker-foot">
                    <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder={path} title={tr('You can also type a path directly')} />
                    <button type="button" className="btn" disabled={list.loading && !list.data} onClick={() => onPick(manual.trim() || path)}>{tr('Select this directory')}</button>
                </div>
            </div>
        </div>
    );
}
