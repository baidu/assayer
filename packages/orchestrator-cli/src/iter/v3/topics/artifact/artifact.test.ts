//:artifact 评测 —— 自检 / 判官 / 结局映射 / score fitness / 整题评测(假会话、假判官)。
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { iterV3 } from '@assayer/shared';
import { openable, registerArtifactRunners, selfcheck } from './runners.js';
import { imageOpenable, imageMetrics } from './image.js';
import { artifactListing, extractText, judgeArtifact, listingText, normalize } from './judge.js';
import { judgeModelOf } from './sessions.js';
import { spawnSync } from 'node:child_process';
import { makeArtifactEvaluate, outcomeOf } from './evaluate.js';
import type { Outcome } from '../../seed/evaluator.js';
import { loadTopic } from '../index.js';
import { makeArtifactEvolver } from './evolver.js';
import { createHash } from 'node:crypto';
import { SWE_FITNESS, effectNoise, expectedFit, fitOfRun, fitnessOf, fmtPaired, meanFit, paired, scoreFitness, setFitness, type GenEval } from '../../touchstone/census.js';
import { TouchstoneState } from '../../touchstone/state.js';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'artifact-')); tmps.push(d); return d; };
afterEach(() => { setFitness(null); for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true }); });
/** 假 topic 目录:整个文件共用,afterEach 不删(最后一起删)。 */
const TOPIC_DIR = mkdtempSync(join(tmpdir(), 'artifact-topic-'));
process.on('exit', () => rmSync(TOPIC_DIR, { recursive: true, force: true }));
mkdirSync(join(TOPIC_DIR, 'artifact'));
writeFileSync(join(TOPIC_DIR, 'artifact', 'topic.json'), JSON.stringify({
  name: 'artifact', kind: 'artifact', evaluate: 'artifact', fitness: { kind: 'score', misreleasePenalty: 1 },
  caseSchema: [{ id: 'brief', label: '需求', type: 'string' }], judge: { kind: 'llm', k: 1 }, lintWords: ['ppt', 'pptx'], caseIdField: 'id',
  seed: 'seed.iter.json', resumerHints: 'r.md',
}));
writeFileSync(join(TOPIC_DIR, 'artifact', 'seed.iter.json'), '{}');
writeFileSync(join(TOPIC_DIR, 'artifact', 'r.md'), '制品说明');
writeFileSync(join(TOPIC_DIR, 'artifact', 'judge.md'), 'JUDGE模板\n目标:{{goal}}\nrubric:{{rubric}}\n{{files}}');

// ── 假会话:编码 agent 按题面里的标记决定产出什么;判官按看到的内容给分 ───────────────────────
const usage = { input: 10, cacheRead: 0, output: 2 };
const makeCoder = (workDir: string, log: string[]) => async (req: Record<string, unknown>): Promise<unknown> => {
  const p = String(req.prompt);
  log.push(`coder:${p.split('\n').join(' ')}`);
  if (p.includes('[NOFILE]')) return { body: '没做出来', usage };
  mkdirSync(join(workDir, 'artifact'), { recursive: true });
  if (p.includes('[BADPPTX]')) writeFileSync(join(workDir, 'artifact', 'deck.pptx'), 'this is not a zip');
  else writeFileSync(join(workDir, 'artifact', 'deck.md'), `# 幻灯片\n质量:${p.includes('[LOWQUALITY]') ? '差' : '好'}`);
  return { body: '完成', usage };
};
/** 假判官:宿主给 cwd = 本题工作区;像真判官一样自己只读打开产物(这里读 deck.md 看质量行)。 */
const makeJudge = (log: Array<{ prompt: string; caps: unknown }>, workDir: string) => async (req: Record<string, unknown>): Promise<unknown> => {
  const p = String(req.prompt);
  log.push({ prompt: p, caps: req.capabilities });
  if (p.includes('[JUDGEBOOM]')) throw new Error('judge 会话挂了');
  let deck = '';
  try { deck = readFileSync(join(workDir, 'artifact', 'deck.md'), 'utf8'); } catch { /* 没有文本产物 */ }
  if (deck.includes('质量:差')) return { body: '{"pass": false, "score": 0.3, "reasons": ["内容空洞"]}' };
  if (p.includes('(空)')) return { body: '{"pass": false, "score": 0, "reasons": ["没有产物"]}' };
  return { body: '评审意见略…\n{"pass": true, "score": 0.8, "reasons": ["结构完整"]}' };
};

