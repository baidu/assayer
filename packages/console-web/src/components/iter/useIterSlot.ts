import { tr } from '../../i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { iterApi, useIterRunStream, type EvoProgress, type GraphView, type IterRunRecord, type IterRunStream, type IterShow, type RunSteps, type RunSummary } from '../../api/iter';
import type { TerminalKind } from './WorkflowGraph';
import { getSlotSnapshot, putSlotSnapshot, snapshotRunPart } from '../../lib/slotSnapshot';

// issue / 对话上的 iter 槽位(服务端持久化,reports/<id>/iter-slot.json):
// 载入了哪个 iter、字段值、最近一次运行。对话区上方的图与右栏「迭代」页签共用这一份;
// 智能体回填(iterinputs)落在服务端,这里 refresh() 拉回来。

export interface RunOpts { live: boolean; allowUngoverned: boolean }

export interface IterSlot {
  id: string | null;
  graph: GraphView | null;
  show: IterShow | null;
  values: Record<string, string>;
  setValue: (id: string, v: string) => void;
  /** 由对话(iterinputs)回填进来、人还没改过的字段(配置页标「对话回填」) */
  filledByChat: ReadonlySet<string>;
  error: string | null;
  runId: string | null;
  pipelineMsg: string | null;
  stream: IterRunStream;
  running: boolean;
  interrupted: boolean;
  terminal: TerminalKind;
  activeId: string | null;
  /** 控制台重启过但进程仍在跑时的说明 */
  note?: string | null;
  /** seed = 种子模式:服务端先 seed init 再载入 */
  load: (id: string, seed?: { artifact: string; goal: string }) => Promise<void>;
  unload: () => void;
  instanceStatus: () => Promise<boolean>;
  settle: (name: string) => Promise<void>;
  run: (opts: RunOpts) => Promise<void>;
  stop: () => Promise<void>;
  resume: () => Promise<void>;
  refresh: () => Promise<void>;
  /** 载入的是进化器(meta.role=evolve):运行走进化器,代条 / 代表读 progress */
  evolve: boolean;
  /** 这个对话跑过的 iter 运行(旧的在前) */
  runs: RunSummary[];
  /** 当前运行的控制台记录(开始 / 结束时间);流水线型或还没取到 = null */
  record: IterRunRecord | null;
  /** 进化进度快照(运行中 5s 轮询;不跑时取一次终态);非进化器 / 还没快照 = null */
  progress: EvoProgress | null;
  /** 单次运行逐节点进度(运行中 3s 轮询);进化器 / 流水线 / 旧运行 = null */
  steps: RunSteps | null;
  /** 当前运行的进度快照取到过(取到 null 也算);false = 还在等第一次,界面显示占位而不是「还没有终选」 */
  progressLoaded: boolean;
  /** 槽位里的 iter 是打开对话时从服务端恢复的(不是人这次点了「载入」) */
  restored: boolean;
  /** 槽位从服务端取回过一次(之前 id = null 只是「还不知道」) */
  slotLoaded: boolean;
}

