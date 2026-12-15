// 右栏「文件」页的上传:按钮(可多选)+ 拖放;一个一个传,每个一行进度,失败行内说明原因。
import { tr } from '../../i18n';
import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { uploadFile, uploadNote, type UploadTarget } from '../../lib/upload';

interface Row { id: number; name: string; progress: number; state: 'up' | 'ok' | 'err'; note: string }

/** 拖进来的东西里有文件夹时拿不到内容,提示「只支持文件」 */
export function droppedFiles(e: DragEvent): { files: File[]; folders: number } {
  const items = [...(e.dataTransfer?.items ?? [])];
  const folders = items.filter((it) => it.kind === 'file' && (it as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }).webkitGetAsEntry?.()?.isDirectory).length;
  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => !(f.size === 0 && !f.type && folders));
  return { files, folders };
}

export function UploadZone({ target, onUploaded, children }: { target: UploadTarget; onUploaded: () => void; children: ReactNode }): JSX.Element {
  const [rows, setRows] = useState<Row[]>([]);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());

  const set = (id: number, p: Partial<Row>): void => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const add = (files: File[], folders = 0): void => {
    const fresh = files.map((f) => ({ id: ++seq.current, name: f.name, progress: 0, state: 'up' as const, note: tr('Waiting to upload') }));
    const extra = folders ? [{ id: ++seq.current, name: tr('{0} folder(s)', folders), progress: 0, state: 'err' as const, note: tr('Only files are supported; folders cannot be uploaded') }] : [];
    setRows((rs) => [...rs.filter((r) => r.state === 'up'), ...fresh, ...extra]);
    files.forEach((f, i) => {
      const id = fresh[i]!.id;
      queue.current = queue.current.then(async () => {
        set(id, { note: tr('Uploading…') });
        try {
          const r = await uploadFile(target, f, (p) => set(id, { progress: p }));
          set(id, { state: 'ok', progress: 1, note: uploadNote(f.name, r) });
          onUploaded();
        } catch (e) { set(id, { state: 'err', note: e instanceof Error ? e.message : String(e) }); }
      });
    });
  };
  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault(); setOver(false);
    const { files, folders } = droppedFiles(e);
    if (files.length || folders) add(files, folders);
  };
  return (
    <div className={`upload-zone${over ? ' over' : ''}`}
      onDragOver={(e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); setOver(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false); }}
      onDrop={onDrop}>
      <div className="upload-bar">
        <button type="button" className="btn ghost xs" onClick={() => input.current?.click()}>{tr('Upload files')}</button>
        <span className="note">{tr('Or drop files here; they are placed at the top level of the project directory, and files with the same name are renamed automatically')}</span>
        <input ref={input} type="file" multiple hidden onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ''; }} />
      </div>
      {rows.length ? (
        <ul className="upload-rows" aria-live="polite">
          {rows.map((r) => (
            <li key={r.id} className={`upload-row ${r.state}`}>
              <span className="upload-name" title={r.name}>{r.name}</span>
              {r.state === 'up' ? <progress max={1} value={r.progress} aria-label={tr('Upload progress for {0}', r.name)} /> : null}
              <span className="upload-note">{r.note}</span>
            </li>
          ))}
          {rows.every((r) => r.state !== 'up') ? <li><button type="button" className="btn ghost xs" onClick={() => setRows([])}>{tr('Clear')}</button></li> : null}
        </ul>
      ) : null}
      {children}
      {over ? <div className="upload-over" aria-hidden="true">{tr('Drop to upload to the project directory')}</div> : null}
    </div>
  );
}
