// artifact topic 的 run 节点 runner:通用种子图里的 自检 与 图内判官。
// 都从作用域取 workDir / goal / rubric(caseRunner 把它们放进 task),judge 走宿主给的判官(冻结的 judge.md + rubric),iter 改不了判官本身。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { iterV3 } from '@assayer/shared';
import { registerSeedExecTiers } from '../../seed/runSeed.js';
import { judgeArtifact, type JudgeSession } from './judge.js';
import { IMAGE_RE, imageMagicOk, imageOpenable } from './image.js';

export const ARTIFACT_DIR = 'artifact';

/** run 节点拿本题工作区的两种方式:节点 inputs: { workDir: 'task.workDir' } 显式声明,或直接从 task 取(caseRunner 把 workDir / goal / rubric 放进 task)。 */
const fromTask = (i: Record<string, unknown>, ctx: { get(path: string): unknown }, key: string): unknown => i[key] ?? ctx.get(`task.${key}`);
const needWorkDir = (i: Record<string, unknown>, ctx: { get(path: string): unknown }, who: string): string => {
  const workDir = fromTask(i, ctx, 'workDir');
  if (typeof workDir !== 'string' || !workDir) throw new Error(`${who}: no workDir in task (set workDir in node inputs, or put workDir in the task)`);
  return workDir;
};

export interface ArtifactRunnerDeps {
  goal: string;
  judge: { kind: 'llm' | 'script'; k: number; sessionFor?: (workDir: string) => JudgeSession; script?: string; timeoutMs?: number };
  topicDir: string;
}

/** 可打开:按扩展名查文件魔数(zip 系 office 文档 / pdf);图片(image topic)再由 selfcheck 用 PIL 真打开;文本类与其他扩展名不查。 */
const MAGIC: Array<[RegExp, Buffer]> = [[/\.(pptx|docx|xlsx|zip)$/i, Buffer.from([0x50, 0x4b, 0x03, 0x04])], [/\.pdf$/i, Buffer.from('%PDF')]];
export function openable(file: string): boolean {
  const m = MAGIC.find(([re]) => re.test(file));
  if (!m) return imageMagicOk(file);
  let head: Buffer; try { head = readFileSync(file).subarray(0, m[1].length); } catch { return false; }
  return head.length === m[1].length && head.equals(m[1]);
}

/** 自检:产物目录存在且非空、每个文件可打开(魔数;图片再用 PIL 真打开);返回文件数与主文件(最大的那个)。 */
export function selfcheck(workDir: string): { ok: boolean; dir: string; files: number; main: string | null; error?: string } {
  const dir = join(workDir, ARTIFACT_DIR);
  if (!existsSync(dir)) return { ok: false, dir, files: 0, main: null, error: 'artifact/ directory is missing' };
  const files: Array<{ p: string; size: number }> = [];
  const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else files.push({ p, size: statSync(p).size }); } };
  walk(dir);
  if (!files.length) return { ok: false, dir, files: 0, main: null, error: 'artifact/ is empty' };
  const bad = files.find((f) => !openable(f.p) || (IMAGE_RE.test(f.p) && !imageOpenable(f.p)));
  if (bad) return { ok: false, dir, files: files.length, main: null, error: `Cannot open: ${relative(dir, bad.p)} (not a valid ${extname(bad.p).slice(1).toLowerCase()})` };
  const main = files.sort((a, b) => b.size - a.size)[0]!;
  return { ok: true, dir, files: files.length, main: main.p };
}

/** 本题工作区 → 判官会话:评测每题起跑前登记(evaluate.ts),图内 judge 节点按 workDir 取 —— 保证图内自评与宿主复判用的是同一个(冻结的)判官。
 *  没登记的(单题执行 graph-interp 等)退回 deps.judge.sessionFor。 */
export const judgeSessions = new Map<string, JudgeSession>();

/** 注册 registry://run/artifact-selfcheck 与 registry://run/artifact-judge;deps 每次都更新(不同进化运行 / 测试注入不同会话)。 */
export function registerArtifactRunners(deps: ArtifactRunnerDeps): void {
  registerSeedExecTiers();   // 生产者 agent 节点缺省执行档 shell
  iterV3.registerRun('registry://run/artifact-selfcheck', { category: 'exec', version: '1', run: async (_i, ctx) => selfcheck(needWorkDir(_i, ctx, 'selfcheck')) });
  iterV3.registerRun('registry://run/artifact-judge', { category: 'score', version: '1', run: async (i, ctx) => {
    const workDir = needWorkDir(i, ctx, 'judge');
    const rubric = fromTask(i, ctx, 'rubric'); const reference = fromTask(i, ctx, 'reference');
    const v = await judgeArtifact({ kind: deps.judge.kind, k: 1, artifactDir: join(workDir, ARTIFACT_DIR), workDir, goal: String(fromTask(i, ctx, 'goal') ?? deps.goal),
      ...(typeof rubric === 'string' ? { rubric } : {}), ...(typeof reference === 'string' ? { reference } : {}),
      ...(deps.judge.kind === 'script' ? { script: deps.judge.script ?? String(fromTask(i, ctx, 'script') ?? '') } : {}),
      session: judgeSessions.get(workDir) ?? deps.judge.sessionFor?.(workDir), timeoutMs: deps.judge.timeoutMs, judgeTemplate: readTemplate(deps.topicDir) });
    return { pass: v.pass, score: v.score, reasons: v.reasons };
  } });
}

/** judge.md 模板(冻结);没有就返回空串,judge 用缺省判词。 */
const templateCache = new Map<string, string>();
export function readTemplate(topicDir: string): string {
  let t = templateCache.get(topicDir);
  if (t === undefined) { const f = join(topicDir, 'judge.md'); t = existsSync(f) ? readFileSync(f, 'utf8') : ''; templateCache.set(topicDir, t); }
  return t;
}
