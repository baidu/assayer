import { tr, iterTitle, translateLabel, useLanguage } from '../../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { IconChevron } from '../icons';
import { ConnLost } from '../ui';
import { LoopStrip } from '../workspace/LoopStrip';
import type { GraphView, RunSteps } from '../../api/iter';
import type { LoopSeg, LoopStep, StepState } from '../../lib/loop';
import type { IterSlot } from './useIterSlot';
import { evoSteps } from '../../lib/evo';
import { runStepsToLoop } from '../../lib/runSteps';
import { activityLine, fmtElapsed } from '../../lib/activity';
import { gapText, stepWindow, type WinNode } from '../../lib/stepWindow';

// 对话区上方的过程展示:默认一行活动条(在做什么 · 第几步 / 第几代 · 已用多久),展开是横排步骤条(LoopStrip)。
// 图复杂时步骤条只画当前附近(按实际执行顺序取最近跑过的 + 当前 + 可能的下一步,含退回的回边),其余折成省略段。
// 步骤来自后端 iterLoopSteps(iter):内环图丰富(默认代码管线 分析→修改→测试→复核)就用图;
// 否则(gepa 这类算法,迭代在 optimizer)就摊成外环进化循环(选亲代→变异→评测→接受→归档)。
// 单次图运行有逐节点进度(产物目录 steps.jsonl)时按真实节点逐个着色;没有时整条按运行状态统一着色。

