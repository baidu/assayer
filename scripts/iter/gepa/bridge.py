"""GEPA 原语桥(iter 一侧用):一个常驻进程持有 GEPAState,按 JSON 行请求调用 GEPA 原生函数。

控制流由 iter 图决定;这里每个 op 只做"单步"(选亲代、抽 minibatch、打分、建反思数据集与反思 prompt、
解析反思输出、入档)。LLM 调用不在这里做,由 iter 的 agent 节点经端口发出,再把输出交回来打分。
随机 op(select_draw / sample_draw)用与原生 optimize() 相同的共享 rng(Random(seed)),
回放时 iter 注入录下的结果、不调这两个 op,所以其余 op 一律显式接收决策参数(parent_idx、ids)。

协议:stdin 每行 {"id":n,"op":"...","args":{...}},stdout 每行 {"id":n,"ok":true,"result":...} 或 {"ok":false,"error":"..."}。
"""
import json
import os
import random
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", "third_party", "gepa", "src"))

from gepa import gepa_utils  # noqa: E402
from gepa.core.data_loader import ensure_loader  # noqa: E402
from gepa.core.state import ValsetEvaluation, initialize_gepa_state  # noqa: E402
from gepa.strategies.instruction_proposal import parse_proposal  # noqa: E402
from gepa.strategies.batch_sampler import EpochShuffledBatchSampler  # noqa: E402
from gepa.strategies.candidate_selector import (  # noqa: E402
    CurrentBestCandidateSelector, EpsilonGreedyCandidateSelector, ParetoCandidateSelector, TopKParetoCandidateSelector)
from gepa.strategies.component_selector import RoundRobinReflectionComponentSelector  # noqa: E402
from gepa.strategies.instruction_proposal import InstructionProposalSignature  # noqa: E402
from gepa.proposer import merge as merge_mod  # noqa: E402

sys.path.insert(0, HERE)
from common import JoinedAdapter, merge_dist, sys_of  # noqa: E402


class _Silent:
    def log(self, *a, **k):
        pass


class _Fixed:
    """让 DefaultAdapter.evaluate 用给定的输出(按顺序)代替 LM 调用:打分、反馈、轨迹全走原生代码。"""

    def __init__(self, outs):
        self.outs = list(outs)

    def batch_complete(self, requests, **_):
        assert len(requests) == len(self.outs), (len(requests), len(self.outs))
        return self.outs


S = {}


def _eval(candidate, batch, outputs, capture):
    S["adapter"]._lm = _Fixed(outputs)
    return S["adapter"].evaluate(batch, candidate, capture_traces=capture)


def op_init(a):
    data = json.load(open(a["data"], encoding="utf-8"))
    S["train"] = ensure_loader(data["train"])
    S["val"] = ensure_loader(data["val"])
    S["rng"] = random.Random(a.get("seed", 0))
    # 常数与选择器取自 iter 的 iterator.config(经 init 节点的输入传进来;缺省 = GEPA 原默认)
    S["selector_spec"] = _cfg(a, "selector", "pareto")
    S["selector"] = _candidate_selector(S["selector_spec"], S["rng"])
    S["sampler"] = EpochShuffledBatchSampler(minibatch_size=_cfg(a, "minibatch", 3), rng=S["rng"])
    S["module_selector"] = _component_selector(_cfg(a, "component_selector", "round_robin"))
    S["adapter"] = JoinedAdapter(model=lambda m: "")
    seed = a["seed_candidate"]
    ids = list(S["val"].all_ids())
    ev = _eval(seed, S["val"].fetch(ids), a["outputs"], False)
    vev = ValsetEvaluation(outputs_by_val_id=dict(zip(ids, ev.outputs)), scores_by_val_id=dict(zip(ids, ev.scores)))
    S["state"] = initialize_gepa_state(run_dir=None, logger=_Silent(), seed_candidate=seed, seed_valset_evaluation=vev,
                                       track_best_outputs=True, frontier_type=_cfg(a, "frontier_type", "instance"), evaluation_cache=None)
    # merge 只借 MergeProposer 的两个抽取函数与它的 merges_performed 记账;调度(merges_due 等)在 iter 图上
    S["merger"] = merge_mod.MergeProposer(logger=_Silent(), valset=S["val"], evaluator=None, use_merge=True,
                                          max_merge_invocations=_cfg(a, "max_merge", 5), val_overlap_floor=_cfg(a, "val_overlap_floor", 5),
                                          rng=S["rng"])
    return {"total_evals": S["state"].total_num_evals, "val_scores": ev.scores, "valset": [S["val"].fetch([i])[0] for i in ids]}


def _cfg(a, k, default):
    v = a.get(k)
    return default if v is None else v


