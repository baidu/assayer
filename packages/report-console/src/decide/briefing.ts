// 证据包与开场提示词已下沉到 shared(console 分析智能体与 loop 内 Resumer 共用);这里保持原导入路径
import { diagnose } from '@assayer/shared';

export const { buildBriefing, deriveStop, openingPrompt, SYSTEM_PROMPT, DRAFT_SYSTEM_PROMPT, draftOpening, DIR_SYSTEM_PROMPT, dirOpening, dirGreeting, stageName } = diagnose;
export type Briefing = diagnose.Briefing;
export type DraftBrief = diagnose.DraftBrief;
export type DirBrief = diagnose.DirBrief;
export type LiveInfo = diagnose.LiveInfo;
export type StopInfo = diagnose.StopInfo;
