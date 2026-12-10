#!/usr/bin/env python3
"""Prepare the DRealSR cases for the `srmetric` topic (4x real-world super-resolution, scored by PSNR / SSIM).

Input : DRealSR Test_x4 (https://huggingface.co/datasets/asksnskksnfapjgwanga/DrealSR)
        <src>/test_LR/<name>_x1.png and <src>/test_HR/<name>_x4.png, aligned, HR = 4 * LR.
        (--src is the directory that directly contains test_LR/ and test_HR/; in the release this is Test_x4/Test_x4)
Output: <out>/lr/<id>.png (256x256 centre crop), <out>/hr/<id>.png (1024x1024),
        <out>/judge_sr.py (the scoring script), <out>/judge/<id>.sh (per-case wrapper: sets LR / HR and runs it),
        <out>/cases-metric.jsonl (each case points to its wrapper with judge.script)

Unlike the `imagesr` topic, the judge here is a script, not a model: the host runs the wrapper, which compares the
produced image with the bicubic upscale of the input (same quality as that baseline = 0.6) and with the HR reference.
The evolver never sees <out>/hr; only the host-run judge reads it. Requires Pillow and numpy at scoring time.

Usage:
  python3 scripts/data/srmetric_prepare.py --src <DRealSR/Test_x4/Test_x4> --out <dir>
"""
import argparse
import json
import os
import re
import stat

from PIL import Image

BRIEF = ('This photo has low resolution. Upscale it 4x (output 1024x1024) and recover as much detail as possible in edges, textures and text; '
         'avoid over-sharpened white halos, ringing, color blotches or a smeared look; keep colors and composition unchanged, and do not regenerate or alter the content.')

SCORER = r'''#!/usr/bin/env python3
"""Score one super-resolution case against the bicubic-upscale baseline.

Environment: LR = low-resolution input, HR = high-resolution reference (hidden from the evolver), ARTIFACT_DIR = produced files.
Candidate = the image under ARTIFACT_DIR with the same name as the input and the size of HR, else the largest image with the right size;
if none has the right size, the largest image is reported with its size. The score is clipped to 0-1 and passes at 0.6.
Score 0-1: 0.6 + 0.2 * (candidate PSNR - baseline PSNR) + 0.5 * (candidate SSIM - baseline SSIM), clipped to 0-1,
so matching the baseline gives 0.6 and +2 dB PSNR gives 1.0.
Guards: wrong size or content unrelated to the input (structure correlation < 0.9 after shrinking back) = 0;
sharpness below 0.8 of the baseline (over-blurred) sets the score to 0.3.
Prints one JSON object: {"pass": bool, "score": 0-1, "reasons": [...]}.
"""
import json
import os
import re
import sys

import numpy as np
from PIL import Image

LR = os.environ.get("LR")
HR = os.environ.get("HR")
ART = os.environ.get("ARTIFACT_DIR")


def rgb(path):
    return np.asarray(Image.open(path).convert("RGB"), dtype=np.float64)


def psnr(x, y):
    mse = max(float(((x - y) ** 2).mean()), 1e-12)
    return 10.0 * np.log10(255.0 ** 2 / mse)


def _gauss(sigma=1.5, radius=5):
    a = np.exp(-(np.arange(-radius, radius + 1) ** 2) / (2.0 * sigma ** 2))
    return (a / a.sum())[None, :], (a / a.sum())[:, None]


def _filt(x, gx, gy):
    """Separable Gaussian filter with reflected edges."""
    p = gx.shape[1] - 1
    z = np.pad(x, ((0, 0), (p, p)), mode="reflect")
    z = sum(gx[0, i] * z[:, i:i + x.shape[1]] for i in range(gx.shape[1]))
    z = np.pad(z, ((p, p), (0, 0)), mode="reflect")
    return sum(gy[i, 0] * z[i:i + x.shape[0], :] for i in range(gy.shape[0]))


def ssim(x, y):
    """Grayscale SSIM (11x11 Gaussian window, sigma 1.5)."""
    wx = np.array([0.299, 0.587, 0.114])
    a = x @ wx
    b = y @ wx
    gx, gy = _gauss()
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    ma, mb = _filt(a, gx, gy), _filt(b, gx, gy)
    va = _filt(a * a, gx, gy) - ma ** 2
    vb = _filt(b * b, gx, gy) - mb ** 2
    cab = _filt(a * b, gx, gy) - ma * mb
    s = ((2 * ma * mb + c1) * (2 * cab + c2)) / ((ma ** 2 + mb ** 2 + c1) * (va + vb + c2))
    return float(s.mean())


def sharpness(x):
    g = x @ np.array([0.299, 0.587, 0.114])
    dx = np.abs(g[:, 1:] - g[:, :-1])
    dy = np.abs(g[1:, :] - g[:-1, :])
    h = min(dx.shape[0], dy.shape[0])
    w = min(dx.shape[1], dy.shape[1])
    return float((dx[:h, :w] + dy[:h, :w]).var())


def corr(a, b):
    return float(np.corrcoef(a.ravel(), b.ravel())[0, 1])


def out(score, reasons):
    score = round(max(0.0, min(1.0, float(score))), 3)
    print(json.dumps({"pass": score >= 0.6, "score": score, "reasons": reasons}, ensure_ascii=False))
    sys.exit(0)


def size(x):
    return "x".join(map(str, x.shape[1::-1]))


if not (LR and HR and ART) or not os.path.isdir(ART):
    print(json.dumps({"pass": False, "score": 0, "reasons": ["The scoring script is missing LR / HR / ARTIFACT_DIR, or the artifact directory does not exist"]}))
    sys.exit(0)
lr_img = Image.open(LR).convert("RGB")
hr = rgb(HR)
base = np.asarray(lr_img.resize((hr.shape[1], hr.shape[0]), Image.BICUBIC), dtype=np.float64)
bp, bs, bsh = psnr(base, hr), ssim(base, hr), sharpness(base)

cands = []
for root, _, files in os.walk(ART):
    for f in files:
        if not re.search(r"\.(png|jpg|jpeg|bmp|tif|tiff|webp)$", f, re.I):
            continue
        p = os.path.join(root, f)
        try:
            im = Image.open(p).convert("RGB")
        except Exception:
            continue
        same_name = os.path.splitext(f)[0] == os.path.splitext(os.path.basename(LR))[0]
        cands.append((same_name, im.size == (hr.shape[1], hr.shape[0]), sum(im.size), p))
if not cands:
    out(0, ["No image in the artifact directory"])
cands.sort(key=lambda c: (c[0] and c[1], c[1], c[0], -c[2]), reverse=True)
same_name, right_size, _, p = cands[0]
x = rgb(p)
rel = os.path.relpath(p, ART)
if not right_size:
    out(0, ["%s is %s but the required size is %s" % (rel, size(x), size(hr))])
r = np.asarray(Image.fromarray(x.astype(np.uint8)).resize(lr_img.size, Image.BICUBIC), dtype=np.float64)
c = min(corr(r[..., k], np.asarray(lr_img, dtype=np.float64)[..., k]) for k in range(3))
if c < 0.9:
    out(0, ["Shrunk back to the input size, the output correlates with the input only %.3f, so it is not an upscale of it" % c])
pp, ps, psh = psnr(x, hr), ssim(x, hr), sharpness(x)
d = "PSNR %.2f dB (bicubic upscale of the input %.2f dB, %s by %.2f dB); SSIM %.3f (bicubic %.3f, %s by %.3f); sharpness %.2fx of the bicubic upscale" % (
    pp, bp, "higher" if pp >= bp else "lower", abs(pp - bp), ps, bs, "higher" if ps >= bs else "lower", abs(ps - bs), psh / max(bsh, 1e-9))
if psh < 0.8 * bsh:
    out(0.3, [d, "Over-blurred: sharpness is below 0.8x of the bicubic upscale, so the score is 0.3"])
out(0.6 + 0.2 * (pp - bp) + 0.5 * (ps - bs), [d, "Score = 0.6 + 0.2 * PSNR gain + 0.5 * SSIM gain; equal to the bicubic upscale = 0.6"])
'''


