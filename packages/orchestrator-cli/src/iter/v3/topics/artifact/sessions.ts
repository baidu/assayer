// artifact topic 的宿主会话:生产者(coding agent,cwd = 本题工作区)与判官(只读断网,只看产物)。
// graph-interp 策略(单题执行)与进化器评测都用这里,保证"跑一题"在两处是同一种会话。
import { join } from 'node:path';
import { iterV3, cliAgent, sandbox, getCodingAgent } from '@assayer/shared';
import type { JudgeSession } from './judge.js';

type RawSession = iterV3.RawSession;

export interface ArtifactSessionHost {
  /** 本题工作区(cwd;产物落 workDir/artifact/) */
  workDir: string;
  /** 额外可见的只读目录 / 文件(caseSchema 里的 path 类输入,如参考资料) */
  extraDirs?: string[];
  /** 额外盖住的路径(进化器状态目录、候选 iter 所在目录……) */
  hide?: string[];
  /** 会话事件日志目录;给了就按角色写 <logDir>/<role>.jsonl */
  logDir?: string;
  timeoutMs?: number;
}

/** 沙箱 profile:断网;只放回本题工作区 + 参考资料,其余按宿主环境(EVO_AGENT_HIDE / KEEP)+ 显式 hide 盖住。 */
const profileFor = (h: ArtifactSessionHost): sandbox.SandboxProfile => {
  const base = sandbox.profileFromEnv();
  const keep = [...new Set([...base.keep, h.workDir, ...(h.extraDirs ?? []).filter((p) => p.startsWith('/'))])];
  return { ...base, netCut: true, hide: [...base.hide, ...(h.hide ?? [])], keep,
    home: h.logDir ? join(h.logDir, '.home') : (base.home ?? join(h.workDir, '.home')), tmp: base.tmp ?? join(h.workDir, '.tmp') };
};

const eventLog = (h: ArtifactSessionHost, fallback: string): { eventLogPath?: (role: string | undefined) => string } => {
  // 文件名用角色;角色是中文长句(节点 role)时压成安全短名
  const safe = (r: string | undefined): string => { const k = (r ?? '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40); return k || fallback; };
  const dir = h.logDir; return dir ? { eventLogPath: (role) => join(dir, `${safe(role)}.jsonl`) } : {};
};

/** 生产者会话:能在本题工作区里写文件、跑命令(断网,沙箱按宿主 profile)。 */
export function coderSession(h: ArtifactSessionHost): RawSession {
  const raw = cliAgent.makeCodingAgentRawSession({ agent: getCodingAgent(), cwd: h.workDir, sandbox: profileFor(h), timeoutMs: h.timeoutMs ?? 3_600_000, ...eventLog(h, 'producer') });
  return iterV3.resilientSession(raw);
}

/** 判官模型缺省链(spec.judgeModel > 种子 iter 的 iterator.config.model > EVO_JUDGE_MODEL > MAIN_MODEL > 底座缺省)。
 *  单图迭代没传 spec.judgeModel 时与生产者同一个模型(生产者能看图,判官就能看图)。 */
export function judgeModelOf(spec: { judgeModel?: string } = {}, iterConfig?: Record<string, unknown>): string {
  const pick = spec.judgeModel?.trim() || (typeof iterConfig?.model === 'string' ? iterConfig.model.trim() : '') || process.env.EVO_JUDGE_MODEL || process.env.MAIN_MODEL || '';
  return pick;
}
export const judgeModel = (): string => judgeModelOf();

/** 判官会话:只读、断网;除本题工作区与参考资料外,仓库 / 进化器目录都盖住 —— 看不到种子与候选图。 */
export function judgeSession(h: ArtifactSessionHost, model?: string): JudgeSession {
  const raw = cliAgent.makeCodingAgentRawSession({ agent: getCodingAgent(), cwd: h.workDir, sandbox: profileFor(h), timeoutMs: h.timeoutMs ?? 1_800_000, ...eventLog(h, 'judge') });
  const session = iterV3.resilientSession(raw);
  const m = model?.trim() || judgeModel();
  return async (req) => session({ ...req, model: m, capabilities: { readOnly: true, network: false, exec: false, ...((req.capabilities as Record<string, unknown> | undefined) ?? {}) } } as never);
}
