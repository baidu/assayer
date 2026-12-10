#!/usr/bin/env python3
"""Prepare the PPTArena cases for the `pptedit` topic (instruction-based slide editing, LLM-judged).

Input : PPTArena (https://huggingface.co/datasets/mofengenden/PPTArena, https://github.com/michaelofengenden/PPTArena)
        <src>/Original/<deck>.pptx, <src>/GroundTruth/<deck>.pptx, <src>/files.txt (paths, one per line; each Original/ line is followed by its GroundTruth/ line)
        If the release ships a cases.jsonl with instruction text, it is used; otherwise the instruction is left empty
        and must be filled from the dataset's task descriptions.
Output: <out>/cases.jsonl with {id, input:{material, brief}, judge:{rubric, reference}}

Usage:
  python3 scripts/data/pptedit_prepare.py --src <PPTArena> --out <dir>
"""
import argparse
import json
import os

RUBRIC = ('Compare the output with the reference deck slide by slide: whether every change requested by the instruction has been made; '
          'whether pages and content not requested to change are left unchanged; '
          'whether the layout (position, size, colors, fonts) matches the reference; each missed / unintended edit costs 0.2.')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', required=True)
    a = ap.parse_args()

    src_cases = os.path.join(a.src, 'cases.jsonl')
    if os.path.exists(src_cases):
        rows = [json.loads(l) for l in open(src_cases, encoding='utf-8') if l.strip()]
    else:
        # no cases file: build from Original/ and GroundTruth/ pairs, instruction from a sidecar .txt if present
        rows = []
        paths = [l.strip() for l in open(os.path.join(a.src, 'files.txt'), encoding='utf-8') if l.strip()]
        pairs = [(paths[i], paths[i + 1]) for i in range(0, len(paths) - 1, 2) if paths[i].startswith('Original/') and paths[i + 1].startswith('GroundTruth/')]
        for i, (o, g) in enumerate(pairs):
            rows.append({'id': f'pptarena-{i + 1:03d}', 'instruction': '', 'material': os.path.join(a.src, o), 'reference': os.path.join(a.src, g)})

    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, 'cases.jsonl')
    n = 0
    with open(out, 'w', encoding='utf-8') as fout:
        for r in rows:
            material = r.get('material') or (r.get('input') or {}).get('material') or ''
            reference = r.get('reference') or (r.get('judge') or {}).get('reference') or ''
            if not (r.get('instruction') or r.get('text')):
                r['instruction'] = (r.get('input') or {}).get('brief') or ''
            if not material or not os.path.exists(material):
                continue
            row = {
                'id': r['id'],
                'input': {'material': os.path.abspath(material), 'brief': r.get('instruction') or r.get('text')},
                'judge': {'rubric': RUBRIC, **({'reference': os.path.abspath(reference)} if os.path.exists(reference) else {})},
            }
            fout.write(json.dumps(row, ensure_ascii=False) + '\n')
            n += 1
    print(f'wrote {n} cases to {out}')


if __name__ == '__main__':
    main()
