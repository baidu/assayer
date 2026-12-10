import type { LooseJson } from '../../util/json.js';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { execFileRunner, type FileRunnerHost } from './fileRunner.js';
import { runGraph3 } from './interpret.js';
import { validateV3Iter } from './validate.js';
import { EVO_DOCKER_DIR } from '../../adapters/sandbox/index.js';

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
function dir(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'filerunner-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); }
  return d;
}
const PY = 'def run(inputs, config):\n    print("runner own output")\n    return {"n": inputs["n"] + config.get("step", 1)}\n';
const TS = "export function run(i: { n: number }, c: { step?: number }) { console.log('noise'); return { n: i.n * 10 + (c.step ?? 0) }; }\n";
const req = (ref: string, text: string, inputs: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ ref, hash: sha(text), lang: ref.endsWith('.py') ? 'py' as const : 'ts' as const, inputs, config: {}, ...extra });
const canUnshare = spawnSync('unshare', ['-Urm', 'true']).status === 0;

describe('file: runner executor', () => {
  it('both Python and TS run; prints from the runner itself do not affect the result', async () => {
    const d = dir({ 'r/a.py': PY, 'r/b.ts': TS });
    const host: FileRunnerHost = { baseDir: d };
    expect(await execFileRunner({ ...req('file:r/a.py', PY, { n: 1 }), config: { step: 5 } }, host)).toEqual({ n: 6 });
    expect(await execFileRunner({ ...req('file:r/b.ts', TS, { n: 2 }), config: { step: 3 } }, host)).toEqual({ n: 23 });
  }, 60_000);
  it('a thrown error carries the message; timeouts and on-disk files not matching the hash both error', async () => {
    const bad = 'def run(i, c):\n    raise ValueError("bad input")\n';
    const slow = 'import time\ndef run(i, c):\n    time.sleep(5)\n    return {}\n';
    const d = dir({ 'r/bad.py': bad, 'r/slow.py': slow, 'r/a.py': PY });
    await expect(execFileRunner(req('file:r/bad.py', bad, {}), { baseDir: d })).rejects.toThrow('bad input');
    await expect(execFileRunner(req('file:r/slow.py', slow, {}, { timeoutMs: 500 }), { baseDir: d })).rejects.toThrow('timed out');
    await expect(execFileRunner(req('file:r/a.py', PY + '# modified\n', { n: 1 }), { baseDir: d })).rejects.toThrow('hash differs');
    await expect(execFileRunner(req('file:../x.py', PY, {}), { baseDir: d })).rejects.toThrow('inside the directory of the iter');
  }, 60_000);
  it('the environment is minimal: host credentials are not visible', async () => {
    const peek = 'import os\ndef run(i, c):\n    return {"key": os.environ.get("ONEAPI_API_KEY"), "home": os.environ.get("HOME")}\n';
    const d = dir({ 'r/p.py': peek });
    process.env.ONEAPI_API_KEY = 'secret-key';
    try { expect(await execFileRunner(req('file:r/p.py', peek, {}), { baseDir: d })).toEqual({ key: null, home: '/tmp' }); }
    finally { delete process.env.ONEAPI_API_KEY; }
  }, 60_000);
});

