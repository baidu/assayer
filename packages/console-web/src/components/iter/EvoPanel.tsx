import { tr, translateLabel } from '../../i18n';
import { useEffect, useMemo, useState } from 'react';
import { iterApi, type EvoGenDetail, type EvoGraphNode, type EvoProgress, type EvoProgressGen } from '../../api/iter';
import { DiffView } from '../DiffView';
import { Alert, Empty, KV, Pill, Segmented, Skeleton } from '../ui';
import { bandOf, foldGraph, fmtDelta, GEN_LABEL, PHASE_LABEL, type GraphRow } from '../../lib/evo';

// 右栏「迭代」页签里的进化面板:代表 + 当前代摘要 + 代详情(改动 / 分析 / 决策)+ 固化。
// 全部从 progress.json 与 GET …/evo/gen 来;不在前端攒状态。不用原生弹窗:固化走行内两步。

const fmtTok = (t: number | null): string => (t == null ? '—' : t >= 1e6 ? `${(t / 1e6).toFixed(1)}M` : `${Math.round(t / 1e3)}k`);
const STATUS_PILL: Record<EvoProgressGen['status'], { tone: 'ok' | 'bad' | 'run'; text: string }> = {
  evaluated: { tone: 'ok', text: 'Accepted' }, rejected: { tone: 'bad', text: 'Rejected' }, running: { tone: 'run', text: 'Running' },
};
const OUTCOME_TONE: Record<string, 'ok' | 'bad' | 'warn' | 'info'> = { D: 'ok', M: 'bad', B: 'warn', b: 'warn', X: 'info' };
const OUTCOME_TEXT: Record<string, string> = { D: 'Delivered', M: 'False accept', B: 'Blocked', b: 'False block', X: 'Error' };

// ── 折叠图:竖向单列,改 / 加 / 删高亮,未改段折成一条;点击折叠行展开 ──
function EvoGraph({ nodes, expanded, onToggle }: { nodes: EvoGraphNode[]; expanded: ReadonlySet<string>; onToggle: (path: string) => void }): JSX.Element {
  const rows = useMemo<GraphRow[]>(() => foldGraph(nodes, expanded), [nodes, expanded]);
  const W = 300, X = 12, ROW = 44, FOLD = 26, GAP = 14;
  let y = 8;
  const placed = rows.map((r) => { const h = r.kind === 'fold' ? FOLD : ROW; const top = y; y += h + GAP; return { r, top, h }; });
  const byPath = new Map(nodes.map((n) => [n.path, n]));
  const edgeColor = (from: string): { stroke: string; dash?: string } => {
    const f = byPath.get(from);
    return f?.state === 'removed' ? { stroke: '#ef4444', dash: '5 4' } : { stroke: '#94a3b8' };
  };
  const cx = X + 140;
  return (
    <svg className="wf-svg evo-graph" width={W} height={y + 4} viewBox={`0 0 ${W} ${y + 4}`} role="img" aria-label={tr('iter graph for this generation (unchanged sections collapsed)')}>
      <defs><marker id="evo-arr" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto"><path d="M0,0 L8,3 L0,6 Z" fill="#94a3b8" /></marker></defs>
      {placed.map((p, i) => {
        const prev = placed[i - 1];
        if (!prev) return null;
        // 上一行最后一个节点 → 这一行第一个节点(没有显式边也画一条:竖向流就是执行顺序)
        const pr: GraphRow = prev.r;
        const from: string = pr.kind === 'fold' ? pr.nodes[pr.nodes.length - 1]!.path : pr.node.path;
        const c = edgeColor(from);
        return <path key={`e${i}`} d={`M${cx},${prev.top + prev.h} L${cx},${p.top}`} stroke={c.stroke} strokeDasharray={c.dash} fill="none" markerEnd="url(#evo-arr)" />;
      })}
      {placed.map((p) => {
        const r: GraphRow = p.r;
        if (r.kind === 'fold') {
          const open = (): void => onToggle(r.nodes[0]!.path);
          return (
            <g key={r.key} className="evo-fold" onClick={open} role="button" tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') open(); }}
              aria-label={tr('Expand {0} unchanged nodes', r.nodes.length)}>
              <rect x={X} y={p.top} width={W - 2 * X} height={p.h} rx={6} fill="transparent" stroke="#cbd5e1" strokeDasharray="3 3" />
              <text x={X + 10} y={p.top + 17} className="evo-fold-text">⋯ {r.nodes.length} {tr('unchanged nodes (')}{r.first} → … → {r.last}{tr(') ▸ expand')}</text>
            </g>
          );
        }
        const st = r.node.state;
        const color = st === 'changed' ? '#6366f1' : st === 'added' ? '#10b981' : '#94a3b8';
        return (
          <g key={r.node.path} className={`evo-node ${st}`}>
            <rect x={X} y={p.top} width={W - 2 * X} height={p.h} rx={8} fill="var(--surface, #fff)"
              stroke={st === 'unchanged' ? '#cbd5e1' : color}
              strokeWidth={st === 'unchanged' ? 1.5 : 3} strokeDasharray={st === 'removed' ? '5 4' : undefined} opacity={st === 'removed' ? 0.7 : 1} />
            {st !== 'unchanged' ? <rect x={X} y={p.top} width={6} height={p.h} rx={3} fill={color} /> : null}
            <text x={X + 14} y={p.top + 18} className="wf-node-id">{r.node.id}
              {st !== 'unchanged' ? <tspan className="evo-state" dx={6}>{st === 'changed' ? tr('✎ Changed') : st === 'added' ? tr('+ Added') : tr('− Removed')}</tspan> : null}</text>
            <text x={X + 14} y={p.top + 34} className="wf-node-sub">{[r.node.kind, r.node.detail, r.node.parent ? tr('under {0}', r.node.parent) : ''].filter(Boolean).join(' · ')}</text>
          </g>
        );
      })}
    </svg>
  );
}

