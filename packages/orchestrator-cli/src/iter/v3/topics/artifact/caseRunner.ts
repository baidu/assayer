// artifact topic 的单题执行:在隔离沙箱里跑候选 iter 的整张图,task = case.input(+ workDir / goal / rubric),
// 产物落 <workDir>/artifact/;图自己的门决定放行与否(exit.kind === done)。效率按会话端口 usage 计(与 seed 同一套)。
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, copyFileSync } from 'node:fs';
import type { Row } from './evaluate.js';
import { dirname, join, basename } from 'node:path';
import { iterV3 } from '@assayer/shared';
import { efficiencyOf, meterSession, type Efficiency } from '../../seed/runSeed.js';

/** 跑图用的会话端口 = 解释器的 RawSession(宿主给的 coding-agent 会话,通常已包 resilientSession;测试给假的)。 */
export type CaseSession = iterV3.RawSession;

export interface ArtifactCaseRun {
  released: boolean;           // 图走到 done = 候选自己的门放行
  terminal: string;            // 图终点(gate / retry 用尽 / 错误)
  artifactDir: string; workDir: string;
  efficiency: Efficiency | null;
  trace: Array<{ node: string; route: string; status?: string }>;
  error?: string;              // 图抛错 / iter 不合法(X);拦截不算
  blockedReason?: string;      // 图自己的门没放行(含 retry 用尽)
  selfScore?: number;          // 图内 judge 节点给的分(候选自评;评测判官另算)
}

export interface RunArtifactCaseOpts {
  iterFile: string;            // 候选 iter 文件(含引用文件,相对它所在目录)
  input: Record<string, unknown>;
  goal: string; rubric?: string; reference?: string;
  workDir: string;             // 本题工作区(必须已建);产物落 workDir/artifact/
  session: CaseSession;         // 编码 agent 会话(宿主给沙箱 / cwd = workDir,通常已包 resilientSession)
  judgeSession?: CaseSession; judge?: { kind: 'llm' | 'script'; k: number; script?: string; timeoutMs?: number };
  topicDir?: string;
  traceFile?: boolean;
  /** 逐节点进度(JSONL,控制台运行中轮询):graph / enter / exit / end 四类行。写失败不影响运行。 */
  stepsFile?: string;
}

/** 进度写入器:给了文件就追加 JSONL,没给 / 写失败都静默(进度展示不能拖垮运行) */
function stepsWriter(file: string | undefined): (row: Record<string, unknown>) => void {
  if (!file) return () => undefined;
  return (row) => { try { appendFileSync(file, `${JSON.stringify({ ...row, at: new Date().toISOString() })}\n`); } catch { /* 进度只是展示 */ } };
}

/** 把 material 路径类输入对应的目录 / 文件一并作为只读可见(extraDirs 由宿主的 session 决定,这里只整理路径列表)。 */
export function materialPaths(input: Record<string, unknown>, schema: Array<{ id: string; type: string }>): string[] {
  return schema.filter((f) => f.type === 'path').map((f) => input[f.id]).filter((x): x is string => typeof x === 'string' && x.startsWith('/'));
}

/** 本题输入里指向已存在文件的值(绝对路径)拷进 workDir/input/(保持文件名),task 里换成拷贝路径。
 *  生产者沙箱盖住整个仓库与数据集,原图只能这样交给它;不只看 caseSchema 的 path 字段(数据集可能自带别的路径字段)。 */
export function stageInputFiles(workDir: string, input: Row): Row {
  const out: Row = { ...input };
  for (const [k, v] of Object.entries(input)) {
    if (typeof v !== 'string' || !v.startsWith('/') || !existsSync(v) || !statSync(v).isFile()) continue;
    const dstDir = join(workDir, 'input'); mkdirSync(dstDir, { recursive: true });
    const dst = join(dstDir, basename(v));
    try { copyFileSync(v, dst); out[k] = dst; } catch { /* 拷不了就原样交给图,生产者会报出来 */ }
  }
  return out;
}

