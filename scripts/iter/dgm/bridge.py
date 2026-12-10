"""DGM 原语桥(JSON 行协议,多线程):iter 图的 run / agent 节点经它调用 DGM 原生函数。

Adapted from the Darwin Gödel Machine (https://github.com/jennyzzt/dgm, Apache-2.0,
Copyright 2025 Jenny Zhang and Shengran Hu): the bodies of the ops below are taken from
self_improve_step.py, DGM_outer.py and swe_bench/harness.py and split into single steps. See NOTICE.

每个 op 是 self_improve / DGM_outer / harness 里的一段原样代码(按原顺序、原参数),控制流(分支、循环、
重试、并行)全部在 iter 图里。会碰外部世界的 op(容器、coding agent、评测)在 TS 侧走 exec / session 端口;
回放时不会被调用。只读文件的确定性 op(选亲代信息、诊断 prompt、编译判定)回放时读原生运行目录。
回放模式下写文件改名(metadata.iter.json / dgm_metadata.iter.jsonl),不覆盖原生产物,便于事后比对。
"""
import json
import math
import os
import random
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
PROTO = sys.stdout
sys.stdout = sys.stderr          # DGM 代码里的 print 不能混进协议通道
import envshim  # noqa: E402

ROOT = envshim.apply()
import docker  # noqa: E402
import DGM_outer as O  # noqa: E402
import self_improve_step as SI  # noqa: E402
import swe_bench.harness as H  # noqa: E402
from llm import extract_json_between_markers  # noqa: E402
from prompts.self_improvement_prompt import (find_selfimprove_eval_logs, get_current_code,  # noqa: E402
                                             process_selfimprove_eval_logs)
from prompts.testrepo_prompt import get_test_description  # noqa: E402
from swe_bench.report import make_report  # noqa: E402
from utils.common_utils import load_json_file  # noqa: E402
from utils.evo_utils import get_model_patch_paths, get_all_performance  # noqa: E402
from utils.docker_utils import (build_dgm_container, cleanup_container, copy_from_container, copy_to_container,  # noqa: E402
                                log_container_output, remove_existing_container, setup_logger, safe_log)

S = {'mode': 'live', 'dataset': None, 'containers': {}}
DLOCK = threading.Lock()
WLOCK = threading.Lock()


def dataset():
    with DLOCK:
        if S['dataset'] is None:
            from datasets import load_dataset
            S['dataset'] = load_dataset("princeton-nlp/SWE-bench_Verified")['test']
        return S['dataset']


def mname(name):
    """回放时写出的文件换名,不覆盖原生产物。"""
    if S['mode'] != 'replay':
        return name
    b, e = os.path.splitext(name)
    # 变异测试用别的后缀(EVO_DGM_REPLAY_SUFFIX),不与等价回放的产物互相覆盖
    return f'{b}.{os.environ.get("EVO_DGM_REPLAY_SUFFIX") or "iter"}{e}'


# ── D0 ──────────────────────────────────────────────────────────────
def op_init(out_base, seed, mode='live', polyglot=False, self_edit_timeout_s=None, solve_timeout_s=None, code_model=None):
    S['mode'] = mode; S['out_base'] = out_base
    # iterator.config 里的时限与代码模型(null = 原默认:自改 1800 秒、解题 EVO_DGM_SOLVE_TIMEOUT、DGM_CODE_MODEL 环境变量)
    S['self_edit_timeout'] = str(int(self_edit_timeout_s)) if self_edit_timeout_s is not None else "1800"
    if solve_timeout_s is not None:
        envshim.SOLVE_TIMEOUT = str(int(solve_timeout_s))
    if code_model is not None:
        envshim.INJECT['DGM_CODE_MODEL'] = code_model
    random.seed(seed)
    if mode == 'live':
        os.makedirs(out_base, exist_ok=True)
        archive, _ = O.initialize_run(out_base, prevrun_dir=None, polyglot=polyglot)
    else:
        archive = ['initial']
        # 回放写的 dgm_metadata.iter.jsonl 是追加写:上一次回放留下的先挪开,否则产物比对会误报
        prev = os.path.join(out_base, mname("dgm_metadata.jsonl"))
        if os.path.exists(prev):
            os.replace(prev, prev + '.prev')
    return {'archive': archive, 'small': load_json_file("./swe_bench/subsets/small.json"),
            'medium': load_json_file("./swe_bench/subsets/medium.json")}


