import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createConsoleServer } from '../server.js';
import type { ConsoleConfig } from '../config.js';

// 进化器控制台链路:/progress、/evo/gen、/evolve/settle 走 CLI 子命令;
// POST /api/iter/run 对 role=evolve 的 iter 走通用策略路径但产物目录启动即定(evo-<ts>-<seq>)。

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..');
const W = (p: string, v: unknown): void => { writeFileSync(p, JSON.stringify(v, null, 2)); };
let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; });

async function serve(archiveRoot: string): Promise<{ base: string; close: () => void }> {
  const cfg = {
    host: '127.0.0.1', port: 0, exposed: false, archiveRoot, analysisRoot: join(archiveRoot, 'analysis'), requestsRoot: join(archiveRoot, 'requests'),
    repoRoot: REPO, webDistDir: join(REPO, 'packages', 'console-web', 'dist'), ns: 'assayer', codingAgent: 'codex' as const,
    agentForgeRoot: '', modifierContainer: '', images: { frontend: '', frontendBaseline: '', backend: '', backendBaseline: '' },
  } as ConsoleConfig;
  const srv = createConsoleServer(cfg);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const { port } = srv.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, close: () => srv.close() };
}
const call = async <T = unknown>(base: string, method: string, path: string, body?: unknown): Promise<{ code: number; body: T }> => {
  const r = await fetch(base + path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { code: r.status, body: (text ? JSON.parse(text) : null) as T };
};

describe('Evolver: progress / generation details / pinning', () => {
  it('progress reads progress.json from the artifact directory; evo/gen goes through evogen for changes / analysis; settle pins into iters/', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'evo-console-'));
    const runs = join(REPO, 'archive', 'iter-runs');
    const outDir = join(runs, `evo-t-${Date.now().toString(36)}`);
    // 真实的 seed-min 0.3 图作两代的候选(gen-1 改 solve 模板第一个节点的 prompt)
    const seedRaw = JSON.parse(readFileSync(join(REPO, 'iters', 'v3', 'seed', 'seed-min.iter.json'), 'utf8'));
    // 引用文件(prompt / host-prompts)要跟着 iter 一起复制,settle 时按 file: 引用拷贝并校验
    for (const g of ['gen-0', 'gen-1']) { mkdirSync(join(outDir, 'gens', g, 'iter'), { recursive: true }); cpSync(join(REPO, 'iters', 'v3', 'seed', 'prompts'), join(outDir, 'gens', g, 'iter', 'prompts'), { recursive: true }); cpSync(join(REPO, 'iters', 'v3', 'seed', 'host-prompts'), join(outDir, 'gens', g, 'iter', 'host-prompts'), { recursive: true }); W(join(outDir, 'gens', g, 'iter', 'seed-min.iter.json'), g === 'gen-1' ? { ...seedRaw, iterator: { ...seedRaw.iterator, templates: { ...seedRaw.iterator.templates, solve: { ...seedRaw.iterator.templates.solve, nodes: seedRaw.iterator.templates.solve.nodes.map((n: Record<string, unknown>, i: number) => i === 0 ? { ...n, prompt: { template: 'Modified prompt' } } : n) } } } } : seedRaw); }
    W(join(outDir, 'gens', 'gen-1', 'entry.json'), { gen: 'gen-1', parent: 'gen-0', status: 'evaluated', proposal: { change: 'c' } });
    W(join(outDir, 'final.json'), { final: 'gen-1' });
    W(join(outDir, 'spec.json'), { seedIter: '/x/seed-min.iter.json' });
    // 终选后的 test 结果:进化器把 final_test.json 与 spec.json 的预算并进 progress.json;evogen 的 finalTest 只挂在终选那代
    const finalTest = { final: 'gen-1', ids: ['t-1', 't-2'], outcomes: { 't-1': 'D', 't-2': 'M' }, scores: { 't-1': 0.9, 't-2': 0.4 }, meanScore: 0.65, delivered: 1, misrelease: 1, blocked: 0, misblock: 0, error: 0, fitness: -0.35 };
    W(join(outDir, 'final_test.json'), finalTest);
    W(join(outDir, 'progress.json'), { maxGens: 3, gen: 'gen-1', phase: 'done', phases: ['read'], noise: 1, gens: [], cases: null, final: 'gen-1', budget: { gens: 3, train: 2, sessionsPerCase: 2, sessions: 12, threshold: 2000 }, test: finalTest });
    // 包装来源:seed-min.iter.json 在仓库 iters/ 下,evosettle 以 cwd=repoRoot 找
    mkdirSync(join(runs, '_console', 'ir-evo-1'), { recursive: true });
    W(join(runs, '_console', 'ir-evo-1', 'run.json'), { iter: 'touchstone', args: [], live: true, allowUngoverned: true, outDir, runId: 'ir-evo-1', status: 'done', startedAt: '2026-01-01T00:00:00Z' });
    const s = await serve(archive);
    cleanup = () => { s.close(); rmSync(archive, { recursive: true, force: true }); rmSync(outDir, { recursive: true, force: true }); rmSync(join(runs, '_console', 'ir-evo-1'), { recursive: true, force: true }); rmSync(join(runs, '_evolver.lock'), { force: true }); rmSync(join(REPO, 'iters', 'e2e-evo-v1.iter.json'), { force: true }); rmSync(join(REPO, 'iters', 'v3', 'e2e-evo-v1'), { recursive: true, force: true }); };
    const name = 'e2e-evo-v1';

    const p = await call<{ gen: string; budget: { sessions: number } | null; test: { meanScore: number } | null }>(s.base, 'GET', '/api/iter/run/ir-evo-1/progress');
    expect([p.code, p.body.gen]).toEqual([200, 'gen-1']);
    expect([p.body.budget?.sessions, p.body.test?.meanScore]).toEqual([12, 0.65]);
    const g = await call<{ gen: string; diff: string | null; graph: { changed: string[] }; finalTest: { meanScore: number } | null }>(s.base, 'GET', '/api/iter/run/ir-evo-1/evo/gen?gen=gen-1');
    expect(g.code).toBe(200);
    expect([g.body.gen, typeof g.body.diff, g.body.graph.changed, g.body.finalTest?.meanScore]).toEqual(['gen-1', 'string', ['solve/modify'], 0.65]);
    const g0 = await call<{ finalTest: unknown }>(s.base, 'GET', '/api/iter/run/ir-evo-1/evo/gen?gen=gen-0');
    expect(g0.body.finalTest).toBeNull();   // test 结果只挂终选那代
    const bad = await call(s.base, 'GET', '/api/iter/run/ir-evo-1/evo/gen?gen=gen-7');
    expect(bad.code).toBe(500);
    // 结果页:evo/final 走 evofinal;tree 跳过各层 agent HOME / 缓存,只计数
    const fin = await call<{ final: string; lineage: Array<{ gen: string }>; diff: string | null; test: { ids: string[] } | null }>(s.base, 'GET', '/api/iter/run/ir-evo-1/evo/final');
    expect([fin.code, fin.body.final, fin.body.lineage.map((x) => x.gen), fin.body.diff?.includes('Modified prompt'), fin.body.test?.ids]).toEqual([200, 'gen-1', ['gen-0', 'gen-1'], true, ['t-1', 't-2']]);
    for (const f of ['eval/final_test/t-1/logs/.home/.codex/skills/a.png', 'eval/final_test/t-1/__pycache__/m.pyc', 'eval/final_test/t-1/artifact/deck.pptx']) { mkdirSync(dirname(join(outDir, f)), { recursive: true }); writeFileSync(join(outDir, f), 'x'); }
    const tr = await call<{ entries: Array<{ path: string }>; hidden: number }>(s.base, 'GET', '/api/iter/run/ir-evo-1/tree');
    expect(tr.body.entries.some((e) => e.path === 'eval/final_test/t-1/artifact/deck.pptx')).toBe(true);
    expect(tr.body.entries.some((e) => /\.home|__pycache__/.test(e.path))).toBe(false);
    expect(tr.body.hidden).toBe(2);
    const badName = await call(s.base, 'POST', '/api/iter/evolve/settle', { runId: 'ir-evo-1', name: 'Bad Name' });
    expect(badName.code).toBe(400);
    const st = await call<{ ok: boolean; id?: string; error?: string }>(s.base, 'POST', '/api/iter/evolve/settle', { runId: 'ir-evo-1', name });
    if (!st.body.ok) throw new Error(st.body.error ?? 'settle failed');
    expect([st.code, st.body.id]).toEqual([200, name]);
    expect(existsSync(join(REPO, 'iters', `${name}.iter.json`))).toBe(true);
    expect(existsSync(join(REPO, 'iters', 'v3', name, `${name}.iter.json`))).toBe(true);
    const dup = await call(s.base, 'POST', '/api/iter/evolve/settle', { runId: 'ir-evo-1', name });
    expect(dup.code).toBe(409);
  }, 120_000);

  it('POST /api/iter/run loads the evolver: the artifact directory is fixed at start (evo-*), a field missing its path is blocked by the policy as blocked, progress is null', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'evo-console-'));
    const s = await serve(archive);
    const runs = join(REPO, 'archive', 'iter-runs');
    cleanup = () => { s.close(); rmSync(archive, { recursive: true, force: true }); };
    const r = await call<{ runId?: string; error?: string }>(s.base, 'POST', '/api/iter/run', { iter: 'touchstone', live: true, allowUngoverned: true, inputs: { seedIter: 'seed-min', harness: '/nope', suiteIds: '/nope', suiteName: 't', dataset: '/nope' } });
    if (!r.body.runId) throw new Error(r.body.error ?? 'no runId');
    const rec = (await call<{ status: string; outDir?: string; error?: string }>(s.base, 'GET', `/api/iter/run/${r.body.runId}`)).body;
    if (!rec.status) throw new Error('record: ' + JSON.stringify(rec));
    for (let i = 0; i < 60 && rec.status === 'running'; i++) { await new Promise((x) => setTimeout(x, 500)); Object.assign(rec, (await call<{ status: string }>(s.base, 'GET', `/api/iter/run/${r.body.runId}`)).body); }
    expect(rec.status).toBe('blocked');
    expect(rec.outDir).toMatch(/evo-[a-z0-9]+-\d+$/);
    expect(existsSync(rec.outDir!)).toBe(true);                                      // CLI 建了产物目录;策略拦下后里面没有 progress.json
    const evoDir = rec.outDir!;
    cleanup = () => { s.close(); rmSync(archive, { recursive: true, force: true }); rmSync(join(runs, '_console', r.body.runId!), { recursive: true, force: true }); rmSync(evoDir, { recursive: true, force: true }); };
    const prog = await call(s.base, 'GET', `/api/iter/run/${r.body.runId}/progress`);
    expect(prog.body).toBeNull();
  }, 120_000);
});

