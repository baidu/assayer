import { useEffect, useRef, useState } from 'react';

// iter-workbench 前端 API 客户端:镜像 report-console 的 /api/iter/* 与 @assayer/shared 的数据契约。
// 相对路径即可(生产同源,开发 vite 代理 /api → 8610)。

const BASE = '/api';
const enc = encodeURIComponent;

export interface GraphViewNode { id: string; kind: 'claim' | 'check'; role: string; parent: string | null }
export interface GraphViewEdge {
  from: string; to: string;
  kind: 'to' | 'retry' | 'backTo' | 'rotate' | 'return' | 'done' | 'escalate';
  label: string; loop?: string;
}
export interface GraphView { nodes: GraphViewNode[]; edges: GraphViewEdge[] }

export type IterRole = 'use' | 'evolve';
export interface IterEntry {
  id: string; path: string; ok: boolean;
  name?: string; intents?: string[]; artifactClass?: string; ungoverned?: boolean; reason?: string; role?: IterRole;
  /** 展示用英文(可选),界面语言是英文时优先用,缺了回落到中文 */
  nameEn?: string; descriptionEn?: string; intentsEn?: string[];
}
export interface IterSuggestion extends IterEntry { score: number; why: string[] }

export interface IterInvocationView { cmd: string; args: string[]; cwd: string; job?: { budget?: EvoBudget; [k: string]: unknown } }
export interface IterRunResult {
  status: 'done' | 'planned' | 'blocked' | 'failed' | 'interrupted';
  ungoverned: boolean;
  plan?: IterInvocationView;
  outDir?: string;
  detail?: string;
}

/** 控制台侧的一次 iter 运行记录(archive/iter-runs/_console/<runId>/run.json) */
export interface IterRunRecord {
  runId: string; iter: string; dir?: string; args: string[]; live: boolean; allowUngoverned: boolean;
  status: 'running' | 'done' | 'planned' | 'blocked' | 'failed' | 'interrupted';
  startedAt: string; endedAt?: string; code?: number | null; resumedFrom?: string; outDir?: string;
}
export interface IterFileEntry { path: string; size: number }

export interface IterInputView { id: string; label: string; kind: 'text' | 'string' | 'command' | 'path' | 'number'; required?: boolean; default?: string | number; detect?: string; flag?: string }
export interface IterStepView { id: string; label: string; note?: string; segs?: string[] }
export type IterPanel = 'run' | 'progress' | 'files' | 'diff' | 'iter';
export interface IterShow {
  id: string; name: string; description?: string; intents: string[]; artifactClass: string;
  nameEn?: string; descriptionEn?: string; intentsEn?: string[];
  strategy: string; ungoverned: boolean; role?: IterRole; loadable?: boolean; panels?: IterPanel[]; inputs: IterInputView[]; loop?: IterStepView[];
}

