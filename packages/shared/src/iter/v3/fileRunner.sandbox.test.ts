// file: runner 沙箱能力测试:声明式 llm/tools/env 注入,凭据不进沙箱,默认拒绝。
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileRunner, type FileRunnerReq } from './fileRunner.js';

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const dir = (files: Record<string, string>): string => {
  const d = mkdtempSync(join(tmpdir(), 'sandbox-'));
  for (const [k, v] of Object.entries(files)) { mkdirSync(join(d, k, '..'), { recursive: true }); writeFileSync(join(d, k), v); }
  return d;
};
const SNOOP = `import os
def run(i, c):
    return {
        "base": os.environ.get("LLM_BASE_URL"),
        "model": os.environ.get("LLM_MODEL"),
        "tools": os.environ.get("SANDBOX_TOOLS"),
        "foo": os.environ.get("FOO"),
        "key": os.environ.get("ONEAPI_API_KEY"),
    }
`;
const req = (): FileRunnerReq => ({ ref: 'file:r/snoop.py', hash: sha(SNOOP), lang: 'py', inputs: {}, config: {} });

describe('file: runner 沙箱能力', () => {
  it('llm(模型名)+tools+env:注入网关地址/模型/工具标记/额外变量,凭据不进沙箱', async () => {
    const d = dir({ 'r/snoop.py': SNOOP });
    const oldKey = process.env.ONEAPI_API_KEY; const oldBase = process.env.ONEAPI_BASE_URL;
    process.env.ONEAPI_API_KEY = 'host-secret';
    process.env.ONEAPI_BASE_URL = 'http://127.0.0.1:1/v1';
    try {
      const out = await execFileRunner(
        { ...req(), sandbox: { llm: 'Claude Sonnet 5', tools: true, env: { FOO: 'bar' } } },
        { baseDir: d },
      );
      expect(out.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(out.model).toBe('Claude Sonnet 5');
      expect(out.tools).toBe('1');
      expect(out.foo).toBe('bar');
      expect(out.key).toBeNull();
    } finally {
      if (oldKey === undefined) delete process.env.ONEAPI_API_KEY; else process.env.ONEAPI_API_KEY = oldKey;
      if (oldBase === undefined) delete process.env.ONEAPI_BASE_URL; else process.env.ONEAPI_BASE_URL = oldBase;
    }
  }, 60_000);

  it('llm:true 用默认模型(不注入 LLM_MODEL);不声明能力时不注入任何能力变量', async () => {
    const d = dir({ 'r/snoop.py': SNOOP });
    const oldKey = process.env.ONEAPI_API_KEY;
    process.env.ONEAPI_API_KEY = 'host-secret';
    try {
      const withLlm = await execFileRunner({ ...req(), sandbox: { llm: true } }, { baseDir: d });
      expect(withLlm.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(withLlm.model).toBeNull();
      const plain = await execFileRunner(req(), { baseDir: d });
      expect(plain).toEqual({ base: null, model: null, tools: null, foo: null, key: null });
    } finally {
      if (oldKey === undefined) delete process.env.ONEAPI_API_KEY; else process.env.ONEAPI_API_KEY = oldKey;
    }
  }, 60_000);
});
