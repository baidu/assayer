import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, readFile, readlink, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { ProbeContainer, normalizeDiff, shq, resolveWorkdir, type DockerRunner, type ExecResult } from './probe.js';

// 假 docker:按 args 匹配脚本化响应,记录调用序列。
function fakeDocker(handler: (args: string[], input?: string) => Partial<ExecResult> | undefined) {
  const calls: string[][] = [];
  const d: DockerRunner = async (args, opts) => {
    calls.push(args);
    const r = handler(args, opts?.input) ?? {};
    return { exitCode: 0, stdout: '', stderr: '', ...r };
  };
  return { d, calls };
}

const P = (d: DockerRunner) => new ProbeContainer({ image: 'img:base', container: 'evo_assayer_x_probe_1', workdir: '/repo', docker: d });

describe('ProbeContainer', () => {
  it('start: removes a leftover container of the same name first, then starts a long-lived container and probes whether the image has git', async () => {
    const { d, calls } = fakeDocker((a) => (a.includes('EVO_GIT_OK') || a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const p = P(d);
    const r = await p.start();
    expect(r.ok).toBe(true);
    expect(calls[0]!.slice(0, 2)).toEqual(['rm', '-f']);
    const up = calls.find((c) => c[0] === 'run' && c[1] === '-d')!;
    expect(up).toBeDefined();
    expect(up).toContain('sleep infinity');
    expect(p.gitAvailable).toBe(true);
  });

  it('start failure (image cannot be started) → ok=false', async () => {
    const { d } = fakeDocker((a) => (a[0] === 'run' && a[1] === '-d' ? { exitCode: 125, stderr: 'no such image' } : {}));
    expect((await P(d).start()).ok).toBe(false);
  });

  it('applyDiff: dry run with --check first; no real apply when it fails', async () => {
    const { d, calls } = fakeDocker((a) => {
      if (a.join(' ').includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (a.join(' ').includes('apply --check')) return { exitCode: 1, stderr: 'patch does not apply' };
      return {};
    });
    const p = P(d);
    await p.start();
    const r = await p.applyDiff('--- a\n+++ b\n');
    expect(r.ok).toBe(false);
    expect(r.log).toContain('git apply --check failed');
    expect(calls.filter((c) => c.join(' ').includes('apply')).length).toBe(1);   // 只有 --check,没有真 apply
  });

  it('applyDiff success path: check passes → real apply', async () => {
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const p = P(d);
    await p.start();
    expect((await p.applyDiff('diff')).ok).toBe(true);
    expect(calls.filter((c) => c.join(' ').includes('apply')).length).toBe(2);
  });

  it('an empty diff is rejected outright (empty diff is a hard invariant)', async () => {
    const { d } = fakeDocker(() => ({}));
    expect((await P(d).applyDiff('   ')).ok).toBe(false);
  });

  it('a diff missing a trailing newline gets one before git apply (without it: corrupt patch; jq#3458 measured the candidate failing to apply for 11 rounds)', async () => {
    const inputs: Array<string | undefined> = [];
    const { d } = fakeDocker((a, input) => {
      if (a.join(' ').includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (a.join(' ').includes('apply')) inputs.push(input);
      return {};
    });
    const p = P(d);
    await p.start();
    await p.applyDiff('--- a/x.c\n+++ b/x.c\n@@ -1 +1 @@\n-a\n+b');
    expect(inputs.length).toBe(2);                       // --check + 真 apply
    for (const i of inputs) expect(i?.endsWith('\n')).toBe(true);
  });

  it('no git inside the image → applyDiff refuses, falls back to applyFiles and can be reset', async () => {
    const writes: Array<{ args: string[]; input?: string }> = [];
    const { d } = fakeDocker((a, input) => {
      if (a.join(' ').includes('EVO_GIT_OK')) return { stdout: '' };             // 无 git
      if (a.join(' ').includes('cat >')) { writes.push({ args: a, input }); return {}; }
      if (a.join(' ').includes('cat ')) return { stdout: 'ORIGINAL' };            // 基态内容
      return {};
    });
    const p = P(d);
    await p.start();
    expect(p.gitAvailable).toBe(false);
    expect((await p.applyDiff('x')).ok).toBe(false);

    const r = await p.applyFiles([{ rel: 'src/a.c', content: 'NEW' }]);
    expect(r.ok).toBe(true);
    expect(writes.at(-1)!.input).toBe('NEW');

    await p.reset();                                                             // 复位应写回基态
    expect(writes.at(-1)!.input).toBe('ORIGINAL');
  });

  it('reset (with git): checkout + clean discard changes and untracked files', async () => {
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const p = P(d);
    await p.start();
    await p.reset();
    const last = calls.at(-1)!.join(' ');
    expect(last).toContain('checkout -- .');
    expect(last).toContain('clean -fdq');
  });

  it('dirtyFiles returns non-empty porcelain lines (test side-effect detection)', async () => {
    const { d } = fakeDocker((a) => {
      if (a.join(' ').includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (a.join(' ').includes('status --porcelain')) return { stdout: ' M src/a.c\n?? tmp.log\n\n' };
      return {};
    });
    const p = P(d);
    await p.start();
    expect(await p.dirtyFiles()).toEqual(['M src/a.c', '?? tmp.log']);
  });

  it('stop removes only this run\'s container name', async () => {
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const p = P(d);
    await p.start();
    await p.stop();
    expect(calls.at(-1)).toEqual(['rm', '-f', 'evo_assayer_x_probe_1']);
  });

  it('sh uses a non-login shell (-c rather than -lc: -lc resets PATH and node/npm cannot be found)', async () => {
    const { d, calls } = fakeDocker(() => ({}));
    await P(d).sh('npm test');
    expect(calls[0]).toEqual(['exec', '-w', '/repo', 'evo_assayer_x_probe_1', 'sh', '-c', 'npm test']);
  });
});

describe('resolveWorkdir', () => {
  it('uses preferred when it exists', async () => {
    const { d } = fakeDocker((a) => (a.join(' ').includes('EVO_DIR_OK') ? { stdout: 'EVO_DIR_OK' } : {}));
    expect(await resolveWorkdir('img', '/data/repos/x', d)).toBe('/data/repos/x');
  });
  it('preferred does not exist in the image → falls back to the image\'s own WORKDIR (seen on a real machine: cwdInContainer is a host mount convention, the code lives at the Dockerfile WORKDIR)', async () => {
    const { d } = fakeDocker((a) => (a[0] === 'image' ? { stdout: '/app\n' } : { stdout: '' }));
    expect(await resolveWorkdir('img', '/data/repos/x', d)).toBe('/app');
  });
  it('image declares no WORKDIR either → use /', async () => {
    const { d } = fakeDocker(() => ({ stdout: '' }));
    expect(await resolveWorkdir('img', undefined, d)).toBe('/');
  });
});

describe('normalizeDiff', () => {
  it('comparable after dropping index / mode lines and trailing whitespace', () => {
    const a = 'diff --git a/x b/x\nindex 1111111..2222222 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old  \n+new';
    const b = 'diff --git a/x b/x\nindex aaaaaaa..bbbbbbb 100644\nold mode 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n';
    expect(normalizeDiff(a)).toBe(normalizeDiff(b));
  });
  it('different content must still be unequal', () => {
    expect(normalizeDiff('+a')).not.toBe(normalizeDiff('+b'));
  });
});

describe('shq', () => {
  it('wraps and escapes single quotes, preventing command concatenation', () => {
    expect(shq("a b")).toBe("'a b'");
    expect(shq("it's")).toBe(`'it'\\''s'`);
  });
});

// ── kit 层:用真 git 仓 + 假 docker 验证判据装配(不碰真 docker)────────────
const { makeDockerfileRepoKit, diffByFile } = await import('./kit.js');

let repoDir = '';
beforeEach(async () => {
  repoDir = await mkdtemp(join(tmpdir(), 'kit-repo-'));
  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 1;}\n');
  await writeFile(join(repoDir, 'Dockerfile'), 'FROM busybox\n');
  const g = (args: string[]) => execa('git', ['-C', repoDir, ...args], { reject: false });
  await g(['init', '-q']);
  await g(['config', 'user.email', 'a@b.c']);
  await g(['config', 'user.name', 'a']);
  await g(['add', '-A']);
  await g(['commit', '-qm', 'base']);
});

const kitWith = (d: DockerRunner) => makeDockerfileRepoKit({
  slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1',
  testCmd: 'run-tests', docker: d,
});

describe('dockerfile-repo kit · self-test criteria assembly', () => {
  it('repro self-test base FAIL ∧ cand PASS; repo tests show no per-case regression', async () => {
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('evo-repro') && !s.includes('cat >')) {
        // 跑脚本(非写脚本):第一次 = baseline 应失败,第二次 = candidate 应通过
        reproCalls += 1;
        return reproCalls === 1 ? { exitCode: 1, stdout: 'repro fail' } : { exitCode: 0, stdout: 'repro ok' };
      }
      if (s.includes('run-tests')) {
        return { exitCode: 0, stdout: '<testsuite><testcase name="t1"/><testcase name="t2"/></testsuite>' };
      }
      return {};
    });
    let reproCalls = 0;
    const kit = kitWith(d);
    const repro = join(repoDir, '..', 'repro.sh');
    await writeFile(repro, 'exit 1\n');
    const r = await kit.selfTest({ reproScript: repro });
    expect(r.repro?.base.pass).toBe(false);
    expect(r.repro?.cand.pass).toBe(true);
    expect(r.repoTests?.regressions).toEqual([]);
    expect(r.repoTests?.inconclusive).toBe(false);
  });

  it('R1: the baseline side runs in a separate base container (evo_assayer_x_base_i1), not reusing the probe modified by the candidate', async () => {
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const repro = join(repoDir, '..', 'repro-r1.sh');
    await writeFile(repro, 'exit 1\n');
    await kitWith(d).selfTest({ reproScript: repro });
    // base 容器被起过
    const baseUp = calls.find((c) => c[0] === 'run' && c[1] === '-d' && c.includes('evo_assayer_x_base_i1'));
    expect(baseUp).toBeDefined();
    // baseline 复现在 base 容器里 exec,candidate 复现在 probe 容器里 exec —— 两侧物理隔离
    const execRepro = calls.filter((c) => c[0] === 'exec' && c.join(' ').includes('evo-repro') && !c.join(' ').includes('cat >'));
    expect(execRepro.some((c) => c.includes('evo_assayer_x_base_i1'))).toBe(true);
    expect(execRepro.some((c) => c.includes('evo_assayer_x_probe_i1'))).toBe(true);
  });

  it('repo test base PASS→cand FAIL is recorded as a regression', async () => {
    let n = 0;
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('run-tests')) {
        n += 1;
        return n === 1
          ? { exitCode: 0, stdout: '<testsuite><testcase name="t1"/><testcase name="t2"/></testsuite>' }
          : { exitCode: 1, stdout: '<testsuite><testcase name="t1"/><testcase name="t2"><failure/></testcase></testsuite>' };
      }
      return {};
    });
    const r = await kitWith(d).selfTest({});
    expect(r.repoTests?.regressions).toEqual(['t2']);
  });

  it('a case already failing on base and failing only on base → not a regression (old failures do not skew the verdict)', async () => {
    let n = 0;
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('run-tests')) {
        n += 1;
        const body = n === 1
          ? '<testsuite><testcase name="old"><failure/></testcase><testcase name="t1"/></testsuite>'
          : '<testsuite><testcase name="old"><failure/></testcase><testcase name="t1"/></testsuite>';
        return { exitCode: 1, stdout: body };
      }
      return {};
    });
    const r = await kitWith(d).selfTest({});
    expect(r.repoTests?.regressions).toEqual([]);
    expect(r.repoTests?.inconclusive).toBe(false);   // 能逐用例比 → 不是 inconclusive
  });

  it('per-case comparison impossible + base already non-zero → inconclusive (raised to ④ as a concern, not a failure)', async () => {
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('run-tests')) return { exitCode: 2, stdout: 'make: *** [test] Error 1' };
      return {};
    });
    const r = await kitWith(d).selfTest({});
    expect(r.repoTests?.inconclusive).toBe(true);
    expect(r.repoTests?.regressions).toEqual([]);
  });

  it('environment-type failures (127) are classified env and do not consume rework rounds', async () => {
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('run-tests')) return { exitCode: 127, stderr: 'run-tests: command not found' };
      return {};
    });
    const r = await kitWith(d).selfTest({});
    expect(r.cause).toBe('env');
  });

  it('only test files changed → no product change after neutralising → code-bug rather than env (env would not consume a round and would excuse cheating as an infrastructure fault)', async () => {
    const { d } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    // 工作区没有任何改动(等价于"只改了测试、测试改动又没被放行")
    const r = await kitWith(d).selfTest({});
    expect(r.cause).toBe('code-bug');
  });

  it('H3: repo tests rewrite a tracked file (container diff deviates from candidate) → reset to candidate-only state afterwards so Finalize does not misjudge artifact ≠ delivery', async () => {
    const { d, calls } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('status --porcelain')) return { stdout: ' M src/a.c' };          // 测试改了被跟踪文件
      if (s.includes('diff HEAD')) return { stdout: '+dirty content written by the tests' };          // 容器 diff ≠ 宿主候选 diff('')
      if (s.includes('run-tests')) return { exitCode: 0, stdout: '<testsuite><testcase name="t1"/></testsuite>' };
      return {};
    });
    await kitWith(d).selfTest({});
    // 基线流程的两次 reset 都在 apply/测试【之前】;测试之后再出现 checkout -- . = H3 复位生效。
    const joined = calls.map((c) => c.join(' '));
    let lastTest = -1;
    joined.forEach((x, i) => { if (x.includes('run-tests')) lastTest = i; });
    const afterTests = joined.slice(lastTest + 1);
    expect(afterTests.some((x) => x.includes('checkout -- .'))).toBe(true);
  });

});

