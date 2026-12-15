// 对话时间线里的运行卡片(console-polish 13):前端按运行记录生成,不是 agent 发的消息,也不写进会话记录。
import { tr, translateLabel } from '../../i18n';
import type { RunSummary } from '../../api/iter';
import { requestIterOpen } from '../../lib/iterNav';
import { runCardFacts, type RunCardEvent } from '../../lib/runCards';

const OK = new Set(['done']);
const STATUS_TEXT: Record<string, string> = { done: 'Completed', planned: 'Planned', blocked: 'Blocked', failed: 'Failed', interrupted: 'Interrupted', running: 'Running' };

const imgUrl = (r: RunSummary): string => `/api/iter/run/${encodeURIComponent(r.runId)}/file?path=${encodeURIComponent(r.image!)}&raw=1`;

export function RunCard({ ev, name }: { ev: RunCardEvent; name: string }): JSX.Element {
  const r = ev.run;
  if (ev.kind === 'start') {
    return (
      <div className="run-card start" role="note">
        <span className="run-card-title">{tr('Start run')} {name}{ev.nth > 1 ? ' ' + tr('· run {0}', ev.nth) : ''}</span>
        <button type="button" className="btn ghost xs" onClick={() => requestIterOpen({ seg: 'process', runId: r.runId })}>{tr('View process')}</button>
      </div>
    );
  }
  const ok = OK.has(r.status);
  const facts = runCardFacts(r);
  return (
    <div className={`run-card end ${ok ? 'ok' : 'bad'}`} role="note">
      {ok && r.image ? (
        <button type="button" className="run-card-thumb" onClick={() => requestIterOpen({ seg: 'result', runId: r.runId })} aria-label={tr('View results')}>
          <img src={imgUrl(r)} alt="" loading="lazy" />
        </button>
      ) : null}
      <div className="run-card-body">
        <span className="run-card-title">{name}{ev.nth > 1 ? ' ' + tr('· run {0}', ev.nth) : ''} · {translateLabel(STATUS_TEXT[r.status] ?? r.status)}</span>
        {facts.length ? <span className="run-card-facts">{facts.join(' · ')}</span> : null}
        {!ok && r.reason ? <span className="run-card-reason">{r.reason}</span> : null}
        <span className="run-card-acts">
          <button type="button" className="btn ghost xs" onClick={() => requestIterOpen({ seg: ok ? 'result' : 'process', runId: r.runId })}>{ok ? tr('View results') : tr('View process')}</button>
          {!ok && r.status !== 'planned' ? <span className="note">{tr('Ask the agent in the chat to resume')}</span> : null}
        </span>
      </div>
    </div>
  );
}
