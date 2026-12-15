import { tr, translateLabel } from '../../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { iterApi, type EvoBudget, type IterInputView, type IterRunResult, type RunLogLine } from '../../api/iter';

// 右栏「迭代」页签上半部:运行控制 + 终态回填(plan/detail/outDir)+ SSE 日志流。
// 运行生命周期(runId / SSE 订阅 / 停止 / 续跑)由 useIterSlot 持有,这里只负责交互与展示。
// 进化器(role=evolve)时是「进化配置页」:字段按 模型 / 数据 / 预算 分组,对话回填的高亮,
// 模型字段标能否读图(可重新探测),表单变化就 dry-run 一次出预算估算;超阈值要勾确认才允许启动。不用原生弹窗。

interface Props {
  /** 右栏迭代页的哪一段:config = 表单 + 启动 + 结果一行(技术细节收进「高级」);log = 原始进度输出 */
  part: 'config' | 'log';
  running: boolean;
  interrupted: boolean;
  lines: RunLogLine[];
  result: IterRunResult | null;
  code: number | null;
  onRun: (opts: { args: string[]; live: boolean; allowUngoverned: boolean }) => void;
  onStop: () => void;
  onResume: () => void;
  inputs?: IterInputView[];
  values?: Record<string, string>;
  onValue?: (k: string, v: string) => void;
  pipelineMsg?: string | null;
  /** 进化器(meta.role=evolve):恒真跑、不需要研究档勾选,按钮叫「启动进化」 */
  role?: 'use' | 'evolve';
  /** 进化器的预算估算(progress.budget;启动后才有):会话数 = 代数 × 训练题数 × 2 */
  budget?: EvoBudget | null;
  /** 由对话回填、人还没改过的字段 id */
  filledByChat?: ReadonlySet<string>;
  /** 估算(进化配置页):dry-run 一次拿预算 / 缺字段 / 拦截原因 */
  iterId?: string | null;
  issueId?: string;
}

const STATUS_LABEL: Record<string, string> = {
  done: 'Done', planned: 'Planned (plan only, nothing executed)', blocked: 'Blocked', failed: 'Failed', interrupted: 'Interrupted',
};

// 进化配置页的分组(字段 id → 组);没列的进「其它」
const GROUPS: Array<{ id: string; label: string; fields: string[] }> = [
  { id: 'model', label: 'Model', fields: ['resumerModel', 'seedModel', 'judgeModel', 'model'] },
  { id: 'data', label: 'Data and goal', fields: ['topic', 'artifact', 'goal', 'dataset', 'split', 'suiteIds', 'valIds', 'testIds', 'suiteName', 'harness', 'goldDir'] },
  { id: 'budget', label: 'Budget', fields: ['maxGens', 'conc'] },
];
const MODEL_FIELDS = new Set(['resumerModel', 'seedModel', 'judgeModel', 'model']);

type ModelInfo = { id: string; vision: 'vision' | 'text' | 'unavailable' | 'unknown'; detail?: string };

/** 字段短名(完整说明看 ? 的悬停提示,或直接问对话 agent) */
const SHORT_LABEL: Record<string, string> = {
  topic: 'Target type', artifact: 'Artifact type', goal: 'Evolution goal', dataset: 'Dataset', split: 'Split ratio',
  suiteIds: 'Train set ids', valIds: 'Val set ids', testIds: 'Test set ids', suiteName: 'Suite name', harness: 'Eval directory', goldDir: 'Gold answers directory',
  model: 'Model', seedModel: 'Production model', judgeModel: 'Judge model', resumerModel: 'Evolver model',
  maxGens: 'Generations', conc: 'Concurrency', seedIter: 'Iter to evolve', image: 'Source image', brief: 'Edit request', issue: 'Issue / request',
  testCmd: 'Test command', buildCmd: 'Build command', regressionCmd: 'Regression command', baseCommit: 'Baseline commit',
};
/** code topic 专用字段:制品类 topic 不显示 */
const CODE_ONLY_FIELDS = new Set(['suiteName', 'harness', 'goldDir']);
/** 进化配置里常驻的字段:数据集 + 三个模型;其余折叠进「更多配置」 */
const PRIMARY_FIELDS = new Set(['dataset', 'model', 'seedModel', 'judgeModel', 'resumerModel']);

