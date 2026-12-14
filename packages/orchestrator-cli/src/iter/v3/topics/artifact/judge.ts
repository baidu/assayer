// artifact topic 的 judge:对一题的产物打分,给 pass / score / reasons。
//   llm:按 topics/artifact/judge.md + 进化目标 + 逐题 rubric 起一次只读断网会话,k 次取多数(pass)、分数取均值;
//   script:跑数据集给的打分脚本(cwd = 本题工作区),读 stdout 的 JSON。
// judge.md / rubric 冻结,不在 editable 内 —— 进化器改不了判官;判定用的会话看不到 seed / 候选图。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { iterV3 } from '@assayer/shared';
import { IMAGE_RE, imageMetrics, metricsText } from './image.js';

export interface JudgeVerdict { pass: boolean; score: number; reasons: string[]; /** 分项分(judge.md 让判官分别给时才有,如 deckedit 的 following / preservation) */ axes?: Record<string, number> }
export type JudgeSession = (req: Record<string, unknown>) => Promise<unknown>;

const PPTX_DUMP = String.raw`import sys
from pptx import Presentation
from pptx.util import Emu
p = Presentation(sys.argv[1])
def inch(v):
    return "?" if v is None else f"{Emu(v).inches:.1f}"
def color(c):
    try:
        if c is None or c.type is None: return "-"
        try: return "rgb:" + str(c.rgb)
        except Exception: return "theme:" + str(getattr(c, "theme_color", "?"))
    except Exception: return "-"
for i, s in enumerate(p.slides, 1):
    print(f"## 第{i}页")
    for sh in s.shapes:
        box = f"({inch(sh.left)},{inch(sh.top)} {inch(sh.width)}x{inch(sh.height)}in)"
        kind = str(sh.shape_type).split(" ")[0] if sh.shape_type else "?"
        extra = ""
        try:
            if sh.shape_type is not None and "PICTURE" in str(sh.shape_type): extra = " 图片"
            elif getattr(sh, "has_chart", False) and sh.has_chart: extra = f" 图表:{sh.chart.chart_type}"
            elif getattr(sh, "has_table", False) and sh.has_table: extra = " 表格"
            elif getattr(sh, "fill", None) is not None and sh.fill.type is not None: extra = f" 填充:{color(sh.fill.fore_color)}"
        except Exception: pass
        print(f"- [{kind}{extra}] {box} {sh.name}")
        if getattr(sh, "has_table", False) and sh.has_table:
            for r in sh.table.rows: print("    | " + " | ".join(c.text.strip().replace(chr(10), " / ") for c in r.cells))
        if sh.has_text_frame:
            for para in sh.text_frame.paragraphs:
                runs = [r for r in para.runs if r.text.strip()]
                if not runs: continue
                f = runs[0].font
                print(f"    {para.text.strip()[:200]}  <字号 {f.size.pt if f.size else '?'} {'粗' if f.bold else ''} {color(f.color) if f.color else ''}>")`;

/** 二进制制品的文本与版式抽取(宿主侧跑,判官会话只读没有 Bash):pptx / docx 用 python-pptx / python-docx。
 *  pptx 逐页列出每个形状的类型、位置与尺寸、填充色,表格内容,以及每个段落的文字与首个 run 的字号 / 粗细 / 颜色 —— 版式类修改只看文字看不出来。
 *  装不了库或打不开返回 null。 */
export function extractText(file: string): string | null {
  const ext = file.toLowerCase().match(/\.(pptx|docx)$/)?.[1];
  if (!ext) return null;
  const py = ext === 'pptx' ? PPTX_DUMP
    : 'import sys\nfrom docx import Document\nd = Document(sys.argv[1])\nfor p in d.paragraphs:\n    if p.text.strip(): print(p.text)\nfor tb in d.tables:\n    for r in tb.rows: print(" | ".join(c.text for c in r.cells))\n';
  const r = spawnSync('python3', ['-c', py, file], { encoding: 'utf8', timeout: 60_000 });
  const out = (r.stdout ?? '').trim();
  return r.status === 0 && out ? out : null;
}
/** 判官清单里 pptx / docx 抽取文本的上限:版式类修改需要看到整份文稿 */
const OFFICE_PREVIEW_MAX = 16_000;
/** 路径指向 pptx / docx 时返回抽取文本(带标题),否则原样返回;给 judge 模板的 reference / source 用 */
function officeText(path: unknown, title: string): string {
  if (typeof path !== 'string' || !/\.(pptx|docx)$/i.test(path) || !existsSync(path)) return String(path ?? '');
  const x = extractText(path);
  return x ? `${title}(宿主从 ${path} 抽取的文本与版式):\n${x.slice(0, OFFICE_PREVIEW_MAX)}${x.length > OFFICE_PREVIEW_MAX ? '\n…(已截断)' : ''}` : `${title}:${path}(抽取失败)`;
}

