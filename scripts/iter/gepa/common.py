"""原生(native_run.py)与原语桥(bridge.py)共用的几样东西,两侧必须一字不差:

- JoinedAdapter:候选有多个组件时,把各组件按声明顺序用空行拼成系统提示(GEPA 自带的 DefaultAdapter 只用第一个组件,
  第二个组件改了也不影响输出,merge 就无从谈起)。单组件时与 DefaultAdapter 完全相同。
- sys_of:同一拼法,给 iter 图里的评测 agent 节点用。
- merge_dist:merge 抽取前的"分布"描述(候选集合与分数),作为随机端口的请求,两侧比对。
"""
from gepa import gepa_utils
from gepa.adapters.default_adapter.default_adapter import DefaultAdapter


def sys_of(candidate):
    return "\n\n".join(str(v) for v in candidate.values())


class JoinedAdapter(DefaultAdapter):
    def evaluate(self, batch, candidate, capture_traces=False):
        return super().evaluate(batch, {"_": sys_of(candidate)}, capture_traces=capture_traces)


def merge_dist(state):
    tracked = list(getattr(state, "per_program_tracked_scores", state.program_full_scores_val_set))
    cands = gepa_utils.find_dominator_programs(state.get_pareto_front_mapping(), tracked)
    return {"candidates": sorted(int(c) for c in cands), "scores": [round(float(s), 6) for s in tracked],
            "parents": [list(p) for p in state.parent_program_for_candidate]}
