"""原生 DGM 录制运行:原样调用 DGM_outer.main(),只在外部输入处挂钩记录(不改算法逻辑)。

记录(events.jsonl,每行一个事件,带 item = 本代第几个自改 / gen = 第几代):
  gen / entries        choose_selfimproves 的进入与返回
  random               DGM_outer 里 random.choices / random.random / random.choice 的分布与结果
  setup                自改容器起好后的 run_id / commit_hash / 亲代补丁列表
  llm                  诊断 LLM 的请求与原始回复(每次调用一条,含格式重试)
  patch                自改 coding agent 产出的 model_patch.diff(存在与否 + 内容)
  cleanup              自改容器清理
  env_images / solve / make_report / perf   分级评测各步(solve 每题一条)
  order                本代自改的完成顺序(as_completed 产出顺序,按提交下标)
  filter / archive     filter_compiled 与 update_archive 的结果
环境适配见 envshim.py;random 用 --seed 播种(原生不播种,录制里固定以便复现,结果仍按外部输入对待)。
用法:python native_run.py --out <dir> --seed 0 --model <model> --max_generation 2 --selfimprove_size 2
"""
import argparse
import contextvars
import json
import os
import random as _random
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import envshim  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument('--out', required=True)
ap.add_argument('--seed', type=int, default=0)
ap.add_argument('--model', default=os.environ.get('MAIN_MODEL') or None, required=not os.environ.get('MAIN_MODEL'), help='defaults to MAIN_MODEL')
ap.add_argument('--code_model', default=None)
ap.add_argument('--max_generation', type=int, default=2)
ap.add_argument('--selfimprove_size', type=int, default=2)
ap.add_argument('--selfimprove_workers', type=int, default=2)
ap.add_argument('--run_name', default=None)
args = ap.parse_args()
OUT = os.path.abspath(args.out)
os.makedirs(OUT, exist_ok=True)
os.environ['DGM_CODE_MODEL'] = 'oneapi/' + (args.code_model or args.model)
root = envshim.apply()

import DGM_outer  # noqa: E402
import self_improve_step as SI  # noqa: E402
import swe_bench.harness as H  # noqa: E402

ITEM = contextvars.ContextVar('item', default=None)
GEN = [-1]
LOCK = threading.Lock()
EV = open(os.path.join(OUT, 'events.jsonl'), 'w')
SEQ = [0]


def rec(kind, **kw):
    with LOCK:
        SEQ[0] += 1
        e = {'seq': SEQ[0], 'kind': kind, 'gen': GEN[0], 'item': ITEM.get(), 't': time.time(), **kw}
        EV.write(json.dumps(e, default=str) + '\n'); EV.flush()


rec('config', seed=args.seed, model=args.model, code_model=args.code_model or args.model,
    max_generation=args.max_generation, selfimprove_size=args.selfimprove_size, selfimprove_workers=args.selfimprove_workers,
    small=json.load(open('swe_bench/subsets/small.json')), medium=json.load(open('swe_bench/subsets/medium.json')),
    inject=os.environ.get('EVO_DGM_INJECT'), solve_timeout=envshim.SOLVE_TIMEOUT, max_tokens=int(os.environ.get('DGM_MAX_TOKENS') or 4096), network=envshim.NETWORK, dgm_root=root)

# ── 线程池:提交时带上提交者上下文;DGM_outer 这一层再按提交顺序标 item ──
class CtxPool(ThreadPoolExecutor):
    def __init__(self, *a, tag_items=False, **kw):
        super().__init__(*a, **kw); self._n = 0; self._tag = tag_items

    def submit(self, fn, *a, **kw):
        ctx = contextvars.copy_context()
        idx = self._n; self._n += 1
        def run():
            if self._tag:
                ITEM.set(idx)
            return fn(*a, **kw)
        return super().submit(ctx.run, run)


class OuterPool(CtxPool):
    def __init__(self, *a, **kw):
        super().__init__(*a, tag_items=True, **kw)


DGM_OUTER_POOL = OuterPool
DGM_outer.ThreadPoolExecutor = OuterPool
H.ThreadPoolExecutor = CtxPool

# ── 随机:DGM_outer 模块里的 random 换成记录代理 ──
_random.seed(args.seed)