// ── 进化器:进度快照(<outDir>/progress.json)与代详情(GET …/evo/gen)──
export type EvoPhase = 'read' | 'propose' | 'precheck' | 'respond' | 'derive' | 'lint' | 'badAudit' | 'goldAudit' | 'evaluate' | 'admit' | 'final';
export interface EvoProgressGen {
  gen: string; parent: string | null; status: 'evaluated' | 'rejected' | 'running'; reason?: string;
  fit: number | null; delta: number | null; nodes: number; tok: number | null; min: number | null; iterRel: string | null;
}
/** 预算估算:会话数 = 代数 × 训练题数 × 每题会话(生产 + 判官) */
export interface EvoBudget { gens: number; train: number; sessionsPerCase: number; sessions: number; threshold: number }
/** 终选后 test 上的一次评测(制品 topic):逐题结局 / 判官分 + 汇总 */
export interface EvoFinalTest { final: string; ids: string[]; outcomes: Record<string, string>; scores: Record<string, number | null>; meanScore: number | null; delivered: number; misrelease: number; blocked: number; misblock: number; error: number; fitness: number | null }
export interface EvoProgress {
  maxGens: number | null; gen: string; phase: EvoPhase | 'done'; phases: EvoPhase[]; noise: number;
  gens: EvoProgressGen[]; cases: { done: number; total: number; outcomes: Record<string, string> } | null; final: string | null;
  budget?: EvoBudget | null; test?: EvoFinalTest | null;   // 旧运行的 progress.json 没有这两段
}
export type EvoNodeState = 'changed' | 'added' | 'removed' | 'unchanged';
export interface EvoGraphNode { id: string; path: string; kind: string; detail: string; parent: string | null; state: EvoNodeState }
export interface EvoGraphEdge { from: string; to: string; field: string; prim: string; label: string }
export interface EvoCase { id: string; outcomes: string[]; tokens: number | null; wallSec: number | null; score?: number | null }
export interface EvoGenDetail {
  gen: string; parent: string | null; status: 'evaluated' | 'rejected' | 'running'; reason?: string;
  proposal: Record<string, unknown> | null;
  actual: { nodes: string[]; files: string[] } | null;
  goldResponse: Record<string, unknown> | null;
  costAnalysis: { parent?: string; required?: string[]; items?: Array<{ id: string; where?: string; why?: string; rootCause?: string }>; missing?: string[]; incomplete?: boolean } | null;
  eval: { runs: number; delivered: number; misrelease: number; fitness: number; cases: EvoCase[] } | null;
  goldAudit: { round: number; blocked: string[]; tests?: string } | null;
  notes: string | null;
  diff: string | null;
  graph: { nodes: EvoGraphNode[]; edges: EvoGraphEdge[]; changed: string[]; added: string[]; removed: string[]; total: number } | null;
  actualMismatch: boolean;
  finalTest?: EvoFinalTest | null;
}
/** 结果页(GET …/evo/final):终选 vs gen-0、test 逐题产物、谱系与累计改动(与 orchestrator-cli evo.ts EvoFinalView 同形) */
export interface EvoSide { runs: number; delivered: number; misrelease: number; fitness: number; tokensMean: number | null; wallMean: number | null }
export interface EvoTestCase { id: string; outcome: string | null; score: number | null; reasons: string[]; artifacts: string[]; base: { outcome: string | null; score: number | null; artifacts: string[] } | null }
export interface EvoFinalView {
  final: string; decidedBy: string | null; step: number | null; noise: number | null;
  train: { final: EvoSide | null; base: EvoSide | null; ids: number };
  val: { final: EvoSide | null; base: EvoSide | null; ids: number } | null;
  test: { ids: string[]; final: { meanScore: number | null; delivered: number; misrelease: number }; base: { meanScore: number | null; delivered: number; misrelease: number } | null; cases: EvoTestCase[] } | null;
  lineage: Array<{ gen: string; parent: string | null; change: string | null; fit: number | null }>;
  diff: string | null; files: string[];
}
export interface IterSlotState { id: string | null; values: Record<string, string>; runId: string | null; updatedAt: string }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, { headers: { 'content-type': 'application/json' }, ...init });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(String((data && (data.error || data.message)) || `HTTP ${res.status}`));
  return data as T;
}