export async function runArtifactCase(o: RunArtifactCaseOpts): Promise<ArtifactCaseRun> {
  const artifactDir = join(o.workDir, 'artifact');
  mkdirSync(o.workDir, { recursive: true });
  const base: ArtifactCaseRun = { released: false, terminal: '', artifactDir, workDir: o.workDir, efficiency: null, trace: [] };
  let raw: unknown; try { raw = JSON.parse(readFileSync(o.iterFile, 'utf8')); } catch (e) { return { ...base, terminal: 'error', error: `Cannot read iter: ${e instanceof Error ? e.message : String(e)}` }; }
  const v = iterV3.validateV3Iter(raw, { baseDir: dirname(o.iterFile), categoryOf: iterV3.runCategoryOf, execTierKnown: (n) => !!iterV3.resolveExecTier(n) });
  if (!v.ok || !v.iter) return { ...base, terminal: 'error', error: `Invalid candidate iter:${v.errors.map((e) => `${e.path} ${e.message}`).join('; ')}` };
  const files = iterV3.loadIterFiles(v.iter, dirname(o.iterFile));
  // script judge:图内 judge 节点从 task.script 取脚本路径(runners.ts),和宿主复判用同一个脚本;脚本在数据集目录里,生产者沙箱看不到它的内容
  const task = { ...o.input, workDir: o.workDir, goal: o.goal, ...(o.rubric ? { rubric: o.rubric } : {}), ...(o.reference ? { reference: o.reference } : {}),
    ...(o.judge?.kind === 'script' && o.judge.script ? { script: o.judge.script } : {}) };
  const { session, totals } = meterSession(o.session);
  const step = stepsWriter(o.stepsFile);
  if (o.stepsFile) { try { writeFileSync(o.stepsFile, ''); } catch { /* 进度只是展示 */ } }   // 同一 workDir 重跑:从头记
  step({ t: 'graph', nodes: v.iter.iterator.graph.nodes.filter((n) => n.kind !== 'store').map((n) => ({ id: n.id, kind: n.kind })) });
  const t0 = Date.now();
  try {
    const r = await iterV3.runGraph3({ agents: v.iter.iterator.agents, gates: v.iter.iterator.gates, graph: v.iter.iterator.graph, templates: v.iter.iterator.templates, policies: v.iter.iterator.policies, iterConfig: v.iter.iterator.config ?? {}, task, mode: 'live',
      files: files.files, live: { session },
      onEnter: (path, node, kind) => step({ t: 'enter', path, node, kind }),
      onStep: (s) => step({ t: 'exit', path: s.path, node: s.node, route: s.route, ...(s.status ? { status: s.status } : {}), ...(s.routeKey ? { routeKey: s.routeKey } : {}) }) });
    step({ t: 'end', released: r.exit.kind === 'done', terminal: String(r.exit.terminal ?? r.exit.kind) });
    const trace = r.trace.map((t) => ({ node: t.node, route: t.route, ...(t.status ? { status: t.status } : {}) }));
    if (o.traceFile) writeFileSync(join(o.workDir, 'trace.json'), JSON.stringify(r.trace, null, 2));
    const judgeVar = r.vars.judge as { score?: unknown } | undefined;
    const tape = r.tape.events;
    return { ...base, released: r.exit.kind === 'done', terminal: String(r.exit.terminal ?? r.exit.kind), efficiency: efficiencyOf({ wallSec: (Date.now() - t0) / 1000, totals: totals(), tape }),
      trace, ...(typeof judgeVar?.score === 'number' ? { selfScore: judgeVar.score } : {}), ...(r.exit.kind !== 'done' ? { blockedReason: `Graph not released: ${r.exit.kind} ${String(r.exit.terminal ?? '')}` } : {}) };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    step({ t: 'end', released: false, terminal: 'error', error });
    return { ...base, terminal: 'error', error, efficiency: efficiencyOf({ wallSec: (Date.now() - t0) / 1000, totals: totals() }) };
  }
}