describe('Budget estimation', () => {
  // 开源导出不含 data/ 数据集:预算数字(依赖 data/ppt-ds/ppt.jsonl 的题数)不在这里断言,只测路由本身 ——
  // 缺字段列出、CLI 的 blocked 结果(退出码 1)连同 detail 一起返回、dry-run 不写任何运行目录。
  it('POST /api/iter/estimate: missing fields are listed; when the dataset does not exist the CLI blocked status and reason are returned as is; no run directory is written', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'evo-console-'));
    const s = await serve(archive);
    cleanup = () => { s.close(); rmSync(archive, { recursive: true, force: true }); };
    const none = await call<{ missing: string[]; budget: unknown }>(s.base, 'POST', '/api/iter/estimate', { iter: 'touchstone', values: {} });
    expect([none.code, none.body.budget, none.body.missing.length > 0]).toEqual([200, null, true]);
    const r = await call<{ budget: unknown; status: string; detail: string | null; missing: string[] }>(s.base, 'POST', '/api/iter/estimate',
      { iter: 'touchstone', values: { topic: 'artifact', artifact: 'ppt', goal: 'g', dataset: 'data/ppt-ds/ppt.jsonl', split: '0.6/0.2/0.2', maxGens: '2', conc: '2' } });
    expect([r.code, r.body.status, r.body.missing]).toEqual([200, 'blocked', []]);
    expect(r.body.budget).toBeNull();
    expect(r.body.detail).toContain('data/ppt-ds/ppt.jsonl');
    expect(existsSync(join(REPO, 'archive', 'iter-runs'))).toBe(true);   // 没起进化器、没写 split 文件到任何 run 目录(只预报路径)
    const dirs = (() => { try { return readdirSync(join(REPO, 'archive', 'iter-runs')).filter((d) => d.startsWith('touchstone-')); } catch { return []; } })();
    for (const d of dirs) expect(existsSync(join(REPO, 'archive', 'iter-runs', d, 'split'))).toBe(false);
  }, 120_000);
});