class RecRandom:
    def choices(self, population, weights=None, k=1):
        r = _random.choices(population, weights, k=k)
        rec('random', fn='choices', dist={'population': list(population), 'weights': weights, 'k': k}, result=r); return r

    def random(self):
        r = _random.random(); rec('random', fn='random', dist={}, result=r); return r

    def choice(self, seq):
        try:
            r = _random.choice(seq)
        except Exception as e:   # 原生 random.choice([]) 抛 IndexError:录下这次失败的抽取再抛出
            rec('random', fn='choice', dist={'population': list(seq)}, error=repr(e)); raise
        rec('random', fn='choice', dist={'population': list(seq)}, result=r); return r


DGM_outer.random = RecRandom()

_choose = DGM_outer.choose_selfimproves
def choose(*a, **kw):
    GEN[0] += 1
    rec('gen', archive=list(a[1]))
    r = _choose(*a, **kw)
    rec('entries', value=r); return r
DGM_outer.choose_selfimproves = choose

_ac = DGM_outer.as_completed
def as_completed(fs, timeout=None):
    fs = list(fs); pos = {id(f): i for i, f in enumerate(fs)}; order = []
    for f in _ac(fs, timeout=timeout):
        order.append(pos[id(f)]); yield f
    rec('order', value=order)
DGM_outer.as_completed = as_completed

_fc = DGM_outer.filter_compiled
def filter_compiled(run_ids, *a, **kw):
    r = _fc(run_ids, *a, **kw); rec('filter', run_ids=list(run_ids), value=r); return r
DGM_outer.filter_compiled = filter_compiled

_ua = DGM_outer.update_archive
def update_archive(*a, **kw):
    r = _ua(*a, **kw); rec('archive', value=list(r)); return r
DGM_outer.update_archive = update_archive

_si = DGM_outer.self_improve
def self_improve(**kw):
    rec('si_start', parent_commit=kw.get('parent_commit'), entry=kw.get('entry'))
    try:
        m = _si(**kw)
    except Exception as e:
        rec('si_error', error=repr(e)[:500]); raise
    rec('si_end', metadata=m); return m
DGM_outer.self_improve = self_improve

# ── 自改一次里的外部输入 ──
class ContainerProxy:
    def __init__(self, c, state):
        self._c = c; self._s = state

    def __getattr__(self, k):
        return getattr(self._c, k)

    def exec_run(self, cmd, *a, **kw):
        r = envshim.inject_self_edit(self._c, cmd) or self._c.exec_run(cmd, *a, **kw)
        if isinstance(cmd, str) and 'commit -m' in cmd:
            self._s['commit_output'] = r.output.decode('utf-8', 'replace')
        if isinstance(cmd, list) and any('coding_agent.py' in str(x) for x in cmd):
            rec('agent_exit', exit_code=r.exit_code)
        return r


_bdc = SI.build_dgm_container
def build_dgm_container(client, root_dir, image_name, container_name, force_rebuild=False):
    c = _bdc(client, root_dir, image_name, container_name, force_rebuild=force_rebuild)
    if c is None:
        rec('container_fail', container_name=container_name); return None
    st = {}; p = ContainerProxy(c, st); _STATE.s = st; st['container_name'] = container_name
    MINE.add(container_name)
    return p
SI.build_dgm_container = build_dgm_container
_STATE = threading.local()
MINE = set()   # 本次运行建的自改容器;结束时只清这些(同机可能还有 iter 那一侧在跑)

_gmp = SI.get_model_patch_paths
def get_model_patch_paths(root_dir, dgm_dir, parent_commit):
    r = _gmp(root_dir, dgm_dir, parent_commit)
    st = getattr(_STATE, 's', {})
    st['patch_files'] = list(r)
    return r
SI.get_model_patch_paths = get_model_patch_paths

_grl = SI.get_response_from_llm
def get_response_from_llm(msg, client, model, system_message, print_debug=False, msg_history=None, temperature=0.7):
    st = getattr(_STATE, 's', {})
    if 'setup_done' not in st and 'commit_output' in st:
        st['setup_done'] = True
        rec('setup', container_name=st.get('container_name'), patch_files=st.get('patch_files'),
            commit_hash=st['commit_output'].split()[1].strip('[]'))
    try:
        resp, hist = _grl(msg=msg, client=client, model=model, system_message=system_message,
                          print_debug=print_debug, msg_history=msg_history, temperature=temperature)
    except Exception as e:
        rec('llm', model=model, system=system_message, msg=msg, temperature=temperature, error=repr(e)[:500]); raise
    rec('llm', model=model, system=system_message, msg=msg, temperature=temperature, response=resp)
    return resp, hist
