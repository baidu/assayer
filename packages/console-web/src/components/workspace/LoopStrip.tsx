// issue 顶部的全局 loop 进度条:五个大步骤横排,带小格的步骤(问题分析 / 修改 / 测试 / 复核)下面画分段进度。
import { tr, translateLabel } from '../../i18n';
import { useEffect, useRef } from 'react';
import type { LoopStep } from '../../lib/loop';

// 完成:对勾(pathLength=1,描边动画按比例画);未过:竖线 + 点。连带停住的步骤不放图标
const MARK: Record<LoopStep['state'], JSX.Element | null> = {
    done: <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path className="check" pathLength={1} d="M2.75 6.25l2.25 2.25 4.25-4.75" /></svg>,
    failed: <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M6 3v3.5" /><circle cx="6" cy="9" r="0.6" fill="currentColor" /></svg>,
    stopped: null,
    running: null,
    pending: null,
};

const STATE_SR: Record<LoopStep['state'], string> = { done: 'Done', running: 'In progress', failed: 'Failed', stopped: 'Stopped', pending: 'Not started' };

export function LoopStrip({ steps }: { steps: LoopStep[] }): JSX.Element {
    // 弹出/描边只在某一步的状态「刚变」时播一次;首次渲染(切 issue)记下基线,不播
    const prev = useRef<Record<string, string> | null>(null);
    const changed = (s: LoopStep): boolean => !!prev.current && prev.current[s.id] !== s.state;
    useEffect(() => { prev.current = Object.fromEntries(steps.map((s) => [s.id, s.state])); });
    return (
        <ol className="loop-strip" aria-label={tr('Overall loop progress')}>
            {steps.map((s, i) => (
                <li
                    key={s.id} className={`loop-step ${s.state}${i > 0 && steps[i - 1]!.state === 'done' ? ' lit' : ''}${changed(s) ? ' just' : ''}`}
                    aria-current={s.state === 'running' ? 'step' : undefined}
                >
                    {i > 0 ? <span className="loop-line" aria-hidden="true" /> : null}
                    <span className="loop-dot" aria-hidden="true">{MARK[s.state]}</span>
                    <span className="loop-text">
                        <b>{s.label}<span className="sr-only">:{translateLabel(STATE_SR[s.state])}</span></b>
                        {s.note ? <span className="loop-note">{s.note}</span> : null}
                        {s.segs?.length ? (
                            <span className="loop-segs" role="img" aria-label={s.segTitle ?? tr('{0} sub-stages', s.label)} title={s.segTitle}>
                                {s.segs.map((g, j) => <i key={j} className={g.state} title={g.label} aria-hidden="true" />)}
                            </span>
                        ) : null}
                    </span>
                </li>
            ))}
        </ol>
    );
}
