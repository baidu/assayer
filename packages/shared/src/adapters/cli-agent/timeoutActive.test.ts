// 硬超时到点时「还在干活」的标记:用假的 claude 可执行文件走一遍真实的起进程 / 读输出 / 超时路径
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execaSync } from 'execa';
import { makeCliCodingAgent } from './codingAgent.js';

// 适配层启动前会确认本机装了 claude(没装会去 npm 安装);没装的机器上跳过,不触发安装
const hasClaude = execaSync('bash', ['-lc', 'command -v claude'], { reject: false }).exitCode === 0;

describe.skipIf(!hasClaude)('硬超时 → activeAtTimeout(假 claude)', () => {
  let dir = ''; const saved: Record<string, string | undefined> = {};
  const ENV: Record<string, string> = { ONEAPI_API_KEY: 'test-key', ONEAPI_BASE_URL: 'http://127.0.0.1:9/v1', MAIN_MODEL: 'fake-model' };
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fake-claude-'));
    // 行为由 FAKE_MODE 决定:stream = 一直有输出行;silent = 一行不出;tool = 发起一次工具调用后不再出声;quick = 正常答完退出
    const tool = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pytest' } }] } });
    const done = JSON.stringify({ type: 'result', subtype: 'success', result: '答完了', session_id: 's1' });
    await writeFile(join(dir, 'claude'), [
      '#!/bin/bash',
      'case "$FAKE_MODE" in',
      `  stream) while true; do echo '{"type":"system","subtype":"thinking_tokens","count":1}'; sleep 0.1; done ;;`,
      '  silent) exec sleep 30 ;;',   // exec:让被杀的就是 sleep 本身,不留下占着输出管道的子进程
      `  tool) echo '${tool}'; exec sleep 30 ;;`,
      `  quick) echo '${done}' ;;`,
      'esac', ''].join('\n'));
    await chmod(join(dir, 'claude'), 0o755);
    for (const k of ['PATH', 'FAKE_MODE', ...Object.keys(ENV)]) saved[k] = process.env[k];
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    for (const [k, v] of Object.entries(ENV)) if (!process.env[k]) process.env[k] = v;
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const run = async (mode: string, timeoutMs = 1500) => {
    process.env.FAKE_MODE = mode;
    return makeCliCodingAgent('claude-code').run({ query: 'q', cwd: dir, timeoutMs, sandbox: { hide: [], keep: [] } });
  };

  it('到点时一直有输出行 → timedOut + activeAtTimeout', async () => {
    const r = await run('stream');
    expect(r.timedOut).toBe(true); expect(r.activeAtTimeout).toBe(true);
    expect(r.infra?.kind).toBe('no-reply');
  }, 20_000);
  it('从头到尾一行没出 → timedOut,不带 activeAtTimeout', async () => {
    const r = await run('silent');
    expect(r.timedOut).toBe(true); expect(r.activeAtTimeout).toBeUndefined();
    expect(r.infra?.kind).toBe('no-reply');
  }, 20_000);
  it('发起工具调用后没返回 → activeAtTimeout', async () => {
    const r = await run('tool');
    expect(r.timedOut).toBe(true); expect(r.activeAtTimeout).toBe(true);
    expect((r.events ?? []).some((e) => e.kind === 'tool')).toBe(true);
  }, 20_000);
  it('正常答完 → 两个标记都没有', async () => {
    const r = await run('quick', 10_000);
    expect(r.timedOut).toBeUndefined(); expect(r.activeAtTimeout).toBeUndefined();
    expect(r.body).toBe('答完了');
  }, 20_000);
});