// ── 代详情三段 ──
type Tab = 'change' | 'analysis' | 'decision';

function ChangeTab({ d }: { d: EvoGenDetail }): JSX.Element {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (path: string): void => setExpanded((s) => { const n = new Set(s); if (n.has(path)) n.delete(path); else n.add(path); for (const x of s) if (x !== path) n.delete(x); return n; });
  const g = d.graph;
  return (
    <div className="stack">
      {d.actualMismatch ? <Alert tone="info">{tr('The host reported {0} changed nodes. The graph shows {1}. Use the graph diff.', d.actual?.nodes.length ?? 0, g ? g.changed.length + g.added.length : 0)}</Alert> : null}
      {g ? (
        <>
          <div className="note">{tr('Changed')} {g.changed.length} {tr('· added')} {g.added.length} {tr('· removed')} {g.removed.length} {tr('(whole graph')} {g.total} {tr('nodes; unchanged sections are collapsed)')}</div>
          <EvoGraph nodes={g.nodes} expanded={expanded} onToggle={toggle} />
        </>
      ) : <Empty>{tr('This generation has no graph yet.')}</Empty>}
      {d.diff ? <><div className="panel-h">{tr('Changes in this generation vs parent')}</div><DiffView text={d.diff} /></> : <div className="note">{d.parent ? tr('No diff (or the system has no diff command)') : tr('gen-0 is the seed and has no parent')}</div>}
    </div>
  );
}

