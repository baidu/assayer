#!/usr/bin/env python3
"""Prepare the SWE-bench cases file for the `seed` topic.

Input : a SWE-bench style JSONL (each line has instance_id, repo, base_commit, problem_statement, patch, test_patch, ...)
Output: cases.jsonl (one line per instance, unchanged) + optional id lists for train/val/test splits.

The dataset itself is NOT redistributed with this repo. Download it from the SWE-bench release
(https://www.sagemaker.aws/sagemaker-solutions/swe-bench or https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified)
and pass the path to this script.

Usage:
  python3 scripts/data/swebench_cases.py --dataset <swebench_verified.jsonl> --out <dir>/cases.jsonl
  python3 scripts/data/swebench_cases.py --dataset <jsonl> --out <dir>/cases.jsonl --ids iters/v3/seed/splits/train16_ids.txt   # keep only listed ids
"""
import argparse
import json
import os


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dataset', required=True, help='path to the SWE-bench JSONL')
    ap.add_argument('--out', required=True, help='output cases.jsonl')
    ap.add_argument('--ids', help='optional file with one instance_id per line; keep only these')
    a = ap.parse_args()

    keep = None
    if a.ids:
        with open(a.ids, encoding='utf-8') as f:
            keep = {l.strip() for l in f if l.strip()}

    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    n_in = n_out = 0
    with open(a.dataset, encoding='utf-8') as fin, open(a.out, 'w', encoding='utf-8') as fout:
        for line in fin:
            line = line.strip()
            if not line:
                continue
            n_in += 1
            row = json.loads(line)
            if keep is not None and row.get('instance_id') not in keep:
                continue
            fout.write(json.dumps(row, ensure_ascii=False) + '\n')
            n_out += 1
    print(f'wrote {n_out}/{n_in} cases to {a.out}')


if __name__ == '__main__':
    main()
