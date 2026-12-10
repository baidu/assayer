#!/usr/bin/env python3
"""GEPA 进化降噪分析:汇总 g0 / g1c 多 seed 的 valset best 与 held-out test,量化噪声带并做配对判读。

用法:
  python3 scripts/iter/gepa/seed_report.py [--base .iter-eq/gepa-evo] \
      [--arms g0,g1c] [--seeds 0,1,2,3,4,5] [--out <markdown>]

每个 run 目录期望有:
  result.json   {exit, wall_s, result: {best_idx, val_scores, total_evals, num_candidates}}
  test.json     {n, test_score, scores}          (scripts/iter/gepa/test_eval.py 的输出)
  test-rep-*.json  可选:同一 best 候选的重复 held-out 评测,用于估计评测噪声

判读规则(不追求显著性,只判断可分辨性):
  噪声带 = max(2 × 重复评测合并 SD, 2 × 配对差值 SE)
  |平均配对差| ≤ 噪声带 → 不可分辨;否则报告方向。
"""
import argparse
import glob
import json
import math
import os
import statistics as st


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def mean(xs):
    return sum(xs) / len(xs) if xs else float("nan")


def sd(xs):
    return st.stdev(xs) if len(xs) >= 2 else 0.0


def fmt(x, digits=3):
    return "-" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{digits}f}"


