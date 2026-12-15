import { tr, iterTitle } from '../../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Entry, IterPick } from '../../api/decide';
import { iterApi, type IterSuggestion } from '../../api/iter';
import type { IterSlot } from './useIterSlot';

// 对话里的 iter 选项(渲染在 Chat 的 footer 槽,紧挨输入框上方):
// 1) 迭代运行中断 → 「续跑」「放弃」;人在对话里说"继续/续跑"也会触发续跑
// 2) 智能体回答里带 ```iter 块 → 「载入 X」或「以 X 为 base 改造」
// 3) 兜底机制(智能体不可用或没给 iter 块时):人刚说的话里明确提到迭代类字眼,且命中 iter 意图(suggest score>0)→ 「载入 X」。
//    只看字眼是因为 suggest 按单字匹配,普通修复对话里"修"字随处可见,不加这道闸会到处弹选项

type UserEntry = Extract<Entry, { t: 'user' }>;
type ReplyEntry = Extract<Entry, { t: 'reply' }>;

const RESUME_RE = /^\s*(继续|续跑|接着跑|再跑一次|resume|continue|go on|rerun|run (it )?again)/i;
const ITER_HINT = /迭代|\biter\b|反复(改|修|优化|跑)|循环(改|优化)|自动(优化|改进|调优)|自我改进|调优|打磨|进化|\bevolve\b|\bevolution\b|\biterat(e|ive|ion|ing)\b|self[- ]improv|\boptimi[sz]e\b|\brefine\b|\bpolish\b|keep (improving|fixing)|until (it|they) (pass|passes)/i;

