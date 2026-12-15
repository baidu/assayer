// 智能体回复的 Markdown 渲染:lib/markdown 出 HTML,再过 DOMPurify;文件引用按钮与代码块「复制」用事件委托。
import { tr, useLanguage } from '../../i18n';
import DOMPurify from 'dompurify';
import { useMemo, type MouseEvent } from 'react';
import { copyText } from '../../lib/clipboard';
import { renderMarkdown } from '../../lib/markdown';

export function Markdown({ text, onCite, canOpen }: { text: string; onCite: (cite: string) => void; canOpen: (cite: string) => boolean }): JSX.Element {
  const language = useLanguage();
  const html = useMemo(
    () => DOMPurify.sanitize(renderMarkdown(text, canOpen), { ADD_ATTR: ['data-cite', 'target'], FORBID_TAGS: ['style', 'img', 'iframe', 'form', 'input'] }),
    [text, canOpen, language],
  );
  const onClick = (e: MouseEvent<HTMLDivElement>): void => {
    const el = e.target as HTMLElement;
    const cite = el.closest<HTMLElement>('[data-cite]');
    if (cite?.dataset.cite) { e.preventDefault(); onCite(cite.dataset.cite); return; }
    const btn = el.closest<HTMLButtonElement>('.md-copy');
    if (btn) {
      const code = btn.closest('.md-code')?.querySelector('code')?.textContent ?? '';
      void copyText(code).then((ok) => {
        btn.textContent = ok ? tr('Copied') : tr('Copy failed');
        window.setTimeout(() => { btn.textContent = tr('Copy'); }, 1500);
      });
    }
  };
  // 内容来自 lib/markdown(原始 HTML 已转义、链接已过滤)并经 DOMPurify 清洗
  return <div className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
