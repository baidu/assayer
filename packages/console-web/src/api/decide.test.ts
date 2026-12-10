import { describe, expect, it } from 'vitest';
import { citeToFile } from './decide';

describe('citeToFile', () => {
    it('Cites under the four archive roots all open, carrying root and fragment', () => {
        // The fragment is passed through verbatim (only trimmed), so its case is preserved
        expect(citeToFile('i1', 'reports/i1/04-review.json#outer budget')).toEqual({ root: 'reports', path: '04-review.json', fragment: 'outer budget' });
        expect(citeToFile('i1', 'logs/i1/rounds/stages/stage-E.json')).toEqual({ root: 'logs', path: 'rounds/stages/stage-E.json', fragment: '' });
        expect(citeToFile('i1', './diffs/i1/n_0002.patch')).toEqual({ root: 'diffs', path: 'n_0002.patch', fragment: '' });
        expect(citeToFile('i1', 'tests/i1/case.sh')).toMatchObject({ root: 'tests', path: 'case.sh' });
        // Source cites from the pre-run chat (read-only checkout)
        expect(citeToFile('i1', 'browse/i1/express/lib/response.js#clearCookie')).toEqual({ root: 'browse', path: 'express/lib/response.js', fragment: 'clearCookie' });
    });

    it('References to target repo source, other issues, or a bare directory prefix cannot be opened', () => {
        expect(citeToFile('i1', 'src/compile.c#536')).toBeNull();
        expect(citeToFile('i1', 'diffs/i2/n_1.patch')).toBeNull();
        expect(citeToFile('i1', 'diffs/i1/')).toBeNull();
    });

    it('With a code checkout dir: source cites relative to the repo root open via the checkout; out-of-range paths and directories do not', () => {
        expect(citeToFile('i1', 'lib/response.js#res.links', 'browse/i1/express')).toEqual({ root: 'browse', path: 'express/lib/response.js', fragment: 'res.links' });
        expect(citeToFile('i1', '../x.js', 'browse/i1/express')).toBeNull();
        expect(citeToFile('i1', 'lib/', 'browse/i1/express')).toBeNull();
        expect(citeToFile('i1', 'lib/a.js', 'browse/i2/express')).toBeNull();
    });
});
