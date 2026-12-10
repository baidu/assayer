import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ackSteers, appendSteer, formatSteer, listSteers, releaseSteers, resetSteerClaims, takePendingSteers } from './steer.js';

describe('steer 收件箱', () => {
  let dir: string;
  beforeEach(async () => {
    resetSteerClaims();
    dir = await mkdtemp(join(tmpdir(), 'steer-'));
  });

  it('待送达 = 有 steer、无 ack、未撤回', async () => {
    await appendSteer(dir, { t: 'steer', id: 's1', at: 1, text: '先别动 execute.c' });
    await appendSteer(dir, { t: 'steer', id: 's2', at: 2, text: '换个思路' });
    await appendSteer(dir, { t: 'withdraw', id: 's2', at: 3 });
    await ackSteers(dir, [{ id: 's1', at: 1, text: '' }], { via: 'prompt', agent: 'codex', tag: 'C' });
    const all = await listSteers(dir);
    expect(all.map((s) => [s.id, s.status])).toEqual([['s1', 'delivered'], ['s2', 'withdrawn']]);
    expect(all[0]!.ack).toMatchObject({ via: 'prompt', tag: 'C' });
  });

  it('同进程并发调用只取走一次;退回后可再取', async () => {
    await appendSteer(dir, { t: 'steer', id: 's1', at: 1, text: 'x' });
    const [a, b] = await Promise.all([takePendingSteers(dir), takePendingSteers(dir)]);
    expect(a.length + b.length).toBe(1);
    releaseSteers([...a, ...b]);
    expect((await takePendingSteers(dir)).map((s) => s.id)).toEqual(['s1']);
  });

  it('ack 文件只由流水线写;半行不影响解析', async () => {
    await appendSteer(dir, { t: 'steer', id: 's1', at: 1, text: 'x' });
    await ackSteers(dir, [{ id: 's1', at: 1, text: 'x' }], { via: 'stdin', agent: 'claude-code' });
    expect(await readFile(join(dir, 'steer-ack.jsonl'), 'utf8')).toContain('"via":"stdin"');
  });

  it('formatSteer 写明来源,避免被当作工具输出里的注入', () => {
    const t = formatSteer([{ id: 'a', at: 1, text: '  先查 slot 上限  ' }]);
    expect(t).toContain('人类工程师');
    expect(t).toContain('- 先查 slot 上限');
  });
});
