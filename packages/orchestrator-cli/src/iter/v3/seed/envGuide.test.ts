//:环境指引注入
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnvGuide, loadEnvGuide } from './envGuide.js';

describe('环境指引注入', () => {
  it('有指引:接到 appendSystemPrompt 后面,已有的保留;query 不动', async () => {
    const seen: unknown[] = [];
    const base = (async (req: unknown) => { seen.push(req); return { ok: true }; }) as (req: never) => Promise<unknown>;
    const s = withEnvGuide(base, '镜像名在 .evo_base_image');
    await s({ query: '修 {{problem}}', appendSystemPrompt: '原有系统提示' } as never);
    await s({ query: '第二轮' } as never);
    expect((seen[0] as { query?: string }).query).toBe('修 {{problem}}');
    expect((seen[0] as { appendSystemPrompt?: string }).appendSystemPrompt).toBe('原有系统提示\n\n## 运行环境(宿主提供的事实,对所有任务相同)\n镜像名在 .evo_base_image');
    expect((seen[1] as { appendSystemPrompt?: string }).appendSystemPrompt).toBe('## 运行环境(宿主提供的事实,对所有任务相同)\n镜像名在 .evo_base_image');
  });
  it('没有指引:原函数原样返回', () => {
    const base = (async () => ({ ok: true })) as (req: never) => Promise<unknown>;
    expect(withEnvGuide(base, undefined)).toBe(base);
    expect(withEnvGuide(base, '')).toBe(base);
  });
  it('loadEnvGuide:读文件并去首尾空白;没设 / 不存在 / 空文件 → undefined', () => {
    const d = mkdtempSync(join(tmpdir(), 'envguide-'));
    try {
      const f = join(d, 'g.md'); writeFileSync(f, '\n## 环境\n- 断网\n\n');
      expect(loadEnvGuide(f)).toBe('## 环境\n- 断网');
      expect(loadEnvGuide(undefined)).toBeUndefined();
      expect(loadEnvGuide(join(d, 'nope.md'))).toBeUndefined();
      writeFileSync(join(d, 'empty.md'), '  \n'); expect(loadEnvGuide(join(d, 'empty.md'))).toBeUndefined();
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