describe('dockerfile-repo kit · E construction-time self-verification probe selfTrial', () => {
  it('side=cand runs in the candidate probe container, side=base in the base container; returns outcome+exit', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');   // 候选改动:cand 侧要有东西可 apply
    const { d, calls } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('jq --crash')) return { exitCode: 139, stdout: '', stderr: 'Segmentation fault (core dumped)' };
      return {};
    });
    const kit = kitWith(d);
    const cand = await kit.selfTrial!({ side: 'cand', cmd: 'jq --crash' });
    expect(cand.outcome).toBe('crash');          // exit 139 → crash
    expect(cand.exitCode).toBe(139);
    const base = await kit.selfTrial!({ side: 'base', cmd: 'jq --crash' });
    expect(base.outcome).toBe('crash');
    // 两侧用的是不同容器(cand=probe,base=base)
    const execs = calls.filter((c) => c[0] === 'exec' && c.join(' ').includes('jq --crash'));
    expect(execs.some((c) => c.includes('evo_assayer_x_probe_i1'))).toBe(true);
    expect(execs.some((c) => c.includes('evo_assayer_x_base_i1'))).toBe(true);
  });

  it('the first cand-side probe applies the candidate into the probe container first (otherwise the base artifact is tested); the second call in the same round does not re-apply', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const kit = kitWith(d);
    const applies = () => calls.filter((c) => c.join(' ').includes('apply') && c.includes('evo_assayer_x_probe_i1')).length;
    await kit.selfTrial!({ side: 'cand', cmd: 'echo 1' });
    const after1 = applies();
    expect(after1).toBeGreaterThan(0);
    await kit.selfTrial!({ side: 'cand', cmd: 'echo 2' });
    expect(applies()).toBe(after1);        // 幂等:同一轮不重复 apply
  });

  it('diff changes within a round (code edited after D) → re-apply, never passing the old candidate off as the new one (review-evidence-fit R3)', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const kit = kitWith(d);
    const applies = () => calls.filter((c) => c.join(' ').includes('apply') && c.includes('evo_assayer_x_probe_i1')).length;
    await kit.selfTrial!({ side: 'cand', cmd: 'echo 1' });
    const after1 = applies();
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 3;}\n');
    await kit.selfTrial!({ side: 'cand', cmd: 'echo 2' });
    expect(applies()).toBeGreaterThan(after1);
    const after2 = applies();
    await kit.selfTrial!({ side: 'cand', cmd: 'echo 3' });
    expect(applies()).toBe(after2);
    expect(kit.facts.buildFacts?.()).toMatch(/diff hash [0-9a-f]{12}/);
  });

  it('candidate cannot enter the container (empty diff) → cand side returns error with an explanation, never passing base results off as the candidate', async () => {
    const { d } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const r = await kitWith(d).selfTrial!({ side: 'cand', cmd: 'echo 1' });
    expect(r.outcome).toBe('error');
    expect(r.outputTail).toContain('cand side is not testable yet');
  });

  it('trialTargets: returns both container names + workdir; cand side applied+built → candReady', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
    const { d, calls } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const t = await kitWith(d).trialTargets!();
    expect(t.base.container).toBe('evo_assayer_x_base_i1');
    expect(t.cand.container).toBe('evo_assayer_x_probe_i1');
    expect(t.candReady).toBe(true);
    // 两侧容器都真起了,cand 侧还 apply 了交付 diff
    expect(calls.some((c) => c[0] === 'run' && c.includes('evo_assayer_x_base_i1'))).toBe(true);
    expect(calls.some((c) => c.join(' ').includes('apply') && c.includes('evo_assayer_x_probe_i1'))).toBe(true);
  });

  it('trialTargets: nothing to apply for the candidate (empty diff) → candReady=false with a reason', async () => {
    const { d } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const t = await kitWith(d).trialTargets!();
    expect(t.candReady).toBe(false);
    expect(t.reason).toContain('empty diff');
    expect(t.base.container).toBe('evo_assayer_x_base_i1');   // base 侧仍可用
  });

  it('budget exhausted → budgetExhausted, nothing more runs', async () => {
    const prev = process.env.EVO_E_PROBE_BUDGET;
    process.env.EVO_E_PROBE_BUDGET = '2';
    try {
      const { d } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
      const kit = kitWith(d);
      expect((await kit.selfTrial!({ side: 'base', cmd: 'echo 1' })).budgetExhausted).toBeFalsy();
      expect((await kit.selfTrial!({ side: 'base', cmd: 'echo 2' })).budgetExhausted).toBeFalsy();
      const third = await kit.selfTrial!({ side: 'base', cmd: 'echo 3' });
      expect(third.budgetExhausted).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.EVO_E_PROBE_BUDGET; else process.env.EVO_E_PROBE_BUDGET = prev;
    }
  });
});

