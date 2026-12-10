import { execa } from 'execa';
import type { CliAgentKind } from './codingAgent.js';

// 首次运行自检 + 自动安装(幂等,进程内缓存)。CLI 缺失→按官方 npm 包全局安装;失败 fail-fast 给指引。
const installed = new Set<string>();
const PKG: Record<CliAgentKind, string> = { codex: '@openai/codex', 'claude-code': '@anthropic-ai/claude-code' };
export const BIN: Record<CliAgentKind, string> = { codex: 'codex', 'claude-code': 'claude' };

export async function ensureAgentInstalled(kind: CliAgentKind): Promise<void> {
  if (installed.has(kind)) return;
  const bin = BIN[kind];
  const which = await execa('bash', ['-lc', `command -v ${bin}`], { reject: false });
  if (which.exitCode === 0) { installed.add(kind); return; }
  const pkg = PKG[kind];
  const r = await execa('npm', ['i', '-g', pkg], { reject: false, timeout: 600_000 });
  if (r.exitCode !== 0) {
    throw new Error(`${bin} not found and automatic installation of ${pkg} failed (check network/permissions/npm registry):\n${(r.stderr || r.stdout).slice(-600)}`);
  }
  installed.add(kind);
}