/** 候选 iter:produce(coding-agent)→ selfCheck(run/artifact-selfcheck)→ gate;可选再加图内 judge + 分数门。 */
const CAND = (withJudge: boolean) => ({
  formatVersion: '0.3.0', meta: { id: `cand${withJudge ? '-j' : ''}`, name: '候选', intents: ['做幻灯片'] }, artifact: { class: 'ppt', target: 'registry://target/artifact' },
  iterator: {
    config: { model: 'GLM-5.2', threshold: 0.5 },
    graph: { entry: 'produce', nodes: [
      { id: 'produce', kind: 'agent', backend: 'coding-agent', prompt: { template: '目标:{{goal}}\n需求:{{brief}}' }, inputs: { goal: 'task.goal', brief: 'task.brief' }, next: { to: 'selfCheck' } },
      { id: 'selfCheck', kind: 'run', category: 'exec', impl: 'registry://run/artifact-selfcheck', next: { to: withJudge ? 'judge' : 'gate' } },
      ...(withJudge ? [
        { id: 'judge', kind: 'run', category: 'score', impl: 'registry://run/artifact-judge', next: { to: 'gate' } },
      ] : []),
      { id: 'gate', kind: 'check', eval: 'rule', rules: [{ when: withJudge
        ? { op: 'ge', args: [{ var: 'judge.score' }, { lit: 0.5 }] } : { op: 'eq', args: [{ var: 'selfCheck.ok' }, { lit: true }] }, key: 'ok' }], default: 'bad',
        on: { ok: 'done', bad: { escalate: 'abort' } } },
    ] },
  },
  governance: { profile: 'research', disabled: ['reviewerIsolation', 'holdoutSealed', 'gapGate', 'hardPrereqs', 'humanGate'] },
  editable: ['/iterator/graph/nodes/0/prompt', '/iterator/config/threshold'],
});
const writeCand = (dir: string, withJudge = false): string => { const f = join(dir, `cand${withJudge ? '-j' : ''}.iter.json`); writeFileSync(f, JSON.stringify(CAND(withJudge), null, 2)); return f; };

const CASES = new Map<string, Record<string, unknown>>([
  ['good', { id: 'good', input: { brief: '做一份关于 iter 格式的 10 页幻灯片' } }],
  ['lowq', { id: 'lowq', input: { brief: '做一份幻灯片 [LOWQUALITY]' } }],
  ['nofile', { id: 'nofile', input: { brief: '做一份幻灯片 [NOFILE]' } }],
  ['badpptx', { id: 'badpptx', input: { brief: '做一份 .pptx [BADPPTX]' } }],
  ['boom', { id: 'boom', input: { brief: '做一份幻灯片' }, judge: { rubric: '[JUDGEBOOM] 严格评' } }],
]);