def centre_crop(im, size):
    w, h = im.size
    x = (w - size) // 2
    y = (h - size) // 2
    return im.crop((x, y, x + size, y + size))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='DRealSR Test_x4 directory (contains test_LR/ and test_HR/)')
    ap.add_argument('--out', required=True)
    ap.add_argument('--limit', type=int, default=0, help='keep only the first N pairs (0 = all)')
    a = ap.parse_args()

    lr_dir, hr_dir = os.path.join(a.src, 'test_LR'), os.path.join(a.src, 'test_HR')
    out = os.path.abspath(a.out)
    os.makedirs(os.path.join(out, 'lr'), exist_ok=True)
    os.makedirs(os.path.join(out, 'hr'), exist_ok=True)
    os.makedirs(os.path.join(out, 'judge'), exist_ok=True)
    scorer = os.path.join(out, 'judge_sr.py')
    with open(scorer, 'w', encoding='utf-8') as f:
        f.write(SCORER)

    names = sorted(f for f in os.listdir(lr_dir) if f.lower().endswith('.png'))
    if a.limit:
        names = names[:a.limit]
    n = 0
    with open(os.path.join(out, 'cases-metric.jsonl'), 'w', encoding='utf-8') as fout:
        for f in names:
            cid = re.sub(r'_x[14]$', '', os.path.splitext(f)[0]).lower()
            hr_name = f.replace('_x1.png', '_x4.png')
            lr = Image.open(os.path.join(lr_dir, f)).convert('RGB')
            hr = Image.open(os.path.join(hr_dir, hr_name)).convert('RGB')
            if hr.size != (lr.size[0] * 4, lr.size[1] * 4):
                continue
            lr_path, hr_path = os.path.join(out, 'lr', f'{cid}.png'), os.path.join(out, 'hr', f'{cid}.png')
            centre_crop(lr, 256).save(lr_path)
            centre_crop(hr, 1024).save(hr_path)
            wrapper = os.path.join(out, 'judge', f'{cid}.sh')
            with open(wrapper, 'w', encoding='utf-8') as wf:
                wf.write(f'#!/usr/bin/env bash\nLR=\'{lr_path}\' HR=\'{hr_path}\' exec python3 \'{scorer}\'\n')
            os.chmod(wrapper, os.stat(wrapper).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            row = {'id': cid, 'input': {'image': lr_path, 'brief': BRIEF}, 'judge': {'script': wrapper}}
            fout.write(json.dumps(row, ensure_ascii=False) + '\n')
            n += 1
    print(f'wrote {n} cases to {os.path.join(out, "cases-metric.jsonl")}')


if __name__ == '__main__':
    main()
