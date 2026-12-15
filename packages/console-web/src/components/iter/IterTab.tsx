import { tr, iterTitle, translateLabel } from '../../i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { iterApi, type EvoProgress, type IterFileEntry, type RunSteps, type RunSummary } from '../../api/iter';
import { usePoll } from '../../api/client';
import { fmtSize } from '../../lib/format';
import { sortImages, splitRunFiles } from '../../lib/runImages';
import { DiffView } from '../DiffView';
import { ImageThumb, Lightbox } from '../ImagePreview';
import { PageDocThumb, PageViewer, isPageDoc } from '../PageDoc';
import { Alert, Empty, KV, Segmented, Skeleton } from '../ui';
import { fmtElapsed } from '../../lib/activity';
import { ITER_OPEN_EVENT, takeIterOpen, type IterOpen, type IterSeg } from '../../lib/iterNav';
import { runCardFacts } from '../../lib/runCards';
import { IconBack } from '../icons';
import { RunPanel } from './RunPanel';
import { EvoPanel } from './EvoPanel';
import { EvoResult } from './EvoResult';
import type { IterSlot } from './useIterSlot';

// 右栏「迭代」页签:结果 / 过程 / 配置 / 日志 四段(参考 ChatGPT Canvas:产物在前、原始日志要看再点);可切换看这个对话里的第 k 次运行。

const isDiff = (p: string): boolean => /\.(diff|patch)$/i.test(p);
const isImage = (p: string): boolean => /\.(png|jpe?g|gif|webp|bmp)$/i.test(p);

