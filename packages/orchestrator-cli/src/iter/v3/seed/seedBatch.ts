// 评测调度器 CLI:按 spec 串起多次实验,单题交给 batch.sh 的单题 worker。
// 用法:tsx seedBatch.ts <spec.json>
//   spec = { harness: "<实验目录,含 scripts/batch.sh>", conc: 16, tail: 4, lock: "<路线锁文件>", final?: false,
//            env: { ...所有实验共用的环境变量 },
//            runs: [{ exp, iter, idsFile, sha256?, holdout? }] }
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { runPipeline, loadIds } from './scheduler.js';

interface Spec { harness: string; conc: number; tail: number; lock?: string; final?: boolean; env?: Record<string, string>;
  runs: Array<{ exp: string; iter: string; idsFile: string; sha256?: string; holdout?: boolean }> }

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Spec;
  const runs = spec.runs.map((r) => ({ exp: r.exp, ids: loadIds(r.idsFile, r.sha256), ...(r.holdout ? { holdout: true } : {}) }));
  const iterOf = new Map(spec.runs.map((r) => [r.exp, r.iter]));
  const log = (m: string): void => { const line = `${new Date().toISOString()} ${m}`; console.log(line); };
  await runPipeline(runs, {
    conc: spec.conc, tail: spec.tail, ...(spec.final ? { final: true } : {}), ...(spec.lock ? { lockPath: spec.lock } : {}), log,
    runCase: (exp, id) => new Promise<void>((resolve, reject) => {
      const dir = join(spec.harness, 'out', '_ids'); mkdirSync(dir, { recursive: true });
      const f = join(dir, `${exp}__${id}.txt`); writeFileSync(f, id + '\n');
      const child = spawn('bash', [join(spec.harness, 'scripts/batch.sh'), 'run', f], {
        cwd: spec.harness, stdio: 'ignore',
        env: { ...process.env, ...(spec.env ?? {}), EVO_EXP: exp, EVO_SEED_ITER: iterOf.get(exp)!, CONC: '1', ARMS: 'a' },
      });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`batch.sh exit code ${code}`))));
    }),
  });
}
main().catch((e) => { console.error(e); process.exit(1); });
