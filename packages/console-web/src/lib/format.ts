import { tr } from '../i18n';
// 展示层的小工具:时间/时长/体积格式化,与后端 layout.ts 的口径保持一致。

export function fmtTime(ms: number | null | undefined): string {
    if (!ms) return '—';
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    const m = Math.round(ms / 60000);
    if (m < 1) return tr('Under 1 minute');
    if (m < 60) return tr('{0} min', m);
    return tr('{0} h{1}', Math.floor(m / 60), m % 60 ? ' ' + tr('{0} min', m % 60) : '');
}

export function fmtSize(b: number | null | undefined): string {
    if (b === null || b === undefined) return '—';
    if (b < 1024) return `${b}B`;
    if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)}KB`;
    if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)}MB`;
    return `${(b / 1024 ** 3).toFixed(2)}GB`;
}

export function relTime(ms: number | null | undefined, now = Date.now()): string {
    if (!ms) return '—';
    const s = Math.round((now - ms) / 1000);
    if (s < 60) return tr('Just now');
    if (s < 3600) return tr('{0} min ago', Math.floor(s / 60));
    if (s < 86400) return tr('{0} h ago', Math.floor(s / 3600));
    return tr('{0} d ago', Math.floor(s / 86400));
}

/** 仓库地址缩成 owner/name:https://github.com/jqlang/jq.git → jqlang/jq;本地路径取末两段 */
export function shortRepo(repo: string | null | undefined): string {
    if (!repo) return '—';
    const s = repo.trim().replace(/\.git$/, '').replace(/\/+$/, '').replace(/^[a-z]+:\/\/[^/]+\//i, '').replace(/^[^@/]+@[^:]+:/, '');
    if (s.includes(' + ')) return s;
    const parts = s.split('/').filter(Boolean);
    return parts.length > 2 ? parts.slice(-2).join('/') : s || repo;
}