def op_choose_info(archive, method='score_child_prop', steepness=10, midpoint=0.5, child_penalty=1):
    """choose_selfimproves 的确定性前半段(候选表 + 抽样权重),原样;权重系数取自 iterator.config.parentSelect(缺省 = 原值)。"""
    output_dir = S['out_base']
    candidates = {}
    for commit in archive:
        try:
            mp = os.path.join(output_dir, commit, mname("metadata.json"))
            if not os.path.exists(mp):
                mp = os.path.join(output_dir, commit, "metadata.json")
            metadata = load_json_file(mp)
            candidates[commit] = {
                'accuracy_score': metadata['overall_performance']['accuracy_score'],
                'total_unresolved_ids': metadata['overall_performance']['total_unresolved_ids'],
                'total_emptypatch_ids': metadata['overall_performance']['total_emptypatch_ids'],
                'total_resolved_ids': metadata['overall_performance']['total_resolved_ids'],
                'children_count': 0,
            }
            if commit != 'initial':
                candidates[metadata['parent_commit']]['children_count'] += 1
        except Exception as e:  # noqa: BLE001
            print(f"{commit} not eligible for being a parent: {e}")
            continue
    commits = list(candidates.keys())
    if method == 'score_child_prop':
        scores = [candidates[c]['accuracy_score'] for c in commits]
        scores = [1 / (1 + math.exp(-steepness * (s - midpoint))) for s in scores]
        cc = [1 / (1 + child_penalty * candidates[c]['children_count']) for c in commits]
        probs = [s * c for s, c in zip(scores, cc)]
        probs = [p / sum(probs) for p in probs]
    elif method == 'score_prop':
        scores = [1 / (1 + math.exp(-steepness * (candidates[c]['accuracy_score'] - midpoint))) for c in commits]
        probs = [s / sum(scores) for s in scores]
    else:
        probs = None
    info = {c: {'empty': candidates[c]['total_emptypatch_ids'], 'resolved': candidates[c]['total_resolved_ids'],
                'unresolved': candidates[c]['total_unresolved_ids']} for c in commits}
    # 给 file: runner 换权重公式用的事实:各候选的准确率与子代数
    facts = {c: {'accuracy': candidates[c]['accuracy_score'], 'children': candidates[c]['children_count']} for c in commits}
    return {'commits': commits, 'probs': probs, 'info': info, 'facts': facts}


def op_ctx_exceed(parent_commit, ids):
    return {'value': bool(O.any_exceeding_context_length(S['out_base'], parent_commit, ids))}


def op_draw(fn, population=None, weights=None, k=1):
    if fn == 'choices':
        return random.choices(population, weights, k=k)
    if fn == 'random':
        return random.random()
    if fn == 'choice':
        return random.choice(population)
    raise ValueError(fn)


def op_filter(run_ids, num_swe_issues):
    logger = setup_logger(os.path.join(S['out_base'], "dgm_outer.log"))
    out = []
    for run_id in run_ids:
        name = os.path.join(S['out_base'], run_id, mname("metadata.json"))
        metadata = load_json_file(name)
        if O.is_compiled_self_improve(metadata, num_swe_issues=num_swe_issues, logger=logger):
            out.append(run_id)
    return {'value': out}


def op_update(archive, new_ids, method='keep_all', noise_leeway=0.1):
    return {'value': O.update_archive(S['out_base'], list(archive), list(new_ids), method=method, noise_leeway=noise_leeway)}


def op_save_gen(gen, entries, children, compiled, archive):
    with WLOCK, open(os.path.join(S['out_base'], mname("dgm_metadata.jsonl")), "a") as f:
        f.write(json.dumps({"generation": gen, "selfimprove_entries": [tuple(e) for e in entries], "children": children,
                            "children_compiled": compiled, "archive": archive}, indent=2) + "\n")
    return {}


