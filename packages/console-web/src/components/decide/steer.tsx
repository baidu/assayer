import { translateLabel } from '../../i18n';
// 决策工位 · 流水线运行状态(live)查询。
// 运行中插话(steer)入口已下线;要影响流水线就暂停→写建议/文件→续跑。
// 这里只保留 live 状态:供「续跑卡片」在流水线运行中置灰、以及顶部「运行中 · 阶段」标题用。
import { decideApi, type LiveInfo, type SteerItem } from '../../api/decide';
import { usePoll } from '../../api/client';
import { stageLabel } from '../../lib/status';

const KIND_LABEL: Record<string, string> = {
    fullloop: 'Full loop', modifier: '② Modify', baserepair: '② Baseline repair', test: '③ Test', review: '④ Review', s1: 'Full loop',
};

export function liveText(live: LiveInfo): string {
    return `${translateLabel(KIND_LABEL[live.kind] ?? live.kind)}${live.stage ? ` · ${stageLabel(live.stage)}` : ''}`;
}

export function useSteers(issueId: string): { steers: SteerItem[]; live: LiveInfo | null; reload: () => void } {
    const poll = usePoll(() => decideApi.steers(issueId), 5000, [issueId]);
    return { steers: poll.data?.steers ?? [], live: poll.data?.live ?? null, reload: poll.reload };
}