function AnalysisTab({ d }: { d: EvoGenDetail }): JSX.Element {
  const [notesOpen, setNotesOpen] = useState(false);
  const cost = d.costAnalysis;
  const hasScore = !!d.eval?.cases.some((c) => c.score != null);   // 制品 topic 才有判官分列
  return (
    <div className="stack">
      {d.eval ? (
        <>
          <KV rows={[[<span title={tr('fit / delivered / false accept')}>{tr('Fitness / delivered / false accept')}</span>, tr('{0} / {1} / {2} (mean over {3} runs)', d.eval.fitness, d.eval.delivered, d.eval.misrelease, d.eval.runs)]]} />
          <div className="panel-h">{tr('Per-task outcome')}</div>
          {hasScore ? <div className="note">{tr('Judge score = the host judge\'s 0–1 score (averaged over runs); fitness = mean score − number of false accepts.')}</div> : null}
          <table className="evo-table"><thead><tr><th>{tr('Task')}</th><th>{tr('Outcome')}</th>{hasScore ? <th>{tr('Judge score')}</th> : null}<th>token</th><th>{tr('Wall time')}</th></tr></thead>
            <tbody>{d.eval.cases.map((c) => (
              <tr key={c.id}><td title={c.id}>{c.id.length > 22 ? `${c.id.slice(0, 20)}…` : c.id}</td>
                <td>{c.outcomes.length ? c.outcomes.map((o, i) => <Pill key={i} tone={OUTCOME_TONE[o] ?? 'info'}>{translateLabel(OUTCOME_TEXT[o] ?? o)}</Pill>) : <span className="note">—</span>}</td>
                {hasScore ? <td className="mono">{c.score != null ? c.score.toFixed(2) : '—'}</td> : null}
                <td className="mono">{fmtTok(c.tokens)}</td><td className="mono">{c.wallSec != null ? `${Math.round(c.wallSec)}s` : '—'}</td></tr>
            ))}</tbody></table>
        </>
      ) : <Empty>{tr('This generation has no eval results yet.')}</Empty>}
      {cost ? (
        <>
          <div className="panel-h">{tr('Cost analysis (parent')} {cost.parent ?? '?'}{tr(', top 3 cases by cost)')}</div>
          {cost.items?.length ? <ul className="evo-list">{cost.items.map((it) => <li key={it.id}><b>{it.id}</b>:{it.where ?? ''}{it.why ? ` — ${it.why}` : ''}{it.rootCause ? <span className="note">{tr('Root cause:')} {it.rootCause}</span> : null}</li>)}</ul> : <div className="note">{tr('Not provided by the evolver')}</div>}
          {cost.missing?.length ? <Alert tone="info">{tr('Incomplete: missing')} {cost.missing.join('; ')}</Alert> : null}
        </>
      ) : null}
      {d.goldAudit ? (
        <>
          <div className="panel-h" title={tr('gold gate audit')}>{tr('Gate audit against the gold patch (round')} {d.goldAudit.round} {tr('· tests used:')} {d.goldAudit.tests ?? 'base'})</div>
          <div>{d.goldAudit.blocked.length ? <>{tr('False blocks:')} {d.goldAudit.blocked.length} {tr('cases:')} {d.goldAudit.blocked.join(', ')}</> : tr('No false blocks')}</div>
          {d.goldResponse ? <div className="note" title={tr('Resumer response')}>{tr('Evolver\'s explanation:')} {String(d.goldResponse.decision ?? '—')}({String(d.goldResponse.reason ?? '')}){d.goldResponse.missing ? ' ' + tr('· No response') : ''}{d.goldResponse.mismatch ? ` · ${String(d.goldResponse.mismatch)}` : ''}</div> : null}
        </>
      ) : null}
      {d.notes ? (
        <>
          <button type="button" className="link-btn note" onClick={() => setNotesOpen((o) => !o)}>{notesOpen ? tr('▾ Collapse') : tr('▸ Expand')} {tr('evolver\'s analysis notes')}</button>
          {notesOpen ? <pre className="run-log evo-notes">{d.notes}</pre> : null}
        </>
      ) : null}
    </div>
  );
}