def _candidate_selector(spec, rng):
    """iterator.config.selector:"pareto" / "current_best",或 {"type": "epsilon_greedy", "epsilon": x} / {"type": "top_k_pareto", "k": n}。"""
    t = spec if isinstance(spec, str) else spec.get("type")
    if t == "pareto":
        return ParetoCandidateSelector(rng=rng)
    if t == "current_best":
        return CurrentBestCandidateSelector()
    if t == "epsilon_greedy":
        return EpsilonGreedyCandidateSelector(epsilon=float(spec.get("epsilon", 0.1)), rng=rng)
    if t == "top_k_pareto":
        return TopKParetoCandidateSelector(k=int(spec.get("k", 3)), rng=rng)
    raise ValueError(f"Unknown parent selector {spec!r} (expected pareto / current_best / epsilon_greedy / top_k_pareto; for a new algorithm, replace the select node with a file: runner)")


def _component_selector(name):
    """iterator.config.componentSelector:图上每轮只反思一个组件(reflect 节点一次调用),所以只收 round_robin。"""
    if name == "round_robin":
        return RoundRobinReflectionComponentSelector()
    raise ValueError(f"Unknown component selector {name!r} (the graph reflects on one component per round, so only round_robin is supported; to change several components at once, edit the graph so reflect runs over prep.slots)")


def op_iteration_start(a):
    st = S["state"]
    st.i += 1
    st.full_program_trace.append({"i": st.i, "iteration_id": f"it{st.i}"})
    return {"i": st.i}


def op_select_dist(a):
    st = S["state"]
    front = gepa_utils.remove_dominated_programs(st.get_pareto_front_mapping(), scores=st.per_program_tracked_scores)
    freq = {}
    for progs in front.values():
        for p in progs:
            freq[p] = freq.get(p, 0) + 1
    dist = sorted([list(x) for x in freq.items()])
    # 录制里的"分布"请求:Pareto 时就是前沿频次(与原生录制同形);别的选择器带上选择器名
    return dist if S["selector_spec"] == "pareto" else {"selector": S["selector_spec"], "front": dist}


def op_select_facts(a):
    """给 file: runner 换亲代选择用的事实:Pareto 前沿频次、各候选 valset 均分、子代数。runner 拿不到 GEPAState,只看这些。"""
    st = S["state"]
    front = gepa_utils.remove_dominated_programs(st.get_pareto_front_mapping(), scores=st.per_program_tracked_scores)
    freq = {}
    for progs in front.values():
        for p in progs:
            freq[p] = freq.get(p, 0) + 1
    children = [0] * len(st.program_candidates)
    for parents in st.parent_program_for_candidate:
        for p in parents or []:
            if p is not None:
                children[p] += 1
    return {"front": sorted([list(x) for x in freq.items()]), "scores": list(st.program_full_scores_val_set),
            "children": children, "n": len(st.program_candidates), "iteration": st.i}


def op_select_draw(a):
    return S["selector"].select_candidate_idx(S["state"])


def op_candidate(a):
    return S["state"].program_candidates[a["idx"]]


def op_sys(a):
    return sys_of(a["candidate"])


def op_merge_dist(a):
    return merge_dist(S["state"])


def op_merge_pair_draw(a):
    """与 MergeProposer.propose 里同一段:挑一对后代与共同祖先、拼合并候选,并记 merges_performed[0]。"""
    st, m = S["state"], S["merger"]
    tracked = list(getattr(st, "per_program_tracked_scores", st.program_full_scores_val_set))
    cands = gepa_utils.find_dominator_programs(st.get_pareto_front_mapping(), tracked)

    def overlap(i, j):
        return len(set(st.prog_candidate_val_subscores[i].keys()) & set(st.prog_candidate_val_subscores[j].keys())) >= m.val_overlap_floor
    out = merge_mod.sample_and_attempt_merge_programs_by_common_predictors(
        agg_scores=tracked, rng=m.rng, merge_candidates=cands, merges_performed=m.merges_performed,
        program_candidates=st.program_candidates, parent_program_for_candidate=st.parent_program_for_candidate,
        has_val_support_overlap=overlap)
    if out is None:
        return None
    m.merges_performed[0].append((out[1], out[2], out[3]))
    return {"candidate": out[0], "id1": out[1], "id2": out[2], "ancestor": out[3]}


def op_merge_sub_draw(a):
    st = S["state"]
    return list(S["merger"].select_eval_subsample_for_merged_program(
        st.prog_candidate_val_subscores[a["id1"]], st.prog_candidate_val_subscores[a["id2"]], num_subsample_ids=_cfg(a, "n", 5)))