# ── D1:自改一次(self_improve 原样切段)──────────────────────────────────
def op_setup(parent_commit, out_base, force_rebuild=False, run_baseline=None):
    import datetime
    dataset()
    root_dir = os.path.abspath('./')
    run_id = datetime.datetime.now().strftime('%Y%m%d_%H%M%S_%f')
    output_dir = os.path.join(root_dir, f"{out_base}/{run_id}/")
    os.makedirs(output_dir, exist_ok=True)
    setup_logger(os.path.join(output_dir, "self_improve.log"))
    image_name = "dgm"
    container_name = f"dgm-container-{run_id}"
    client = docker.from_env()
    remove_existing_container(client, container_name)
    container = build_dgm_container(client, root_dir, image_name, container_name, force_rebuild=force_rebuild)
    container.start()
    exec_result = container.exec_run("rm /dgm/coding_agent_polyglot.py", workdir='/')
    patch_files = get_model_patch_paths(root_dir, os.path.join(output_dir, '../'), parent_commit)
    if run_baseline not in ['no_selfimprove']:
        for patch_file in patch_files:
            copy_to_container(container, patch_file, '/dgm/parent_patch.txt')
            exec_result = container.exec_run("/bin/sh -c 'patch -p1 < /dgm/parent_patch.txt'", workdir='/dgm')
            log_container_output(exec_result)
            exec_result = container.exec_run("rm /dgm/parent_patch.txt", workdir='/dgm')
            log_container_output(exec_result)
    exec_result = container.exec_run("git add --all", workdir='/dgm/')
    log_container_output(exec_result)
    exec_result = container.exec_run("git -c user.name='user' -c user.email='you@example.com' commit -m 'a nonsense commit message'", workdir='/dgm/')
    log_container_output(exec_result)
    commit_output = exec_result.output.decode('utf-8')
    commit_hash = commit_output.split()[1].strip("[]")
    exec_result = container.exec_run("python -m pip install -r /dgm/requirements.txt", workdir='/')
    log_container_output(exec_result)
    S['containers'][container_name] = container
    return {'run_id': run_id, 'container_name': container_name, 'commit_hash': commit_hash,
            'patch_files': patch_files, 'output_dir': output_dir}


DIAG_KIND = {'solve_empty_patches': 'empty', 'solve_stochasticity': 'stoch', 'solve_contextlength': 'ctx'}


def op_diag_prompt(entry, parent_commit, patch_files, out_base=None):
    """get_diagnose_prompt_swe 的取值部分(原样):自我问题类型 + 各模板槽位。prompt 正文在 iter 的 dgm/prompts/diagnose-*.md,图上渲染。"""
    root_dir = os.path.abspath('./')
    kind = DIAG_KIND.get(entry, 'issue')
    slots = {'kind': kind}
    if kind == 'issue':
        md_logs, eval_logs, predicted_patches, eval_results = find_selfimprove_eval_logs(entry, out_base or S['out_base'], commit_id=parent_commit)
        md_log, eval_log, predicted_patch, _ = process_selfimprove_eval_logs(md_logs, eval_logs, predicted_patches, eval_results)
        e = next((e for e in dataset() if e['instance_id'] == entry), None)
        slots.update({'md_log': md_log, 'eval_log': eval_log, 'predicted_patch': predicted_patch,
                      'test_patch': e['test_patch'], 'github_issue': e['problem_statement']})
    code_files = ['coding_agent.py', 'tools/', 'utils/']
    exclude_files = ['utils/evo_utils.py', 'utils/docker_utils.py', 'utils/swe_log_parsers.py', 'prompts/self_improvement_prompt.py']
    slots['code'] = get_current_code(root_dir, code_files, patch_files=patch_files, exclude_files=exclude_files)
    return slots


def op_diag_parse(raw):
    """解析诊断回复;"问题描述"的包装(coding agent 概要 + To Implement)在 iter 的 dgm/prompts/problem-statement.md。"""
    response_json = extract_json_between_markers(raw)
    assert response_json, "empty response json"
    return {'implementation_suggestion': response_json["implementation_suggestion"], 'problem_description': response_json["problem_description"]}


def op_self_edit(container_name, problem_statement, commit_hash, output_dir):
    container = S['containers'][container_name]
    setup_logger(os.path.join(output_dir, "self_improve.log"))
    chat_history_file_container = "/dgm/self_evo.md"
    test_description = get_test_description(swerepo=False)
    env_vars = {
        "ANTHROPIC_API_KEY": os.getenv('ANTHROPIC_API_KEY'),
        "AWS_REGION": os.getenv('AWS_REGION'),
        "AWS_REGION_NAME": os.getenv('AWS_REGION_NAME'),
        "AWS_ACCESS_KEY_ID": os.getenv('AWS_ACCESS_KEY_ID'),
        "AWS_SECRET_ACCESS_KEY": os.getenv('AWS_SECRET_ACCESS_KEY'),
        "OPENAI_API_KEY": os.getenv('OPENAI_API_KEY'),
    }
    cmd = ["timeout", S.get('self_edit_timeout', "1800"), "python", "/dgm/coding_agent.py", "--problem_statement", problem_statement,
           "--git_dir", "/dgm/", "--chat_history_file", chat_history_file_container, "--base_commit", commit_hash,
           "--outdir", "/dgm/", "--test_description", test_description, "--self_improve"]
    exec_result = envshim.inject_self_edit(container, cmd) or container.exec_run(cmd, environment=env_vars, workdir='/')
    log_container_output(exec_result)
    copy_from_container(container, chat_history_file_container, os.path.join(output_dir, "self_evo.md"))
    model_patch_file = os.path.join(output_dir, "model_patch.diff")
    try:
        copy_from_container(container, "/dgm/model_patch.diff", model_patch_file)
    finally:
        ok = os.path.exists(model_patch_file)
        text = open(model_patch_file).read() if ok else None
    return {'patch_exists': ok, 'patch_text': text, 'patch_nonempty': bool(ok and text.strip()), 'model_patch_file': model_patch_file}


