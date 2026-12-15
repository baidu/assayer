import { tr, translateLabel } from '../../i18n';
import { useCallback, useEffect, useState } from 'react';
import { iterApi, type EvoFinalView, type EvoSide, type EvoTestCase } from '../../api/iter';
import { DiffView } from '../DiffView';
import { ImageThumb, Lightbox } from '../ImagePreview';
import { PageDocThumb, PageViewer, isPageDoc } from '../PageDoc';
import { IconBack } from '../icons';
import { Alert, Pill, Skeleton } from '../ui';
import { GEN_LABEL } from '../../lib/evo';

// 右栏「结果」段的进化结果(终选卡下面):① 为什么选它 ② 和 gen-0 的对比 ③ test 逐题产物 ④ 谱系与相对种子的改动。
// 全部来自 GET …/evo/final(只读产物目录);落选代、门禁与日志在「过程」段。

const fmtTok = (t: number | null | undefined): string => (t == null ? '—' : t >= 1e6 ? `${(t / 1e6).toFixed(1)}M` : `${Math.round(t / 1e3)}k`);
const fmtMin = (s: number | null | undefined): string => (s == null ? '—' : tr('{0} min', (s / 60).toFixed(1)));
const n2 = (x: number | null | undefined): string => (x == null ? '—' : String(Number(x.toFixed(3))));
const isImage = (p: string): boolean => /\.(png|jpe?g|gif|webp|bmp)$/i.test(p);
const isHtml = (p: string): boolean => /\.html?$/i.test(p);
const OUTCOME: Record<string, { tone: 'ok' | 'bad' | 'warn' | 'info'; text: string }> = {
  D: { tone: 'ok', text: 'Delivered' }, M: { tone: 'bad', text: 'False accept' }, B: { tone: 'warn', text: 'Blocked' }, b: { tone: 'warn', text: 'False block' }, X: { tone: 'info', text: 'Error' },
};

/** 一句话说清终选是怎么定的(state.final 的预注册顺序:val → 适应度 → 误放 → token → 改动量) */
export function decisionText(v: Pick<EvoFinalView, 'final' | 'decidedBy' | 'noise'>): string {
  const band = v.noise != null ? `(±${v.noise})` : '';
  if (v.final === 'gen-0' && (!v.decidedBy || v.decidedBy === 'change')) return tr('No candidate beat the seed; keeping seed gen-0');
  switch (v.decidedBy) {
    case 'val': return tr('Chosen by val fitness: gap exceeds the noise band {0}', band);
    case 'fit': return tr('Chosen by train fitness: gap exceeds the noise band {0}', band);
    case 'misrelease': return tr('Quality tied {0}; chose the one with fewer false accepts', band);
    case 'tokens': return tr('Quality tied {0}; chose the one with fewer tokens, which does not mean higher quality', band);
    case 'change': return tr('Quality and cost both tied{0}; chose the smaller change / earlier ancestor', band);
    default: return tr('Only one comparable generation; selected it directly');
  }
}

function Delta({ a, b, noise, pct, lowerBetter }: { a: number | null | undefined; b: number | null | undefined; noise?: number | null; pct?: boolean; lowerBetter?: boolean }): JSX.Element {
  if (a == null || b == null) return <span className="note">—</span>;
  const d = a - b;
  const txt = pct ? (b ? `${d >= 0 ? '+' : ''}${Math.round((d / b) * 100)}%` : '—') : `${d >= 0 ? '+' : ''}${Number(d.toFixed(3))}`;
  const inBand = noise != null && !pct && Math.abs(d) < noise;
  const good = lowerBetter ? d < 0 : d > 0;
  return <span className={`mono ${inBand || d === 0 ? 'evo-in' : good ? 'evo-good' : 'evo-bad'}`} title={inBand ? tr('Within the noise band; treated as equal') : undefined}>{txt}{inBand ? ' ' + tr('(within noise)') : ''}</span>;
}