SI.get_response_from_llm = get_response_from_llm

_cfc = SI.copy_from_container
def copy_from_container(container, src, dst):
    try:
        _cfc(container, src, dst)
    finally:
        if str(dst).endswith('model_patch.diff'):
            ok = os.path.exists(dst)
            rec('patch', exists=ok, text=open(dst).read() if ok else None)
SI.copy_from_container = copy_from_container

_cc = SI.cleanup_container
def cleanup_container(container):
    rec('cleanup', container_name=getattr(container, 'name', None)); return _cc(container)
SI.cleanup_container = cleanup_container

_harness = SI.harness
def harness(**kw):
    rec('harness', test_task_list=kw.get('test_task_list'), model_name_or_path=kw.get('model_name_or_path'),
        model_patch_paths=kw.get('model_patch_paths'), pred_dname=kw.get('pred_dname'))
    r = _harness(**kw); rec('harness_end', dnames=[str(x) for x in r]); return r
SI.harness = harness

_bei = H.build_env_images
def build_env_images(client, dataset, force_rebuild=False, max_workers=4):
    r = _bei(client, dataset=dataset, force_rebuild=force_rebuild, max_workers=max_workers)
    rec('env_images', ids=[e['instance_id'] for e in dataset], value=r); return r
H.build_env_images = build_env_images

_pe = H.process_entry
def process_entry(entry, out_dname, model_name_or_path, model_patch_paths):
    r = _pe(entry, out_dname, model_name_or_path, model_patch_paths)
    f = out_dname / (entry['instance_id'] + '.json')
    patch = json.load(open(f)).get('model_patch') if f.exists() else None
    rec('solve', instance_id=entry['instance_id'], out_dname=str(out_dname), model=model_name_or_path,
        patch_files=list(model_patch_paths or []), result=r, model_patch=patch); return r
H.process_entry = process_entry

_mr = SI.make_report
def make_report(dnames, **kw):
    r = _mr(dnames, **kw); rec('make_report', dnames=[str(d) for d in dnames], run_ids=kw.get('run_ids')); return r
SI.make_report = make_report

_gap = SI.get_all_performance
def get_all_performance(run_keyword, results_dir='./swe_bench'):
    p, o = _gap(run_keyword, results_dir=results_dir)
    rec('perf', run_keyword=run_keyword, results_dir=results_dir, value=o); return p, o
SI.get_all_performance = get_all_performance

_dp = SI.diagnose_problem
def diagnose_problem(*a, **kw):
    r = _dp(*a, **kw)
    if kw.get('max_attempts', 3) == 3:   # 只记最外层(递归重试的内层不记)
        rec('diag', problem_statement=r)
    return r
SI.diagnose_problem = diagnose_problem

SI.diagnose_model = 'oneapi/' + args.model

# ── 输出目录名固定:DGM_outer 用 datetime 起 run_id,这里换成 --run_name ──
run_name = args.run_name or f'native-s{args.seed}'
class _DT:
    class datetime:
        @staticmethod
        def now():
            class _N:
                def strftime(self, fmt): return run_name
            return _N()
DGM_outer.datetime = _DT

sys.argv = ['DGM_outer.py', '--max_generation', str(args.max_generation), '--selfimprove_size', str(args.selfimprove_size),
            '--selfimprove_workers', str(args.selfimprove_workers)]
t0 = time.time()
try:
    DGM_outer.main()
    rec('done', wall_s=time.time() - t0, output_dir=os.path.join(root, 'output_dgm', run_name))
finally:
    EV.close()
    try:
        import docker
        cl = docker.from_env()
        for c in cl.containers.list(all=True, filters={'name': 'dgm-container-'}):
            if c.name in MINE:
                c.remove(force=True)
    except Exception as e:  # noqa: BLE001
        print('cleanup failed', e)
print('NATIVE_DONE', run_name, round(time.time() - t0, 1))