describe('outcome mapping and the judge', () => {
  it('outcomeOf: released × judge, four combinations + error → X', () => {
    expect([outcomeOf(true, true), outcomeOf(true, false), outcomeOf(false, true), outcomeOf(false, false)]).toEqual(['D', 'M', 'b', 'B']);
    expect(outcomeOf(true, true, '炸')).toBe('X');
  });
  it('normalize: 0–100 folded to 0–1, clamped, a single reason string becomes an array', () => {
    expect(normalize({ pass: true, score: 85, reason: '好' })).toEqual({ pass: true, score: 0.85, reasons: ['好'] });
    expect(normalize({ verdict: 'pass' }).score).toBe(1);
    expect(normalize({ score: 5 }).score).toBe(0.05);
    expect(normalize({ score: 150 }).score).toBe(1);
    expect(normalize({ score: -1 }).score).toBe(0);
  });
  it('llm judge: template from the topic judge.md with goal / rubric / artifact listing and preview; session is read-only and offline; k=3 majority vote, mean score', async () => {
    const dir = tmp(); mkdirSync(join(dir, 'artifact')); writeFileSync(join(dir, 'artifact', 'a.md'), '# 预览内容');
    const log: Array<{ prompt: string; caps: unknown }> = [];
    let n = 0;
    const session = async (req: Record<string, unknown>): Promise<unknown> => { n++; await makeJudge(log, dir)(req); return { body: n === 1 ? '{"pass": true, "score": 0.9}' : '{"pass": false, "score": 0.1}' }; };
    const v = await judgeArtifact({ kind: 'llm', k: 3, artifactDir: join(dir, 'artifact'), workDir: dir, goal: '做幻灯片', rubric: '要 10 页', judgeTemplate: readFileSync(join(TOPIC_DIR, 'artifact', 'judge.md'), 'utf8'), session });
    expect([v.pass, v.score, v.verdicts.length]).toEqual([false, 0.367, 3]);
    expect(n).toBe(3);
    const p = log[0]!.prompt;
    expect(p).toContain('JUDGE模板'); expect(p).toContain('目标:做幻灯片'); expect(p).toContain('rubric:要 10 页');
    expect(p).toContain('- a.md(');
    expect(p).toContain('# 预览内容');   // 文本类文件带预览:判官只读没有 Bash,靠宿主给的内容
    expect(log[0]!.caps).toEqual({ readOnly: true, network: false, exec: false });
  });
  it('llm judge without a JSON verdict → throws; script judge runs the script and reads stdout JSON, no JSON → throws', async () => {
    await expect(judgeArtifact({ kind: 'llm', k: 1, artifactDir: '/nope', workDir: '/nope', goal: 'g', session: async () => ({ body: '我觉得不错' }) })).rejects.toThrow(/no JSON verdict/);
    const dir = tmp();
    const ok = join(dir, 'score.sh'); writeFileSync(ok, '#!/bin/sh\nls "$ARTIFACT_DIR" | head -1 | grep -q md && echo \'{"pass": true, "score": 0.7}\' || echo \'{"pass": false, "score": 0}\'\n');
    const bad = join(dir, 'bad.sh'); writeFileSync(bad, '#!/bin/sh\necho nothing\n');
    const v = await judgeArtifact({ kind: 'script', k: 1, artifactDir: join(dir, 'artifact'), workDir: dir, goal: 'g', script: ok, rubric: 'r' });
    expect(v).toMatchObject({ pass: false, score: 0, reasons: [] });
    mkdirSync(join(dir, 'artifact')); writeFileSync(join(dir, 'artifact', 'a.md'), 'x');
    expect((await judgeArtifact({ kind: 'script', k: 1, artifactDir: join(dir, 'artifact'), workDir: dir, goal: 'g', script: ok })).score).toBe(0.7);
    await expect(judgeArtifact({ kind: 'script', k: 1, artifactDir: dir, workDir: dir, goal: 'g', script: bad })).rejects.toThrow(/did not output JSON/);
    await expect(judgeArtifact({ kind: 'script', k: 1, artifactDir: dir, workDir: dir, goal: 'g' })).rejects.toThrow(/requires case.judge.script/);
  });
});