describe('dockerfile-repo kit · facts / build / prompt', () => {
  it('facts: no sentinel needed; R2 relies on comparing the in-container diff with the delivered diff', async () => {
    const delivered = 'diff --git a/src/a.c b/src/a.c\nindex 111..222 100644\n--- a/src/a.c\n+++ b/src/a.c\n@@ -1 +1 @@\n-int f(){return 1;}\n+int f(){return 2;}';
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('diff HEAD')) return { stdout: delivered.replace('111..222', 'aaa..bbb') };
      return {};
    });
    const kit = kitWith(d);
    expect(kit.facts.supportsSentinel).toBe(false);
    const v = await kit.facts.verifyArtifactMatchesDiff(delivered);
    expect(v.ok).toBe(true);
  });

  it('R2 names the mismatch (tested ≠ delivered)', async () => {
    const { d } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('status --porcelain')) return { stdout: ' M src/other.c' };
      if (s.includes('diff HEAD')) return { stdout: '+completely different content' };
      return {};
    });
    const kit = kitWith(d);
    const v = await kit.facts.verifyArtifactMatchesDiff('+delivered content');
    expect(v.ok).toBe(false);
    expect(v.detail).toContain('src/other.c');
  });

  it('empty diff → buildCandidate refuses (does not build)', async () => {
    const { d } = fakeDocker((a) => (a.join(' ').includes('EVO_GIT_OK') ? { stdout: 'EVO_GIT_OK' } : {}));
    const r = await kitWith(d).build.buildCandidate();
    expect(r.ok).toBe(false);
    expect(r.log).toContain('empty diff');
  });

  it('prompt.hints: stage D says explicitly "do not build yourself", stage E requires an executable repro script', async () => {
    const { d } = fakeDocker(() => ({}));
    const kit = kitWith(d);
    expect(kit.prompt.hints('D')).toContain('**Do not run docker build / tests yourself**');
    expect(kit.prompt.hints('E')).toContain('exit code 0 = pass');
  });
});