/** 产物目录清单(名字 + 大小;文本类文件带前 4KB 预览,pptx / docx 带抽取出的文本,图片带图像指标),给 judge 当上下文。
 *  input = 本题原图路径、reference = 参考图路径:图片指标里算"同尺寸否 / 与参考图结构相关"。 */
export function artifactListing(artifactDir: string, o: { input?: string; reference?: string } = {}): { files: Array<{ path: string; size: number; preview?: string }>; missing: boolean } {
  if (!existsSync(artifactDir)) return { files: [], missing: true };
  const files: Array<{ path: string; size: number; preview?: string }> = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      const size = statSync(p).size;
      let preview: string | undefined;
      if (/\.(md|txt|json|csv|html|py|ts|js)$/i.test(e.name) && size < 200_000) preview = readFileSync(p, 'utf8').slice(0, 4000);
      else if (/\.(pptx|docx)$/i.test(e.name)) { const t = extractText(p); if (t) preview = `${t.slice(0, OFFICE_PREVIEW_MAX)}${t.length > OFFICE_PREVIEW_MAX ? '\n…(已截断)' : ''}`; }
      else if (IMAGE_RE.test(e.name)) { const m = imageMetrics(p, o); if (m) preview = metricsText(m); }
      files.push({ path: relative(artifactDir, p), size, ...(preview !== undefined ? { preview } : {}) });
    }
  };
  walk(artifactDir);
  return { files, missing: files.length === 0 };
}

/** 清单文本:每个文件一行(名字 + 大小),带预览的(pptx / docx 抽取文本、文本类文件前 4KB)缩进附在下面;总预览封顶 12K 字符,超出的截断。 */
export function listingText(files: Array<{ path: string; size: number; preview?: string }>): string {
  if (!files.length) return '(空)';
  let budget = 12_000;
  return files.map((f) => {
    let block = `- ${f.path}(${f.size} B)`;
    if (f.preview && budget > 0) {
      const p = f.preview.slice(0, Math.min(4000, budget)); budget -= p.length;
      block += `\n${p.split('\n').map((l) => `    ${l}`).join('\n')}${f.preview.length > p.length ? '\n    …(已截断)' : ''}`;
    }
    return block;
  }).join('\n');
}

export interface JudgeOpts {
  kind: 'llm' | 'script'; k: number;
  artifactDir: string; workDir: string; goal: string;
  rubric?: string; reference?: string; script?: string;
  /** 本题输入(case.input;图片 topic 用 image 路径算同尺寸 / 让判官去看原图) */
  input?: Record<string, unknown>;
  /** llm 用:judge.md 模板文本 */
  judgeTemplate?: string;
  /** llm 用:只读会话(宿主给,断网) */
  session?: JudgeSession; timeoutMs?: number;
}

