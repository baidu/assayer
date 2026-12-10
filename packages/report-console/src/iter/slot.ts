// issue / 对话上的 iter 槽位:载入了哪个 iter、字段填了什么、最近一次运行。存 reports/<id>/iter-slot.json。
// 放在服务端(不只在浏览器 localStorage):决策工位每轮要把它告诉智能体,智能体回填的字段也要落到这里。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConsoleConfig } from '../config.js';
import { readJsonSafe } from '../artifacts.js';
import { iterShow } from './cli.js';

export interface IterSlotState {
  id: string | null; values: Record<string, string>; runId: string | null; instancePath?: string | null; baseCoreHash?: string | null; updatedAt: string;
  /** 这个对话里启动过的 iter 运行(旧的在前,最多 20 个);卸载 iter 后也保留,对话里的运行卡片和右栏的「第 k 次」按它来 */
  runs?: string[];
}

/** 运行 / 续跑用哪个 iter 引用:当前载入的就是它、且实例文件还在 → 用实例绝对路径(对话里改过的配置生效);否则回退到 id(跑基线模版)。 */
export function iterRunRef(slot: IterSlotState, iter: string): string {
  return slot.id === iter && slot.instancePath && existsSync(slot.instancePath) ? slot.instancePath : iter;
}

const EMPTY = (): IterSlotState => ({ id: null, values: {}, runId: null, instancePath: null, baseCoreHash: null, updatedAt: new Date().toISOString() });
const slotPath = (archiveRoot: string, issueId: string): string => join(archiveRoot, 'reports', issueId, 'iter-slot.json');

export async function readSlot(archiveRoot: string, issueId: string): Promise<IterSlotState> {
  const s = await readJsonSafe<IterSlotState>(slotPath(archiveRoot, issueId));
  return s && typeof s === 'object' ? { ...EMPTY(), ...s, values: s.values ?? {} } : EMPTY();
}

export function writeSlot(archiveRoot: string, issueId: string, s: IterSlotState): IterSlotState {
  const dir = join(archiveRoot, 'reports', issueId);
  mkdirSync(dir, { recursive: true });
  // 运行历史:沿用文件里已有的,新的 runId 追加在后(流水线型 iter 的 runId = issueId,不算一次 iter 运行)
  let prevRuns: string[] = [];
  try { const old = JSON.parse(readFileSync(slotPath(archiveRoot, issueId), 'utf8')) as Partial<IterSlotState>; if (Array.isArray(old.runs)) prevRuns = old.runs.filter((x): x is string => typeof x === 'string'); } catch { /* 没有旧槽位 */ }
  const runs = [...new Set([...prevRuns, ...(s.runs ?? []), ...(s.runId && s.runId !== issueId ? [s.runId] : [])])].slice(-20);
  // 不变量:没载入 iter(id=null)的槽位不保留 runId/实例引用 —— 否则卸载后残留会让界面一直显示「运行中」、或把已删实例当还在
  const next: IterSlotState = {
    ...s,
    runId: s.id ? s.runId : null,
    instancePath: s.id ? (s.instancePath ?? null) : null,
    baseCoreHash: s.id ? (s.baseCoreHash ?? null) : null,
    updatedAt: new Date().toISOString(),
    ...(runs.length ? { runs } : {}),
  };
  const tmp = join(dir, '.iter-slot.json.tmp');
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  renameSync(tmp, slotPath(archiveRoot, issueId));
  return next;
}

/** 所有槽位里载入着的 iter id(去重,按槽位最近更新排前),给启动预热用 */
export function slotIterIds(archiveRoot: string): string[] {
  const root = join(archiveRoot, 'reports');
  if (!existsSync(root)) return [];
  const seen: Array<{ id: string; at: number }> = [];
  for (const d of readdirSync(root)) {
    const f = slotPath(archiveRoot, d);
    if (!existsSync(f)) continue;
    try {
      const s = JSON.parse(readFileSync(f, 'utf8')) as Partial<IterSlotState>;
      if (typeof s.id === 'string' && s.id) seen.push({ id: s.id, at: statSync(f).mtimeMs });
    } catch { /* 坏文件跳过 */ }
  }
  return [...new Set(seen.sort((a, b) => b.at - a.at).map((x) => x.id))];
}

/** 合并字段值:只认已载入 iter 声明过的 input id;返回实际写进去的键 */
export async function mergeSlotInputs(cfg: ConsoleConfig, issueId: string, vals: Record<string, string>): Promise<string[]> {
  const s = await readSlot(cfg.archiveRoot, issueId);
  if (!s.id) return [];
  const known = new Set((await iterShow(cfg, s.id)).inputs.map((x) => x.id));
  const applied = Object.keys(vals).filter((k) => known.has(k));
  if (!applied.length) return [];
  writeSlot(cfg.archiveRoot, issueId, { ...s, values: { ...s.values, ...Object.fromEntries(applied.map((k) => [k, vals[k]!])) } });
  return applied;
}

/** 每轮附在人的话后面:告诉智能体载入了什么、字段现在是什么值(没载入返回空串) */
export async function iterContextPrompt(cfg: ConsoleConfig, issueId: string): Promise<string> {
  const s = await readSlot(cfg.archiveRoot, issueId);
  if (!s.id) return '';
  const it = await iterShow(cfg, s.id);
  const rows = it.inputs.map((x) => {
    const v = s.values[x.id];
    const tag = `${x.id} (${x.label}${x.required ? ', required' : ''})`;
    return v ? `- ${tag} = ${v}` : `- ${tag}: not filled${x.detect ? `; hint:${x.detect}` : ''}${x.default !== undefined ? `; default ${x.default}` : ''}`;
  });
  return [
    `[Loaded iter]${it.id} · ${it.name}`,
    rows.length ? `Fields:\n${rows.join('\n')}` : 'This iter needs no extra fields.',
    'Once the fields are settled, fill them in with an iterinputs block; the user starts the run by clicking "Start iter" under "iter" in the right panel.',
    ...(s.instancePath ? [
      `[iter instance file]${s.instancePath}`,
      'When the user wants to adjust core configuration such as gates / orchestration / node prompts or skills / optimizer / scheduler / budget, edit this JSON file directly (as you would edit code) and describe what changed in one sentence afterwards. Input fields still go through the iterinputs block; do not write them into the instance file.',
    ] : []),
  ].join('\n');
}
