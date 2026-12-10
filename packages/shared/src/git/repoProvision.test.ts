import { describe, it, expect } from 'vitest';
import { execa } from 'execa';
import { mkdtemp, mkdir, writeFile, rm, readFile, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRepoSlug, isGitUrl, provisionRepo, checkCleanHistory, gitDiff } from './repoProvision.js';

describe('resolveRepoSlug / isGitUrl', () => {
  it('slug is the basename without .git, normalised', () => {
    expect(resolveRepoSlug('https://github.com/psf/requests.git')).toBe('requests');
    expect(resolveRepoSlug('/data/repos/My_Repo/')).toBe('my_repo');
    expect(resolveRepoSlug('git@github.com:a/b-c.git')).toBe('b-c');
  });
  it('isGitUrl tells a url from a local path', () => {
    expect(isGitUrl('https://x/y.git')).toBe(true);
    expect(isGitUrl('git@h:a/b.git')).toBe(true);
    expect(isGitUrl('/home/me/repo')).toBe(false);
  });
});

describe('provisionRepo (local repo + baseCommit)', () => {
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'evo-prov-'));
    const src = join(root, 'src-repo');
    const store = join(root, 'store');
    await mkdir(src, { recursive: true });
    const g = (args: string[]) => execa('git', ['-C', src, ...args]);
    await g(['init', '-q']);
    await g(['config', 'user.email', 't@t']);
    await g(['config', 'user.name', 't']);
    await writeFile(join(src, 'a.txt'), 'v1\n');
    await writeFile(join(src, 'run.sh'), '#!/bin/sh\necho hi\n');
    await chmod(join(src, 'run.sh'), 0o755);
    await writeFile(join(src, 'ignored-by-archive.txt'), 'keep me\n');
    await writeFile(join(src, '.gitattributes'), 'ignored-by-archive.txt export-ignore\n');
    await g(['add', '.']); await g(['commit', '-q', '-m', 'c1']);
    const c1 = (await g(['rev-parse', 'HEAD'])).stdout.trim();
    await writeFile(join(src, 'a.txt'), 'v2-fixed\n');
    await g(['commit', '-qam', 'c2-fix']);
    await g(['tag', 'v2']);
    const c2 = (await g(['rev-parse', 'HEAD'])).stdout.trim();
    return { root, src, store, c1, c2 };
  }

  it('the work tree is a fresh single-commit repo of the base-state file tree; commits and tags after the base are invisible', async () => {
    const { root, src, store, c1, c2 } = await fixture();
    const res = await provisionRepo({ repo: src, baseCommit: c1 }, store);
    expect(res.slug).toBe('src-repo');
    expect(res.cwdInContainer).toBe('/data/repos/src-repo');
    expect(res.refs.commit).toBe(c1);
    expect(res.refs.workCommit).not.toBe(c1);
    const w = (args: string[]) => execa('git', ['-C', res.repoDir, ...args], { reject: false });
    expect((await w(['rev-list', '--all', '--count'])).stdout.trim()).toBe('1');
    expect((await w(['cat-file', '-e', `${c2}^{commit}`])).exitCode).not.toBe(0);
    expect((await w(['tag'])).stdout.trim()).toBe('');
    expect((await w(['remote'])).stdout.trim()).toBe('');
    expect(await readFile(join(res.repoDir, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(await readFile(join(res.repoDir, 'ignored-by-archive.txt'), 'utf8')).toBe('keep me\n');
    expect((await stat(join(res.repoDir, 'run.sh'))).mode & 0o111).not.toBe(0);
    expect((await w(['status', '--porcelain'])).stdout.trim()).toBe('');
    expect((await checkCleanHistory(res.repoDir, res.refs.workCommit)).ok).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it('re-entry: previous edits are discarded, the sha rebuilt from the same base is unchanged', async () => {
    const { root, src, store, c1 } = await fixture();
    const r1 = await provisionRepo({ repo: src, baseCommit: c1 }, store);
    await writeFile(join(r1.repoDir, 'a.txt'), 'agent edit\n');
    await writeFile(join(r1.repoDir, 'new.txt'), 'x\n');
    const r2 = await provisionRepo({ repo: src, baseCommit: c1 }, store);
    expect(r2.refs.workCommit).toBe(r1.refs.workCommit);
    expect(await readFile(join(r2.repoDir, 'a.txt'), 'utf8')).toBe('v1\n');
    await expect(stat(join(r2.repoDir, 'new.txt'))).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });

  it('checkCleanHistory catches tags and multiple commits', async () => {
    const { root, src, store, c1 } = await fixture();
    const res = await provisionRepo({ repo: src, baseCommit: c1 }, store);
    const w = (args: string[]) => execa('git', ['-C', res.repoDir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
    await w(['tag', 'leak']);
    await w(['commit', '-q', '--allow-empty', '-m', 'second']);
    const chk = await checkCleanHistory(res.repoDir, res.refs.workCommit);
    expect(chk.ok).toBe(false);
    expect(chk.problems.join('|')).toMatch(/tag/);
    expect(chk.problems.join('|')).toMatch(/reachable commit count=2/);
    await rm(root, { recursive: true, force: true });
  });

  it('gitDiff includes untracked new files', async () => {
    const { root, src, store, c1 } = await fixture();
    const res = await provisionRepo({ repo: src, baseCommit: c1 }, store);
    await writeFile(join(res.repoDir, 'a.txt'), 'fixed\n');
    await writeFile(join(res.repoDir, 'added.txt'), 'new\n');
    const d = await gitDiff(res.repoDir);
    expect(d).toMatch(/^diff --git a\/a\.txt/m);
    expect(d).toMatch(/^diff --git a\/added\.txt/m);
    await rm(root, { recursive: true, force: true });
  });

  it('refuses when the local source repo overlaps the work tree', async () => {
    const { root, store, c1 } = await fixture();
    const inside = join(store, 'src-repo');
    await mkdir(inside, { recursive: true });
    await execa('git', ['-C', inside, 'init', '-q']);
    await expect(provisionRepo({ repo: inside, baseCommit: c1 }, store)).rejects.toThrow(/overlaps the work tree/);
    await rm(root, { recursive: true, force: true });
  });
});