describe('selfcheck runner (artifact exists / openable / basic structure)', () => {
  it('no directory / empty directory / bad-magic pptx / normal', () => {
    const d = tmp();
    expect(selfcheck(d)).toMatchObject({ ok: false, error: 'artifact/ directory is missing' });
    mkdirSync(join(d, 'artifact'));
    expect(selfcheck(d)).toMatchObject({ ok: false, error: 'artifact/ is empty' });
    writeFileSync(join(d, 'artifact', 'deck.pptx'), 'not a zip');
    expect(selfcheck(d)).toMatchObject({ ok: false, error: 'Cannot open: deck.pptx (not a valid pptx)' });
    expect(openable(join(d, 'artifact', 'deck.pptx'))).toBe(false);
    writeFileSync(join(d, 'artifact', 'deck.pptx'), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('rest')]));
    writeFileSync(join(d, 'artifact', 'notes.md'), 'small');
    expect(selfcheck(d)).toMatchObject({ ok: true, files: 2, main: join(d, 'artifact', 'deck.pptx') });
    expect(artifactListing(join(d, 'artifact'))).toMatchObject({ missing: false, files: [{ path: 'deck.pptx' }, { path: 'notes.md', preview: 'small' }] });
    expect(artifactListing('/nope').missing).toBe(true);
  });
  it('pptx / docx text is extracted by the host into the listing preview (judge is read-only without Bash); unextractable → no preview; total preview is capped', async () => {
    const has = spawnSync('python3', ['-c', 'import pptx, docx'], { encoding: 'utf8' }).status === 0;
    const d = tmp(); mkdirSync(join(d, 'artifact'));
    writeFileSync(join(d, 'artifact', 'deck.pptx'), 'not a zip');
    expect(artifactListing(join(d, 'artifact')).files[0]!.preview).toBeUndefined();
    expect(listingText([{ path: 'a.md', size: 1 }]).startsWith('- a.md(1 B)')).toBe(true);
    expect(listingText([])).toBe('(空)');
    const big = listingText([{ path: 'x.md', size: 1, preview: 'y'.repeat(5000) }, { path: 'z.md', size: 1, preview: 'z'.repeat(9000) }]);
    expect(big).toContain('…(已截断)'); expect(big.length).toBeLessThan(13_000);
    if (!has) return;
    const py = 'import sys\nfrom pptx import Presentation\nfrom pptx.util import Inches\np = Presentation()\ns = p.slides.add_slide(p.slide_layouts[0])\ns.shapes.title.text = "标题页"\ns = p.slides.add_slide(p.slide_layouts[1])\ns.shapes.title.text = "第二页"\ns.placeholders[1].text = "要点 A"\np.save(sys.argv[1])\n';
    const f = join(d, 'artifact', 'real.pptx');
    expect(spawnSync('python3', ['-c', py, f], { encoding: 'utf8' }).status).toBe(0);
    expect(extractText(f)).toContain('标题页');
    const l = artifactListing(join(d, 'artifact'));
    expect(l.files.find((x) => x.path === 'real.pptx')!.preview).toContain('## 第2页');
    expect(l.files.find((x) => x.path === 'real.pptx')!.preview).toContain('要点 A');
    expect(extractText(join(d, 'nope.docx'))).toBeNull();
  });
  it('image (image topic): selfcheck = magic bytes + real open with PIL (bad magic / truncated → not openable); listing preview = image metrics (incl. relation to the original / reference image); input goes into the prompt', async () => {
    const d = tmp(); mkdirSync(join(d, 'artifact')); mkdirSync(join(d, 'in'));
    const py = (f: string, w: number, h: number, blur = 0): void => { expect(spawnSync('python3', ['-c', 'import sys\nfrom PIL import Image, ImageFilter\nim = Image.new("RGB", (int(sys.argv[2]), int(sys.argv[3])), (120, 60, 200))\nfor x in range(0, int(sys.argv[2]), 8):\n    for y in range(0, int(sys.argv[3]), 8):\n        im.paste((240, 240, 240) if (x + y) % 16 else (10, 10, 10), (x, y, x + 6, y + 6))\nif int(sys.argv[4]): im = im.filter(ImageFilter.GaussianBlur(int(sys.argv[4])))\nim.save(sys.argv[1])\n', f, String(w), String(h), String(blur)]).status).toBe(0); };
    py(join(d, 'in', 'orig.png'), 128, 96, 0);
    py(join(d, 'artifact', 'out.png'), 128, 96, 4);
    py(join(d, 'artifact', 'small.png'), 64, 48, 0);
    writeFileSync(join(d, 'artifact', 'bad.png'), 'not a png');
    const trunc = readFileSync(join(d, 'artifact', 'out.png')); writeFileSync(join(d, 'artifact', 'cut.png'), trunc.subarray(0, Math.floor(trunc.length / 2)));
    // 自检:全部可打开才 ok;坏魔数 / 截断各自报"打不开"
    expect(selfcheck(d)).toMatchObject({ ok: false, error: expect.stringMatching(/^Cannot open: bad\.png/) });
    expect(imageOpenable(join(d, 'artifact', 'bad.png'))).toBe(false);
    expect(imageOpenable(join(d, 'artifact', 'cut.png'))).toBe(false);
    expect(imageOpenable(join(d, 'artifact', 'out.png'))).toBe(true);
    rmSync(join(d, 'artifact', 'bad.png')); rmSync(join(d, 'artifact', 'cut.png'));
    expect(selfcheck(d)).toMatchObject({ ok: true, files: 2, main: join(d, 'artifact', 'out.png') });
    // 指标:模糊图清晰度低、与原图同尺寸;小图不同尺寸;与参考图(原图)结构相关高
    const l = artifactListing(join(d, 'artifact'), { input: join(d, 'in', 'orig.png'), reference: join(d, 'in', 'orig.png') });
    const out = l.files.find((f) => f.path === 'out.png')!.preview!; const small = l.files.find((f) => f.path === 'small.png')!.preview!;
    expect(out).toContain('PNG 128×96'); expect(out).toContain('与原图尺寸一致'); expect(out).toContain('与参考图尺寸一致');
    expect(small).toContain('与原图尺寸不一致'); expect(small).toContain('与参考图尺寸不一致');
    const mo = imageMetrics(join(d, 'artifact', 'out.png'), { input: join(d, 'in', 'orig.png'), reference: join(d, 'in', 'orig.png') })!;
    const ms = imageMetrics(join(d, 'artifact', 'small.png'), {})!;
    expect(mo.sharpness!).toBeLessThan(ms.sharpness!);          // 模糊的梯度方差更小
    expect(mo.refCorr!).toBeGreaterThan(0.5);
    expect([mo.brightness, mo.contrast, mo.saturation].every((x) => typeof x === 'number')).toBe(true);
    expect(imageMetrics(join(d, 'artifact', 'x.txt'), {})).toBeNull();
    // prompt 里有 input(判官据此去看原图)
    const log: Array<{ prompt: string; caps: unknown }> = [];
    await judgeArtifact({ kind: 'llm', k: 1, artifactDir: join(d, 'artifact'), workDir: d, goal: '修清晰', input: { image: join(d, 'in', 'orig.png'), brief: '修清晰' }, judgeTemplate: '原图 {{#input.image}}{{input.image}}{{/input.image}}\n{{files}}', session: async (req) => { log.push({ prompt: String(req.prompt), caps: req.capabilities }); return { body: '{"pass": true, "score": 0.9}' }; } });
    expect(log[0]!.prompt).toContain(join(d, 'in', 'orig.png'));
    expect(log[0]!.prompt).toContain('[图像] PNG 128×96');
  });
});