describe('Model probing', () => {
  // 需要 ONEAPI_BASE_URL / ONEAPI_API_KEY 指向一个可达的网关;没有就跳过
  const hasGateway = !!(process.env.ONEAPI_API_KEY && process.env.ONEAPI_BASE_URL && !process.env.ONEAPI_BASE_URL.startsWith('http://127.0.0.1'));
  it.skipIf(!hasGateway)('GET /api/iter/models lists gateway models and flags whether they can read images (real gateway; only asserts the shape and at least one vision or text-only model)', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'evo-console-'));
    const s = await serve(archive);
    cleanup = () => { s.close(); rmSync(archive, { recursive: true, force: true }); };
    const r = await call<Array<{ id: string; vision: string }>>(s.base, 'GET', '/api/iter/models');
    expect(r.code).toBe(200);
    expect(Array.isArray(r.body) && r.body.length).toBeGreaterThan(0);
    expect(r.body.every((m) => typeof m.id === 'string' && ['vision', 'text', 'unavailable', 'unknown'].includes(m.vision))).toBe(true);
    expect(r.body.some((m) => m.vision === 'vision' || m.vision === 'text')).toBe(true);
  }, 180_000);
});

describe('Seed mode: POST /api/iter/slot with seed', () => {
  it('Seed init first, then load: generated the first time, reused the second; missing goal / bad artifact → 400 and the slot is untouched', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'evo-console-'));
    const s = await serve(archive);
    const name = 'e2e-ppt-seed';
    cleanup = () => { s.close(); rmSync(archive, { recursive: true, force: true }); rmSync(join(REPO, 'iters', `${name}.iter.json`), { force: true }); rmSync(join(REPO, 'iters', 'v3', name), { recursive: true, force: true }); };
    const bad = await call<{ error?: string }>(s.base, 'POST', '/api/iter/slot', { issueId: 'seed-issue', id: name, seed: { artifact: 'ppt' } });
    expect([bad.code, bad.body.error]).toEqual([400, 'seed requires artifact (kebab-case) and goal']);
    const bad2 = await call<{ error?: string }>(s.base, 'POST', '/api/iter/slot', { issueId: 'seed-issue', id: name, seed: { artifact: 'Ppt', goal: 'g' } });
    expect(bad2.code).toBe(400);
    const r = await call<{ id: string | null; seeded: { reused: boolean; graphFile: string } | null }>(s.base, 'POST', '/api/iter/slot', { issueId: 'seed-issue', id: name, seed: { artifact: 'ppt', goal: 'Make slides for a tech talk' } });
    expect([r.code, r.body.id, r.body.seeded?.reused]).toEqual([200, name, false]);
    expect(existsSync(join(REPO, 'iters', `${name}.iter.json`))).toBe(true);
    expect(existsSync(r.body.seeded!.graphFile)).toBe(true);
    const again = await call<{ id: string | null; seeded: { reused: boolean } | null }>(s.base, 'POST', '/api/iter/slot', { issueId: 'seed-issue', id: name, seed: { artifact: 'ppt', goal: 'Another goal' } });
    expect([again.code, again.body.seeded?.reused]).toEqual([200, true]);
    // 载入后的 show:可载入(graph-interp),制品类 ppt,inputs = caseSchema
    const show = await call<{ id: string; loadable: boolean; artifactClass: string; inputs: Array<{ id: string }> }>(s.base, 'GET', '/api/iter/show?iter=' + name);
    expect([show.code, show.body.id, show.body.loadable, show.body.artifactClass, show.body.inputs.map((i) => i.id)]).toEqual([200, name, true, 'ppt', ['model', 'brief', 'material']]);
    // GET 槽位把图一起带回(前端不再串行请求 /iter/graph),与 /iter/graph 同一份
    const slot = await call<{ slot: { id: string }; iter: { id: string } | null; graph: { nodes: unknown[] } | null }>(s.base, 'GET', '/api/iter/slot?issueId=seed-issue');
    const graph = await call<{ nodes: unknown[] }>(s.base, 'GET', '/api/iter/graph?iter=' + name);
    expect([slot.body.slot.id, slot.body.iter?.id, slot.body.graph?.nodes.length]).toEqual([name, name, graph.body.nodes.length]);
    expect(graph.body.nodes.length).toBeGreaterThan(0);
    const empty = await call<{ graph: unknown }>(s.base, 'GET', '/api/iter/slot?issueId=no-such-issue');
    expect(empty.body.graph).toBeNull();
  }, 120_000);
});