function CompareTable({ v }: { v: EvoFinalView }): JSX.Element {
  const seed = v.final === 'gen-0';
  const t = v.test;
  const rows: Array<[string, string, string, JSX.Element]> = [];
  if (t) {
    rows.push([tr('test mean score ({0} tasks)', t.ids.length), n2(t.final.meanScore), t.base ? n2(t.base.meanScore) : '—', <Delta a={t.final.meanScore} b={t.base?.meanScore} noise={v.noise} />]);
    rows.push([tr('test delivered / false accept'), `${t.final.delivered} / ${t.final.misrelease}`, t.base ? `${t.base.delivered} / ${t.base.misrelease}` : '—', <Delta a={t.final.misrelease} b={t.base?.misrelease} lowerBetter />]);
  }
  const side = (label: string, s: { final: EvoSide | null; base: EvoSide | null; ids: number }): void => {
    rows.push([tr('{0} fitness ({1} tasks)', label, s.ids), s.final ? tr('{0} ({1} run(s))', n2(s.final.fitness), s.final.runs) : '—', s.base ? tr('{0} ({1} run(s))', n2(s.base.fitness), s.base.runs) : '—', <Delta a={s.final?.fitness} b={s.base?.fitness} noise={v.noise} />]);
  };
  side(tr('train'), v.train);
  if (v.val) side(tr('val'), v.val);
  rows.push([tr('Tokens per task (train)'), fmtTok(v.train.final?.tokensMean), fmtTok(v.train.base?.tokensMean), <Delta a={v.train.final?.tokensMean} b={v.train.base?.tokensMean} pct lowerBetter />]);
  rows.push([tr('Wall time per task (train)'), fmtMin(v.train.final?.wallMean), fmtMin(v.train.base?.wallMean), <Delta a={v.train.final?.wallMean} b={v.train.base?.wallMean} pct lowerBetter />]);
  return (
    <>
      <table className="evo-table evo-compare"><thead><tr><th /><th>{tr('Final pick')} {GEN_LABEL(v.final)}</th><th>{tr('Seed gen-0')}</th><th>{tr('Delta')}</th></tr></thead>
        <tbody>{rows.map(([k, a, b, d]) => <tr key={k}><td>{k}</td><td className="mono">{a}</td><td className="mono">{seed ? tr('Same as left') : b}</td><td>{seed ? <span className="note">—</span> : d}</td></tr>)}</tbody></table>
      {!seed && t && !t.base ? <div className="note">{tr('This run evaluated only the final pick on the test set (older versions have no gen-0 baseline), so the test score does not show improvement over the seed; see the train / val rows.')}</div> : null}
      {!t ? <div className="note">{tr('This evolution run has no test set.')}</div> : null}
    </>
  );
}

type Viewing = { path: string; images?: string[] } | null;

function Artifacts({ paths, onOpen, fileUrl }: { paths: string[]; onOpen: (v: Viewing) => void; fileUrl: (p: string, extra: string) => string }): JSX.Element {
  if (!paths.length) return <span className="note">{tr('No artifact files')}</span>;
  const imgs = paths.filter(isImage);
  return (
    <div className="thumb-grid">
      {paths.map((p) => {
        const name = p.split('/').pop() ?? p;
        if (isImage(p)) return <ImageThumb key={p} src={fileUrl(p, '&raw=1')} alt={name} caption={name} onClick={() => onOpen({ path: p, images: imgs })} />;
        if (isPageDoc(p)) return <PageDocThumb key={p} pagesUrl={fileUrl(p, '&pages=1')} name={name} caption={name} onClick={() => onOpen({ path: p })} />;
        return <button key={p} type="button" className="thumb thumb-file" onClick={() => onOpen({ path: p })} title={p}><span className="thumb-file-ext">{(name.split('.').pop() ?? '').toUpperCase()}</span><span className="thumb-cap">{name}</span></button>;
      })}
    </div>
  );
}

function TestCase({ c, onOpen, fileUrl }: { c: EvoTestCase; onOpen: (v: Viewing) => void; fileUrl: (p: string, extra: string) => string }): JSX.Element {
  const o = c.outcome ? OUTCOME[c.outcome] : undefined;
  return (
    <div className="evo-case-card">
      <div className="evo-case-h"><b title={c.id}>{c.id}</b>{o ? <Pill tone={o.tone}>{translateLabel(o.text)}</Pill> : null}
        <span className="mono">{n2(c.score)}</span>
        {c.base ? <span className="note">gen-0:{n2(c.base.score)}{c.base.outcome && c.base.outcome !== c.outcome ? `(${translateLabel(OUTCOME[c.base.outcome]?.text ?? c.base.outcome)})` : ''}</span> : null}</div>
      <Artifacts paths={c.artifacts} onOpen={onOpen} fileUrl={fileUrl} />
      {c.reasons.length ? <details className="evo-reasons"><summary className="note">{tr('Judge reasons (')}{c.reasons.length})</summary><ul className="evo-list">{c.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul></details> : null}
      {c.base?.artifacts.length ? <details><summary className="note">{tr('gen-0 artifacts for this task')}</summary><Artifacts paths={c.base.artifacts} onOpen={onOpen} fileUrl={fileUrl} /></details> : null}
    </div>
  );
}

