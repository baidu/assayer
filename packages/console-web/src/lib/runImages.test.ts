import { describe, expect, it } from 'vitest';
import { sortImages, splitRunFiles } from './runImages';

const f = (path: string): { path: string; size: number } => ({ path, size: 1 });

describe('splitRunFiles', () => {
    it('Strips logs/.home/ and counts it; other logs/ paths are kept', () => {
        const r = splitRunFiles([f('logs/.home/.codex/skills/a.png'), f('logs/.home/x.sqlite'), f('logs/run.log'), f('artifact/out.png')]);
        expect(r.shown.map((e) => e.path)).toEqual(['logs/run.log', 'artifact/out.png']);
        expect(r.hiddenCount).toBe(2);
    });
    it('Nested agent HOME, cache and temp dirs inside the eval workspace are removed too (one per task for the artifact topic)', () => {
        const r = splitRunFiles([f('eval/final_test/a/logs/.home/.codex/skills/x/assets/i.png'), f('eval/g/a/__pycache__/m.pyc'), f('eval/g/a/.tmp/t'), f('.resumer-home/.claude.json'),
            f('eval/g/a/.prev_artifact/old.pptx'), f('eval/final_test/a/artifact/deck.pptx'), f('eval/final_test/a/logs/judge.jsonl')]);
        expect(r.shown.map((e) => e.path)).toEqual(['eval/final_test/a/artifact/deck.pptx', 'eval/final_test/a/logs/judge.jsonl']);
        expect(r.hiddenCount).toBe(5);
    });
    it('Empty list', () => {
        expect(splitRunFiles([])).toEqual({ shown: [], hiddenCount: 0 });
    });
});

describe('sortImages', () => {
    it('artifact → input → the rest, sorted by path within each group', () => {
        const out = sortImages([f('z.png'), f('input/b.png'), f('artifact/b.png'), f('input/a.png'), f('artifact/a.png'), f('a.png')]);
        expect(out.map((e) => e.path)).toEqual(['artifact/a.png', 'artifact/b.png', 'input/a.png', 'input/b.png', 'a.png', 'z.png']);
    });
    it('Does not mutate the input array', () => {
        const src = [f('b.png'), f('artifact/a.png')];
        sortImages(src);
        expect(src[0]!.path).toBe('b.png');
    });
});