describe('Image preview (image-preview-console): fs/list?files=1 and /api/file?raw=1', () => {
  it('files=1 lists sibling regular files and flags images; without files no files are returned; raw=1 returns image bytes, non-images are still text JSON', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'img-console-'));
    const dir = join(archive, 'proj'); mkdirSync(dir, { recursive: true }); mkdirSync(join(dir, 'sub'));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    writeFileSync(join(dir, 'a.png'), png); writeFileSync(join(dir, 'notes.txt'), 'hi'); writeFileSync(join(dir, '.hidden'), 'x');
    const logs = join(archive, 'logs', 'iss_1'); mkdirSync(logs, { recursive: true }); writeFileSync(join(logs, 'compare.png'), png);
    const srv = await serve(archive);
    cleanup = () => { srv.close(); rmSync(archive, { recursive: true, force: true }); };
    const withFiles = await call<{ files: { name: string; image: boolean; size: number }[]; dirs: unknown[] }>(srv.base, 'GET', `/api/fs/list?path=${encodeURIComponent(dir)}&files=1`);
    expect(withFiles.code).toBe(200);
    expect(withFiles.body!.files!.map((f) => [f.name, f.image])).toEqual([['a.png', true], ['notes.txt', false]]);
    expect(withFiles.body!.dirs).toHaveLength(1);
    const without = await call<{ files?: unknown }>(srv.base, 'GET', `/api/fs/list?path=${encodeURIComponent(dir)}`);
    expect(without.body!.files).toBeUndefined();
    const raw = await fetch(`${srv.base}/api/file?kind=issue&id=iss_1&root=logs&path=compare.png&raw=1`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await raw.arrayBuffer()).equals(png)).toBe(true);
    const txt = await call<{ text: string }>(srv.base, 'GET', `/api/file?kind=issue&id=iss_1&root=logs&path=compare.png`);
    expect(typeof txt.body!.text).toBe('string');
  });
});

