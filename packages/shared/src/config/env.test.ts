import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDotenv } from './env.js';

const EXAMPLE = join(dirname(fileURLToPath(import.meta.url)), '../../../../.env.example');

describe('parseDotenv', () => {
  it('plain, exported, quoted and commented lines', () => {
    expect(parseDotenv([
      '# a comment', '', 'A=1', 'export B=two', 'C="three"', "D='four'", 'E=', 'not an assignment',
    ].join('\n'))).toEqual({ A: '1', B: 'two', C: 'three', D: 'four', E: '' });
  });
  it('a comment after the value is not part of the value', () => {
    expect(parseDotenv([
      'A="codex"      # codex | claude-code', "B='x y'  # note", 'C=plain   # note', 'D="has # inside"', 'E=a#b', 'F="unterminated',
    ].join('\n'))).toEqual({ A: 'codex', B: 'x y', C: 'plain', D: 'has # inside', E: 'a#b', F: '"unterminated' });
  });
  it('a later assignment of the same key wins', () => {
    expect(parseDotenv('A=1\nA=2')).toEqual({ A: '2' });
  });
});

describe('.env.example', () => {
  it('copied as-is, every value is the bare value: no quotes, no trailing comment', () => {
    const vars = parseDotenv(readFileSync(EXAMPLE, 'utf8'));
    expect(vars.ONEAPI_BASE_URL).toBe('http://127.0.0.1:8000/v1');
    expect(vars.CODING_AGENT).toBe('codex');   // one of the values the loader's schema accepts
    for (const [k, v] of Object.entries(vars)) expect(v, k).not.toMatch(/["#]/);
  });
});
