# Datasets

Assayer ships **no dataset files**. Every topic reads a `cases.jsonl` that a small preparation script generates from the original dataset. Download the dataset yourself (links below), run the script, and point the topic's `dataset` path at the output.

| Topic | Dataset | Licence | Script | Splits shipped |
|---|---|---|---|---|
| `seed` | SWE-bench Verified | MIT | `scripts/data/swebench_cases.py` | `iters/v3/seed/splits/{train16,val12,test33}_ids.txt` |
| `imagesr` | DRealSR Test_x4 | research use | `scripts/data/imagesr_prepare.py` | `iters/v3/imagesr-seed/splits/sr80_{train24,val6,test12}.ids` |
| `srmetric` | DRealSR Test_x4 | research use | `scripts/data/srmetric_prepare.py` | `iters/v3/imagesr-seed/splits/sr80_{train24,val6,test12}.ids` |
| `pruning` | OPT-125m / OPT-350m + WikiText-2 | see the model and dataset cards | none shipped: each case names its own scoring script (`judge.script`) | — |
| `pptfix` | PPTBench V3 | see dataset card | `scripts/data/pptfix_prepare.py` | — |
| `deckedit` | DECKEDIT-BENCH | CC BY-NC 4.0 | `scripts/data/deckedit_prepare.py` | — |
| `pptedit` | PPTArena | see dataset card | `scripts/data/pptedit_prepare.py` | — |

All scripts need Python 3.8+; `imagesr_prepare.py` also needs Pillow; `srmetric_prepare.py` needs Pillow to prepare and numpy when the judge runs. Paths in the generated `cases.jsonl` are absolute, so generate the file on the machine where you will run Assayer.

## `seed` — SWE-bench Verified

Download: <https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified> (or the SWE-bench release). The JSONL must contain the standard fields (`instance_id`, `repo`, `base_commit`, `problem_statement`, `patch`, `test_patch`, ...).

```bash
python3 scripts/data/swebench_cases.py \
  --dataset <swebench_verified.jsonl> \
  --out    <data>/seed/cases.jsonl
```

Each row of the dataset becomes one case unchanged. The `seed` topic identifies cases by `instance_id`. To restrict the file to the shipped train split, add `--ids iters/v3/seed/splits/train16_ids.txt`.

Running a case additionally needs a SWE-bench-style evaluation harness (docker images per instance). The topic's `harness` directory must provide `scripts/batch.sh` with the interface described in `docs/touchstone.md`.

## `imagesr` — DRealSR (4x super-resolution)

Download: <https://huggingface.co/datasets/asksnskksnfapjgwanga/DrealSR>, directory `Test_x4`. In the release the images live under `Test_x4/Test_x4/test_LR` (LR, `_x1`) and `Test_x4/Test_x4/test_HR` (HR, `_x4`).

```bash
python3 scripts/data/imagesr_prepare.py \
  --src <DRealSR>/Test_x4/Test_x4 \
  --out <data>/imagesr
```

For each aligned pair the script takes a centre crop (LR 256x256, HR 1024x1024) and writes one case asking for a 4x upscale. The judge compares the artifact with the HR crop. Output: `<data>/imagesr/{lr,hr}/*.png` and `cases.jsonl`.

## `pptfix` — PPTBench V3 (layout-defect repair)

Download: <https://huggingface.co/datasets/Wenkaiwang/PPTBench-V3>. Each deck directory contains `input.pptx`, `defective_<tier>.delta.zip`, `eval_<tier>.py`, `rubric_<tier>.json` for tiers `medium`, `hard`, `max`.

```bash
python3 scripts/data/pptfix_prepare.py \
  --src <PPTBench-V3> --out <data>/pptfix \
  [--tiers hard max] [--requests medium vague]
```

The script overlays each tier's delta on `input.pptx` to produce `defective_<tier>.pptx`, copies the official eval script, and writes a `judge_<tier>.sh` wrapper that runs the eval on the artifact and returns `{pass, score, reasons}` with counts only. Output: `<data>/pptfix/dataset_final/<deck>/` and `cases-<tier>-<request>.jsonl`.

This topic is **script-judged** (`judge.kind = script`): the candidate never sees per-item results.

## `srmetric` — DRealSR (4x super-resolution, script judge)

```bash
python3 scripts/data/srmetric_prepare.py \
  --src <DRealSR>/Test_x4/Test_x4 \
  --out <data>/srmetric
```

Same crops as `imagesr`, but no model is involved in scoring. The script writes the scorer (`judge_sr.py`) and one wrapper per case (`judge/<id>.sh`), and each case in `cases-metric.jsonl` points to its wrapper with `judge.script`. The scorer compares the output with the HR reference and with the bicubic upscale of the input: equal to that baseline scores 0.6, +0.2 per dB of PSNR gain and +0.5 per unit of SSIM gain; a wrong size or an unrelated image scores 0; the score is clipped to 0-1 and passes at 0.6; an over-blurred output (sharpness below 0.8x of the baseline) scores 0.3. Keep `<data>/srmetric/hr` out of anything the coding agent can read.

## `deckedit` — DECKEDIT-BENCH (instruction-based editing)

Download: <https://huggingface.co/datasets/EditPPT/DECKEDIT-BENCH> (CC BY-NC 4.0 — non-commercial use only).

```bash
python3 scripts/data/deckedit_prepare.py --src <DECKEDIT-BENCH> --out <data>/deckedit
```

Reads `prompts.jsonl` (instruction, intent, actions) and `deck_info.json` (deck paths). Each case is `{material: <deck>.pptx, brief: <instruction>}` with an LLM-judge rubric built from the instruction's `intent`. There is no reference answer; the judge checks the artifact page by page against the source deck.

## `pptedit` — PPTArena (instruction-based editing, with reference)

Download: <https://huggingface.co/datasets/mofengenden/PPTArena> (code: <https://github.com/michaelofengenden/PPTArena>).

```bash
python3 scripts/data/pptedit_prepare.py --src <PPTArena> --out <data>/pptedit
```

Pairs `Original/*.pptx` with `GroundTruth/*.pptx` using `files.txt`. Each case is `{material, brief}` plus a `reference` deck for the judge.

## Case file format

One JSON object per line. The `id` must be unique; `input` must match the topic's `caseSchema` (see `iters/v3/topics/<name>/topic.json`).

```json
{"id": "canon_10",
 "input": {"image": "/data/imagesr/lr/canon_10.png", "brief": "..."},
 "judge": {"rubric": "...", "reference": "/data/imagesr/hr/canon_10.png"}}
```

For script-judged topics `judge.script` points to an executable that reads `$ARTIFACT_DIR` and prints `{pass, score, reasons}`.
