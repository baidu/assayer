import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectForm } from './components/workspace/ProjectForm';
import { iterTitle, resolveLanguage, setLanguage, tr, translateLabel } from './i18n';
import { zhCN } from './zhCN';
import { relTime } from './lib/format';
import { ISSUE_STATUS, statusOf } from './lib/status';

afterEach(() => {
    vi.unstubAllGlobals();
    setLanguage('en');
});

describe('Console language', () => {
    it('prefers a saved choice, then the browser language', () => {
        expect(resolveLanguage('en', 'zh-CN')).toBe('en');
        expect(resolveLanguage('zh-CN', 'en-US')).toBe('zh-CN');
        expect(resolveLanguage(null, 'zh-Hans')).toBe('zh-CN');
        expect(resolveLanguage('invalid', 'de')).toBe('en');
    });

    it('keeps translation placeholders intact, including reordered values', () => {
        const slots = (s: string): string[] => (s.match(/\{\d+\}/g) ?? []).sort();
        for (const [en, zh] of Object.entries(zhCN)) {
            expect(zh.trim(), en).not.toBe('');
            expect(slots(zh), en).toEqual(slots(en));
        }
        setLanguage('zh-CN');
        expect(tr('{0} under {1}', '创建任务', '$& {0}')).toBe('在“$& {0}”下创建任务');
        expect(translateLabel('custom label')).toBe('custom label');
        expect(translateLabel('constructor')).toBe('constructor');
    });

    it('uses the selected language even when saving is blocked', () => {
        const setItem = vi.fn(() => { throw new Error('storage disabled'); });
        vi.stubGlobal('window', { localStorage: { setItem } });
        setLanguage('zh-CN');
        expect(setItem).toHaveBeenCalledWith('assayer-language', 'zh-CN');
        expect(statusOf(ISSUE_STATUS, 'running').label).toBe('运行中');
        expect(relTime(1000, 121000)).toBe('2 分钟前');
        const item = { id: 'demo', name: '示例', nameEn: 'Demo' };
        expect(iterTitle(item)).toBe('示例');
        setLanguage('en');
        expect(iterTitle(item)).toBe('Demo');
        expect(statusOf(ISSUE_STATUS, 'running').label).toBe('Running');
    });

    it('switches the project form, including hints and agent descriptions', () => {
        const form = (): string => renderToStaticMarkup(createElement(ProjectForm, {
            meta: {
                projects: [], queue: [], busy: null, defaults: { codingAgent: 'codex', model: 'my-model' },
                codingAgents: [{ id: 'codex', label: 'Codex', note: 'can compile and run tests inside the sandbox' }],
            },
            onSaved: () => undefined,
        }));
        setLanguage('zh-CN');
        const zh = form();
        expect(zh).toContain('打开目录');
        expect(zh).toContain('留空使用默认模型 my-model');
        expect(zh).toContain('可以在沙箱内编译代码并运行测试');
        setLanguage('en');
        expect(form()).toContain('Open directory');
    });
});