export function useIterSlot(issueId: string): IterSlot {
  // 切回来过的对话先用页面内快照渲染(iter 卡片 / 代条立即出现),下面的 fetchSlot 再刷新覆盖
  const [snap0] = useState(() => getSlotSnapshot(issueId));
  const [id, setId] = useState<string | null>(snap0?.id ?? null);
  const [restored, setRestored] = useState(true);
  const [slotLoaded, setSlotLoaded] = useState(!!snap0);
  const [graph, setGraph] = useState<GraphView | null>(snap0?.graph ?? null);
  const [show, setShow] = useState<IterShow | null>(snap0?.show ?? null);
  const [values, setValues] = useState<Record<string, string>>(snap0?.values ?? {});
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(snap0?.runId ?? null);
  const [pipelineMsg, setPipelineMsg] = useState<string | null>(null);
  // 默认代码 iter 交给 S1 流水线跑,槽位记的 runId = issueId(不是真正的 iter-run id):
  // 它不走 iter-run 流(/api/iter/run/<id>/stream 会 400),进度看 S1 流水线那套(上方进度条 + 右栏 运行/进度/Diff)。
  const pipelineBacked = !!runId && runId === issueId;
  // 槽位接口带回的运行状态(只对同一个 runId 有效):运行流连上之前先用它判断跑没跑完
  const [slotRun, setSlotRun] = useState<{ runId: string; status: string } | null>(null);
  const stream = useIterRunStream(pipelineBacked ? null : runId);

  const touched = useRef(new Set<string>());          // 人在表单里改过的字段
  const [filled, setFilled] = useState<Set<string>>(new Set());
  const fetchSlot = useCallback(async (): Promise<void> => {
    try {
      const r = await iterApi.slot(issueId);
      setId(r.slot.id);
      // 人在表单里改过的字段以本地为准,其余以服务端为准(初值可能来自快照,不能盖住离开期间对话回填的值)
      setValues((v) => ({ ...r.slot.values, ...Object.fromEntries(Object.entries(v).filter(([k]) => touched.current.has(k))) }));
      setFilled(new Set(Object.keys(r.slot.values).filter((k) => !touched.current.has(k))));
      setRunId(r.slot.runId);
      setSlotRun(r.slot.runId && r.runStatus ? { runId: r.slot.runId, status: r.runStatus } : null);
      setSlotLoaded(true);
      if (r.slot.id) {
        // 新服务端随槽位带回图;旧服务端没有这个字段(或取图失败给 null)才单独再取一次
        setGraph(r.graph ?? await iterApi.graph(r.slot.id));
        setShow(r.iter);
      } else { setGraph(null); setShow(null); }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setSlotLoaded(true); }
  }, [issueId]);

  useEffect(() => { void fetchSlot(); }, [fetchSlot]);
  // 载入了 iter 但本地没 runId 时每 10s 看一眼槽位:别的标签页 / 刷新前点过启动、或本页的启动请求没等到响应,也能把 runId 捞回来显示进度
  useEffect(() => {
    if (!id || runId) return undefined;
    // 页面在后台时暂停(与 usePoll 一致)
    const t = setInterval(() => { if (!document.hidden) void fetchSlot(); }, 10_000);
    return () => clearInterval(t);
  }, [id, runId, fetchSlot]);

  /** seed(种子模式):服务端先 seed init(已存在复用)再载入;iter 在这之前还不存在,所以先 setSlot 再 show / graph */
  const load = useCallback(async (next: string, seed?: { artifact: string; goal: string }): Promise<void> => {
    setError(null); setPipelineMsg(null);
    try {
      if (seed) {
        setRestored(false);
        const r = await iterApi.setSlot(issueId, { id: next, seed });
        const info = await iterApi.show(next);
        const g = await iterApi.graph(next);
        setGraph(g); setId(next); setShow(info); setRunId(null);
        setPipelineMsg(r.seeded?.reused ? tr('Seed {0} already exists; reusing it (graph {1})', next, r.seeded.graphFile) : tr('Initialized artifact seed {0} from the goal (graph {1}); fill in the request to run, or load the evolver to evolve', next, r.seeded?.graphFile ?? ''));
        return;
      }
      setRestored(false);
      // 策略没实现的 iter(如 seed-min 的 graph-interp)载入也跑不了,挡在入口
      const info = await iterApi.show(next);
      if (info.loadable === false) { setError(tr('{0} cannot be loaded yet (iter strategy not implemented)', next)); return; }
      const g = await iterApi.graph(next);
      await iterApi.setSlot(issueId, { id: next });
      setGraph(g); setId(next); setShow(info); setRunId(null);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [issueId]);

  const unload = useCallback((): void => {
    void iterApi.setSlot(issueId, { id: null }).catch(() => undefined);
    setId(null); setGraph(null); setShow(null); setValues({}); setRunId(null); setError(null); setPipelineMsg(null);
  }, [issueId]);

  // 卸载前查实例核心配置是否改过:改过 → 问是否沉淀;没改 → 直接卸载
  const instanceStatus = useCallback(async (): Promise<boolean> => {
    try { return (await iterApi.instanceStatus(issueId)).modified; } catch { return false; }
  }, [issueId]);

  // 沉淀:把改过的实例存成 iters/<name>;后端已清槽位,这里同步清本地。失败抛给调用方(行内提示)
  const settle = useCallback(async (name: string): Promise<void> => {
    await iterApi.settle(issueId, name);
    setId(null); setGraph(null); setShow(null); setValues({}); setRunId(null); setError(null); setPipelineMsg(null);
  }, [issueId]);

  const setValue = useCallback((k: string, v: string): void => {
    touched.current.add(k); setFilled((f) => { const n = new Set(f); n.delete(k); return n; });
    setValues((vs) => ({ ...vs, [k]: v }));
  }, []);

  const starting = useRef(false);
  const run = useCallback(async (opts: RunOpts): Promise<void> => {
    if (!id || starting.current) return;   // 防连点一次点出好几个 run
    starting.current = true;
    setError(null); setPipelineMsg(null);
    try {
      const r = await iterApi.run({ iter: id, issueId, inputs: values, live: opts.live, allowUngoverned: opts.allowUngoverned, args: [] });
      if (r.pipeline) { setPipelineMsg(r.message ?? tr('Handed off to the code-fix pipeline (queue and progress are in the right pane\'s Run and Progress sections)')); setRunId(null); void fetchSlot(); }
      else if (r.runId) setRunId(r.runId);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { starting.current = false; }
  }, [id, issueId, values, fetchSlot]);

  const stop = useCallback(async (): Promise<void> => {
    if (!runId) return;
    try { await iterApi.stop(runId); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [runId]);

  const resume = useCallback(async (): Promise<void> => {
    if (!runId) return;
    setError(null);
    // 续跑沿用原 runId:先丢掉「已结束」的槽位状态,否则会一直判成没在跑
    try { setSlotRun(null); setRunId((await iterApi.resume(runId)).runId ?? null); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, [runId]);

  // 跑完的运行:流的 result 事件要几百毫秒才到,这之前按槽位带回的状态算,不先闪一下「运行中」
  const knownEnded = !!slotRun && slotRun.runId === runId && slotRun.status !== 'running';
  const running = !!runId && !pipelineBacked && !stream.done && !knownEnded;
  // 这个对话跑过的运行(对话里的运行卡片、右栏「第 k 次」):换了 runId、开跑 / 跑完时取一次;卸载 iter 后照样有
  // 先用上次存下的(几百字节):对话里的运行卡片随第一帧出现,不在对话画好后再插进来把内容顶下去(实测布局位移 0.15)
  const runsKey = `assayer-iter-runs:${issueId}`;
  const [runs, setRuns] = useState<RunSummary[]>(() => { try { return JSON.parse(localStorage.getItem(runsKey) ?? '[]') as RunSummary[]; } catch { return []; } });
  useEffect(() => {
    let alive = true;
    iterApi.runs(issueId).then((r) => {
      if (!alive) return;
      setRuns(r.runs);
      try { if (r.runs.length) localStorage.setItem(runsKey, JSON.stringify(r.runs)); else localStorage.removeItem(runsKey); } catch { /* 满了就算了 */ }
    }, () => undefined);
    return () => { alive = false; };
  }, [issueId, runId, running]);
  // 运行记录(开始 / 结束时间,给活动条算用时):换了 runId、或跑完时取一次
  const [record, setRecord] = useState<IterRunRecord | null>(null);
  useEffect(() => {
    if (!runId || pipelineBacked) { setRecord(null); return undefined; }
    let alive = true;
    iterApi.status(runId).then((r) => { if (alive) setRecord(r); }, () => undefined);
    return () => { alive = false; };
  }, [runId, pipelineBacked, running]);
  const evolve = show?.role === 'evolve';
  const [progress, setProgress] = useState<EvoProgress | null>(() => snapshotRunPart(issueId, snap0?.runId ?? null, 'progress'));
  const [progressFor, setProgressFor] = useState<string | null>(() => (snapshotRunPart(issueId, snap0?.runId ?? null, 'progress') ? snap0?.runId ?? null : null));
  // 换了运行才清空(只是 running 变了不清,否则跑完那一刻终选会先消失再出现)
  const progressRun = useRef<string | null>(snap0?.runId ?? null);
  useEffect(() => {
    if (progressRun.current !== runId) {
      progressRun.current = runId;
      const s = snapshotRunPart(issueId, runId, 'progress');
      setProgress(s); setProgressFor(s ? runId : null);
    }
    if (!evolve || !runId) return undefined;
    let alive = true;
    const tick = (): void => { iterApi.progress(runId).then((p) => { if (alive) { setProgress(p); setProgressFor(runId); } }).catch(() => { if (alive) setProgressFor(runId); }); };
    tick();
    const t = running ? setInterval(tick, 5000) : null;
    return () => { alive = false; if (t) clearInterval(t); };
  }, [evolve, runId, running, issueId]);
  // 单次运行(非进化器、非流水线)的逐节点进度:运行中 3s 拉一次 steps.jsonl 的折叠,结束后再拉一次定格
  const [steps, setSteps] = useState<RunSteps | null>(() => snapshotRunPart(issueId, snap0?.runId ?? null, 'steps'));
  useEffect(() => {
    setSteps(snapshotRunPart(issueId, runId, 'steps'));
    if (evolve || !runId || pipelineBacked) return undefined;
    let alive = true;
    const tick = (): void => { if (!document.hidden) iterApi.steps(runId).then((s) => { if (alive) setSteps(s); }).catch(() => undefined); };
    tick();
    const t = running ? setInterval(tick, 3000) : null;
    return () => { alive = false; if (t) clearInterval(t); };
  }, [evolve, runId, pipelineBacked, running, issueId]);
  // 状态变了就写回快照(卸载 iter 时 id=null,快照随之删除)
  // 槽位取回之前不写:否则页面里组件重挂载时拿到一份「id = null」的快照,当成「没有 iter」(条带占位先消失、再出现)
  useEffect(() => {
    if (!slotLoaded) return;
    putSlotSnapshot(issueId, { id, graph, show, values, runId, progress, steps });
  }, [issueId, id, graph, show, values, runId, progress, steps, slotLoaded]);
  // 流的 result 到之前,终态先按槽位带回的状态算(条带不先闪「在右栏配置后启动」)
  const status = stream.result?.status ?? (!stream.done && knownEnded ? slotRun!.status as NonNullable<typeof stream.result>['status'] : undefined);
  const bad = status === 'failed' || status === 'blocked' || status === 'interrupted';
  const interrupted = !!runId && (stream.done ? bad || (!stream.result && stream.code !== 0) : knownEnded && bad);
  const terminal: TerminalKind = status === 'done' ? 'done' : interrupted ? (status === 'blocked' ? 'blocked' : 'failed') : null;
  const activeId = useMemo(() => (steps?.current ?? (running || terminal ? graph?.nodes[0]?.id ?? null : null)), [steps, running, terminal, graph]);

  return { id, graph, show, values, setValue, filledByChat: filled, error, runId, pipelineMsg, stream, running, interrupted, terminal, activeId, load, unload, instanceStatus, settle, run, stop, resume, refresh: fetchSlot, evolve, progress, steps, progressLoaded: !evolve || !runId || progressFor === runId, restored, slotLoaded, note: stream.note, record: record && record.runId === runId ? record : null, runs };
}