export function IterOptions({ iter, entries, ready = true, dir, onLoaded }: { iter: IterSlot; entries: Entry[]; ready?: boolean; dir?: string; onLoaded?: (id: string, mode: 'load' | 'derive' | 'seed') => void }): JSX.Element | null {
  const lastUser = useMemo(() => [...entries].reverse().find((e): e is UserEntry => e.t === 'user' && e.via !== 'choice'), [entries]);
  const lastReply = useMemo(() => [...entries].reverse().find((e): e is ReplyEntry => e.t === 'reply'), [entries]);
  const pick: IterPick | undefined = lastReply && (!lastUser || lastReply.at >= lastUser.at) ? lastReply.iter : undefined;

  // 智能体回填了字段(reply.inputs)→ 把服务端槽位拉回来,表单里跟着更新。
  // 依赖只放 refresh(稳定)与回复时间:iter 对象每次渲染都是新的,放进依赖 = 每次渲染都拉槽位 → setState → 再渲染 → 死循环(实测 50 次/秒,打满服务端)
  const repliedInputs = !!lastReply?.inputs;
  const refresh = iter.refresh;
  const repliedAt = lastReply?.at;
  useEffect(() => { if (repliedInputs) void refresh(); }, [repliedInputs, repliedAt, refresh]);

  const [dismissed, setDismissed] = useState<Set<number>>(() => new Set());
  const [sug, setSug] = useState<{ at: number; items: IterSuggestion[] } | null>(null);
  const [busy, setBusy] = useState(false);

  // 兜底:对人最新一句话做意图匹配(每句只查一次)。等对话重放完再查:重放分批到达时 lastUser 会依次变成每一句旧话,
  // 每句起一个 suggest 子进程(1.6 秒 / 个),慢网下实测一次打开排了 5 个、把别的请求拖到 30 秒
  useEffect(() => {
    if (!ready || !lastUser || sug?.at === lastUser.at || !ITER_HINT.test(lastUser.text)) return;
    let alive = true;
    // 再等 800ms 不变才查:慢网下重放过了 400ms 就先落地(ready),后面的批次还会把 lastUser 换成更新的旧话
    const t = setTimeout(() => {
      // 带上目录:目录是代码仓时 suggest 会给代码类 iter加权,否则它命中不到意图词、永远排不上
      iterApi.suggest(lastUser.text, dir).then((items) => { if (alive) setSug({ at: lastUser.at, items }); }, () => undefined);
    }, 800);
    return () => { alive = false; clearTimeout(t); };
  }, [ready, lastUser, sug?.at, dir]);

  // 中断后人在对话里说"继续/续跑" → 续跑。只认中断之后说的话(刷新页面后旧消息不会误触发),每句只触发一次
  const interruptedAt = useRef<number | null>(null);
  useEffect(() => { interruptedAt.current = iter.interrupted ? (interruptedAt.current ?? Date.now()) : null; }, [iter.interrupted]);
  const handled = useRef<number>(0);
  useEffect(() => {
    const since = interruptedAt.current;
    if (!iter.interrupted || since == null || !lastUser || lastUser.at <= since || handled.current >= lastUser.at) return;
    if (RESUME_RE.test(lastUser.text)) {
      handled.current = lastUser.at;
      void iter.resume();
    }
  }, [iter, lastUser]);

  const act = async (fn: () => Promise<void>): Promise<void> => { setBusy(true); try { await fn(); } finally { setBusy(false); } };
  // 载入成功后向决策会话回注一条回执,让 agent 确认并建议字段配置
  const loadAndNotify = (id: string, mode: 'load' | 'derive' | 'seed', seed?: { artifact: string; goal: string }): Promise<void> => act(async () => { await iter.load(id, seed); onLoaded?.(id, mode); });

  if (iter.interrupted && !iter.running) {
    const r = iter.stream.result;
    return (
      <div className="iter-opts">
        <div className="iter-opts-text warn">{tr('iter')} <b title={iter.id ?? ''}>{iter.show ? iterTitle(iter.show) : iter.id}</b> {tr('run was interrupted')}{r?.detail ? `:${r.detail.split('\n')[0]}` : ''}{tr('. You can resume it (or just say "continue" in the chat).')}</div>
        <div className="iter-opts-row">
          <button type="button" className="iter-opt primary" disabled={busy} onClick={() => void act(iter.resume)}>{tr('Resume')}</button>
          <button type="button" className="iter-opt" disabled={busy} onClick={iter.unload}>{tr('Discard and unload')}</button>
        </div>
      </div>
    );
  }
  if (iter.running) return null;
  // 已经载入了 iter:不再弹「载入别的 iter」选项(要换先卸载);只保留上面的中断续跑
  if (iter.id) return null;

  const key = lastReply?.at ?? 0;
  if (pick && pick.id !== iter.id && !dismissed.has(key)) {
    return (
      <div className="iter-opts">
        <div className="iter-opts-text">
          {pick.mode === 'seed'
            ? <>{tr('No ready-made iter exists in this directory; we suggest initializing one from the generic artifact seed with the goal "')}{pick.goal}" <b>{pick.id}</b> {tr('(artifact type')} {pick.artifact}{tr(') and run it directly')}{pick.why ? ` (${pick.why})` : ''}{tr('; to evolve over several generations, load the evolver instead.')}</>
            : pick.mode === 'derive'
            ? <>{tr('No iter fits exactly; we suggest adapting')} <b>{pick.id}</b> {tr('as a base')}{pick.changes?.length ? `: ${pick.changes.join('; ')}` : ''}.</>
            : <>{tr('This looks like an iter task; we recommend loading')} <b>{pick.id}</b>{pick.why ? ` (${pick.why})` : ''}.</>}
        </div>
        <div className="iter-opts-row">
          <button type="button" className="iter-opt primary" disabled={busy} onClick={() => void loadAndNotify(pick.id, pick.mode === 'derive' ? 'derive' : pick.mode === 'seed' ? 'seed' : 'load', pick.mode === 'seed' && pick.artifact ? { artifact: pick.artifact, goal: pick.goal ?? '' } : undefined)}>
            {pick.mode === 'seed' ? tr('Run with a seed-adapted prompt') : pick.mode === 'derive' ? tr('Load {0} as a template', pick.id) : tr('Load {0}', pick.id)}
          </button>
          <button type="button" className="iter-opt" onClick={() => setDismissed((s) => new Set(s).add(key))}>{tr('No thanks')}</button>
        </div>
      </div>
    );
  }

  const hits = sug && lastUser && sug.at === lastUser.at ? sug.items.filter((s) => s.score > 0 && s.id !== iter.id).slice(0, 3) : [];
  // 只推进化器时换个说法:人说的是「进化」,要的是用进化器改进,不是让他挑一个普通 iter
  const evolveOnly = hits.length > 0 && hits.every((s) => s.role === 'evolve');
  if (hits.length && lastUser && !dismissed.has(lastUser.at)) {
    return (
      <div className="iter-opts">
        <div className="iter-opts-text">{evolveOnly ? tr('Evolution request detected — load the evolver, then configure the seed iter and eval in the right panel:') : tr('This looks like an iter task — matching iters:')}</div>
        <div className="iter-opts-row">
          {hits.map((s, i) => (
            <button key={s.id} type="button" className={`iter-opt${i === 0 ? ' primary' : ''}`} disabled={busy} title={`${s.id}${s.why.length ? ' · ' + s.why.join(';') : ''}`}
              onClick={() => void loadAndNotify(s.id, 'load')}>
              {tr('Load')} {iterTitle(s)}<span className="iter-opt-score">{s.score}</span>
            </button>
          ))}
          <button type="button" className="iter-opt" onClick={() => setDismissed((s) => new Set(s).add(lastUser.at))}>{tr('Not now')}</button>
        </div>
      </div>
    );
  }
  return null;
}