function IterFiles({ runId, running }: { runId: string; running: boolean }): JSX.Element {
  const tree = usePoll(() => iterApi.tree(runId), running ? 5000 : 30_000, [runId]);
  const [open, setOpen] = useState<IterFileEntry | null>(null);
  const [text, setText] = useState<{ path: string; body: string; truncated: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // 灯箱记路径而非下标:运行中轮询刷新、新产物插进来后仍停在同一张图
  const [big, setBig] = useState<{ path: string; at: number } | null>(null);
  const closeBig = useCallback(() => setBig(null), []);
  const fileUrl = (path: string, extra: string): string => `/api/iter/run/${encodeURIComponent(runId)}/file?path=${encodeURIComponent(path)}${extra}`;
  const imgUrl = (path: string): string => fileUrl(path, '&raw=1');
  useEffect(() => {
    if (!open || isImage(open.path) || isPageDoc(open.path)) { setText(null); return; }
    setErr(null);
    iterApi.file(runId, open.path).then((r) => setText({ path: open.path, body: r.text, truncated: r.truncated }),
      (e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  }, [runId, open]);

  if (open) {
    return (
      <div className="stack">
        <button type="button" className="link-btn with-ic" onClick={() => setOpen(null)}><IconBack size={14} />{tr('All artifacts')}</button>
        <div className="mono note">{open.path}{text?.truncated ? '(truncated)' : ''}</div>
        {isImage(open.path) ? <img className="fit" src={imgUrl(open.path)} alt={open.path} onClick={() => setBig({ path: open.path, at: 0 })} />
          : isPageDoc(open.path) ? <PageViewer pagesUrl={fileUrl(open.path, '&pages=1')} name={open.path.split('/').pop() ?? open.path} sub={open.path} onClose={() => setOpen(null)}
              renderFallback={<div className="stack"><Alert tone="err">{tr('This document cannot be previewed page by page (rendering environment missing or the file is corrupted).')}</Alert><a className="link-btn" href={fileUrl(open.path, '')}>{tr('Download original file')}</a></div>} />
          : err ? <Alert tone="err">{err}</Alert> : !text ? <Skeleton lines={8} />
          : isDiff(open.path) ? <DiffView text={text.body} /> : <div className="file-preview"><pre>{text.body}</pre></div>}
        {big ? <Lightbox src={imgUrl(big.path)} alt={big.path.split('/').pop() ?? big.path} sub={big.path} onClose={closeBig} /> : null}
      </div>
    );
  }
  if (tree.error) return <Alert tone="err">{tree.error}</Alert>;
  if (!tree.data) return <Skeleton />;
  if (!tree.data.entries.length) return <Empty>{tree.data.outDir ? tr('The artifact directory is still empty.') : tr('This run has no artifact directory (dry-run only produces a plan).')}</Empty>;
  // agent 的独立 HOME(logs/.home/:skill 图标、会话库)不列;后端 /tree 仍返回全部,对话 agent 照样看得到
  const { shown, hiddenCount } = splitRunFiles(tree.data.entries);
  // 图片(产物 compare.png 等)先以缩略图网格显示,artifact/ → input/ → 其余;点开看大图,← / → 切换
  const imgs = sortImages(shown.filter((f) => isImage(f.path)));
  // 多页文档(pptx 产物等)也是卡片:第 1 页缩略图 + 页数角标,点开进查看器翻页
  const docs = shown.filter((f) => isPageDoc(f.path));
  const rest = shown.filter((f) => !isImage(f.path) && !isPageDoc(f.path));
  const items = imgs.map((f) => ({ src: imgUrl(f.path), alt: f.path.split('/').pop() ?? f.path, sub: f.path }));
  const found = big ? imgs.findIndex((f) => f.path === big.path) : -1;
  const bigIndex = found >= 0 ? found : Math.min(big?.at ?? 0, Math.max(imgs.length - 1, 0));
  return (
    <div className="stack">
      {(imgs.length || docs.length) ? (
        <div className="thumb-grid">
          {imgs.map((f, i) => <ImageThumb key={f.path} src={imgUrl(f.path)} alt={f.path.split('/').pop() ?? f.path} caption={f.path} onClick={() => setBig({ path: f.path, at: i })} />)}
          {docs.map((f) => <PageDocThumb key={f.path} pagesUrl={fileUrl(f.path, '&pages=1')} name={f.path.split('/').pop() ?? f.path} caption={f.path} onClick={() => setOpen(f)} />)}
        </div>
      ) : null}
      {rest.length ? (
        <ul className="tree">
          {rest.map((f) => (
            <li key={f.path}>
              <button type="button" className="tree-file" onClick={() => setOpen(f)} title={f.path}>
                <span>{f.path}</span><span className="note">{fmtSize(f.size)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {hiddenCount + (tree.data.hidden ?? 0) ? <span className="note">{tr('Hidden:')} {hiddenCount + (tree.data.hidden ?? 0)} {tr('files in the agent home directory (logs/.home/ etc.), caches and temp directories.')}</span> : null}
      {tree.data.truncated ? <span className="note">{tr('Too many files; only the first 2000 are listed.')}</span> : null}
      {big ? (
        <Lightbox src={imgUrl(big.path)} alt={big.path.split('/').pop() ?? big.path} sub={big.path} onClose={closeBig}
          items={items} index={bigIndex} onIndex={(i) => setBig({ path: imgs[i]!.path, at: i })} />
      ) : null}
    </div>
  );
}

/** 进化运行的全部文件:折起来,展开才挂载(否则关着也在轮询目录、给几十个 pptx 渲染缩略图) */
function AllFiles({ runId, running }: { runId: string; running: boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [runId]);
  return (
    <details className="evo-allfiles" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="note">{tr('All files (per-generation eval workspaces)')}</summary>
      {open ? <IterFiles runId={runId} running={running} /> : null}
    </details>
  );
}

const SEGS: Array<{ id: IterSeg; label: string }> = [{ id: 'result', label: 'Results' }, { id: 'process', label: 'Process' }, { id: 'config', label: 'Config' }, { id: 'log', label: 'Logs' }];
const NODE_STATE: Record<string, string> = { done: 'Done', running: 'Running', failed: 'Failed', pending: 'Not reached' };

/** 单次运行的节点时间线:每个节点的状态、用时、走的边、进了几次 */
function StepsTimeline({ steps }: { steps: RunSteps | null }): JSX.Element {
  if (!steps) return <Empty>{tr('This run has no per-node records (older run); only the Logs section is available.')}</Empty>;
  return (
    <ol className="steps-tl">
      {steps.nodes.map((n) => (
        <li key={n.id} className={`steps-tl-row ${n.state}`}>
          <span className="steps-tl-name">{n.id}</span>
          <span className="steps-tl-state">{translateLabel(NODE_STATE[n.state] ?? n.state)}{n.visits > 1 ? ' ' + tr('· entered {0} times', n.visits) : ''}</span>
          <span className="steps-tl-ms">{n.ms ? fmtElapsed(n.ms) : ''}</span>
          {n.lastRoute ? <span className="steps-tl-route note" title={tr('Last edge taken')}>→ {n.lastRoute.replace(/^to:/, '')}</span> : null}
          {n.subs?.length ? <span className="steps-tl-subs note">{tr('Sub-steps')} {n.subs.filter((x) => x.state === 'done').length}/{n.subs.length}</span> : null}
        </li>
      ))}
    </ol>
  );
}

/** 结果段顶部:这次运行的一句话结论(状态 · 判官分 · 用时 · token),没过时给原因 */
function RunVerdict({ r }: { r: RunSummary | undefined }): JSX.Element | null {
  if (!r) return null;
  const facts = runCardFacts(r);
  return (
    <div className={`run-verdict ${r.status === 'done' ? 'ok' : r.status === 'running' ? 'run' : 'bad'}`}>
      <b>{({ done: tr('Completed'), running: tr('Running'), planned: tr('Planned'), blocked: tr('Blocked'), failed: tr('Failed'), interrupted: tr('Interrupted') } as Record<string, string>)[r.status] ?? r.status}</b>
      {facts.length ? <span className="note"> · {facts.join(' · ')}</span> : null}
      {r.status !== 'done' && r.reason ? <div className="note bad-text">{r.reason}</div> : null}
    </div>
  );
}

export function IterTab({ iter, pipelineBacked, issueId }: { iter: IterSlot; pipelineBacked?: boolean; issueId?: string }): JSX.Element {
  const runs = iter.runs;
  // 默认停在哪一段:没跑过 → 配置;运行中 → 过程;跑完 → 结果。人手动切过之后不再自动跳
  const auto: IterSeg = !iter.runId ? 'config' : iter.running ? 'process' : 'result';
  const [picked, setPicked] = useState<IterSeg | null>(null);
  const seg = picked ?? auto;
  // 看哪一次运行:null = 最新(槽位当前的 runId)
  const [viewRun, setViewRun] = useState<string | null>(null);
  useEffect(() => {
    const apply = (o: IterOpen | null): void => { if (!o) return; setPicked(o.seg); setViewRun(o.runId && o.runId !== iter.runId ? o.runId : null); };
    apply(takeIterOpen());
    const on = (e: Event): void => { takeIterOpen(); apply((e as CustomEvent<IterOpen>).detail); };
    window.addEventListener(ITER_OPEN_EVENT, on);
    return () => window.removeEventListener(ITER_OPEN_EVENT, on);
  }, [iter.runId]);
  // 开了新的一次运行:回到最新(挂载时不算,别把卡片带来的「看第 k 次」冲掉)
  const lastRunId = useRef(iter.runId);
  useEffect(() => { if (lastRunId.current !== iter.runId) { lastRunId.current = iter.runId; setViewRun(null); } }, [iter.runId]);
  const shownId = viewRun ?? iter.runId;
  const latest = !viewRun;
  const idx = runs.findIndex((r) => r.runId === shownId);
  const shown = idx >= 0 ? runs[idx] : undefined;
  // 旧运行的逐节点进度 / 进化快照:按需取一次
  const [old, setOld] = useState<{ runId: string; steps: RunSteps | null; progress: EvoProgress | null } | null>(null);
  useEffect(() => {
    if (!viewRun) { setOld(null); return undefined; }
    let alive = true;
    void Promise.all([iterApi.steps(viewRun).catch(() => null), iter.evolve ? iterApi.progress(viewRun).catch(() => null) : Promise.resolve(null)])
      .then(([st, pg]) => { if (alive) setOld({ runId: viewRun, steps: st, progress: pg }); });
    return () => { alive = false; };
  }, [viewRun, iter.evolve]);
  const steps = latest ? iter.steps : old?.runId === viewRun ? old.steps : null;
  const progress = latest ? iter.progress : old?.runId === viewRun ? old.progress : null;
  const progressLoaded = latest ? iter.progressLoaded : old?.runId === viewRun;
  const running = latest && iter.running;

  // 流水线型 iter 已开跑:这里只回顾配置,别再给可点的启动表单(会重复触发);实时进度/产物看 运行/进度/Diff 页签
  if (pipelineBacked) {
    const defs = iter.show?.inputs ?? [];
    return (
      <div className="stack">
        {iter.error ? <Alert tone="err">{iter.error}</Alert> : null}
        <Alert tone="info" title={tr('Loaded {0} · handed off to the code pipeline', iter.show ? iterTitle(iter.show) : iter.id ?? '')}>{tr('See the Run / Progress / Diff tabs for live progress, artifacts and diffs.')}</Alert>
        <div className="panel-h">{tr('Config for this run')}</div>
        <KV rows={defs.filter((d) => iter.values[d.id]).map((d) => [d.label, String(iter.values[d.id])] as [string, string])} />
      </div>
    );
  }
  const nav = (seg === 'result' || seg === 'process') && runs.length > 1 && idx >= 0 ? (
    <div className="run-nav">
      <button type="button" className="btn ghost xs" disabled={idx <= 0} onClick={() => setViewRun(runs[idx - 1]!.runId === iter.runId ? null : runs[idx - 1]!.runId)} aria-label={tr('Previous run')}>‹</button>
      <span className="note">{tr('Run')} {idx + 1} / {runs.length}</span>
      <button type="button" className="btn ghost xs" disabled={idx >= runs.length - 1} onClick={() => setViewRun(runs[idx + 1]!.runId === iter.runId ? null : runs[idx + 1]!.runId)} aria-label={tr('Next run')}>›</button>
      {!latest ? <><span className="note">{tr('· run')} {idx + 1} · {seg === 'result' ? tr('Results') : tr('Process')}</span><button type="button" className="link-btn" onClick={() => setViewRun(null)}>{tr('Back to latest')}</button></> : null}
    </div>
  ) : null;
  return (
    <div className="stack">
      {iter.error ? <Alert tone="err">{iter.error}</Alert> : null}
      <Segmented label={tr('iter page')} idPrefix="iter-seg" active={seg} onChange={(id) => setPicked(id as IterSeg)} items={SEGS.map((item) => ({ ...item, label: translateLabel(item.label) }))} />
      {nav}
      {seg === 'result' ? (
        !shownId ? <Empty>{tr('No runs yet. Fill in the Config section and start; results will appear here when the run finishes.')}</Empty> : (
          <>
            <RunVerdict r={shown} />
            {iter.evolve ? <EvoPanel part="final" runId={shownId} progress={progress} running={running} loading={!progressLoaded} /> : null}
            {/* 进化运行:结果 = 终选的对比 / test 产物 / 改动;全部文件(各代各轮的工作区)折起来,要找再展开 */}
            {iter.evolve ? (
              <>
                {progress?.final && !running ? <EvoResult runId={shownId} /> : null}
                {/* 进化运行中也折着:各代评测工作区里几十个 pptx,展开就要逐个起 office 容器渲染缩略图 */}
                <AllFiles runId={shownId} running={running} />
              </>
            ) : <IterFiles runId={shownId} running={running} />}
          </>
        )
      ) : seg === 'process' ? (
        !shownId ? <Empty>{tr('No runs yet.')}</Empty>
          : iter.evolve ? <EvoPanel part="gens" runId={shownId} progress={progress} running={running} loading={!progressLoaded} />
            : <StepsTimeline steps={steps} />
      ) : (
        <>
          {seg === 'log' && !latest ? <div className="note">{tr('Logs are shown for the latest run only.')}</div> : null}
          <RunPanel part={seg === 'log' ? 'log' : 'config'} running={iter.running} interrupted={iter.interrupted} lines={iter.stream.lines} result={iter.stream.result} code={iter.stream.code}
            onRun={(o) => void iter.run(o)} onStop={() => void iter.stop()} onResume={() => void iter.resume()}
            inputs={iter.show?.inputs} values={iter.values} onValue={iter.setValue} pipelineMsg={iter.pipelineMsg} role={iter.show?.role ?? 'use'} budget={iter.progress?.budget}
            filledByChat={iter.filledByChat} iterId={iter.id} issueId={issueId} />
        </>
      )}
    </div>
  );
}