// 卸载控件:先查实例核心配置是否改过。没改 → 直接卸载;改过 → 行内两步(沉淀为模版 / 直接卸载),
// 选沉淀再出名字输入(webview 里不用原生 confirm/prompt)。
function UnloadControl({ iter, disabled }: { iter: IterSlot; disabled?: boolean }): JSX.Element {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'naming'>('idle');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const start = async (): Promise<void> => {
    setErr(null); setBusy(true);
    try { if (await iter.instanceStatus()) setPhase('confirm'); else iter.unload(); }
    finally { setBusy(false); }
  };
  const save = async (): Promise<void> => {
    setErr(null); setBusy(true);
    try { await iter.settle(name.trim()); setPhase('idle'); setName(''); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  if (phase === 'idle') {
    return <button type="button" className="btn ghost xs" onClick={() => void start()} disabled={disabled || busy}
      title={disabled ? tr('Cannot unload while running; stop it first') : tr('Unloading returns you to plain chat')}>{tr('Unload')}</button>;
  }
  if (phase === 'confirm') {
    return (
      <span className="iter-unload-ask">
        <span>{tr('This instance has been modified and will be lost unless saved:')}</span>
        <button type="button" className="btn xs" onClick={() => setPhase('naming')}>{tr('Save as template')}</button>
        <button type="button" className="btn ghost xs" onClick={iter.unload}>{tr('Unload anyway')}</button>
        <button type="button" className="btn ghost xs" onClick={() => setPhase('idle')}>{tr('Cancel')}</button>
      </span>
    );
  }
  return (
    <span className="iter-unload-ask">
      <input className="iter-name-input" placeholder={tr('New template name (kebab-case)')} value={name}
        onChange={(e) => setName(e.target.value)} disabled={busy} />
      <button type="button" className="btn xs" onClick={() => void save()} disabled={busy || !name.trim()}>{tr('Save')}</button>
      <button type="button" className="btn ghost xs" onClick={() => { setPhase('idle'); setName(''); setErr(null); }} disabled={busy}>{tr('Cancel')}</button>
      {err ? <span className="iter-err inline">{err}</span> : null}
    </span>
  );
}

const segState = (st: string): LoopSeg['state'] => (st === 'done' ? 'done' : st === 'running' ? 'running' : st === 'failed' ? 'failed' : '');
const NEXT_NOTE = { forward: 'Next step', back: 'Returns here on failure' } as const;

/** 窗口化后的步骤条:省略段画成一格(已完成 / 未开始),当前节点的子步骤超过阈值也开窗口 */
function windowedRunSteps(s: RunSteps, graph: GraphView | null, all: boolean): { steps: LoopStep[]; folded: boolean } {
  const top = graph?.edges.filter((e) => e.from === s.current) ?? [];
  const outs = top.map((e) => ({ to: e.to, back: e.kind === 'backTo' || e.kind === 'retry' || e.kind === 'return' }));
  const win = all ? s.nodes.map((n) => ({ t: 'node' as const, node: n })) : stepWindow(s.nodes, s.trace ?? [], s.current, outs);
  const base = new Map(runStepsToLoop(s).map((x) => [String(x.id), x]));
  const steps = win.map((w, i): LoopStep => {
    if (w.t === 'gap') return { id: `gap-${i}` as LoopStep['id'], label: gapText(w), state: w.pending ? 'pending' : 'done', note: w.ids.join(' · ').slice(0, 60) };
    const n = w.node; const b = base.get(n.id)!;
    const note = [b.note, n.ms ? fmtElapsed(n.ms) : '', 'next' in w && w.next ? translateLabel(NEXT_NOTE[w.next]) : ''].filter(Boolean).join(' · ');
    let segs: LoopSeg[] | undefined;
    if (n.subs?.length && (n.state === 'running' || n.state === 'failed')) {
      const subOuts = graph?.edges.filter((e) => e.from === n.subTrace?.at(-1)).map((e) => ({ to: e.to, back: e.kind === 'backTo' || e.kind === 'retry' })) ?? [];
      const sw = all ? n.subs.map((x) => ({ t: 'node' as const, node: x })) : stepWindow(n.subs, n.subTrace ?? [], n.state === 'running' ? n.subTrace?.at(-1) ?? null : null, subOuts);
      segs = sw.map((x) => (x.t === 'gap' ? { label: gapText(x), state: x.pending ? '' : 'done' } : { label: `${x.node.id}${x.node.visits > 1 ? ` ×${x.node.visits}` : ''}`, state: segState(x.node.state) }));
    }
    return { ...b, note, ...(segs ? { segs, segTitle: tr('{0} sub-steps ({1})', n.id, n.subs!.length) } : {}) };
  });
  return { steps, folded: win.some((w) => w.t === 'gap') };
}

/** 进化器的代条:代数多了同样按「最近跑过的 + 当前 + 下一个」开窗口 */
function windowedLoop(st: LoopStep[], all: boolean): { steps: LoopStep[]; folded: boolean } {
  if (all) return { steps: st, folded: false };
  const nodes = st.map((x) => ({ id: String(x.id), state: (x.state === 'stopped' ? 'failed' : x.state) as WinNode['state'], visits: x.state === 'pending' ? 0 : 1, step: x }));
  const cur = nodes.find((n) => n.state === 'running')?.id ?? null;
  const trace = nodes.filter((n) => n.state === 'done' || n.state === 'failed' || n.state === 'running').map((n) => n.id);
  const ci = nodes.findIndex((n) => n.id === cur);
  const outs = ci >= 0 && nodes[ci + 1] ? [{ to: nodes[ci + 1]!.id }] : [];
  const win = stepWindow(nodes, trace, cur, outs);
  return {
    steps: win.map((w, i) => (w.t === 'gap' ? { id: `gap-${i}` as LoopStep['id'], label: gapText(w), state: w.pending ? 'pending' : 'done', note: '' } : w.node.step)),
    folded: win.some((w) => w.t === 'gap'),
  };
}

const openKey = (iter: IterSlot): string => `assayer-iter-strip-open:${iter.runId ?? iter.id ?? ''}`;

/** 每秒刷新一次(只在 on 时),活动条的「已用」跟着走 */
function useTick(on: boolean): void {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return undefined;
    const t = window.setInterval(() => set((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [on]);
}

export function IterStrip({ iter, pipelineBacked }: { iter: IterSlot; pipelineBacked?: boolean }): JSX.Element | null {
  // 展开 / 收起按这次运行记住;没记过时运行中默认展开、其余收起;跑完自动收起成一行
  const [open, setOpen] = useState<boolean>(() => { try { const v = sessionStorage.getItem(openKey(iter)); return v === null ? iter.running : v === '1'; } catch { return iter.running; } });
  const [showAll, setShowAll] = useState(false);
  const flip = (): void => setOpen((o) => { try { sessionStorage.setItem(openKey(iter), o ? '0' : '1'); } catch { /* ignore */ } return !o; });
  const wasRunning = useRef(iter.running);
  useEffect(() => {
    if (wasRunning.current && !iter.running) setOpen(false);
    if (!wasRunning.current && iter.running) setOpen(true);
    wasRunning.current = iter.running;
  }, [iter.running]);
  useTick(iter.running);
  const language = useLanguage();
  const view = useMemo<{ steps: LoopStep[]; folded: boolean }>(() => {
    // 进化器:代条(gen-0 … gen-N + 终选)来自进度快照;没快照 = 不画条
    if (iter.evolve) return windowedLoop(evoSteps(iter.progress, iter.running), showAll);
    // 单次运行有逐节点进度(steps.jsonl):用真实图节点、各自状态与用时;图大时只画当前附近
    if (iter.steps?.nodes.length) return windowedRunSteps(iter.steps, iter.graph, showAll);
    const loop = iter.show?.loop;
    if (!loop?.length) return { steps: [], folded: false };
    const base: StepState = iter.running ? 'running' : iter.terminal === 'done' ? 'done' : iter.interrupted ? 'failed' : 'pending';
    // 逐节点着色(与流水线条一致):运行中只有当前节点转圈、其余未开始;完成后全部打勾;中断在当前节点标红
    const nodeState = (id: string): StepState => base === 'done' ? 'done' : base === 'running' ? (id === iter.activeId ? 'running' : 'pending') : base === 'failed' ? (id === iter.activeId ? 'failed' : 'pending') : 'pending';
    const segSt = base === 'done' ? 'done' : base === 'running' ? 'running' : '';
    return windowedLoop(loop.map((s) => ({
      id: s.id as LoopStep['id'],
      label: s.label,
      state: nodeState(String(s.id)),
      note: s.note ?? '',
      ...(s.segs?.length ? { segs: s.segs.map((g) => ({ label: g, state: segSt as 'done' | 'running' | '' })), segTitle: tr('{0} sub-stages', s.label) } : {}),
    })), showAll);
  }, [iter.show, iter.running, iter.terminal, iter.interrupted, iter.evolve, iter.progress, iter.activeId, iter.steps, iter.graph, showAll, language]);
  if (!iter.id) return null;
  const title = iter.show ? iterTitle(iter.show) : iter.id ?? '';   // 显示人话名字(如 Touchstone v1),id 放 title 属性备查
  // 默认代码 iter 交给 S1 流水线跑(runId=issueId):真实逐阶段进度已在上方流水线进度条显示,
  // 这里只保留「已载入 X · 卸载」一行,不再画一条按运行态统一着色的重复 loop(那条还不如上面准)。
  if (pipelineBacked) {
    return (
      <section className="iter-strip" aria-label={tr('Loaded iter')}>
        <div className="iter-strip-head">
          <span>{tr('Loaded')} <b title={iter.id}>{title}</b> {tr('· see progress in the pipeline above')}</span>
          <span className="spacer" />
          <UnloadControl iter={iter} />
        </div>
        {iter.error ? <div className="iter-err">{iter.error}</div> : null}
      </section>
    );
  }
  const act = activityLine({
    evolve: iter.evolve, running: iter.running, restarted: !!iter.note, terminal: iter.terminal ?? null, interrupted: iter.interrupted,
    planned: iter.stream.result?.status === 'planned', progress: iter.progress, steps: iter.steps,
    startedAt: iter.record ? Date.parse(iter.record.startedAt) : null, endedAt: iter.record?.endedAt ? Date.parse(iter.record.endedAt) : null,
  });
  const steps = view.steps;
  return (
    <section className={`iter-strip ${act.state}`} aria-label={tr('iter process')}>
      <div className="iter-strip-head">
        <button type="button" className="icon-btn" onClick={flip} aria-expanded={open} title={open ? tr('Collapse steps') : tr('Expand steps')} disabled={!steps.length}>
          <IconChevron size={12} className={open ? 'chev open' : 'chev'} />
        </button>
        <i className={`dot ${act.state === 'running' ? 'run' : act.state === 'done' ? 'ok' : act.state === 'failed' ? 'bad' : 'mut'}`} aria-hidden="true" />
        <span className="iter-act" role="status"><b title={iter.id}>{title}</b> · {act.text}</span>
        <span className="spacer" />
        {iter.running ? <button type="button" className="btn ghost danger xs" onClick={() => void iter.stop()}>{tr('Stop')}</button> : null}
        <UnloadControl iter={iter} disabled={iter.running} />
      </div>
      {iter.error ? <div className="iter-err">{iter.error}</div> : null}
      <ConnLost dropped={iter.running && iter.stream.dropped} what={tr('run log connection')} />
      {open && steps.length ? (
        <div className="iter-strip-body">
          <LoopStrip steps={steps} />
          {view.folded || showAll ? (
            <button type="button" className="btn ghost xs iter-strip-all" onClick={() => setShowAll((x) => !x)}>{showAll ? tr('Show only nearby steps') : tr('Show all steps')}</button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