describe('Page-by-page document preview: /api/file?pages=1 and page=N', () => {
  // 需要 office 渲染镜像(bash docker/office/build.sh 构建);没有就跳过
  const hasOffice = (() => { try { return spawnSync('docker', ['image', 'inspect', process.env.EVO_OFFICE_IMAGE ?? 'assayer-office:latest'], { stdio: 'ignore' }).status === 0; } catch { return false; } })();
  it.skipIf(!hasOffice)('pdf: the first call returns rendering, polling reaches the page list; page=1 returns image/png; a non-document with page is still text JSON; an out-of-range page is 404', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'pdf-console-'));
    const logs = join(archive, 'logs', 'iss_2'); mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'note.txt'), 'plain');
    // 手写一个合法的两页 PDF(不含图片,LibreOffice 不参与,pdftoppm 直接出页)
    const pdf = '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\n4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
    writeFileSync(join(logs, 'doc.pdf'), pdf, 'latin1');
    const srv = await serve(archive);
    cleanup = () => { srv.close(); rmSync(archive, { recursive: true, force: true }); };
    const base = `/api/file?kind=issue&id=iss_2&root=logs&path=doc.pdf`;
    interface PagesResp { pages?: { n: number; src: string }[]; rendering?: boolean; error?: string; total?: number }
    let pages: PagesResp | null = null;
    for (let i = 0; i < 40 && !pages?.pages; i++) {
      pages = (await call<PagesResp>(srv.base, 'GET', `${base}&pages=1`)).body;
      if (pages?.error) break;
      if (!pages?.pages) await new Promise((r) => setTimeout(r, 500));
    }
    expect(pages!.error, pages!.error).toBeUndefined();
    expect(pages!.pages!.map((p) => p.n)).toEqual([1, 2]);
    expect(pages!.pages![0]!.src).toBe(`${base}&page=1`);
    const png = await fetch(srv.base + pages!.pages![1]!.src);
    expect(png.status).toBe(200); expect(png.headers.get('content-type')).toBe('image/png');
    expect((await call(srv.base, 'GET', `${base}&page=9`)).code).toBe(404);
    const txt = await call<{ text: string }>(srv.base, 'GET', `/api/file?kind=issue&id=iss_2&root=logs&path=note.txt&page=1`);
    expect(txt.body!.text).toBe('plain');
    // 第二次 pages=1 直接命中缓存(不再 rendering)
    const again = (await call<{ pages?: unknown[]; rendering?: boolean }>(srv.base, 'GET', `${base}&pages=1`)).body;
    expect(again!.pages).toHaveLength(2); expect(again!.rendering).toBeUndefined();
  }, 60_000);
});

