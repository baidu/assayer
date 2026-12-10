import type { CodingAgent } from './coding-agent.js';
import type { TargetKit } from './target-kit.js';
import { makeCliCodingAgent, type CliAgentKind } from '../adapters/cli-agent/index.js';
import { loadEnv } from '../config/env.js';

// engine 只依赖 P1 CodingAgent;底座固定为知名 CLI agent(codex / claude-code,经 OneAPI)。
// coding agent 由 .env 的 CODING_AGENT 选择。
export interface Ports {
  codingAgent: CodingAgent;
}

let cached: Ports | null = null;

export function loadPorts(): Ports {
  if (cached) return cached;
  const kind = loadEnv().CODING_AGENT as CliAgentKind;   // 'codex' | 'claude-code'
  return (cached = { codingAgent: makeCliCodingAgent(kind) });
}

export function getCodingAgent(): CodingAgent { return loadPorts().codingAgent; }

/**
 * 显式指定底座(S1 表单/请求里选的 codingAgent 优先于 .env)。
 * 必须覆盖 loadPorts 的缓存:否则只有 ① 用选定底座,②③④ 仍按 .env 的 CODING_AGENT 跑
 * —— 真机实测 `codingAgent: 'claude-code'` 的 run,② 的会话记录是 codex 形态,选的底座根本没生效。
 */
export function setCodingAgent(kind: CliAgentKind): CodingAgent {
  cached = { codingAgent: makeCliCodingAgent(kind) };
  return cached.codingAgent;
}

// ── TargetKit 注册表 ────────────────────────────────────────────────────────
// kit 住在 adapters/(依赖 shared 的其它部分),按 id 注册、编排层按 id 取。
export type TargetKitId = 'dockerfile-repo';
export type TargetKitFactory = (ctx: Record<string, unknown>) => Promise<TargetKit> | TargetKit;
const kits = new Map<TargetKitId, TargetKitFactory>();
export function registerTargetKit(id: TargetKitId, factory: TargetKitFactory): void { kits.set(id, factory); }
export async function getTargetKit(id: TargetKitId, ctx: Record<string, unknown> = {}): Promise<TargetKit> {
  const f = kits.get(id);
  if (!f) throw new Error(`TargetKit '${id}' is not registered`);
  return f(ctx);
}
