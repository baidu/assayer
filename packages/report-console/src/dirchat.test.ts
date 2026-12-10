// open-dir-project:改动基线与「改动」统计。用临时 git 仓库,不碰用户任何仓库。
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dirChanges, gitBaseline } from './dirchat.js';

async function newRepo(): Promise<string> {
    const d = await mkdtemp(join(tmpdir(), 'dirchat-'));
    const git = (args: string[]): void => { execFileSync('git', ['-C', d, ...args], { stdio: 'ignore' }); };
    git(['init', '-q']);
    git(['config', 'user.name', 't']);   // stash create 要能提交快照,仓库里得有身份(真实用户仓库一般都有)
    git(['config', 'user.email', 't@t']);
    await writeFile(join(d, 'seed.txt'), 'seed\n');
    git(['add', '-A']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
    return d;
}

describe('gitBaseline / dirChanges', () => {
    it('Clean repository baseline = HEAD; after editing / adding files changes sees them (status + diff)', async () => {
        const d = await newRepo();
        const head = execFileSync('git', ['-C', d, 'rev-parse', 'HEAD']).toString().trim();
        const b = await gitBaseline(d);
        expect(b?.commit).toBe(head);
        expect(b?.untracked).toEqual([]);

        await writeFile(join(d, 'seed.txt'), 'changed\n');   // 已跟踪文件被改:进 git diff
        await writeFile(join(d, 'a.txt'), 'hello\n');        // 新文件(未跟踪)
        await mkdir(join(d, 'nested'), { recursive: true });
        await writeFile(join(d, 'nested', 'b.txt'), 'new\n');
        const c = await dirChanges(d, b);
        expect(c.git).toBe(true);
        const paths = c.files.map((f) => f.path).sort();
        expect(paths).toEqual(['a.txt', 'nested/b.txt', 'seed.txt']);
        expect(c.diff).toContain('+hello');
        expect(c.diff).toContain('+new');
        expect(c.diff).toContain('-seed');
        // 基线只在对象库里多了一个不挂 ref 的 commit,没有 stash 记录、不动工作区
        expect(execFileSync('git', ['-C', d, 'stash', 'list']).toString()).toBe('');
        expect(execFileSync('git', ['-C', d, 'status', '--porcelain']).toString()).toContain('M seed.txt');
    });
    it('With uncommitted changes the baseline = the snapshot from stash create (no ref is written); untracked files are left out of the snapshot and recorded in untracked', async () => {
        const d = await newRepo();
        await writeFile(join(d, 'seed.txt'), 'wip\n');       // 已跟踪文件被改:进快照
        await writeFile(join(d, 'a.txt'), 'untracked\n');    // 未跟踪文件:不进快照,记名进基线
        const b = await gitBaseline(d);
        expect(b?.commit).toMatch(/^[0-9a-f]{40}$/);
        expect(b?.commit).not.toBe(execFileSync('git', ['-C', d, 'rev-parse', 'HEAD']).toString().trim());
        expect(b?.untracked).toEqual(['a.txt']);
        expect(execFileSync('git', ['-C', d, 'stash', 'list']).toString()).toBe('');
    });
    it('Non-git directory: baseline = null, changes.git = false', async () => {
        const d = await mkdtemp(join(tmpdir(), 'plain-'));
        expect(await gitBaseline(d)).toBeNull();
        expect((await dirChanges(d, null)).git).toBe(false);
    });
});