function DecisionTab({ d, defaultParent }: { d: EvoGenDetail; defaultParent?: string | null }): JSX.Element {
  const p = d.proposal as Record<string, unknown> | null;
  const s = (v: unknown): string => (v == null ? '—' : typeof v === 'string' ? v : JSON.stringify(v));
  return (
    <div className="stack">
      <KV rows={[
        [tr('Parent selection'), <>{s(p?.parent)}{p?.parent && defaultParent && p.parent !== defaultParent ? <Pill tone="warn">{tr('Evolver override (default')} {defaultParent})</Pill> : null}</>],
        [tr('Status'), `${translateLabel(STATUS_PILL[d.status].text)}${d.reason ? ` · ${d.reason}` : ''}`],
        [tr('Actual changes'), d.actual ? tr('{0} nodes · {1} files', d.actual.nodes.length, d.actual.files.length) : '—'],
      ]} />
      <div className="panel-h">{tr('Proposal')}</div>
      <div className="evo-prose">{s(p?.change)}</div>
      {p?.expected ? <><div className="note">{tr('Expected outcome')}</div><div className="evo-prose">{s(p.expected)}</div></> : null}
      {p?.precheck ? <><div className="panel-h" title={tr('Precheck / derivation check / lint')}>{tr('Precheck and rule checks')}</div><pre className="run-log">{s(p.precheck)}</pre></> : null}
      {p?.verdict || p?.recheck ? <><div className="panel-h">{tr('Acceptance verdict')}</div><pre className="run-log">{s(p.verdict ?? p.recheck)}</pre></> : null}
      {d.costAnalysis ? <div className="note">{tr('Review:')} {d.costAnalysis.incomplete ? tr('Cost analysis incomplete; host has asked for details') : tr('Cost analysis complete')}</div> : null}
    </div>
  );
}

// 已入档的代(evaluated / rejected)的详情:runId + gen → 最近一次拿到的结果;只做首屏占位,每次仍会重新请求
const genDetailCache = new Map<string, EvoGenDetail>();