describe('dockerfile-repo kit · reset test side effects before the Finalize artifact check (H3 leftover)', () => {
  const side = 'diff --git a/snap/out.txt b/snap/out.txt\nindex 1..2 100644\n--- a/snap/out.txt\n+++ b/snap/out.txt\n@@ -1 +1 @@\n-old\n+regenerated\n';
  // 假容器:dirty 时 diff = 候选 + extra;checkout(reset)后只剩 apply 进来的候选
  function container(candidate: () => string, extra: string) {
    let dirty = true;
    const { d, calls } = fakeDocker((a) => {
      const s = a.join(' ');
      if (s.includes('EVO_GIT_OK')) return { stdout: 'EVO_GIT_OK' };
      if (s.includes('checkout -- .')) { dirty = false; return {}; }
      if (s.includes('diff HEAD')) return { stdout: candidate() + (dirty ? extra : '') };
      return {};
    });
    return { d, resets: () => calls.filter((c) => c.join(' ').includes('checkout -- .')).length, setDirty: (v: boolean) => { dirty = v; } };
  }

  it('deviation only in files never applied and absent from the delivered diff → consistent after reset and replay', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
    const kit0 = makeDockerfileRepoKit({ slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1', docker: fakeDocker(() => ({})).d });
    const delivered = await kit0.workspace.diff();
    const { d, resets } = container(() => delivered, side);
    const v = await kitWith(d).facts.verifyArtifactMatchesDiff(delivered);
    expect(v.ok).toBe(true);
    expect(v.detail).toContain('snap/out.txt');
    expect(resets()).toBe(1);
  });

  it('a deviating file was once applied into the container (scaffold not restored in sync) → still judged inconsistent, no reset', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
    await writeFile(join(repoDir, 'src/scaf.c'), 'int dbg(){return 0;}\n');
    const withScaf = 'diff --git a/src/scaf.c b/src/scaf.c\nnew file mode 100644\n--- /dev/null\n+++ b/src/scaf.c\n@@ -0,0 +1 @@\n+int dbg(){return 0;}\n';
    let delivered = '';
    const { d, resets, setDirty } = container(() => delivered, withScaf);
    const kit = kitWith(d);
    expect((await kit.build.buildCandidate()).ok).toBe(true);   // a.c + scaf.c 都被 apply 进容器
    setDirty(true);                                             // 容器里 scaf.c 仍在
    const before = resets();
    await rm(join(repoDir, 'src/scaf.c'));                      // 宿主还原脚手架,容器里没同步
    delivered = await kit.workspace.diff();
    expect(delivered).not.toContain('scaf.c');
    const v = await kit.facts.verifyArtifactMatchesDiff(delivered);
    expect(v.ok).toBe(false);
    expect(resets() - before).toBe(0);
  });

  it('current host diff ≠ delivered diff → no reset', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');
    const kit0 = makeDockerfileRepoKit({ slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1', docker: fakeDocker(() => ({})).d });
    const delivered = await kit0.workspace.diff();
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 3;}\n');   // 宿主又改了,交付对象已过期
    const { d, resets } = container(() => delivered, side);
    const v = await kitWith(d).facts.verifyArtifactMatchesDiff(delivered);
    expect(v.ok).toBe(false);
    expect(resets()).toBe(0);
  });

  it('diffByFile: chunks by b/ path, index lines are normalised away', () => {
    const m = diffByFile(`${side}diff --git a/x.c b/x.c\nindex a..b 100644\n--- a/x.c\n+++ b/x.c\n@@ -1 +1 @@\n-1\n+2\n`);
    expect([...m.keys()]).toEqual(['snap/out.txt', 'x.c']);
    expect(m.get('x.c')).not.toContain('index ');
  });
});