export function RunPanel({ part, running, interrupted, lines, result, code, onRun, onStop, onResume, inputs, values = {}, onValue, pipelineMsg, role = 'use', budget, filledByChat, iterId, issueId }: Props): JSX.Element {
  const [args, setArgs] = useState('');
  const [ung, setUng] = useState(false);

  const evolve = role === 'evolve';
  const start = (): void => {
    const a = args.trim() ? args.trim().split(/\s+/) : [];
    const extra = evolve && overBudget ? [...a, '--confirm-budget'] : a;
    onRun({ args: extra, live: true, allowUngoverned: evolve ? true : ung });   // 没有 dry-run 了:点启动就是真跑
  };

  const missingRequired = (inputs ?? []).filter((x) => x.required && x.default === undefined && !(values[x.id] ?? '').trim());
  const hasInputs = !!inputs?.length;

  // ── 模型能否读图(配置页):拉一次,可点「探测」重探 ──
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeErr, setProbeErr] = useState<string | null>(null);
  const probe = async (): Promise<void> => {
    setProbing(true); setProbeErr(null);
    try { setModels(await iterApi.models()); }
    catch (e) { setProbeErr(e instanceof Error ? e.message : String(e)); }
    finally { setProbing(false); }
  };
  const needModels = evolve && (inputs ?? []).some((x) => MODEL_FIELDS.has(x.id));
  useEffect(() => { if (needModels && models === null && !probing) void probe(); }, [needModels, models, probing]);
  const visionOf = (m: string): ModelInfo | undefined => (m.trim() ? models?.find((x) => x.id.toLowerCase() === m.trim().toLowerCase()) : undefined);

  // ── 预算估算(进化配置页):必填齐了就 dry-run,表单变化 800ms 防抖 ──
  const [estimate, setEstimate] = useState<{ budget: EvoBudget | null; detail: string | null; status: string; missing: string[] } | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estErr, setEstErr] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const valuesKey = JSON.stringify(values);
  useEffect(() => {
    if (!evolve || !iterId || missingRequired.length) { setEstimate(null); return undefined; }
    const t = setTimeout(() => {
      setEstimating(true); setEstErr(null);
      iterApi.estimate({ iter: iterId, values, ...(issueId ? { issueId } : {}) })
        .then((r) => { if (alive.current) setEstimate(r); }, (e: unknown) => { if (alive.current) setEstErr(e instanceof Error ? e.message : String(e)); })
        .finally(() => { if (alive.current) setEstimating(false); });
    }, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evolve, iterId, issueId, valuesKey]);
  const est: EvoBudget | null | undefined = estimate?.budget ?? budget ?? null;
  const overBudget = !!est && est.sessions > est.threshold;
  useEffect(() => { if (!overBudget) setConfirmed(false); }, [overBudget, valuesKey]);

  const artifactTopic = values.topic === 'artifact' || values.topic === 'image';
  const grouped = useMemo(() => {
    const list = (inputs ?? []).filter((x) => !artifactTopic || !CODE_ONLY_FIELDS.has(x.id));
    const byId = new Map(list.map((x) => [x.id, x]));
    const used = new Set<string>();
    const groups = GROUPS.map((g) => ({ ...g, items: g.fields.flatMap((f) => (byId.has(f) ? [byId.get(f)!] : [])) })).filter((g) => g.items.length);
    for (const g of groups) for (const it of g.items) used.add(it.id);
    const rest = list.filter((x) => !used.has(x.id));
    return rest.length ? [...groups, { id: 'other', label: 'Other', items: rest }] : groups;
  }, [inputs, artifactTopic]);

  const field = (x: IterInputView): JSX.Element => {
    const isModel = MODEL_FIELDS.has(x.id);
    const m = visionOf(values[x.id] ?? '');
    // 标签只留短名,完整说明放在 ? 的悬停提示里(看不懂就问对话 agent)
    const short = SHORT_LABEL[x.id] ? translateLabel(SHORT_LABEL[x.id]!) : x.label.split(/[::(（]/)[0]!.trim();
    return (
      <label key={x.id} className="run-field">
        <span className="run-field-label">
          {short}{x.required && x.default === undefined ? ' *' : ''}
          <span className="run-help" title={x.label + (x.detect ? '\n' + tr('Hint: {0}', x.detect) : '')} aria-label={x.label}>?</span>
          {isModel && values[x.id]?.trim() ? (
            <span className={`run-vision v-${m?.vision ?? 'unknown'}`} title={m?.detail ?? (models ? tr('Model name not found in probe results') : tr('Not probed yet'))}>
              {models === null ? tr('Vision?') : m?.vision === 'vision' ? tr('Vision') : m?.vision === 'text' ? tr('Text only') : m?.vision === 'unavailable' ? tr('Unavailable') : tr('Unknown')}
            </span>
          ) : null}
        </span>
        <input value={values[x.id] ?? ''} placeholder={x.detect ? tr('e.g. {0}', x.detect.length > 48 ? x.detect.slice(0, 48) + '…' : x.detect) : (x.default !== undefined ? tr('Default {0}', x.default) : '')}
          disabled={running} onChange={(e) => onValue?.(x.id, e.target.value)} />
      </label>
    );
  };

  if (part === 'log') {
    return (
      <pre className="run-log">
        {lines.length === 0 ? (running ? tr('Waiting for subprocess output…') : tr('(no run yet)')) : lines.map((l, i) => (
          <span key={i} className={l.stream === 'err' ? 'run-ln-err' : undefined}>{l.text}{'\n'}</span>
        ))}
      </pre>
    );
  }
  return (
    <div className="run-panel">
      {hasInputs && filledByChat?.size ? <div className="note run-filled-note">{tr('The agent filled in {0} fields. You can edit any of them.', filledByChat.size)}</div> : null}
      {hasInputs ? (
        evolve ? (
          <div className="run-groups">
            {grouped.map((g) => {
              const primary = g.items.filter((x) => PRIMARY_FIELDS.has(x.id));
              if (!primary.length) return null;
              return (
                <section key={g.id} className="run-group">
                  <div className="run-group-h">
                    {translateLabel(g.label)}
                    {g.id === 'model' ? (
                      <button type="button" className="link-btn note" disabled={probing || running} onClick={() => void probe()}>{probing ? tr('Probing…') : models ? tr('Re-probe vision support') : tr('Probe vision support')}</button>
                    ) : null}
                  </div>
                  {primary.map(field)}
                </section>
              );
            })}
            {/* 预算一行常驻;代数 / 并发在「更多配置」里 */}
            {est ? (
              <div className={`run-budget-line${overBudget ? ' over' : ''}`} title={tr('Generations × train tasks × sessions per task (production + judge); {0}; open More settings to change generations / concurrency', estimating ? tr('Estimating…') : tr('dry-run estimate'))}>
                {tr('Budget ≈')} {est.sessions} {tr('sessions (')}{est.gens} {tr('generations ×')} {est.train} {tr('cases ×')} {est.sessionsPerCase}){overBudget ? tr(' · over {0}', est.threshold) : ''}{estimating ? ' …' : ''}
              </div>
            ) : null}
            {/* 其余字段折叠:对象类型 / 制品类 / 目标 / 划分 / ids / 代数 / 并发…;有必填没填或被拦截时自动展开 */}
            {(() => {
              const more = grouped.flatMap((g) => g.items.filter((x) => !PRIMARY_FIELDS.has(x.id)));
              if (!more.length) return null;
              const blockedMore = more.some((x) => missingRequired.includes(x));
              return (
                <details className="run-more" open={moreOpen || blockedMore || (estimate ? estimate.status !== 'planned' : false)} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
                  <summary>{tr('More settings ({0} items, including data splits, generations and concurrency)', more.length)}{blockedMore ? ' ' + tr('· required fields missing') : ''}</summary>
                  <div className="run-fields">{more.map(field)}</div>
                </details>
              );
            })()}
            {probeErr ? <div className="note iter-err inline">{tr('Vision probe failed:')} {probeErr}</div> : null}
            {estErr ? <div className="note iter-err inline">{tr('Budget estimate failed:')} {estErr}</div> : null}
            {estimate && estimate.status !== 'planned' ? <div className="note iter-err inline">{estimate.detail ?? tr('The current config will be blocked')}</div> : null}
            {overBudget ? (
              <label className="run-check run-confirm">
                <input type="checkbox" checked={confirmed} disabled={running} onChange={(e) => setConfirmed(e.target.checked)} />
                {tr('Estimated budget:')} {est!.sessions} {tr('sessions exceed')} {est!.threshold}{tr('; I confirm, run it')}
              </label>
            ) : null}
          </div>
        ) : (
          <div className="run-fields">{(inputs ?? []).filter((x) => !artifactTopic || !CODE_ONLY_FIELDS.has(x.id)).map(field)}</div>
        )
      ) : null}
      {pipelineMsg ? <div className="run-result run-planned"><span className="run-badge">{tr('Pipeline')}</span>{pipelineMsg}</div> : null}
      {evolve ? <div className="note">{tr('Once started, the evolver runs for real: proposals over multiple generations → evaluation → selection, taking hours; artifacts are in archive/iter-runs/evo-*/, and the generation bar above lights up generation by generation. Budget estimate = generations × train cases × 2 sessions per case (production + judge)')}{est ? tr('; this run ≈ {0} sessions', est.sessions) : tr(', shown once the required fields are filled')}</div> : null}
      {/* 技术细节收进「高级」:未受治理开关、任务参数、退出码、将执行的命令 */}
      {!evolve || !hasInputs || code != null || result?.plan ? (
        <details className="run-adv">
          <summary>{tr('Advanced')}</summary>
          {evolve ? null : <label className="run-check" title="allowUngoverned"><input type="checkbox" checked={ung} onChange={(e) => setUng(e.target.checked)} disabled={running} /> {tr('Allow ungoverned runs (needed for research iters to actually run)')}</label>}
          {hasInputs ? null : (
            <input className="run-args" placeholder={tr('Task arguments (after --, space-separated, optional)')} value={args} onChange={(e) => setArgs(e.target.value)} disabled={running} />
          )}
          {code != null ? <div className="note">{tr('Process exit code')} {code}{result?.ungoverned ? tr(' · ungoverned (research)') : ''}</div> : null}
          {result?.plan ? <pre className="run-plan">{tr('Will run:\n  {0} {1}\n  cwd={2}', result.plan.cmd, result.plan.args.join(' '), result.plan.cwd)}</pre> : null}
        </details>
      ) : null}
      <div className="run-actions">
        <button type="button" className="run-btn" onClick={start} disabled={running || missingRequired.length > 0 || (evolve && overBudget && !confirmed)}
          title={missingRequired.length ? tr('Missing required: {0}', missingRequired.map((x) => x.label).join(';')) : overBudget && !confirmed ? tr('Budget exceeds the threshold; tick to confirm first') : undefined}>
          {running ? (evolve ? tr('Evolving…') : tr('Running…')) : missingRequired.length ? tr('Missing required fields ({0})', missingRequired.length) : evolve ? (overBudget && !confirmed ? tr('Confirm budget first') : tr('Start evolution')) : tr('Start iter')}
        </button>
        {running ? <button type="button" className="run-btn ghost" onClick={onStop}>{tr('Stop')}</button> : null}
        {interrupted && !running ? <button type="button" className="run-btn ghost" onClick={onResume}>{tr('Resume')}</button> : null}
      </div>

      {result ? (
        <div className={`run-result run-${result.status}`}>
          <span className="run-badge">{translateLabel(STATUS_LABEL[result.status] ?? result.status)}</span>
          {result.detail ? <pre className="run-detail">{result.detail}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}