// ── 面板 ──
/** part:final = 只画终选 / test 分数 / 固化(右栏「结果」段);gens = 只画代表与代详情(「过程」段) */
export function EvoPanel({ runId, progress, running, defaultParent, part, loading }: { runId: string; progress: EvoProgress | null; running: boolean; defaultParent?: string | null; part: 'final' | 'gens'; loading?: boolean }): JSX.Element {
  const gens = progress?.gens ?? [];
  const follow = progress?.gen ?? null;
  const [sel, setSel] = useState<string | null>(null);
  const selected = sel ?? (running && follow ? follow : (progress?.final ?? gens.filter((g) => g.status !== 'running').at(-1)?.gen ?? follow));
  const [tab, setTab] = useState<Tab>(running ? 'analysis' : 'change');
  const [detail, setDetail] = useState<EvoGenDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // 运行中读代详情可能撞上写入瞬间(候选刚建目录):不把这种瞬时错误钉在面板上,3 秒后自动重试
  const [tick, setTick] = useState(0);
  useEffect(() => {
    // 结果段只画终选卡,不用代详情(evogen 冷启动要 1–2 秒)
    if (!selected || part === 'final') { setDetail(null); return; }
    let alive = true; setErr(null);
    // 先显示页面内缓存(切回来 / 在代之间来回点不再等),同时照旧请求一次覆盖
    const key = `${runId}\u0000${selected}`;
    const hit = genDetailCache.get(key);
    if (hit) setDetail(hit);
    iterApi.evoGen(runId, selected).then((d) => {
      if (d.status !== 'running') { genDetailCache.delete(key); genDetailCache.set(key, d); while (genDetailCache.size > 200) genDetailCache.delete(genDetailCache.keys().next().value as string); }
      if (alive) setDetail(d);
    }, (e: unknown) => {
      if (!alive) return;
      setErr(e instanceof Error ? e.message : String(e));
      if (running) setTimeout(() => { if (alive) setTick((t) => t + 1); }, 3000);
    });
    return () => { alive = false; };
  }, [runId, selected, running, progress?.phase, progress?.cases?.done, tick, part]);
  useEffect(() => { if (running) setTab((t) => (t === 'change' ? 'analysis' : t)); }, [running]);

  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [settleMsg, setSettleMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const settle = async (): Promise<void> => {
    setErr(null); setBusy(true);
    try { const r = await iterApi.evolveSettle(runId, name.trim()); setSettleMsg({ ok: true, text: r.message }); setNaming(false); }
    catch (e) { setSettleMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    finally { setBusy(false); }
  };

  const cur = running && progress && selected === progress.gen ? progress : null;
  const rows: EvoProgressGen[] = cur && !gens.some((g) => g.gen === cur.gen)
    ? [...gens, { gen: cur.gen, parent: null, status: 'running', fit: null, delta: null, nodes: 0, tok: null, min: null, iterRel: null }] : gens;

  // 进度快照还没取到:占位,别先闪一句「还没有终选」/「还没写进度快照」
  if (loading && !progress) return <Skeleton lines={part === 'final' ? 2 : 4} />;
  if (part === 'final') {
    if (!progress?.final || running) return <Empty>{running ? tr('Evolution is still running; results will show here once the final pick is ready.') : progress?.phase === 'done' ? tr('This evolution run has no final pick.') : tr('No final pick yet.')}</Empty>;
  }
  return (
    <div className="stack">
      {part === 'gens' ? <div className="panel-h">{tr('Evolution · generations')}{progress?.maxGens != null ? ' ' + tr('(up to {0} generations)', progress.maxGens) : ''}{progress?.budget ? <span className="note" title={tr('Budget estimate = generations × train tasks × sessions per task (production + judge)')}> {tr('· budget ≈')} {progress.budget.sessions} {tr('sessions (')}{progress.budget.gens} {tr('generations ×')} {progress.budget.train} {tr('cases ×')} {progress.budget.sessionsPerCase})</span> : null}</div> : null}
      {part === 'final' && progress?.final && !running ? (
        <div className="evo-final">
          <span>{tr('Final pick')} <b>{GEN_LABEL(progress.final)}</b></span>
          {/* test 分数、和 gen-0 的对比在下面的进化结果(EvoResult)里 */}
          {naming ? (
            <span className="iter-unload-ask">
              <input className="iter-name-input" placeholder={tr('New iter name (kebab-case)')} value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
              <button type="button" className="btn xs" onClick={() => void settle()} disabled={busy || !name.trim()}>{tr('Save')}</button>
              <button type="button" className="btn ghost xs" onClick={() => { setNaming(false); setName(''); }} disabled={busy}>{tr('Cancel')}</button>
            </span>
          ) : <button type="button" className="btn xs" onClick={() => setNaming(true)}>{tr('Pin as iter')}</button>}
          {settleMsg ? <span className={`note ${settleMsg.ok ? '' : 'iter-err inline'}`}>{settleMsg.text}</span> : null}
        </div>
      ) : null}
      {part === 'final' ? null : rows.length ? (
        <table className="evo-table"><thead><tr><th>{tr('Generation')}</th><th>{tr('Parent')}</th><th>{tr('Status')}</th><th title={tr('fit')}>{tr('Fitness')}</th><th title={tr('Δ vs parent')}>{tr('Vs parent')}</th><th>{tr('Changes')}</th><th>{tr('Cost')}</th></tr></thead>
          <tbody>{rows.map((g) => {
            const band = g.delta != null ? bandOf(g.delta, progress?.noise) : null;
            return (
              <tr key={g.gen} className={`${g.gen === selected ? 'sel' : ''} ${g.status === 'rejected' ? 'dim' : ''}`} onClick={() => setSel(g.gen)}>
                <td><b>{GEN_LABEL(g.gen)}</b></td><td>{g.parent ? GEN_LABEL(g.parent) : '—'}</td>
                <td><Pill tone={STATUS_PILL[g.status].tone}>{translateLabel(STATUS_PILL[g.status].text)}</Pill>{g.reason && g.status === 'rejected' ? <span className="note" title={g.reason}> {g.reason.length > 8 ? `${g.reason.slice(0, 8)}…` : g.reason}</span> : null}</td>
                <td className="mono" title={g.reason === 'interrupted' ? tr('Eval for this generation was interrupted; the score only counts tasks that finished') : undefined}>{g.fit ?? '—'}{g.fit != null && g.reason === 'interrupted' ? <span className="note">{tr('(incomplete)')}</span> : null}</td>
                <td className={`mono ${band === 'in' ? 'evo-in' : band === 'out' ? 'evo-out' : ''}`}>{g.delta != null ? fmtDelta(g.delta, progress?.noise) : '—'}</td>
                <td className="mono">{g.nodes || '—'}</td>
                <td className="mono">{g.tok != null ? `${fmtTok(g.tok)} · ${g.min ?? '—'}m` : '—'}</td>
              </tr>
            );
          })}</tbody></table>
      ) : <Empty>{running ? tr('The evolver has not written a progress snapshot yet…') : tr('No snapshot yet.')}</Empty>}

      {part === 'gens' && cur ? (
        <div className="evo-current">
          <div className="evo-current-h"><b>{GEN_LABEL(cur.gen)}</b>{rows.find((g) => g.gen === cur.gen)?.parent ? <span className="note"> ← {GEN_LABEL(rows.find((g) => g.gen === cur.gen)!.parent!)}</span> : null}
            <span className="spacer" /><span className="note">{translateLabel(PHASE_LABEL[cur.phase as keyof typeof PHASE_LABEL] ?? cur.phase)}</span></div>
          <div className="evo-phases">{cur.phases.map((ph) => <i key={ph} className={`evo-phase ${ph === cur.phase ? 'on' : cur.phases.indexOf(ph) < cur.phases.indexOf(cur.phase as typeof ph) ? 'done' : ''}`} title={translateLabel(PHASE_LABEL[ph])}>{translateLabel(PHASE_LABEL[ph])}</i>)}</div>
          {cur.cases ? <div className="evo-cases"><span className="note">{tr('Evaluated')} {cur.cases.done}/{cur.cases.total}</span>{Object.entries(cur.cases.outcomes).map(([id, o]) => <Pill key={id} tone={OUTCOME_TONE[o] ?? 'info'}>{translateLabel(OUTCOME_TEXT[o] ?? o)}</Pill>)}</div> : null}
          {detail?.proposal?.change ? <div className="evo-prose">{String(detail.proposal.change)}</div> : null}
        </div>
      ) : null}

      {err ? <Alert tone="err">{err}</Alert> : null}
      {part === 'gens' && selected ? (
        <>
          <div className="evo-detail-h"><b>{GEN_LABEL(selected)}</b>{detail?.parent ? <span className="note"> ← {GEN_LABEL(detail.parent)}</span> : null}
            <Pill tone={STATUS_PILL[detail?.status ?? 'running'].tone}>{translateLabel(STATUS_PILL[detail?.status ?? 'running'].text)}</Pill>
            {detail?.eval ? <span className="note" title={tr('fit')}>{tr('Fitness')} {detail.eval.fitness} {tr('· runs')} {detail.eval.runs}</span> : null}</div>
          <Segmented label={tr('Generation details')} idPrefix="evo-tab" active={tab} onChange={(id) => setTab(id as Tab)}
            items={[{ id: 'change', label: tr('Changes') }, { id: 'analysis', label: tr('Analysis') }, { id: 'decision', label: tr('Decision') }]} />
          {!detail ? <Skeleton /> : tab === 'change' ? <ChangeTab d={detail} /> : tab === 'analysis' ? <AnalysisTab d={detail} /> : <DecisionTab d={detail} defaultParent={defaultParent} />}
        </>
      ) : null}
    </div>
  );
}