describe('dockerfile-repo kit · read-only copy follows the workspace', () => {
  it('copy taken after a workspace change → content in sync; unchanged → the same copy is reused; relative symlinks kept as-is', async () => {
    await symlink('a.c', join(repoDir, 'src/link.c'));
    const { d } = fakeDocker(() => ({}));
    const roRoot = join(await mkdtemp(join(tmpdir(), 'kit-ro-')), 'ro');
    const kit = makeDockerfileRepoKit({
      slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1',
      testCmd: 'run-tests', docker: d, readOnlyRoot: roRoot,
    });
    const ro1 = await kit.workspace.readOnlyCopy();
    expect(await readFile(join(ro1, 'src/a.c'), 'utf8')).toBe('int f(){return 1;}\n');
    expect(await readlink(join(ro1, 'src/link.c'))).toBe('a.c');

    await writeFile(join(roRoot, 'marker'), 'x');           // 未改动:不重拷(marker 留存)
    await kit.workspace.readOnlyCopy();
    expect(await readFile(join(roRoot, 'marker'), 'utf8')).toBe('x');

    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');   // 已跟踪文件改动
    const ro2 = await kit.workspace.readOnlyCopy();
    expect(await readFile(join(ro2, 'src/a.c'), 'utf8')).toBe('int f(){return 2;}\n');

    await writeFile(join(repoDir, 'src/new.c'), 'v1');                    // 未跟踪新文件,再改内容
    await kit.workspace.readOnlyCopy();
    await writeFile(join(repoDir, 'src/new.c'), 'v2');
    const ro3 = await kit.workspace.readOnlyCopy();
    expect(await readFile(join(ro3, 'src/new.c'), 'utf8')).toBe('v2');
  });
});

