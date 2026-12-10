#!/usr/bin/env python3
"""Prepare the PPTBench V3 cases for the `pptfix` topic (layout-defect repair, script-judged).

Input : PPTBench V3 (https://huggingface.co/datasets/Wenkaiwang/PPTBench-V3)
        <src>/<deck>/input.pptx, defective_<tier>.delta.zip, eval_<tier>.py, rubric_<tier>.json
Output: <out>/dataset_final/<deck>/  (defective_<tier>.pptx, eval_<tier>.py, judge_<tier>.sh)
        <out>/cases-<tier>-<qlevel>.jsonl

For each deck we unzip the per-tier delta onto input.pptx to obtain the defective deck, copy the
official eval script, and generate a small judge wrapper that runs the eval script on the artifact
and returns {pass, score, reasons} (counts only; per-item results are hidden from the candidate).

Usage:
  python3 scripts/data/pptfix_prepare.py --src <PPTBench-V3> --out <dir> [--tiers hard max] [--requests medium vague]
"""
import argparse
import json
import os
import shutil
import subprocess
import tempfile
import zipfile

# One request per (deck, tier, request-level). The dataset ships request texts in rubric_<tier>.json
# under different keys depending on the release; this script reads `requests` if present, else
# falls back to a generic request built from the rubric.
GENERIC = {
    'clear': 'Please fix the layout problems in this presentation: {items}',
    'medium': 'Some parts of this presentation have broken layout; please fix them.',
    'vague': 'This presentation looks off; please fix it.',
}

JUDGE_TMPL = '''#!/usr/bin/env bash
# pptfix judge wrapper: find the main artifact (largest .pptx) in $ARTIFACT_DIR, run the dataset's
# item-wise check script, and convert its output to {{pass, score, reasons}}.
set -uo pipefail
A="${{ARTIFACT_DIR:-}}"
[ -d "$A" ] || {{ echo '{{"pass": false, "score": 0, "reasons": ["artifact directory is missing"]}}'; exit 0; }}
F=$(find "$A" -maxdepth 2 -type f -iname "*.pptx" -printf "%s %p\\n" 2>/dev/null | sort -rn | head -1 | cut -d" " -f2-)
[ -n "$F" ] || {{ echo '{{"pass": false, "score": 0, "reasons": ["no .pptx file in the artifact directory"]}}'; exit 0; }}
OUT=$(python3 "{eval}" "$F" 2>/dev/null)
python3 - "$OUT" <<'PY'
import json, sys
def last_json(s):
    s = s.strip()
    try: return json.loads(s)
    except Exception: pass
    i = s.rfind("\\n{{")
    while i != -1:
        try: return json.loads(s[i+1:])
        except Exception: i = s.rfind("\\n{{", 0, i)
    return None
j = last_json(sys.argv[1]) if len(sys.argv) > 1 else None
if not j:
    print(json.dumps({{"pass": False, "score": 0, "reasons": ["the check script returned no verdict (the artifact could not be opened or has an unexpected format)"]}}, ensure_ascii=False)); sys.exit(0)
    tot = int(j.get("total", 0)); fx = int(j.get("fixed", 0)); valid = j.get("valid", True)
    rate = 0.0 if not valid or tot <= 0 else max(0.0, min(1.0, fx / tot))
    rs = ["the check script verified %d defects, %d of them fixed" % (tot, fx)] + ([] if valid else ["the artifact is not a valid presentation"])
print(json.dumps({{"pass": rate >= 0.999, "score": round(rate, 4), "reasons": rs}}, ensure_ascii=False))
PY
'''


def apply_delta(base_pptx, delta_zip, dst):
    """PPTBench deltas are file-level overlays: replace same-named parts inside the pptx zip."""
    with zipfile.ZipFile(base_pptx) as zin, zipfile.ZipFile(delta_zip) as zd, zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zout:
        overlay = {n: zd.read(n) for n in zd.namelist() if not n.endswith('/')}
        for item in zin.infolist():
            data = overlay.pop(item.filename, None)
            zout.writestr(item, data if data is not None else zin.read(item.filename))
        for name, data in overlay.items():
            zout.writestr(name, data)


def load_requests(rubric_path):
    try:
        with open(rubric_path, encoding='utf-8') as f:
            r = json.load(f)
    except Exception:
        return None
    if isinstance(r, dict):
        for k in ('requests', 'request', 'query', 'queries'):
            if k in r:
                v = r[k]
                if isinstance(v, dict):
                    return v
                if isinstance(v, list):
                    return {kk: v[i] for i, kk in enumerate(['clear', 'medium', 'vague', 'annotated']) if i < len(v)}
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--tiers', nargs='+', default=['hard', 'max'])
    ap.add_argument('--requests', nargs='+', default=['medium', 'vague'])
    a = ap.parse_args()

    root = os.path.join(a.out, 'dataset_final')
    os.makedirs(root, exist_ok=True)
    decks = sorted(d for d in os.listdir(a.src) if os.path.isdir(os.path.join(a.src, d)) and os.path.exists(os.path.join(a.src, d, 'input.pptx')))
    cases = []
    with tempfile.TemporaryDirectory() as td:
        for d in decks:
            sd = os.path.join(a.src, d)
            od = os.path.join(root, d)
            os.makedirs(od, exist_ok=True)
            for tier in a.tiers:
                delta = os.path.join(sd, f'defective_{tier}.delta.zip')
                if not os.path.exists(delta):
                    continue
                defective = os.path.join(od, f'defective_{tier}.pptx')
                apply_delta(os.path.join(sd, 'input.pptx'), delta, defective)
                shutil.copy(os.path.join(sd, f'eval_{tier}.py'), os.path.join(od, f'eval_{tier}.py'))
                with open(os.path.join(od, f'judge_{tier}.sh'), 'w', encoding='utf-8') as f:
                    f.write(JUDGE_TMPL.format(eval=os.path.join(od, f'eval_{tier}.py')))
                os.chmod(os.path.join(od, f'judge_{tier}.sh'), 0o755)
                rubric_path = os.path.join(sd, f'rubric_{tier}.json')
                with open(rubric_path, encoding='utf-8') as f:
                    rubric = f.read().strip()
                reqs = load_requests(rubric_path) or {}
                for q in a.requests:
                    brief = reqs.get(q) or GENERIC.get(q, GENERIC['medium'])
                    cases.append({
                        'id': f'pptfix-{d[:60]}-{tier}-{q}',
                        'input': {'material': os.path.abspath(defective), 'brief': brief},
                        'judge': {'script': os.path.abspath(os.path.join(od, f'judge_{tier}.sh')), 'rubric': rubric},
                        'deck': d, 'tier': tier, 'qlevel': q,
                    })
    for tier in a.tiers:
        for q in a.requests:
            sel = [c for c in cases if c['tier'] == tier and c['qlevel'] == q]
            if not sel:
                continue
            p = os.path.join(a.out, f'cases-{tier}-{q}.jsonl')
            with open(p, 'w', encoding='utf-8') as f:
                for c in sel:
                    f.write(json.dumps(c, ensure_ascii=False) + '\n')
            print(f'wrote {len(sel)} cases to {p}')


if __name__ == '__main__':
    main()