describe('file: runner on the graph: via the exec port, recording and replay', () => {
  const iter = (step: number): Record<string, LooseJson> => ({
    formatVersion: '0.3.0', meta: { id: 'demo', name: 'demo', intents: ['x'] }, artifact: { class: 'code', target: 'registry://target/x' },
    iterator: { config: {}, graph: { entry: 'r', nodes: [
      { id: 'r', kind: 'run', category: 'operator', impl: 'file:r/a.py', config: { step }, inputs: { n: { lit: 1 } }, next: { to: 'chk' } },
      { id: 'chk', kind: 'check', eval: 'rule', rules: [{ when: { op: 'gt', args: [{ var: 'r.n' }, { lit: 3 }] }, key: 'big' }], default: 'small', on: { big: 'done', small: 'done' } },
    ] } },
    governance: { profile: 'research', disabled: [] }, editable: ['file:r/**'],
  });
  it('live run records; replay injects without re-running; changed code makes replay report a request mismatch; a node errors without an executor', async () => {
    const d = dir({ 'r/a.py': PY });
    const v = validateV3Iter(iter(5), { baseDir: d });
    expect(v.errors).toEqual([]);
    const live = await runGraph3({ graph: v.iter!.iterator.graph, files: v.files, mode: 'live', fileRunner: (q) => execFileRunner(q, { baseDir: d }) });
    expect((live.vars.r as { n: number }).n).toBe(6);
    expect(live.trace.find((s) => s.node === 'chk')?.routeKey).toBe('big');
    const ev = live.tape.events.filter((e) => e.port === 'exec');
    expect(ev.map((e) => e.name)).toEqual(['file-runner']);
    let reran = 0;
    const rp = await runGraph3({ graph: v.iter!.iterator.graph, files: v.files, mode: 'replay', recorded: live.tape.events, fileRunner: async () => { reran++; return {}; } });
    expect(reran).toBe(0); expect((rp.vars.r as { n: number }).n).toBe(6); expect(rp.tape.divergences).toEqual([]);
    const rp2 = await runGraph3({ graph: v.iter!.iterator.graph, files: { 'file:r/a.py': PY + '# modified\n' }, mode: 'replay', recorded: live.tape.events });
    expect(rp2.tape.divergences.map((x) => x.kind)).toContain('request-mismatch');
    const none = await runGraph3({ graph: v.iter!.iterator.graph, files: v.files, mode: 'live' });
    expect((none.vars.r as { status: string; error: string })).toMatchObject({ status: 'error' });
    const bad = 'def run(i, c):\n    raise ValueError("bad input")\n';
    const d2 = dir({ 'r/a.py': bad });
    const v2 = validateV3Iter(iter(5), { baseDir: d2 });
    const thrown = await runGraph3({ graph: v2.iter!.iterator.graph, files: v2.files, mode: 'live', fileRunner: (q) => execFileRunner(q, { baseDir: d2 }) });
    expect(thrown.vars.r as { status: string; error: string }).toMatchObject({ status: 'error' });
    expect(String((thrown.vars.r as { error: string }).error)).toContain('bad input');
    // 回放时没有录制的 file: runner(派生 iter 新加的节点):本地跑,记一条 missing
    const rp3 = await runGraph3({ graph: v.iter!.iterator.graph, files: v.files, mode: 'replay', recorded: [], fileRunner: (q) => execFileRunner(q, { baseDir: d }) });
    expect((rp3.vars.r as { n: number }).n).toBe(6);
    expect(rp3.tape.divergences.map((x) => `${x.path}:${x.kind}`)).toEqual(['r:missing']);
  }, 60_000);
});

describe.skipIf(!canUnshare)('file: runner isolation (when unshare is available on this machine)', () => {
  it('masked paths are invisible, direct networking fails, and with a broker the real docker socket is unreachable', async () => {
    const secret = dir({ 'oracle/FAIL_TO_PASS.json': '["t1"]' });
    const probe = [
      'import os, socket',
      'def run(i, c):',
      '    s = socket.socket(); s.settimeout(2)',
      '    try:',
      '        s.connect(("1.1.1.1", 53)); net = "connected"',
      '    except OSError as e:',
      '        net = "blocked"',
      '    dk = "blocked"',
      '    for p in ("/var/run/docker.sock", "/run/docker.sock"):',
      '        u = socket.socket(socket.AF_UNIX); u.settimeout(2)',
      '        try:',
      '            u.connect(p); dk = "connected"',
      '        except OSError:',
      '            pass',
      '    return {"oracle": os.path.exists(i["path"]), "net": net, "docker": dk}',
    ].join('\n') + '\n';
    const d = dir({ 'r/probe.py': probe });
    const scratch = dir({});
    const out = await execFileRunner(req('file:r/probe.py', probe, { path: join(secret, 'oracle/FAIL_TO_PASS.json') }), {
      baseDir: d, profile: { hide: [secret], keep: [], docker: { ns: 'evo_assayer_t', scratch, dir: EVO_DOCKER_DIR, broker: join(scratch, 'b.sock') } } });
    expect(out).toEqual({ oracle: false, net: 'blocked', docker: 'blocked' });
    // 对照:不给 profile、不断网时 oracle 可见
    const open = await execFileRunner(req('file:r/probe.py', probe, { path: join(secret, 'oracle/FAIL_TO_PASS.json') }), { baseDir: d, netCut: false });
    expect(open.oracle).toBe(true);
    if (existsSync('/var/run/docker.sock')) expect(open.docker).toBe('connected');   // 对照:不隔离时连得上,说明上面的 blocked 是隔离造成的
  }, 60_000);
});
