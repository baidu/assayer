import { describe, expect, it } from 'vitest';
import { renderMarkdown, safeHref } from './markdown';

const yes = (): boolean => true;
const no = (): boolean => false;

describe('renderMarkdown', () => {
  it('Common syntax: bold, lists, tables, inline code', () => {
    const h = renderMarkdown('**bold** `x`\n\n- a\n- b\n\n|a|b|\n|-|-|\n|1|2|', yes);
    expect(h).toContain('<strong>bold</strong>');
    expect(h).toContain('<code>x</code>');
    expect(h).toMatch(/<ul>\s*<li>a<\/li>/);
    expect(h).toContain('<table>');
  });

  it('Raw HTML is escaped to text and never becomes a tag', () => {
    const h = renderMarkdown('Look here <img src=x onerror=alert(1)> and <script>alert(1)</script>', yes);
    expect(h).not.toMatch(/<img|<script/i);
    expect(h).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('javascript: / data: links keep only their text; http links open in a new window', () => {
    const h = renderMarkdown('[bad](javascript:alert(1)) [bad2](data:text/html,x) [good](https://example.com)', yes);
    expect(h).not.toContain('javascript:');
    expect(h).not.toContain('data:text');
    expect(h).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">good</a>');
  });

  it('Images are not loaded; only the alt text is shown', () => {
    expect(renderMarkdown('![Result chart](https://x/y.png)', yes)).not.toContain('<img');
  });

  it('[[cite]]: openable ones become buttons with data-cite, the others monospace file names; none are parsed inside code', () => {
    expect(renderMarkdown('See [[reports/a/03-test.json#cases]]', yes)).toContain('<button type="button" class="cite-chip" data-cite="reports/a/03-test.json#cases"');
    expect(renderMarkdown('See [[src/x.py]]', no)).toContain('<code class="cite-plain" title="src/x.py">x.py</code>');
    expect(renderMarkdown('`[[a.txt]]`', yes)).not.toContain('cite-chip');
  });

  it('Code block shows the language name and a copy button; content is escaped', () => {
    const h = renderMarkdown('```python\nprint("<b>")\n```', yes);
    expect(h).toContain('<span>python</span><button type="button" class="md-copy">Copy</button>');
    expect(h).toContain('print(&quot;&lt;b&gt;&quot;)');
  });
});

describe('safeHref', () => {
  it('Allows http(s) / mailto / anchors / relative paths; rejects other protocols and //host', () => {
    for (const ok of ['https://a.b', 'http://a', 'mailto:x@y', '#top', '/p/x', './a.md', 'docs/a.md']) expect(safeHref(ok)).toBe(ok);
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x', '//evil.com', '']) expect(safeHref(bad)).toBeNull();
  });
});