describe('dockerfile-repo kit · delivered / candidate diff includes untracked new files', () => {
  it('workspace.diff includes untracked new files, the index is reset afterwards, and the patch recreates the file on a clean base', async () => {
    await writeFile(join(repoDir, 'src/a.c'), 'int f(){return 2;}\n');       // 已跟踪改动
    await writeFile(join(repoDir, 'src/new.c'), 'int g(){return 9;}\n');     // 未跟踪新文件
    const { d } = fakeDocker(() => ({}));
    const kit = makeDockerfileRepoKit({ slug: 'x', repoDir, cwdInContainer: '/repo', workCommit: 'deadbeef', issueId: 'i1', docker: d });
    const diff = await kit.workspace.diff();
    expect(diff).toContain('src/new.c');       // 新文件进了交付 diff
    expect(diff).toContain('new file mode');
    expect(diff).toContain('src/a.c');         // 已跟踪改动也在
    // 自包含:取完 diff 后 intent-to-add 已撤回,新文件仍是未跟踪(不污染 workspaceStamp/stash)
    const st = (await execa('git', ['-C', repoDir, 'status', '--porcelain'], { reject: false })).stdout;
    expect(st).toContain('?? src/new.c');
    // 该补丁能在干净 base 克隆上重建新文件(judge 侧正是"干净 base + apply")
    const base = join(await mkdtemp(join(tmpdir(), 'kit-h5base-')), 'b');
    await execa('git', ['clone', '-q', repoDir, base], { reject: false });
    const patch = join(base, 'evo.patch');
    await writeFile(patch, diff);
    const chk = await execa('git', ['-C', base, 'apply', '--check', patch], { reject: false });
    expect(chk.exitCode).toBe(0);
  });
});