describe('full-case evaluation makeArtifactEvaluate', () => {
  const coderLog: string[] = []; const judgeLog: Array<{ prompt: string; caps: unknown }> = [];
  const judgeSessions = (): Array<{ prompt: string; caps: unknown }> => judgeLog;
  beforeAll(() => {
    registerArtifactRunners({ goal: '做幻灯片', judge: { kind: 'llm', k: 1, sessionFor: (w) => makeJudge(judgeSessions(), w) }, topicDir: join(TOPIC_DIR, 'artifact') });
  });
  const deps = (evalRoot: string, hooks?: { onStart?: (total: number) => void; onCase?: (id: string, outcome: Outcome) => void }) => ({
    topic: loadTopic('artifact', TOPIC_DIR), topicDir: join(TOPIC_DIR, 'artifact'), goal: '做幻灯片', cases: CASES, evalRoot, conc: 2,
    makeSessions: (w: string) => ({ session: makeCoder(w, coderLog) as never, judge: makeJudge(judgeLog, w) }), ...(hooks ? { hooks } : {}) });
  it('five outcomes: good = D, released but poor = M, no artifact blocked = B, bad pptx blocked but judge approves = b, judge error = X; judge.json lands in the evidence directory', async () => {
    const evalRoot = join(tmp(), 'eval');
    const iterFile = writeCand(tmp());
    const progress: string[] = [];
    const evaluate = makeArtifactEvaluate(deps(evalRoot, { onStart: (n) => progress.push(`start ${n}`), onCase: (id, o) => progress.push(`${id}:${o}`) }));
    const out = await evaluate(iterFile, ['good', 'lowq', 'nofile', 'badpptx', 'boom'], 'gen-0');
    expect(Object.fromEntries(Object.entries(out).map(([id, r]) => [id, r.outcome]))).toEqual({ good: 'D', lowq: 'M', nofile: 'B', badpptx: 'b', boom: 'X' });
    expect(Object.fromEntries(Object.entries(out).map(([id, r]) => [id, r.score]))).toEqual({ good: 0.8, lowq: 0.3, nofile: 0, badpptx: 0.8 });
    expect(out.boom!.score).toBeUndefined();
    expect(progress[0]).toBe('start 5');
    for (const id of ['good', 'nofile']) {
      const j = JSON.parse(readFileSync(join(evalRoot, 'gen-0', id, 'judge.json'), 'utf8'));
      expect(j.outcome).toBe(out[id]!.outcome);
      expect(j.released).toBe(id === 'good');
      if (id === 'good') expect(j.blockedReason).toBeNull(); else expect(String(j.blockedReason)).toContain('Graph not released: escalated');
      expect(j.judge.pass).toBe(id === 'good');
      expect(existsSync(join(evalRoot, 'gen-0', id, 'trace.json'))).toBe(true);
    }
    // 被拦的题判官照样跑(否则 b 永远出不来);判官请求只读断网
    expect(judgeLog.some((j) => j.prompt.includes('(空)'))).toBe(true);
    expect(judgeLog.every((j) => (j.caps as { network?: boolean }).network === false)).toBe(true);
    // 编码 agent 拿到的 prompt 已渲染 goal 与 case.input
    expect(coderLog[0]).toContain('目标:做幻灯片');
    expect(coderLog[0]).toContain('需求:做一份关于 iter 格式的 10 页幻灯片');
  });
  it('rerunning a round after an interrupted evaluation reuses cases that already have a complete verdict and opens no session for them; cases whose graph or judge errored are rerun', async () => {
    const evalRoot = join(tmp(), 'eval');
    const iterFile = writeCand(tmp());
    const seen: string[] = [];
    const d = deps(evalRoot, { onCase: (id) => seen.push(id) });
    const first = await makeArtifactEvaluate(d)(iterFile, ['good', 'lowq', 'boom'], 'gen-0');
    expect(first.good!.efficiency).not.toBeNull();
    // 中断的形态:评测记录没写成,只留下各题工作区里的 judge.json(boom 那题图出错,不算完整)
    seen.length = 0; const n0 = coderLog.length;
    const again = await makeArtifactEvaluate(d)(iterFile, ['good', 'lowq', 'boom'], 'gen-0');
    expect(Object.fromEntries(Object.entries(again).map(([id, r]) => [id, r.outcome]))).toEqual({ good: 'D', lowq: 'M', boom: 'X' });
    expect([again.good!.score, again.lowq!.score]).toEqual([0.8, 0.3]);
    expect([again.good!.efficiency, again.lowq!.efficiency]).toEqual([null, null]);   // 续用的题记不到 token 与用时
    expect(seen).toEqual(['good', 'lowq', 'boom']);                                        // 三题都报进度
    expect(coderLog.slice(n0)).toHaveLength(1);                                           // 只有 boom 重跑了一次
  });
  it('invalid candidate iter → X, no session opened', async () => {
    const before = coderLog.length;
    const f = join(tmp(), 'broken.iter.json'); writeFileSync(f, '{"formatVersion":"0.3.0","meta":{"id":"x"},"iterator":{"graph":{"entry":"nope","nodes":[]}}}');
    const out = await makeArtifactEvaluate(deps(join(tmp(), 'eval')))(f, ['good'], 'gen-1');
    expect(out.good!.outcome).toBe('X');
    expect(coderLog.length).toBe(before);
  });
  it('in-graph judge node (candidate self-scoring gate): registry://run/artifact-judge goes through the host judge, score written into selfScore', async () => {
    const evalRoot = join(tmp(), 'eval');
    const out = await makeArtifactEvaluate(deps(evalRoot))(writeCand(tmp(), true), ['good'], 'gen-2');
    expect(out.good!.outcome).toBe('D');
    const j = JSON.parse(readFileSync(join(evalRoot, 'gen-2', 'good', 'judge.json'), 'utf8'));
    expect(j.selfScore).toBe(0.8);
    // 图内 judge 一次 + 宿主 judge 一次,都是只读断网
    expect(judgeLog.slice(-2).every((x) => (x.caps as { network?: boolean }).network === false)).toBe(true);
  });
});

  describe('script judge end to end (in-graph self-scoring and host re-judge share the script)', () => {
  it('数据集每题带 judge.script:图内 judge 节点能调到脚本,selfScore 与宿主分一致,不再被自己的分数门拦下', async () => {
    const name = 'scripted';
    mkdirSync(join(TOPIC_DIR, name));
    writeFileSync(join(TOPIC_DIR, name, 'topic.json'), JSON.stringify({
      name, kind: 'artifact', evaluate: 'artifact', fitness: { kind: 'score', misreleasePenalty: 1 },
      caseSchema: [{ id: 'brief', label: '需求', type: 'string' }], judge: { kind: 'script', k: 1 }, lintWords: [], caseIdField: 'id',
      seed: 'seed.iter.json', resumerHints: 'r.md',
    }));
    writeFileSync(join(TOPIC_DIR, name, 'seed.iter.json'), '{}');
    writeFileSync(join(TOPIC_DIR, name, 'r.md'), '制品说明');
    const script = join(TOPIC_DIR, name, 'judge.sh');
    writeFileSync(script, '#!/usr/bin/env bash\nif [ -n "$(ls -A "$ARTIFACT_DIR" 2>/dev/null)" ]; then echo \'{"pass":true,"score":0.7,"reasons":["脚本判官:有产物"]}\'; else echo \'{"pass":false,"score":0,"reasons":["脚本判官:没有产物"]}\'; fi\n');
    registerArtifactRunners({ goal: '做幻灯片', judge: { kind: 'script', k: 1 }, topicDir: join(TOPIC_DIR, name) });
    const evalRoot = join(tmp(), 'eval');
    const log: string[] = [];
    const out = await makeArtifactEvaluate({
      topic: loadTopic(name, TOPIC_DIR), topicDir: join(TOPIC_DIR, name), goal: '做幻灯片', evalRoot, conc: 1,
      cases: new Map([['good', { input: { brief: '做一份' }, judge: { script } }]]),
      makeSessions: (w: string) => ({ session: makeCoder(w, log) as never, judge: makeJudge([], w) }),
    })(writeCand(tmp(), true), ['good'], 'gen-0');
    expect(out.good!.outcome).toBe('D');
    expect(out.good!.score).toBe(0.7);
    expect(JSON.parse(readFileSync(join(evalRoot, 'gen-0', 'good', 'judge.json'), 'utf8')).selfScore).toBe(0.7);
  });
});

  describe('normalize: with following / preservation axes from judge.md, the host multiplies them into the total', () => {
    it('the two axes multiply into the total; the host applies the 0.6 pass line; the axes and the formula go into the first reason', () => {
      const v = normalize({ following: 0.8, preservation: 1, reasons: ['漏改一处'] });
      expect(v.score).toBe(0.8); expect(v.pass).toBe(true); expect(v.axes).toEqual({ following: 0.8, preservation: 1 });
      expect(v.reasons[0]).toContain('Instruction following 0.80'); expect(v.reasons[0]).toContain('preservation 1.00'); expect(v.reasons[1]).toBe('漏改一处');
    expect(normalize({ following: 0.9, preservation: 0.5 }).score).toBe(0.45);
    expect(normalize({ following: 0.9, preservation: 0.5 }).pass).toBe(false);
  });
  it('只给一个分项、或都没给:按原来的 pass / score 处理', () => {
    expect(normalize({ following: 0.9, pass: true, score: 0.7 })).toEqual({ pass: true, score: 0.7, reasons: [] });
    expect(normalize({ pass: false, score: 50 }).score).toBe(0.5);
  });
});