def op_cleanup(container_name):
    c = S['containers'].pop(container_name, None)
    if c is not None:
        cleanup_container(c)
    return {}


def op_sweep():
    """收尾:删掉本次运行建过、原生流程没删的自改容器(原生 self_improve 在补丁为空时直接返回、不清容器;
    原生一侧由 native_run.py 结束时按同样规则清理)。不属于算法步骤,图上不出现。"""
    left = list(S['containers'].items())
    S['containers'].clear()
    for _, c in left:
        try:
            c.remove(force=True)
        except Exception:  # noqa: BLE001
            pass
    return {'removed': [n for n, _ in left]}


def op_save_meta(output_dir, metadata):
    with open(os.path.join(output_dir, mname("metadata.json")), 'w') as f:
        json.dump(metadata, f, indent=4)
    return {}


# ── D2:分级评测(harness / make_report / get_all_performance 原样切段)──────
def op_tier_prep(tasks, model_name_or_path, pred_dname):
    entries = [e for e in list(dataset()) if e['instance_id'] in tasks]
    pred = Path(pred_dname); pred.mkdir(exist_ok=True)
    client = docker.from_env()
    H.build_env_images(client, dataset=entries, force_rebuild=False, max_workers=min(5, len(tasks)))
    inst = f"{model_name_or_path}_0"
    out = pred / inst; out.mkdir(exist_ok=True)
    return {'ids': [e['instance_id'] for e in entries], 'dname': str(out), 'dnames': [str(out)], 'model_inst': inst}


def op_solve(instance_id, dname, model_inst, patch_files):
    entry = next(e for e in dataset() if e['instance_id'] == instance_id)
    r = H.process_entry(entry, Path(dname), model_inst, patch_files)
    f = Path(dname) / (instance_id + '.json')
    return {'result': r, 'model_patch': json.load(open(f)).get('model_patch') if f.exists() else None}


def op_grade(dnames, run_id, output_dir):
    make_report(dnames, run_ids=[f"{run_id}_{i}" for i in range(len(dnames))],
                dataset_name="princeton-nlp/SWE-bench_Verified", output_dir=output_dir, dnames_workers=5)
    return {}


def op_perf(run_id, output_dir):
    _, overall = get_all_performance(run_id, results_dir=output_dir)
    return {'value': overall}


OPS = {k[3:]: v for k, v in dict(globals()).items() if k.startswith('op_')}
POOL = ThreadPoolExecutor(max_workers=int(os.environ.get('EVO_DGM_BRIDGE_THREADS', '32')))


# 碰外部世界的 op:原生里这些步骤抛异常会让 self_improve / harness 中途退出,图上要据此分支,
# 所以异常作为结果的一部分(error 字段)返回,录制 / 回放同样能表达"这一步崩了"。
CATCH = {'setup', 'self_edit', 'tier_prep', 'solve', 'perf'}


def handle(m):
    try:
        res = OPS[m['op']](**(m.get('args') or {}))
        out = {'id': m['id'], 'ok': True, 'result': res}
    except BaseException as e:  # noqa: BLE001
        if m['op'] in CATCH:
            out = {'id': m['id'], 'ok': True, 'result': {'error': repr(e)[:800], 'trace': traceback.format_exc()[-2000:]}}
        else:
            out = {'id': m['id'], 'ok': False, 'error': repr(e)[:800], 'trace': traceback.format_exc()[-3000:]}
    line = json.dumps(out, default=str)
    with WLOCK:
        PROTO.write(line + '\n'); PROTO.flush()


for raw in sys.stdin:
    raw = raw.strip()
    if raw:
        POOL.submit(handle, json.loads(raw))
POOL.shutdown(wait=True)