function Viewer({ v, onClose, fileUrl }: { v: NonNullable<Viewing>; onClose: () => void; fileUrl: (p: string, extra: string) => string }): JSX.Element {
  const [text, setText] = useState<string | null>(null);
  const [idx, setIdx] = useState(Math.max(0, v.images?.indexOf(v.path) ?? 0));
  const name = v.path.split('/').pop() ?? v.path;
  const plain = !isImage(v.path) && !isPageDoc(v.path) && !isHtml(v.path);
  useEffect(() => { if (plain) void fetch(fileUrl(v.path, '')).then((r) => r.json()).then((j: { text?: string; error?: string }) => setText(j.text ?? j.error ?? '')); }, [v.path, plain, fileUrl]);
  if (isImage(v.path)) {
    const items = (v.images ?? [v.path]).map((p) => ({ src: fileUrl(p, '&raw=1'), alt: p.split('/').pop() ?? p, sub: p }));
    return <Lightbox src={items[idx]!.src} alt={items[idx]!.alt} sub={items[idx]!.sub} onClose={onClose} items={items} index={idx} onIndex={setIdx} />;
  }
  return (
    <div className="stack">
      <button type="button" className="link-btn with-ic" onClick={onClose}><IconBack size={14} />{tr('Back to results')}</button>
      <div className="mono note">{v.path}</div>
      {isPageDoc(v.path) ? <PageViewer pagesUrl={fileUrl(v.path, '&pages=1')} name={name} sub={v.path} onClose={onClose}
          renderFallback={<Alert tone="err">{tr('This document cannot be previewed page by page (rendering environment missing or the file is corrupted).')}<a className="link-btn" href={fileUrl(v.path, '')}>{tr('Download original file')}</a></Alert>} />
        : isHtml(v.path) ? <iframe className="evo-html" title={name} sandbox="allow-scripts" src={fileUrl(v.path, '&raw=1')} />
          : text == null ? <Skeleton lines={6} /> : <div className="file-preview"><pre>{text}</pre></div>}
    </div>
  );
}

// 已跑完运行的结果页数据:页面内缓存,在「第 k 次」之间来回切、结果 / 过程来回切时直接出,后台再刷新
const finalCache = new Map<string, EvoFinalView>();

export function EvoResult({ runId }: { runId: string }): JSX.Element | null {
  const [v, setV] = useState<EvoFinalView | null>(() => finalCache.get(runId) ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Viewing>(null);
  useEffect(() => {
    let alive = true; setV(finalCache.get(runId) ?? null); setErr(null); setViewing(null);
    iterApi.evoFinal(runId).then((d) => {
      finalCache.delete(runId); finalCache.set(runId, d); while (finalCache.size > 50) finalCache.delete(finalCache.keys().next().value as string);
      if (alive) setV(d);
    }, (e: unknown) => { if (alive) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [runId]);
  const fileUrl = useCallback((p: string, extra: string): string => `/api/iter/run/${encodeURIComponent(runId)}/file?path=${encodeURIComponent(p)}${extra}`, [runId]);
  const close = useCallback(() => setViewing(null), []);
  if (err) return <Alert tone="err">{err}</Alert>;
  if (!v) return <Skeleton lines={4} />;
  if (viewing && !isImage(viewing.path)) return <Viewer v={viewing} onClose={close} fileUrl={fileUrl} />;
  const path = v.lineage.filter((x) => x.gen !== 'gen-0');
  return (
    <div className="stack evo-result">
      <div className="evo-why"><b>{tr('Why {0} was chosen', GEN_LABEL(v.final))}</b>: {decisionText(v)}</div>
      <CompareTable v={v} />
      {v.test ? (
        <>
          <div className="panel-h">{tr('Per-case test artifacts (final pick')} {GEN_LABEL(v.final)})</div>
          {v.test.cases.map((c) => <TestCase key={c.id} c={c} onOpen={setViewing} fileUrl={fileUrl} />)}
        </>
      ) : null}
      <div className="panel-h">{tr('Changes vs seed')}</div>
      {v.final === 'gen-0' ? <div className="note">{tr('The final pick is the seed; there are no changes.')}</div> : (
        <>
          <ol className="evo-lineage">
            {path.map((x) => (
              <li key={x.gen}><b>{x.parent ? `${GEN_LABEL(x.parent)} → ` : ''}{GEN_LABEL(x.gen)}</b>{x.fit != null ? <span className="note"> {tr('· fitness')} {x.fit}</span> : null}
                {x.change ? <details><summary className="evo-prose">{x.change.length > 160 ? `${x.change.slice(0, 160)}…` : x.change}</summary>{x.change.length > 160 ? <div className="evo-prose">{x.change}</div> : null}</details> : <span className="note"> {tr('No change description')}</span>}</li>
            ))}
          </ol>
          {v.files.length ? <div className="note">{tr('Changed files:')} {v.files.join(', ')}</div> : null}
          {v.diff ? <details><summary className="note">{tr('Full diff vs gen-0')}</summary><DiffView text={v.diff} /></details> : null}
        </>
      )}
      {viewing ? <Viewer v={viewing} onClose={close} fileUrl={fileUrl} /> : null}
    </div>
  );
}
