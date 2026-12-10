import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nsImageName, pickBaseImage, startForensics } from './forensics.js';

describe('Resumer 取证镜像', () => {
  it('挑 base 镜像:优先本次进化自己的预烤镜像', () => {
    const imgs = ['evo_assayer_django__django-1__old_gen_0_r1:base', 'evo_assayer_django__django-1__v6run_gen_2_r1:base', 'evo_assayer_django__django-1__v6run_gen_0_r1:base', 'other:latest'];
    expect(pickBaseImage(imgs, 'django__django-1', 'v6run')).toBe('evo_assayer_django__django-1__v6run_gen_2_r1:base');
    expect(pickBaseImage(imgs, 'django__django-1', 'noneRun')).toBe('evo_assayer_django__django-1__v6run_gen_2_r1:base');
    expect(pickBaseImage(imgs, 'sympy__sympy-2', 'v6run')).toBeUndefined();
  });
  it('命名空间镜像名是合法的小写 docker 名', () => {
    expect(nsImageName('evo_sbx_ab12cd34_resumer', 'Psf__Requests-2931')).toBe('evo_sbx_ab12cd34_resumer_psf__requests-2931:base');
  });
  it('起会话前补挂新出现的镜像,TRAIN_IMAGES.md 列出已挂与未挂;close 只去掉命名空间标签', async () => {
    const root = mkdtempSync(join(tmpdir(), 'forensics-'));
    let images = ['evo_assayer_a__x__v6run_gen_0_r1:base'];
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      if (args[0] === 'images') return { status: 0, stdout: images.join('\n') };
      if (args[0] === 'tag') { images = [...images, args[2]!]; return { status: 0, stdout: '' }; }
      return { status: 0, stdout: '' };
    };
    const f = await startForensics({ root, runId: 'v6run', ids: ['a__x', 'b__y'], run, broker: false });
    expect(f.refresh()).toBe(1);
    let md = readFileSync(join(root, 'TRAIN_IMAGES.md'), 'utf8');
    expect(md).toContain(`a__x → \`${f.docker.ns}_a__x:base\``);
    expect(md).toContain('还没有 base 镜像(该题还没评测过):b__y');
    images.push('evo_assayer_b__y__v6run_gen_0_r1:base');
    expect(f.refresh()).toBe(2);
    md = readFileSync(join(root, 'TRAIN_IMAGES.md'), 'utf8');
    expect(md).not.toContain('还没有 base 镜像');
    expect(calls.filter((c) => c[0] === 'tag')).toHaveLength(2);
    await f.close();
    const rmi = calls.find((c) => c[0] === 'rmi')!;
    expect(rmi.slice(1).every((x) => x.startsWith(f.docker.ns + '_'))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});
