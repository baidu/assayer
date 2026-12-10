import { describe, it, expect } from 'vitest';
import { renderTemplate, resolveChain } from './agent.js';

describe('template section rendering', () => {
  it('old syntax unchanged: {{k}}, dotted flat keys, missing renders empty, non-strings become JSON', () => {
    expect(renderTemplate('a={{a}} b={{ b }} c={{c}} d={{x.y}}', { a: 'A', b: 2, 'x.y': 'flat' })).toBe('a=A b=2 c= d=flat');
    expect(renderTemplate('{{o}}', { o: { k: 1 } })).toBe('{"k":1}');
  });
  it('truthy sections / inverted sections; empty strings and empty arrays are falsy', () => {
    const t = '{{#f}}has:{{f}}{{/f}}{{^f}}none{{/f}}';
    expect(renderTemplate(t, { f: 'x' })).toBe('has:x');
    expect(renderTemplate(t, { f: '' })).toBe('none');
    expect(renderTemplate(t, {})).toBe('none');
    expect(renderTemplate('{{#xs}}[{{.}}]{{/xs}}{{^xs}}empty{{/xs}}', { xs: [] })).toBe('empty');
  });
  it('arrays iterate per item: item fields are looked up before outer scope; object sections enter the object', () => {
    expect(renderTemplate('{{#xs}}{{.}},{{/xs}}', { xs: ['a', 'b'] })).toBe('a,b,');
    expect(renderTemplate('{{#xs}}{{id}}@{{stage}};{{/xs}}', { stage: 'C', xs: [{ id: 1 }, { id: 2, stage: 'D' }] })).toBe('1@C;2@D;');
    expect(renderTemplate('{{#o}}{{a.b}}{{/o}}', { o: { a: { b: 'deep' } } })).toBe('deep');
  });
  it('array separators: _first / _last / _index', () => {
    expect(renderTemplate('{{#xs}}- {{.}}{{^_last}}\n{{/_last}}{{/xs}}|', { xs: ['a', 'b'] })).toBe('- a\n- b|');
    expect(renderTemplate('{{#xs}}{{_index}}{{#_first}}*{{/_first}}{{/xs}}', { xs: ['x', 'y'] })).toBe('0*1');
  });
  it('nested same-name sections and unclosed sections', () => {
    expect(renderTemplate('{{#a}}1{{#a}}2{{/a}}3{{/a}}', { a: true })).toBe('123');
    expect(() => renderTemplate('{{#a}}x', { a: 1 })).toThrow('has no matching');
    expect(() => renderTemplate('x{{/a}}', {})).toThrow('extra {{/a}}');
  });
  it('partials {{>name}}: rendered in the current context (including inside array items); a missing partial errors', () => {
    const parts = { row: '[{{name}}{{#tag}}:{{tag}}{{/tag}}]' };
    expect(renderTemplate('{{#xs}}{{>row}}{{/xs}}', { xs: [{ name: 'a' }, { name: 'b', tag: 't' }], tag: '' }, parts)).toBe('[a][b:t]');
    expect(renderTemplate('{{>row}}', { name: 'n' }, parts)).toBe('[n]');
    expect(() => renderTemplate('{{>nope}}', {}, parts)).toThrow('was not provided');
    expect(() => renderTemplate('{{>me}}', {}, { me: '{{>me}}' })).toThrow('nested too deeply');
  });
});

describe('model chain resolution', () => {
  const ctx = { get: (p: string) => ({ 'iter.main': 'M1', 'iter.fb': ['M2', 'M3'], 'iter.none': '' } as Record<string, unknown>)[p] };
  it('iter.x expands, literals are kept, empty values are skipped, all-empty errors', () => {
    expect(resolveChain(['iter.main', 'iter.fb', '__default__', 'iter.none'], ctx)).toEqual(['M1', 'M2', 'M3', '__default__']);
    expect(resolveChain(undefined, ctx)).toBeUndefined();
    expect(() => resolveChain(['iter.none'], ctx)).toThrow('evaluates to empty');
  });
});
