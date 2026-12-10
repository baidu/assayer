// 图片制品的宿主侧辅助:自检用"魔数 + PIL 真打开",判官清单用"图像指标文本"。
// 判官会话只读没有 Bash,这些都在宿主跑(python3 + PIL + numpy;机器缺库时优雅退化:自检按魔数,指标只给尺寸或没有)。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;
const MAGIC: Array<[RegExp, (b: Buffer) => boolean]> = [
  [/\.png$/i, (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  [/\.jpe?g$/i, (b) => b[0] === 0xff && b[1] === 0xd8],
  [/\.webp$/i, (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP'],
  [/\.gif$/i, (b) => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii'))],
  [/\.bmp$/i, (b) => b[0] === 0x42 && b[1] === 0x4d],
  [/\.tiff?$/i, (b) => (b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)],
];

/** 魔数对不对;不是图片扩展名 → true(不归这里管)。 */
export function imageMagicOk(file: string): boolean {
  const m = MAGIC.find(([re]) => re.test(file));
  if (!m) return true;
  let head: Buffer; try { head = readFileSync(file).subarray(0, 16); } catch { return false; }
  return m[1](head);
}

/** 真打开(PIL verify;截断 / 坏文件 → false)。PIL 不存在时退回只看魔数。 */
export function imageOpenable(file: string): boolean {
  if (!imageMagicOk(file)) return false;
  const r = spawnSync('python3', ['-c', 'import sys\nfrom PIL import Image\nImage.open(sys.argv[1]).verify()\n', file], { encoding: 'utf8', timeout: 10_000 });
  if (r.error) return false;
  if (r.status !== 0) {
    // PIL 没装(ModuleNotFoundError)→ 退回魔数结论
    return /ModuleNotFoundError/.test(r.stderr ?? '');
  }
  return true;
}

export interface ImageMetrics {
  format?: string; width?: number; height?: number; mode?: string;
  brightness?: number;    // 0–255 灰度均值
  contrast?: number;      // 灰度标准差
  saturation?: number;    // HSV 的 S 通道均值 0–255
  sharpness?: number;     // Laplacian 方差(越大越清晰)
  /** 有参考图时:两者缩到 64×64 灰度后的相关系数(−1–1)与尺寸是否一致 */
  refCorr?: number | null; sameSizeAsRef?: boolean | null;
  /** 原图(输入)同尺寸否 */
  sameSizeAsInput?: boolean | null;
  note?: string;          // 指标算不出来的原因(缺库 / 太大)
}

/** 图像指标(PIL + numpy;> 10MB 只给尺寸;缺库 → note)。input / reference 给了就算同尺寸与相关系数。 */
export function imageMetrics(file: string, o: { input?: string; reference?: string } = {}): ImageMetrics | null {
  if (!IMAGE_RE.test(file)) return null;
  const py = `import sys, json
try:
    from PIL import Image
    import numpy as np
except ImportError as e:
    print(json.dumps({"note": "缺库:" + str(e)})); sys.exit(0)
f = sys.argv[1]; ref = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None; inp = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
import os
if os.path.getsize(f) > 10_000_000:
    im = Image.open(f); print(json.dumps({"format": im.format, "width": im.width, "height": im.height, "mode": im.mode, "note": "超过 10MB,只给尺寸"})); sys.exit(0)
im = Image.open(f); im.load()
out = {"format": im.format, "width": im.width, "height": im.height, "mode": im.mode}
g = np.asarray(im.convert("L"), dtype=np.float64)
out["brightness"] = round(float(g.mean()), 1); out["contrast"] = round(float(g.std()), 1)
lap = np.abs(np.diff(g, axis=0)[:, :-1]) + np.abs(np.diff(g, axis=1)[:-1, :])
out["sharpness"] = round(float(lap.var()), 1)
s = np.asarray(im.convert("HSV").getchannel("S"), dtype=np.float64); out["saturation"] = round(float(s.mean()), 1)
def small(p):
    x = Image.open(p).convert("L").resize((64, 64)); a = np.asarray(x, dtype=np.float64).ravel(); a = a - a.mean(); n = np.linalg.norm(a); return a / n if n else a
def corr(a, b):
    try:
        x = small(a); y = small(b); return round(float(float(x @ y)), 3)
    except Exception as e:
        return None
if ref:
    try:
        r = Image.open(ref); out["sameSizeAsRef"] = (r.width, r.height) == (im.width, im.height)
    except Exception: out["sameSizeAsRef"] = None
    out["refCorr"] = corr(f, ref)
if inp:
    try:
        i = Image.open(inp); out["sameSizeAsInput"] = (i.width, i.height) == (im.width, im.height)
    except Exception: out["sameSizeAsInput"] = None
print(json.dumps(out))
`;
  const r = spawnSync('python3', ['-c', py, file, o.reference ?? '', o.input ?? ''], { encoding: 'utf8', timeout: 60_000 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout.trim().split('\n').pop() ?? 'null') as ImageMetrics; } catch { return null; }
}

const f1 = (x: number | undefined): string => (typeof x === 'number' ? x.toFixed(1) : '—');
/** 指标文本(给判官清单预览用):人读得懂,判官也能据此比。 */
export function metricsText(m: ImageMetrics): string {
  const lines = [`[图像] ${m.format ?? '?'} ${m.width ?? '?'}×${m.height ?? '?'} ${m.mode ?? ''}`.trim()];
  if (m.brightness !== undefined) lines.push(`亮度均值 ${f1(m.brightness)}(0 黑 – 255 白;正常照片约 90–140)· 对比度 ${f1(m.contrast)}(灰度标准差)· 饱和度 ${f1(m.saturation)} · 清晰度 ${f1(m.sharpness)}(梯度方差,越大越清晰;模糊图通常 < 50)`);
  if (m.sameSizeAsInput !== undefined && m.sameSizeAsInput !== null) lines.push(`与原图尺寸${m.sameSizeAsInput ? '一致' : '不一致'}`);
  if (m.sameSizeAsRef !== undefined && m.sameSizeAsRef !== null) lines.push(`与参考图尺寸${m.sameSizeAsRef ? '一致' : '不一致'}`);
  if (m.refCorr !== undefined && m.refCorr !== null) lines.push(`与参考图结构相关 ${m.refCorr}(−1–1,越接近 1 越像)`);
  if (m.note) lines.push(m.note);
  return lines.join('\n');
}
