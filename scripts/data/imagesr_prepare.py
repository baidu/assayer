#!/usr/bin/env python3
"""Prepare the DRealSR cases for the `imagesr` topic (4x real-world super-resolution).

Input : DRealSR Test_x4 (https://huggingface.co/datasets/asksnskksnfapjgwanga/DrealSR)
        <src>/test_LR/<name>_x1.png and <src>/test_HR/<name>_x4.png, aligned, HR = 4 * LR.
        (--src is the directory that directly contains test_LR/ and test_HR/; in the release this is Test_x4/Test_x4)
Output: <out>/lr/<id>.png (256x256 centre crop), <out>/hr/<id>.png (1024x1024), <out>/cases.jsonl

Each case asks for a 1024x1024 upscale of the 256x256 input; the judge compares with the HR crop.

Usage:
  python3 scripts/data/imagesr_prepare.py --src <DRealSR/Test_x4> --out <dir>
"""
import argparse
import json
import os
import re

from PIL import Image

BRIEF = ('This photo has low resolution. Upscale it 4x (output 1024x1024) and recover as much detail as possible in edges, textures and text; '
         'avoid over-sharpened white halos, ringing, color blotches or a smeared look; keep colors and composition unchanged, and do not regenerate or alter the content.')
RUBRIC = ('Output size is 1024x1024; compared with the reference image, edges are crisp, textures and text are legible and much of the detail is recovered; '
          'no new artifacts such as over-sharpened white halos, ringing, color blotches or smearing; colors and composition match the reference; '
          'the output must be an upscale of the original image, not a regeneration.')


def centre_crop(im, size):
    w, h = im.size
    x = (w - size) // 2
    y = (h - size) // 2
    return im.crop((x, y, x + size, y + size))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, help='DRealSR Test_x4 directory (contains LR/ and HR/)')
    ap.add_argument('--out', required=True)
    ap.add_argument('--limit', type=int, default=0, help='keep only the first N pairs (0 = all)')
    a = ap.parse_args()

    lr_dir, hr_dir = os.path.join(a.src, 'test_LR'), os.path.join(a.src, 'test_HR')
    os.makedirs(os.path.join(a.out, 'lr'), exist_ok=True)
    os.makedirs(os.path.join(a.out, 'hr'), exist_ok=True)

    names = sorted(f for f in os.listdir(lr_dir) if f.lower().endswith('.png'))
    if a.limit:
        names = names[:a.limit]
    out = os.path.join(a.out, 'cases.jsonl')
    n = 0
    with open(out, 'w', encoding='utf-8') as fout:
        for f in names:
            cid = re.sub(r'_x[14]$', '', os.path.splitext(f)[0]).lower()
            hr_name = f.replace('_x1.png', '_x4.png')
            lr = Image.open(os.path.join(lr_dir, f)).convert('RGB')
            hr = Image.open(os.path.join(hr_dir, hr_name)).convert('RGB')
            if hr.size != (lr.size[0] * 4, lr.size[1] * 4):
                continue
            lr_path, hr_path = os.path.join(a.out, 'lr', f'{cid}.png'), os.path.join(a.out, 'hr', f'{cid}.png')
            centre_crop(lr, 256).save(lr_path)
            centre_crop(hr, 1024).save(hr_path)
            row = {
                'id': cid,
                'input': {'image': os.path.abspath(lr_path), 'brief': BRIEF},
                'judge': {'rubric': RUBRIC, 'reference': os.path.abspath(hr_path)},
            }
            fout.write(json.dumps(row, ensure_ascii=False) + '\n')
            n += 1
    print(f'wrote {n} cases to {out}')


if __name__ == '__main__':
    main()
