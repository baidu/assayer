#!/usr/bin/env python3
"""Prepare the DECKEDIT-BENCH cases for the `deckedit` topic (instruction-based slide editing, LLM-judged).

Input : DECKEDIT-BENCH (https://huggingface.co/datasets/EditPPT/DECKEDIT-BENCH, CC BY-NC 4.0)
        <src>/prompts.jsonl (deck_id, id, cell, actions, intent, text), <src>/deck_info.json (deck paths), <src>/decks/
Output: <out>/cases.jsonl with {id, input:{material, brief}, judge:{rubric}, deck, cell, actions}

Usage:
  python3 scripts/data/deckedit_prepare.py --src <DECKEDIT-BENCH> --out <dir>
"""
import argparse
import json
import os

RUBRIC_TMPL = ('Scoring rules: break the instruction into concrete requirements and compare the source deck with the output slide by slide; '
               'only an output that meets every requirement with no missed, wrong or unintended edits earns full marks; '
               'each missed or wrongly applied edit costs 0.2, and each unintended edit (changing content the instruction did not ask to change) costs 0.2.\n'
               'What this instruction tests (for context only, not shown to the party being evaluated): {intent}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='DECKEDIT-BENCH root (contains decks/ and cases.jsonl)')
    ap.add_argument('--out', required=True)
    a = ap.parse_args()

    src_cases = os.path.join(a.src, 'prompts.jsonl')
    with open(os.path.join(a.src, 'deck_info.json'), encoding='utf-8') as f:
        deck_paths = {d['id']: d['path'] for d in json.load(f).get('decks', [])}
    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, 'cases.jsonl')
    n = 0
    with open(src_cases, encoding='utf-8') as fin, open(out, 'w', encoding='utf-8') as fout:
        for line in fin:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            deck = deck_paths.get(r.get('deck_id'))
            if not deck:
                continue
            deck = os.path.join(a.src, deck)
            row = {
                'id': r['id'],
                'input': {'material': os.path.abspath(deck), 'brief': r['text']},
                'judge': {'rubric': RUBRIC_TMPL.format(intent=r.get('intent', ''))},
                'deck': r.get('deck_id'),
                'cell': r.get('cell'),
                'actions': r.get('actions'),
            }
            fout.write(json.dumps(row, ensure_ascii=False) + '\n')
            n += 1
    print(f'wrote {n} cases to {out}')


if __name__ == '__main__':
    main()