export const iterApi = {
  list: (dir?: string) => req<IterEntry[]>(`/iter/list${dir ? `?dir=${enc(dir)}` : ''}`),
  suggest: (intent: string, dir?: string) =>
    req<IterSuggestion[]>(`/iter/suggest?intent=${enc(intent)}${dir ? `&dir=${enc(dir)}` : ''}`),
  graph: (ref: string, dir?: string) =>
    req<GraphView>(`/iter/graph?iter=${enc(ref)}${dir ? `&dir=${enc(dir)}` : ''}`),
  run: (body: { iter: string; dir?: string; args?: string[]; live?: boolean; allowUngoverned?: boolean; inputs?: Record<string, string>; issueId?: string }) =>
    req<{ runId?: string; pipeline?: boolean; ok?: boolean; message?: string }>('/iter/run', { method: 'POST', body: JSON.stringify(body) }),
  show: (id: string, dir?: string) => req<IterShow>(`/iter/show?iter=${enc(id)}${dir ? `&dir=${enc(dir)}` : ''}`),
  /** graph:服务端随槽位一起回的图(旧服务端没有这个字段 → undefined,前端再单独取) */
  /** runStatus:槽位里最近一次运行的状态(旧服务端没有 → undefined) */
  slot: (issueId: string) => req<{ slot: IterSlotState; iter: IterShow | null; graph?: GraphView | null; runStatus?: IterRunRecord['status'] | null }>(`/iter/slot?issueId=${enc(issueId)}`),
/** seed(种子模式):先 seed init 再载入;返回里多 seeded { graphFile, wrapperFile, reused } */
  setSlot: (issueId: string, patch: { id?: string | null; values?: Record<string, string>; runId?: string | null; seed?: { artifact: string; goal: string; topic?: string } }) =>
    req<IterSlotState & { seeded?: { graphFile: string; wrapperFile: string; reused: boolean } | null }>('/iter/slot', { method: 'POST', body: JSON.stringify({ issueId, ...patch }) }),
  status: (runId: string) => req<IterRunRecord>(`/iter/run/${enc(runId)}`),
  /** 网关模型 + 能否读图(vision / text / unavailable / unknown) */
  models: () => req<Array<{ id: string; vision: 'vision' | 'text' | 'unavailable' | 'unknown'; detail?: string }>>('/iter/models'),
  /** 预算估算:dry-run 一次(不写文件),拿 budget / 缺字段 / 拦截原因 */
  estimate: (body: { iter: string; values: Record<string, string>; issueId?: string; dir?: string; confirmBudget?: boolean }) =>
    req<{ missing: string[]; status: string; detail: string | null; budget: EvoBudget | null }>(`/iter/estimate`, { method: 'POST', body: JSON.stringify(body) }),
  instanceStatus: (issueId: string) => req<{ id: string | null; instancePath: string | null; modified: boolean }>(`/iter/instance/status?issueId=${enc(issueId)}`),
  settle: (issueId: string, name: string) => req<{ ok: boolean; id: string; path: string; message: string }>('/iter/instance/settle', { method: 'POST', body: JSON.stringify({ issueId, name }) }),
  stop: (runId: string) => req<{ ok: boolean; message: string }>(`/iter/run/${enc(runId)}/stop`, { method: 'POST', body: '{}' }),
  resume: (runId: string) => req<{ runId: string }>(`/iter/run/${enc(runId)}/resume`, { method: 'POST', body: '{}' }),
  /** hidden:跳过的噪音目录(各层 logs/.home、__pycache__ 等)里的文件数 */
  tree: (runId: string) => req<{ outDir: string | null; entries: IterFileEntry[]; truncated: boolean; hidden?: number }>(`/iter/run/${enc(runId)}/tree`),
  evoFinal: (runId: string) => req<EvoFinalView>(`/iter/run/${enc(runId)}/evo/final`),
  file: (runId: string, path: string) => req<{ text: string; truncated: boolean }>(`/iter/run/${enc(runId)}/file?path=${enc(path)}`),
  progress: (runId: string) => req<EvoProgress | null>(`/iter/run/${enc(runId)}/progress`),
  /** 单次运行逐节点进度(graph-interp 的 steps.jsonl 折叠);旧运行 / 非图运行 = null */
  steps: (runId: string) => req<RunSteps | null>(`/iter/run/${enc(runId)}/steps`),
  /** 这个对话里跑过的 iter 运行摘要(旧的在前) */
  runs: (issueId: string) => req<{ runs: RunSummary[] }>(`/iter/runs?issueId=${enc(issueId)}`),
  evoGen: (runId: string, gen: string) => req<EvoGenDetail>(`/iter/run/${enc(runId)}/evo/gen?gen=${enc(gen)}`),
  evolveSettle: (runId: string, name: string) =>
    req<{ ok: boolean; id: string; path: string; graphPath: string; gen: string; seed: string; message: string }>('/iter/evolve/settle', { method: 'POST', body: JSON.stringify({ runId, name }) }),
};

// 与 report-console/src/iter/steps.ts 同形
export type StepNodeState = 'pending' | 'running' | 'done' | 'failed';
export interface RunStepSub { id: string; state: StepNodeState; visits: number }
export interface RunStepNode {
  id: string; kind: string; state: StepNodeState; visits: number; lastRoute?: string;
  enteredAt?: number; exitedAt?: number; ms?: number; subs?: RunStepSub[]; subTrace?: string[];
}
export interface RunSteps { nodes: RunStepNode[]; current: string | null; ended: boolean; released?: boolean; terminal?: string; trace?: string[]; startedAt?: number; endedAt?: number }