describe('validation split for artifact topics (spec.val → the evolver state gets valIds / valEvaluate)', () => {
  it('with val: the evolver exposes valIds and the state is wired for validation; without val: valIds is empty (training cases only, same as before)', () => {
    // 用真实的 srmetric topic(脚本判官);只验证接线,不跑题(跑题需要真实会话)
    const dir = tmp();
    const row = (id: string) => JSON.stringify({ id, input: { material: '/x.pptx', brief: 'b' }, judge: { script: '/x.sh' } });
    const ds = join(dir, 'cases.jsonl'); writeFileSync(ds, [row('t1'), row('t2'), row('v1')].join('\n') + '\n');
    const idsFile = (n: string, ids: string[]): string => { const f = join(dir, `${n}.ids`); writeFileSync(f, ids.join('\n') + '\n'); return f; };
    const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');
    const tr = idsFile('train', ['t1', 't2']); const va = idsFile('val', ['v1']);
    const base = { runId: 'r', seedIter: join(dir, 'seed.iter.json'), goal: 'Upscale the image 4x', dataset: ds, conc: 1, repoRoot: dir };

    const withVal = makeArtifactEvolver({ ...base, root: join(dir, 'root-val'), suite: { name: 's', idsFile: tr, sha256: sha(tr) }, val: { idsFile: va, sha256: sha(va) } }, 'srmetric');
    expect(withVal.ids).toEqual(['t1', 't2']); expect(withVal.valIds).toEqual(['v1']);
    expect(withVal.st.o.valIds).toEqual(['v1']); expect(typeof withVal.st.o.valEvaluate).toBe('function');

    const noVal = makeArtifactEvolver({ ...base, root: join(dir, 'root-noval'), suite: { name: 's', idsFile: tr, sha256: sha(tr) } }, 'srmetric');
    expect(noVal.valIds).toEqual([]); expect(noVal.st.o.valIds).toBeUndefined(); expect(noVal.st.o.valEvaluate).toBeUndefined();

    // 验证题不在数据集里 → 直接报错(和训练题、测试题一样)
    const bad = idsFile('badval', ['nope']);
    expect(() => makeArtifactEvolver({ ...base, root: join(dir, 'root-bad'), suite: { name: 's', idsFile: tr, sha256: sha(tr) }, val: { idsFile: bad, sha256: sha(bad) } }, 'srmetric')).toThrow(/Cases missing from the dataset/);
  });
});
  describe('judge model default chain (judgeModelOf)', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });
  it('spec.judgeModel > iterator.config.model > EVO_JUDGE_MODEL > MAIN_MODEL > empty', () => {
    delete process.env.EVO_JUDGE_MODEL; delete process.env.MAIN_MODEL;
    expect(judgeModelOf()).toBe('');
    expect(judgeModelOf({}, { model: 'GLM-5.2' })).toBe('GLM-5.2');
    expect(judgeModelOf({ judgeModel: 'Grok-4.7' }, { model: 'GLM-5.2' })).toBe('Grok-4.7');
    process.env.EVO_JUDGE_MODEL = 'A'; process.env.MAIN_MODEL = 'B';
    expect(judgeModelOf({}, {})).toBe('A');
    expect(judgeModelOf({ judgeModel: '  ' }, {})).toBe('A');
    delete process.env.EVO_JUDGE_MODEL;
    expect(judgeModelOf()).toBe('B');
  });
});

