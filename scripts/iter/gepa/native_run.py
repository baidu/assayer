"""原生 GEPA 运行 + 录制(等价验证的 oracle 一侧)。

不改 GEPA 算法:用 GEPA 自己的 optimize();只在三处加录制:
  1. 任务 LM / 反思 LM:换成走 OneAPI 的客户端(两侧同一模型),记录 请求 -> 回复;
  2. 随机决策:包装 ParetoCandidateSelector.select_candidate_idx,抽取前记下候选分布,抽取后记下结果;
  3. 其余决策点:GEPA 自带 callbacks(minibatch 抽样、评测、反思数据集、提议、接受/拒绝、合并、前沿)全部落盘。

产物:<out>/events.jsonl(按发生顺序,一行一个事件)、<out>/result.json。
用法:python3 native_run.py --data count.json --model <model> --budget 100 --seed 0 --out runs/native-0 [--use-merge]
"""
import argparse
import concurrent.futures as cf
import json
import os
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "..", "..", "third_party", "gepa", "src"))

import gepa  # noqa: E402
from gepa import gepa_utils  # noqa: E402
from gepa.adapters.default_adapter.default_adapter import DefaultAdapter  # noqa: E402
from gepa.strategies import candidate_selector as cs  # noqa: E402
from gepa.proposer import merge as merge_mod  # noqa: E402

from common import JoinedAdapter, merge_dist  # noqa: E402

from oneapi import chat  # noqa: E402


class Recorder:
    def __init__(self, path):
        self.f = open(path, "w", encoding="utf-8")
        self.lock = threading.Lock()
        self.seq = 0

    def emit(self, kind, **kw):
        with self.lock:
            self.seq += 1
            rec = {"seq": self.seq, "t": round(time.time(), 3), "kind": kind, **kw}
            self.f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
            self.f.flush()


REC = None


class BatchLM:
    """给 DefaultAdapter 用的 batch_complete:并发调用、结果按请求顺序返回(与 GEPA 自带 LM 语义一致)。"""

    def __init__(self, model, workers=6, max_tokens=4000):
        self.model, self.workers, self.max_tokens = model, workers, max_tokens

    def batch_complete(self, requests, max_workers=None, **_):
        def one(i_msgs):
            i, msgs = i_msgs
            out = chat(msgs, self.model, temperature=0.0, max_tokens=self.max_tokens)
            REC.emit("llm", role="task", idx=i, model=self.model, request=msgs, response=out)
            return out
        with cf.ThreadPoolExecutor(self.workers) as ex:
            return list(ex.map(one, list(enumerate(requests))))


class ReflectionLM:
    def __init__(self, model, max_tokens=4000):
        self.model, self.max_tokens = model, max_tokens

    def __call__(self, prompt):
        msgs = prompt if isinstance(prompt, list) else [{"role": "user", "content": prompt}]
        out = chat(msgs, self.model, temperature=0.0, max_tokens=self.max_tokens)
        REC.emit("llm", role="reflection", model=self.model, request=msgs, response=out)
        return out


def patch_selector():
    orig = cs.ParetoCandidateSelector.select_candidate_idx

    def wrapped(self, state):
        front = gepa_utils.remove_dominated_programs(state.get_pareto_front_mapping(),
                                                     scores=state.per_program_tracked_scores)
        freq = {}
        for progs in front.values():
            for p in progs:
                freq[p] = freq.get(p, 0) + 1
        choice = orig(self, state)
        REC.emit("random", node="select", candidates=sorted(freq.items()), choice=choice)
        return choice

    cs.ParetoCandidateSelector.select_candidate_idx = wrapped


def patch_merge():
    """merge 的两处随机抽取(挑一对后代 + 共同祖先并拼出合并候选;挑子样本)录成 random 事件。"""
    orig_pair = merge_mod.sample_and_attempt_merge_programs_by_common_predictors
    orig_sub = merge_mod.MergeProposer.select_eval_subsample_for_merged_program
    cur = {}

    def pair(*a, **k):
        st = cur.get("state")
        dist = merge_dist(st) if st is not None else None
        out = orig_pair(*a, **k)
        res = None if out is None else {"candidate": out[0], "id1": out[1], "id2": out[2], "ancestor": out[3]}
        REC.emit("random", node="merge-pair", candidates=dist, choice=res)
        return out

    def sub(self, s1, s2, num_subsample_ids=5):
        ids = orig_sub(self, s1, s2, num_subsample_ids)
        REC.emit("random", node="merge-sub", candidates={"n": num_subsample_ids}, choice=list(ids))
        return ids

    orig_propose = merge_mod.MergeProposer.propose

    def propose(self, state):
        cur["state"] = state
        return orig_propose(self, state)

    merge_mod.sample_and_attempt_merge_programs_by_common_predictors = pair
    merge_mod.MergeProposer.select_eval_subsample_for_merged_program = sub
    merge_mod.MergeProposer.propose = propose


class CallbackRecorder:
    """把 GEPA 全部 callback 事件落盘(轨迹的决策点)。"""

    def __getattr__(self, name):
        if not name.startswith("on_"):
            raise AttributeError(name)

        def handler(event):
            ev = dict(event)
            for k in ("trajectories", "outputs"):     # 体积大且与 llm 事件重复,只留条数
                if isinstance(ev.get(k), list):
                    ev[k] = len(ev[k])
            REC.emit("cb", name=name, event=ev)
        return handler


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--model", default=os.environ.get("MAIN_MODEL") or None, required=not os.environ.get("MAIN_MODEL"), help="defaults to MAIN_MODEL")
    ap.add_argument("--reflection-model", default=None)
    ap.add_argument("--budget", type=int, default=100)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--use-merge", action="store_true")
    ap.add_argument("--components", type=int, default=1, help="number of candidate components: 1 = the original single component; 2 = system_prompt + answer_format")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    global REC
    REC = Recorder(os.path.join(a.out, "events.jsonl"))
    data = json.load(open(a.data, encoding="utf-8"))
    seed_candidate = {"system_prompt": "You are a helpful assistant."}
    if a.components >= 2:
        seed_candidate["answer_format"] = "Follow the answer format requested in the question."
    patch_selector()
    patch_merge()
    adapter = JoinedAdapter(model=lambda msgs: "", max_litellm_workers=6)
    adapter._lm = BatchLM(a.model)                      # 走并发 batch 路径,结果顺序不变
    config = {"model": a.model, "reflection_model": a.reflection_model or a.model, "budget": a.budget,
              "seed": a.seed, "use_merge": a.use_merge, "components": a.components, "data": os.path.abspath(a.data),
              "seed_candidate": seed_candidate}
    REC.emit("config", **config)
    t0 = time.time()
    res = gepa.optimize(seed_candidate=seed_candidate, trainset=data["train"], valset=data["val"], adapter=adapter,
                        reflection_lm=ReflectionLM(a.reflection_model or a.model), max_metric_calls=a.budget,
                        seed=a.seed, use_merge=a.use_merge, callbacks=[CallbackRecorder()],
                        run_dir=os.path.join(a.out, "gepa_run"), display_progress_bar=False)
    out = {"config": config, "wall_s": round(time.time() - t0, 1), "best_idx": res.best_idx,
           "best_candidate": res.best_candidate, "val_scores": res.val_aggregate_scores,
           "num_candidates": len(res.candidates)}
    json.dump(out, open(os.path.join(a.out, "result.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    REC.emit("end", **{k: v for k, v in out.items() if k != "config"})
    print(json.dumps({k: out[k] for k in ("wall_s", "best_idx", "val_scores", "num_candidates")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