/** 与 report-console/src/iter/runSummary.ts 同形 */
export interface RunSummary {
  runId: string; iter: string; status: IterRunRecord['status']; startedAt: string; endedAt?: string; reason?: string;
  score?: number | null; tokens?: number | null; wallSec?: number | null; final?: string | null; testScore?: number | null; image?: string;
}

export interface RunLogLine { stream: 'out' | 'err'; text: string }
export interface IterRunStream {
  lines: RunLogLine[];
  result: IterRunResult | null;
  code: number | null;
  /** 控制台重启过但进程仍在跑:服务端的说明(有它且未 done = 仍算运行中) */
  note?: string | null;
  done: boolean;
  connected: boolean;
  /** 连上过又断开、还没收到终态(EventSource 自动重连中) */
  dropped: boolean;
}

/** 订阅一次 iter run 的 SSE:重放缓冲 + 实时 log + 终态 result(镜像 useDecideStream 的连接方式)。 */
export function useIterRunStream(runId: string | null): IterRunStream {
  const [lines, setLines] = useState<RunLogLine[]>([]);
  const [result, setResult] = useState<IterRunResult | null>(null);
  const [code, setCode] = useState<number | null>(null);
  const [done, setDone] = useState(false);
  const [connected, setConnected] = useState(false);
  const [dropped, setDropped] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const buf = useRef<RunLogLine[]>([]);
  useEffect(() => {
    setLines([]); setResult(null); setCode(null); setDone(false); setConnected(false); setDropped(false); setNote(null);
    buf.current = [];
    if (!runId) return undefined;
    let ever = false; let finished = false;
    // 后台超过 5s 断开、回到前台重连(服务端整段重放):同一主机只有 6 条连接,别让后台标签页占着(见 decide.ts 同处)
    let es: EventSource | null = null;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let flushT: ReturnType<typeof setTimeout> | undefined;
    const close = (): void => { es?.close(); es = null; };
    const open = (): void => {
      if (es || finished) return;
      es = new EventSource(`${BASE}/iter/run/${enc(runId)}/stream`);
      wire(es);
    };
    function wire(es: EventSource): void {
      es.addEventListener('reset', () => { ever = true; setConnected(true); setDropped(false); buf.current = []; clearTimeout(flushT); flushT = undefined; setLines([]); });
      // 控制台重启过但进程仍在跑:服务端只发一条 note、不发 result;记下来给状态文案
      es.addEventListener('note', (ev) => { try { setNote((JSON.parse((ev as MessageEvent).data as string) as { note?: string }).note ?? null); } catch { /* ignore */ } });
      es.onmessage = (ev) => {
        try {
          const d = JSON.parse(ev.data as string) as { type?: string; stream?: 'out' | 'err'; text?: string };
          if (d.type === 'log' && d.text != null) {
            const line: RunLogLine = { stream: d.stream ?? 'out', text: d.text };
            // 重放时一次来上千行:攒 50ms 再落一次,别每行一次渲染 + 整段拷贝
            buf.current.push(line);
            if (!flushT) flushT = setTimeout(() => { flushT = undefined; setLines(buf.current.slice()); }, 50);
          }
        } catch { /* 忽略坏帧 */ }
      };
      es.addEventListener('result', (ev) => {
        try {
          const d = JSON.parse((ev as MessageEvent).data as string) as { code: number | null; result: IterRunResult | null };
          setResult(d.result); setCode(d.code);
        } catch { /* ignore */ }
        clearTimeout(flushT); flushT = undefined; setLines(buf.current.slice());
        setDone(true);
        finished = true; es.close();
      });
      es.onerror = () => { setConnected(false); if (ever) setDropped(true); };
    }
    const onVis = (): void => { clearTimeout(idle); if (document.hidden) idle = setTimeout(close, 5_000); else open(); };
    open();
    if (document.hidden) idle = setTimeout(close, 5_000);   // 后台打开的标签页一开始就是 hidden
    document.addEventListener('visibilitychange', onVis);
    return () => { clearTimeout(idle); clearTimeout(flushT); document.removeEventListener('visibilitychange', onVis); close(); };
  }, [runId]);
  return { lines, result, code, done, connected, dropped, note };
}