def op_val_batch(a):
    return S["val"].fetch(a["ids"])


def op_merge_scored(a):
    """合并候选在子样本上打分,返回新旧分数;接受判据在图上 accChk(engine 原规则:sum(新) >= max(两个亲代在同一子样本上的和))。"""
    st = S["state"]
    ids = a["ids"]
    ev = _eval(a["candidate"], S["val"].fetch(ids), a["outputs"], False)
    st.increment_evals(len(ids))
    before = [sum(st.prog_candidate_val_subscores[a["id1"]][k] for k in ids), sum(st.prog_candidate_val_subscores[a["id2"]][k] for k in ids)]
    after = list(ev.scores)
    return {"before": before, "after": after, "total_evals": st.total_num_evals}


def op_sample_draw(a):
    return list(S["sampler"].next_minibatch_ids(S["train"], S["state"]))


def op_batch(a):
    return S["train"].fetch(a["ids"])


def op_parent_scored(a):
    st = S["state"]
    cand = st.program_candidates[a["parent_idx"]]
    ev = _eval(cand, S["train"].fetch(a["ids"]), a["outputs"], True)
    S["parent_eval"] = ev
    st.increment_evals(len(a["ids"]))
    return {"scores": ev.scores, "total_evals": st.total_num_evals}


def op_reflect_prep(a):
    st = S["state"]
    pidx = a["parent_idx"]
    cand = st.program_candidates[pidx]
    ev = S["parent_eval"]
    names = S["module_selector"](st, ev.trajectories, ev.scores, pidx, cand)
    rds = S["adapter"].make_reflective_dataset(cand, ev, names)
    slots = []
    for name in names:
        if name not in rds or not rds.get(name):
            continue
        slots.append({"component": name, "curr_param": cand[name], "side_info": side_info(rds[name])})
    return {"components": names, "slots": slots}


def side_info(dataset):
    """反思数据集的 markdown 格式化(GEPA 原生 format_samples):模板只含 <side_info> 时 prompt_renderer 的输出就是它。
    反思 prompt 的正文在 iter 的 gepa/prompts/reflect.md,图上渲染。"""
    p = InstructionProposalSignature.prompt_renderer(
        {"current_instruction_doc": "", "dataset_with_feedback": dataset, "prompt_template": "<curr_param><side_info>"})
    if not isinstance(p, str):
        raise ValueError("Reflective dataset contains images: the iter text templates do not support multimodal reflection")
    return p


def op_parse(a):
    parsed = parse_proposal(InstructionProposalSignature, a["raw"].strip())
    if parsed.text is None:
        return {"candidate": None, "error": str(parsed.error)}
    cand = dict(S["state"].program_candidates[a["parent_idx"]])
    cand[a["component"]] = parsed.text
    return {"candidate": cand, "sys": sys_of(cand)}


def op_child_scored(a):
    st = S["state"]
    ev = _eval(a["candidate"], S["train"].fetch(a["ids"]), a["outputs"], True)
    st.increment_evals(len(a["ids"]))
    return {"scores": ev.scores, "total_evals": st.total_num_evals}


def op_add(a):
    st = S["state"]
    ids = list(S["val"].all_ids())
    ev = _eval(a["candidate"], S["val"].fetch(ids), a["outputs"], False)
    vev = ValsetEvaluation(outputs_by_val_id=dict(zip(ids, ev.outputs)), scores_by_val_id=dict(zip(ids, ev.scores)))
    disc = st.total_num_evals
    st.increment_evals(len(ids))
    st.num_full_ds_evals += 1
    parents = a["parent_idx"] if isinstance(a["parent_idx"], list) else [a["parent_idx"]]
    idx = st.update_state_with_new_program(parent_program_idx=parents, new_program=a["candidate"],
                                           valset_evaluation=vev, run_dir=None,
                                           num_metric_calls_by_discovery_of_new_program=disc)
    return {"new_idx": idx, "total_evals": st.total_num_evals, "val_scores": ev.scores}


def op_result(a):
    st = S["state"]
    scores = list(st.program_full_scores_val_set)
    best = max(range(len(scores)), key=lambda i: scores[i])
    return {"best_idx": best, "val_scores": scores, "num_candidates": len(st.program_candidates),
            "best_candidate": st.program_candidates[best], "total_evals": st.total_num_evals}


OPS = {k[3:]: v for k, v in globals().items() if k.startswith("op_")}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        try:
            res = {"id": req["id"], "ok": True, "result": OPS[req["op"]](req.get("args", {}))}
        except Exception as e:  # noqa: BLE001
            res = {"id": req["id"], "ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-1500:]}
        sys.stdout.write(json.dumps(res, ensure_ascii=False, default=str) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