export async function judgeArtifact(o: JudgeOpts): Promise<JudgeVerdict & { verdicts: JudgeVerdict[]; raw: string[] }> {
  const inputPath = typeof o.input?.image === 'string' ? o.input.image : undefined;
  const listing = artifactListing(o.artifactDir, { input: inputPath, reference: o.reference });
  const one = async (): Promise<{ v: JudgeVerdict; raw: string }> => {
    if (o.kind === 'script') {
      if (!o.script) throw new Error('The script judge requires case.judge.script');
      const env = { ...process.env, ARTIFACT_DIR: o.artifactDir, GOAL: o.goal };
      // 脚本可能没有执行位(数据集里带的文件):直接起失败就用 bash 跑
      const r0 = spawnSync(o.script, [], { cwd: o.workDir, encoding: 'utf8', env });
      const r = r0.error ? spawnSync('bash', [o.script], { cwd: o.workDir, encoding: 'utf8', env }) : r0;
      const out = (r.stdout || '').trim();
      const j = iterV3.lastJsonObject(out);
        if (!j) throw new Error(`The scoring script did not output JSON (exit ${r.status}):${out.slice(-300)}${r.stderr ? ` ${r.stderr.slice(-300)}` : ''}`);
      return { v: normalize(j), raw: out };
    }
    if (!o.session) throw new Error('The LLM judge requires a session port');
    // reference / source 指向 pptx / docx 时给判官抽取文本(判官没有 Bash,打不开二进制);topic 的 judge.md 用 {{reference}} / {{source}} 取
    const inp = o.input ?? {};
    const sourcePath = Object.values(inp).find((v) => typeof v === 'string' && /\.(pptx|docx)$/i.test(v));
    const prompt = iterV3.renderTemplate(o.judgeTemplate ?? DEFAULT_JUDGE_TEMPLATE, { goal: o.goal, rubric: o.rubric ?? '', reference: officeText(o.reference, '参考制品'), input: inp,
      ...(sourcePath ? { source: officeText(sourcePath, '源文件(修改前)') } : {}), files: listingText(listing.files) });
    const res = await o.session({ driver: 'coding-agent', role: 'judge', prompt, capabilities: { readOnly: true, network: false, exec: false }, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) }) as { body?: string; status?: string } | null;
    const raw = String(res?.body ?? '');
    const j = iterV3.lastJsonObject(raw);
    if (!j) throw new Error(`The judge returned no JSON verdict (status=${res?.status ?? '?'}): ${raw.slice(0, 200)}`);
    return { v: normalize(j), raw };
  };
  const verdicts: JudgeVerdict[] = []; const raw: string[] = [];
  for (let i = 0; i < Math.max(1, o.k); i++) { const { v, raw: r } = await one(); verdicts.push(v); raw.push(r); }
  const pass = verdicts.filter((v) => v.pass).length * 2 > verdicts.length;
  const score = verdicts.reduce((a, v) => a + v.score, 0) / verdicts.length;
  return { pass, score: Number(score.toFixed(3)), reasons: verdicts.flatMap((v) => v.reasons).slice(0, 8), verdicts, raw };
}

export function normalize(j: Record<string, unknown>): JudgeVerdict {
  const reasons = Array.isArray(j.reasons) ? j.reasons.map(String) : typeof j.reason === 'string' ? [j.reason] : [];
  // 两个分项都给了(DECKEDIT-BENCH 的两个评估维度:指令是否做到 / 不该改的是否保持不变):总分 = 两者相乘,任一项低都拉低总分;通过线 0.6 由宿主判,不由判官自报
  const axis = (k: string): number | undefined => (typeof j[k] === 'number' && Number.isFinite(j[k]) ? Math.max(0, Math.min(1, j[k] as number)) : undefined);
  const following = axis('following'); const preservation = axis('preservation');
  if (following !== undefined && preservation !== undefined) {
    const score = Number((following * preservation).toFixed(3));
    return { pass: score >= 0.6, score, reasons: [`Instruction following ${following.toFixed(2)} (-0.2 per missed or wrong edit); preservation ${preservation.toFixed(2)} (-0.2 per unintended change); total = product = ${score.toFixed(2)}`, ...reasons], axes: { following, preservation } };
  }
  const pass = j.pass === true || j.verdict === 'pass' || j.verdict === 'ok';
  let score = typeof j.score === 'number' ? j.score : typeof pass === 'boolean' ? (pass ? 1 : 0) : 0;
  if (score > 1) score = score / 100;   // 有人按 0–100 打
  return { pass, score: Math.max(0, Math.min(1, score)), reasons };
}

/** 数据集没给 judge.md 时的缺省判词(topic 目录里通常有 judge.md)。 */
export const DEFAULT_JUDGE_TEMPLATE = [
  '你是评审。只读,不要修改任何文件,不要运行会改动文件的命令。',
  '## 进化目标', '{{goal}}', '',
  '## 本题评分标准(rubric)', '{{rubric}}', '',
  '## 产物清单(目录 artifact/,相对本题工作区)', '{{files}}', '',
  '按目标与 rubric 检查产物(需要时打开文件看内容 / 结构;二进制格式如 pptx 可用 python-pptx 等库读取)。只输出一行 JSON:',
  '{"pass": true|false, "score": 0到1的小数, "reasons": ["..."]}',
].join('\n');
