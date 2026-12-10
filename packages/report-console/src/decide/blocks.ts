// 结构化块解析已下沉到 shared;这里保持原导入路径
import { diagnose } from '@assayer/shared';

export const { STAGES, TARGETS, toChoice, toProposal, toTaskCard, toIterPick, toIterInputs, TASK_LIMITS, parseBlocks, CITE_RE } = diagnose;
export type StageId = diagnose.StageId;
export type RedoTarget = diagnose.RedoTarget;
export type Choice = diagnose.Choice;
export type Proposal = diagnose.Proposal;
export type TaskCard = diagnose.TaskCard;
export type IterPick = diagnose.IterPick;
export type IterInputValues = diagnose.IterInputValues;
export type ParsedBlocks = diagnose.ParsedBlocks;
