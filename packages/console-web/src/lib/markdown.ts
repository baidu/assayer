import { tr } from '../i18n';
// 决策工位回复的 Markdown → HTML(console-polish 3.2)。纯函数,便于单测;页面上再过一遍 DOMPurify(Markdown.tsx)。
// 安全口径:原始 HTML 一律转义成文字;链接只放行 http(s) / mailto / 站内相对路径;图片不加载,只显示替代文字。
// [[path#片段]] 文件引用:能在右栏打开的渲染成带 data-cite 的按钮(点击由组件事件委托处理),打不开的显示等宽文件名。
import { Marked, type Tokens } from 'marked';

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const SAFE_HREF = /^(https?:\/\/|mailto:|#|\.{0,2}\/)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** 允许的链接:http(s) / mailto / 锚点 / 站内路径 / 不带协议的相对路径;javascript: data: 等一律不要 */
export function safeHref(href: string): string | null {
  const h = href.trim();
  if (!h || h.startsWith('//')) return null;
  if (SAFE_HREF.test(h)) return h;
  return HAS_SCHEME.test(h) ? null : h;
}

const citeName = (cite: string): string => cite.split('#')[0]!.split('/').slice(-1)[0] || cite;

function build(canOpen: (cite: string) => boolean): Marked {
  const md = new Marked({ gfm: true, breaks: true });
  md.use({
    extensions: [{
      name: 'cite',
      level: 'inline',
      start: (src: string) => { const i = src.indexOf('[['); return i < 0 ? undefined : i; },
      tokenizer(src: string) {
        const m = /^\[\[([^\]\n]+?)\]\]/.exec(src);
        return m ? { type: 'cite', raw: m[0], cite: m[1]! } : undefined;
      },
      renderer(t) {
        const cite = (t as unknown as { cite: string }).cite;
        return canOpen(cite)
          ? `<button type="button" class="cite-chip" data-cite="${esc(cite)}" title="${tr('Open in the right panel')} ${esc(cite)}">${esc(citeName(cite))}</button>`
          : `<code class="cite-plain" title="${esc(cite)}">${esc(citeName(cite))}</code>`;
      },
    }],
    renderer: {
      html(t: Tokens.HTML | Tokens.Tag) { return esc(t.text); },
      link(this: { parser: { parseInline: (x: Tokens.Generic[]) => string } }, t: Tokens.Link) {
        const inner = this.parser.parseInline(t.tokens);
        const href = safeHref(t.href);
        if (!href) return inner;
        return `<a href="${esc(href)}"${t.title ? ` title="${esc(t.title)}"` : ''} target="_blank" rel="noopener noreferrer">${inner}</a>`;
      },
      image(t: Tokens.Image) { return t.text ? `<span class="md-img-alt">[image: ${esc(t.text)}]</span>` : ''; },
      code(t: Tokens.Code) {
        const lang = (t.lang ?? '').trim().split(/\s+/)[0] ?? '';
        return `<div class="md-code"><div class="md-code-head"><span>${esc(lang || 'code')}</span><button type="button" class="md-copy">${tr('Copy')}</button></div><pre><code>${esc(t.text)}</code></pre></div>`;
      },
    },
  });
  return md;
}

/** text → HTML 字符串(还没过 DOMPurify) */
export function renderMarkdown(text: string, canOpen: (cite: string) => boolean): string {
  return build(canOpen).parse(text, { async: false }) as string;
}
