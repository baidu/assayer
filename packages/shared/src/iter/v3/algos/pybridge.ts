// Python 原语桥客户端:常驻子进程,JSON 行协议(scripts/iter/*/bridge.py)。桥里只有确定性 / 显式参数的单步函数。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export class PyBridge {
  private p: ChildProcessWithoutNullStreams;
  private seq = 0;
  private waits = new Map<number, { ok: (v: unknown) => void; err: (e: Error) => void }>();
  private stderr = '';
  constructor(script: string, opts: { python?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.p = spawn(opts.python ?? 'python3', [script], { env: { ...process.env, ...(opts.env ?? {}) } });
    createInterface({ input: this.p.stdout }).on('line', (line) => {
      let m: { id: number; ok: boolean; result?: unknown; error?: string; trace?: string };
      try { m = JSON.parse(line); } catch { return; }
      const w = this.waits.get(m.id); if (!w) return;
      this.waits.delete(m.id);
      if (m.ok) w.ok(m.result); else w.err(new Error(`bridge: ${m.error}\n${m.trace ?? ''}`));
    });
    this.p.stderr.on('data', (d) => { this.stderr = (this.stderr + String(d)).slice(-4000); });
    this.p.on('exit', (code) => {
      for (const w of this.waits.values()) w.err(new Error(`bridge exited with code=${code}: ${this.stderr}`));
      this.waits.clear();
    });
  }
  call<T = unknown>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((ok, err) => {
      this.waits.set(id, { ok: ok as (v: unknown) => void, err });
      this.p.stdin.write(JSON.stringify({ id, op, args }) + '\n');
    });
  }
  close(): void { this.p.stdin.end(); this.p.kill(); }
}