def load_run(base, arm, seed):
    d = os.path.join(base, f"{arm}-s{seed}")
    res = read_json(os.path.join(d, "result.json"))
    test = read_json(os.path.join(d, "test.json"))
    if not res:
        return None
    inner = res.get("result", {})
    vals = inner.get("val_scores") or []
    best_idx = inner.get("best_idx")
    val_best = vals[best_idx] if isinstance(best_idx, int) and 0 <= best_idx < len(vals) else None
    reps = []
    for p in sorted(glob.glob(os.path.join(d, "test-rep-*.json"))):
        r = read_json(p)
        if r and "test_score" in r:
            reps.append(r["test_score"])
    return {
        "dir": d,
        "exit": (res.get("exit") or {}).get("kind"),
        "val_best": val_best,
        "val_max": max(vals) if vals else None,
        "best_idx": best_idx,
        "num_candidates": inner.get("num_candidates"),
        "total_evals": inner.get("total_evals"),
        "wall_s": res.get("wall_s"),
        "test": test.get("test_score") if test else None,
        "test_n": test.get("n") if test else None,
        "reps": reps,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default=".iter-eq/gepa-evo")
    ap.add_argument("--arms", default="g0,g1c")
    ap.add_argument("--seeds", default="0,1,2,3,4,5")
    ap.add_argument("--out", default=None, help="also write the markdown report to this path")
    args = ap.parse_args()

    arms = args.arms.split(",")
    seeds = [int(s) for s in args.seeds.split(",") if s.strip() != ""]
    runs = {arm: {s: load_run(args.base, arm, s) for s in seeds} for arm in arms}

    lines = ["# GEPA multi-seed noise analysis", "", f"- Data: `{args.base}`, seeds {seeds}, arms {arms}", ""]

    # 每代每 seed 明细
    for arm in arms:
        lines.append(f"## {arm}")
        lines.append("")
        lines.append("| seed | exit | valset best | test | evals | candidates | wall s | repeated evals |")
        lines.append("|---|---|---|---|---|---|---|---|")
        for s in seeds:
            r = runs[arm][s]
            if not r:
                lines.append(f"| {s} | missing | - | - | - | - | - | - |")
                continue
            lines.append(
                f"| {s} | {r['exit']} | {fmt(r['val_best'])} | {fmt(r['test'])} | "
                f"{r['total_evals']} | {r['num_candidates']} | {fmt(r['wall_s'], 0)} | "
                f"{'/'.join(fmt(x) for x in r['reps']) or '-'} |"
            )
        lines.append("")

    # 汇总
    lines.append("## Summary")
    lines.append("")
    lines.append("| arm | n | valset best mean±SD | test mean±SD | mean evals |")
    lines.append("|---|---|---|---|---|")
    for arm in arms:
        rs = [runs[arm][s] for s in seeds if runs[arm][s]]
        vb = [r["val_best"] for r in rs if r["val_best"] is not None]
        ts = [r["test"] for r in rs if r["test"] is not None]
        ev = [r["total_evals"] for r in rs if r["total_evals"] is not None]
        lines.append(
            f"| {arm} | {len(rs)} | {fmt(mean(vb))} ± {fmt(sd(vb))} | {fmt(mean(ts))} ± {fmt(sd(ts))} | {fmt(mean(ev), 1)} |"
        )
    lines.append("")

    # 重复评测噪声
    all_reps = []
    rep_details = []
    for arm in arms:
        for s in seeds:
            r = runs[arm][s]
            if r and r["reps"]:
                # 原始 test 分数也是同一评测过程的一次抽样,一并计入噪声估计
                all_reps.extend([x for x in [r["test"]] + r["reps"] if x is not None])
                rep_details.append((f"{arm}-s{s}", r["reps"], r["test"]))
    lines.append("## Evaluation noise (repeated held-out evaluation of the same best candidate)")
    lines.append("")
    if rep_details:
        lines.append("| run | count | scores (original + repeats) | range | SD |")
        lines.append("|---|---|---|---|---|")
        for name, reps, orig in rep_details:
            samples = ([orig] if orig is not None else []) + reps
            lines.append(f"| {name} | {len(samples)} | {', '.join(fmt(x) for x in samples)} | {fmt(max(samples) - min(samples))} | {fmt(sd(samples))} |")
        lines.append("")
    pooled_rep_sd = sd(all_reps) if len(all_reps) >= 2 else 0.0
    lines.append(f"- Pooled evaluation-noise SD (original + repeats) = {fmt(pooled_rep_sd)} (samples {len(all_reps)})")

    # 配对差值(要求两臂都有该 seed)
    pairs = []
    for s in seeds:
        a, b = runs[arms[0]][s], runs[arms[1]][s]
        if a and b and a["val_best"] is not None and b["val_best"] is not None:
            pairs.append((s, b["val_best"] - a["val_best"], b["test"] - a["test"]))
    lines.append("")
    lines.append(f"## Paired differences ({arms[1]} − {arms[0]}, paired by seed)")
    lines.append("")
    if pairs:
        lines.append("| seed | Δ valset best | Δ test |")
        lines.append("|---|---|---|")
        for s, dv, dt in pairs:
            lines.append(f"| {s} | {fmt(dv)} | {fmt(dt)} |")
        dvs = [p[1] for p in pairs]
        dts = [p[2] for p in pairs]
        se_v = sd(dvs) / math.sqrt(len(dvs))
        se_t = sd(dts) / math.sqrt(len(dts))
        lines.append("")
        lines.append(f"- Δvalset best mean {fmt(mean(dvs))}, SD {fmt(sd(dvs))}, SE {fmt(se_v)}")
        lines.append(f"- Δtest mean {fmt(mean(dts))}, SD {fmt(sd(dts))}, SE {fmt(se_t)}")
        band_v = max(2 * pooled_rep_sd, 2 * se_v)
        band_t = max(2 * pooled_rep_sd, 2 * se_t)
        lines.append(f"- Noise band: valset 2×SE={fmt(2 * se_v)} / 2×repeat SD={fmt(2 * pooled_rep_sd)} → {fmt(band_v)}; test → {fmt(band_t)}")
        verdict_v = "indistinguishable" if abs(mean(dvs)) <= band_v else (f"{arms[1]} higher" if mean(dvs) > 0 else f"{arms[0]} higher")
        verdict_t = "indistinguishable" if abs(mean(dts)) <= band_t else (f"{arms[1]} higher" if mean(dts) > 0 else f"{arms[0]} higher")
        lines.append("")
        lines.append(f"**Verdict**: valset best {verdict_v}; test {verdict_t}.")
    else:
        lines.append("(no seed is complete in both arms, so no pairing is possible)")

    lines.append("")
    text = "\n".join(lines)
    print(text)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        print(f"\nWritten to {args.out}")


if __name__ == "__main__":
    main()
