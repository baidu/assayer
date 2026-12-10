//:权限落实(readOnly / 联网工具 / Bash 档位)与拒答 / 拦截识别
import { describe, it, expect } from 'vitest';
import { buildArgs, isRefusalBody, isFilteredBody, agentHome, NON_CORE_TOOLS } from './codingAgent.js';
import type { SandboxProfile } from '../sandbox/profile.js';

const ids = { lastMsgFile: '/tmp/x', sessionId: 's1' };
const off: SandboxProfile = { hide: [], keep: [] };
const cut: SandboxProfile = { hide: [], keep: [], netCut: true };
const flag = (args: string[], f: string): string[] => args.flatMap((a, k) => (a === f ? [args[k + 1]!] : []));
const nc = NON_CORE_TOOLS.join(',');

describe('claude-code 权限参数', () => {
  it('只读:plan + 只许 Read/Glob/Grep,显式禁 Bash 与委派;只有一条 --disallowedTools', () => {
    const a = buildArgs('claude-code', { query: 'q', readOnly: true, sandbox: off }, ids).args;
    expect(flag(a, '--allowedTools')).toEqual(['Read,Glob,Grep']);
    expect(flag(a, '--disallowedTools')).toEqual([`${nc},Bash,Task,Agent,Workflow`]);
  });
  it('只读 + 断网:再禁联网工具,仍只一条', () => {
    const a = buildArgs('claude-code', { query: 'q', readOnly: true, sandbox: cut }, ids).args;
    expect(flag(a, '--disallowedTools')).toEqual([`${nc},Bash,Task,Agent,Workflow,WebFetch,WebSearch`]);
  });
  it('非只读 + 断网:禁子代理与联网工具,不再把 network 当成放开 Bash', () => {
    const a = buildArgs('claude-code', { query: 'q', sandbox: cut, bash: 'none' }, ids).args;
    expect(flag(a, '--disallowedTools')).toEqual([`${nc},Task,Agent,Workflow,Bash,WebFetch,WebSearch`]);
    expect(flag(a, '--allowedTools')).toEqual([]);
  });
  it('webTools=false 单节点断网(沙箱没断网时)', () => {
    const a = buildArgs('claude-code', { query: 'q', sandbox: off, webTools: false }, ids).args;
    expect(flag(a, '--disallowedTools')).toEqual([`${nc},Task,Agent,Workflow,WebFetch,WebSearch`]);
  });
  it('与任务无关的工具(Cron / Skill / 工作树 / 子代理消息…)任何档位都禁,且不含 Read/Edit/Write/Glob/Grep/Bash', () => {
    expect(NON_CORE_TOOLS).toContain('CronCreate');
    expect(NON_CORE_TOOLS.some((t) => /^(Read|Edit|Write|Glob|Grep|Bash|NotebookEdit)$/.test(t))).toBe(false);
    expect(new Set(NON_CORE_TOOLS).size).toBe(NON_CORE_TOOLS.length);
  });
  it('Bash 档位:命令白名单 / 完整 / 旧口径 networkAccess', () => {
    expect(flag(buildArgs('claude-code', { query: 'q', sandbox: off, bash: ['evo-docker'] }, ids).args, '--allowedTools')).toEqual(['Bash(evo-docker:*)']);
    expect(flag(buildArgs('claude-code', { query: 'q', sandbox: off, bash: 'all' }, ids).args, '--allowedTools')).toEqual(['Bash']);
    expect(flag(buildArgs('claude-code', { query: 'q', sandbox: off, networkAccess: true }, ids).args, '--allowedTools')).toEqual(['Bash']);
    // bash 字段优先于 networkAccess
    expect(flag(buildArgs('claude-code', { query: 'q', sandbox: off, networkAccess: true, bash: ['evo-docker'] }, ids).args, '--allowedTools')).toEqual(['Bash(evo-docker:*)']);
    // 只读时 bash 字段不放行任何 Bash
    expect(flag(buildArgs('claude-code', { query: 'q', sandbox: off, readOnly: true, bash: 'all' }, ids).args, '--allowedTools')).toEqual(['Read,Glob,Grep']);
  });
  it('私有 HOME 来自沙箱配置', () => {
    expect(agentHome({ sandbox: { hide: [], keep: [], home: '/h' } })).toBe('/h');
  });
});

describe('拒答 / 供应商拦截识别', () => {
  it('拒答标记', () => {
    expect(isRefusalBody('<<<REFUSED>>>')).toBe(true);
    expect(isRefusalBody('  <<REFUSED>>  ')).toBe(true);
    expect(isRefusalBody('正常回复里提到 <<<REFUSED>>> 这个标记,但后面还有很长的正文内容,说明不是拒答')).toBe(false);
  });
  it('拦截文案(只认短正文)', () => {
    expect(isFilteredBody('This request was blocked by real-time cyber safeguards. See Cyber Verification Program.')).toBe(true);
    expect(isFilteredBody('x'.repeat(2000) + ' real-time cyber safeguards')).toBe(false);
    expect(isFilteredBody('修好了,补丁见上')).toBe(false);
  });
});