describe('Run records: liveness check after a console restart (run-context-for-decide)', () => {
  it('A running record whose pid is alive → stays running with a note; pid gone → interrupted with the artifact / log paths', async () => {
    const archive = mkdtempSync(join(tmpdir(), 'run-rec-'));
    const srv = await serve(archive);
    cleanup = () => { srv.close(); rmSync(archive, { recursive: true, force: true }); };
    const mk = (id: string, pid: number) => {
      const d = join(REPO, 'archive', 'iter-runs', '_console', id);   // 记录在仓库 archive 下(控制台固定位置)
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'run.json'), JSON.stringify({ iter: 'x', args: [], live: true, allowUngoverned: false, runId: id, status: 'running', startedAt: new Date().toISOString(), outDir: join(REPO, 'archive', 'iter-runs', id), pid }));
      return d;
    };
    const base = `t${Date.now().toString(36).slice(-7)}`;   // RUN_ID = ir-<≤16 位字母数字>-<≤6 位数字>
    const liveId = `ir-${base}-7`; const deadId = `ir-${base}-8`;
    const d1 = mk(liveId, process.pid); const d2 = mk(deadId, 999_999);
    try {
      const a = (await call<{ status: string; note?: string }>(srv.base, 'GET', `/api/iter/run/${liveId}`)).body!;
      expect(a.status).toBe('running'); expect(a.note).toContain('console was restarted');
      const b = (await call<{ status: string; result: { detail: string } }>(srv.base, 'GET', `/api/iter/run/${deadId}`)).body!;
      expect(b.status).toBe('interrupted'); expect(b.result.detail).toContain('console.jsonl'); expect(b.result.detail).toContain(deadId);
    } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
  });
});