describe('score fitness (artifact topic)', () => {
  const ids = ['good', 'lowq', 'nofile', 'badpptx'];
  const g: GenEval = { gen: 'gen-0', runs: [{ good: 'D', lowq: 'M', nofile: 'B', badpptx: 'b' }], scores: [{ good: 0.8, lowq: 0.3, nofile: 0, badpptx: 0.8 }] };
  it('scoreFitness: fit = mean score − penalty × misrelease; expected uses the same formula; noise band in score units', () => {
    const f = scoreFitness(1, 0.1);
    const r = f.ofRun(['D', 'M', 'B', 'b'], [0.8, 0.3, 0, 0.8]);
    expect(r).toMatchObject({ delivered: 1, misrelease: 1, blocked: 1, misblock: 1, error: 0 });
    expect(r.fitness).toBeCloseTo(-0.525);
    expect(f.expected(1, 1, 0.475)).toBeCloseTo(-0.525);
    expect(f.expected(1, 0, null)).toBe(0);
    expect(scoreFitness(2).ofRun(['M'], [undefined]).fitness).toBe(-2);
    expect(f.noise).toBe(0.1);
  });
  it('default SWE formula unchanged; after setFitness fitOfRun / expectedFit / noise band switch to the score formula, null restores', () => {
    expect(fitnessOf()).toBe(SWE_FITNESS);
    expect(fitOfRun(g, 0, ids).fitness).toBe(1 - 1 - Math.max(0, 7 - 1));
    expect(effectNoise()).toBe(1);
    setFitness(scoreFitness());
    const fr = fitOfRun(g, 0, ids);
    expect(fr).toMatchObject({ delivered: 1, misrelease: 1 });
    expect(fr.fitness).toBeCloseTo(-0.525);
    expect(meanFit(g, ids).fitness).toBeCloseTo(-0.525);
    expect(expectedFit(g, ids).fitness).toBeCloseTo(-0.525);
    expect(effectNoise()).toBe(0.1);
    const p = paired({ ...g, gen: 'gen-1', scores: [{ good: 0.85, lowq: 0.3, nofile: 0, badpptx: 0.8 }] }, g, ids);
    expect(p.fitDiff).toBeCloseTo(0.0125);
    expect(p.withinNoise).toBe(true);
    expect(fmtPaired(p)).toContain('|差| < 0.1,效果算一样');
    expect(fmtPaired(p)).not.toContain('题,效果');
    setFitness(null);
    expect(fitnessOf()).toBe(SWE_FITNESS);
    expect(fmtPaired(paired(g, g, ids))).toContain('|差| < 1 题,效果算一样');
  });
  it('TouchstoneState writes scores into eval.json (aligned with runs by index); a re-check subset only writes the cases that ran', async () => {
    const topic = loadTopic('artifact', TOPIC_DIR);
    const root = tmp();
    const ev = makeArtifactEvaluate({ topic, topicDir: join(TOPIC_DIR, 'artifact'), goal: '做幻灯片', cases: CASES, evalRoot: join(root, 'eval'), conc: 1,
      makeSessions: (w) => ({ session: makeCoder(w, []) as never, judge: makeJudge([], w) }) });
    const st = new TouchstoneState({ root, seedIter: writeCand(tmp()), suite: { name: 'ppt', ids }, evaluate: ev, lintWords: [], validate: (raw, baseDir) => iterV3.validateV3Iter(raw, { baseDir }) });
    st.init();
    await st.evaluate('gen-0', {});
    await st.evaluate('gen-0', { ids: ['good'], k: 1 });
    const e = st.evalOf('gen-0')!;
    expect(e.runs).toEqual([OUTCOMES, { good: 'D' }]);
    expect(e.scores).toEqual([{ good: 0.8, lowq: 0.3, nofile: 0, badpptx: 0.8 }, { good: 0.8 }]);
  });
});
const OUTCOMES = { good: 'D', lowq: 'M', nofile: 'B', badpptx: 'b' };
