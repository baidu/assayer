import { tr } from '../i18n';
// 目录对话上传文件:XHR(要上传进度,fetch 拿不到),请求体就是文件原始字节,文件名走查询参数。
export type UploadTarget = { issueId: string } | { projectId: string };
export interface UploadOk { ok: true; name: string; size: number; renamed: boolean }

const enc = encodeURIComponent;
export function uploadUrl(t: UploadTarget, name: string): string {
  return 'issueId' in t ? `/api/decide/${enc(t.issueId)}/upload?name=${enc(name)}` : `/api/projects/${enc(t.projectId)}/upload?name=${enc(name)}`;
}

export function uploadFile(t: UploadTarget, file: File, onProgress?: (frac: number) => void): Promise<UploadOk> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', uploadUrl(t, file.name));
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    x.onerror = () => reject(new Error(tr('Network error; upload interrupted')));
    x.onload = () => {
      let j: { ok?: boolean; message?: string } & Partial<UploadOk> = {};
      try { j = JSON.parse(x.responseText) as typeof j; } catch { /* 非 JSON */ }
      if (x.status >= 200 && x.status < 300 && j.ok) resolve(j as UploadOk);
      else reject(new Error(j.message || tr('Upload failed (HTTP {0})', x.status)));
    };
    x.send(file);
  });
}

/** 上传结果的一句话:改名了要告诉人实际存成了什么 */
export function uploadNote(original: string, r: Pick<UploadOk, 'name' | 'renamed'>): string {
  return r.renamed ? tr('Saved as {0} ({1} already exists)', r.name, original) : tr('Uploaded {0}', r.name);
}

/** 发送时附在这句话末尾的附件说明;agent 按文件名就能在当前目录读到 */
export function withAttachments(text: string, names: string[]): string {
  if (!names.length) return text;
  const line = `Attachments: ${names.join(', ')} (saved in the current directory)`;
  return text.trim() ? `${text.trim()}\n\n${line}` : line;
}
