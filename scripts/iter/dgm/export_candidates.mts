// 导出 DGM 运行的候选代码束(dgm-candidates-sandbox 设计 A v1):
//   每个候选 = EVO_DGM_ROOT 初始源码 + 亲代补丁链(setup.patch_files) + 本代 model_patch.diff,
//   物化为 <out>/<run_id>/ 目录,并计算 filesHash(基因型指纹)写入 manifest.json。
//   导出是离线/确定性的:不重跑进化,不依赖容器;用于把"被进化对象"变成 iter 运行的文件资产。
//
// 用法: npx tsx scripts/iter/dgm/export_candidates.mts --run <运行目录> [--out <目录>] [--dgm-root <DGM源码根>]
//   <运行目录> 需含 result.json 与 tape.jsonl(equiv.ts 的产物);缺省 out = <运行目录>/candidates。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k: string, d?: string): string => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1]! : d!; };
const runArg = arg('run');
if (!runArg) { console.error('Usage: npx tsx scripts/iter/dgm/export_candidates.mts --run <run dir> [--out <dir>] [--dgm-root <DGM source root>]'); process.exit(1); }
const RUN = resolve(runArg);
const DGM_ROOT = resolve(arg('dgm-root', process.env.EVO_DGM_ROOT ?? join(HERE, '../../../third_party/dgm')));
const OUT = resolve(arg('out', join(RUN, 'candidates')));

interface RecEvent { path: string; port: string; request?: unknown; response?: unknown }
interface ManifestEntry {
  id: string; parent: string; entry: string | null; perf: unknown;
  /** 代码束成功物化时为基因型指纹;补丁无法应用时为 null(如 DGM 过滤掉的畸形补丁) */
  filesHash: string | null; exportError: string | null;
  patchChain: string[]; modelPatchBytes: number;
}

const EXCLUDE = new Set(['.git', 'output_dgm', 'initial', 'initial_polyglot', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache']);

const copyInitial = (target: string): void => {
  for (const ent of readdirSync(DGM_ROOT, { withFileTypes: true })) {
    if (EXCLUDE.has(ent.name)) continue;
    cpSync(join(DGM_ROOT, ent.name), join(target, ent.name), { recursive: true });
  }
};

// DGM 的补丁是 git diff(git apply 精确匹配上下文;patch 的 fuzz 会把后续补丁的上下文打偏)。
// 在候选目录里临时 git init -> 依序 git apply 补丁链 -> 移除 .git(代码束只留工作区文件)。
const applyPatches = (target: string, patches: string[]): void => {
  const init = spawnSync('git', ['-C', target, 'init', '-q'], { encoding: 'utf8' });
  if (init.status !== 0) throw new Error(`git init failed (${target}):\n${init.stderr}`);
  try {
    for (const p of patches) {
      if (!existsSync(p)) throw new Error(`Patch not found: ${p}`);
      if (statSync(p).size === 0) continue; // 空补丁(该自改未产出代码改动)不影响快照
      const r = spawnSync('git', ['-C', target, 'apply', '--whitespace=nowarn', p], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`Failed to apply patch (${p}):\n${r.stdout}\n${r.stderr}`);
    }
  } finally {
    rmSync(join(target, '.git'), { recursive: true, force: true });
  }
};

// 基因型指纹:按相对路径排序,对每个文件取内容 sha256;符号链接(如 swe_bench 的包链接)按目标哈希,
// 这样快照可含链接且哈希稳定。跳过 .git / __pycache__ / .pyc。
const hashTree = (root: string): string => {
  const files: { rel: string; link?: string }[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '__pycache__' || ent.name === '.git' || ent.name.endsWith('.pyc')) continue;
      const p = join(dir, ent.name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) files.push({ rel: prefix + ent.name, link: readlinkSync(p) });
      else if (st.isDirectory()) walk(p, prefix + ent.name + '/');
      else if (st.isFile()) files.push({ rel: prefix + ent.name });
    }
  };
  walk(root, '');
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  const h = createHash('sha256');
  for (const f of files) {
    h.update(f.rel); h.update('\0');
    h.update(f.link !== undefined ? `link:${f.link}` : createHash('sha256').update(readFileSync(join(root, f.rel))).digest('hex'));
    h.update('\n');
  }
  return h.digest('hex');
};

const result = JSON.parse(readFileSync(join(RUN, 'result.json'), 'utf8')) as { out_base?: string };
const outBase = String(result.out_base ?? '');
const events = readFileSync(join(RUN, 'tape.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as RecEvent);

// 注意: D1 的 over item 下标每代都会重置(D1[0]/D1[1] 在两代里同名),必须按代分段,
// 用每代开头的 choose 事件清空 pending,把 selfEdit 的补丁配到同代同下标的 setup 上。
interface Setup { item: number; parent: string; runId: string; patchFiles: string[]; outputDir: string; ownPatch?: string }
const setups: Setup[] = [];
let pending = new Map<number, Setup>();
for (const e of events) {
  if (e.path === 'choose') { pending = new Map(); continue; }
  const setup = /^D1\[(\d+)\]\/setup$/.exec(e.path);
  if (setup) {
    const req = ((e.request as { req?: { parent_commit?: string } } | undefined)?.req) ?? {};
    const res = (e.response ?? {}) as { run_id?: string; patch_files?: string[]; output_dir?: string };
    if (res.run_id) {
      const su: Setup = { item: Number(setup[1]), parent: String(req.parent_commit ?? 'initial'), runId: String(res.run_id), patchFiles: res.patch_files ?? [], outputDir: String(res.output_dir ?? '') };
      setups.push(su);
      pending.set(su.item, su);
    }
    continue;
  }
  const edit = /^D1\[(\d+)\]\/selfEdit$/.exec(e.path);
  if (edit) {
    const res = (e.response ?? {}) as { model_patch_file?: string; patch_text?: string };
    const su = pending.get(Number(edit[1]));
    if (su) su.ownPatch = res.model_patch_file;
  }
}
if (!setups.length) throw new Error(`${RUN}: no D1[..]/setup events in tape.jsonl (an equiv.ts run output is required)`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const manifest: ManifestEntry[] = [];
for (const su of setups.sort((a, b) => a.runId.localeCompare(b.runId))) {
  const ownPatch = (su.ownPatch && existsSync(su.ownPatch) ? su.ownPatch : su.outputDir ? join(su.outputDir, 'model_patch.diff') : undefined);
  const patchChain = [...su.patchFiles, ...(ownPatch && existsSync(ownPatch) ? [ownPatch] : [])];
  const target = join(OUT, su.runId);
  console.error(`[export] ${su.runId} parent=${su.parent} patches=${patchChain.length}`);
  mkdirSync(target, { recursive: true });
  copyInitial(target);
  let filesHash: string | null = null;
  let exportError: string | null = null;
  try {
    applyPatches(target, patchChain);
    filesHash = hashTree(target);
  } catch (e) {
    // 畸形补丁(如 270854 把整仓当新文件、评测被 DGM 过滤)保留失败原因,不影响其他候选导出。
    exportError = e instanceof Error ? e.message.split('\n')[0]! : String(e);
    console.error(`[export] ${su.runId} FAILED: ${exportError}`);
  }
  const metadataPath = join(DGM_ROOT, outBase, su.runId, 'metadata.json');
  const metadata = existsSync(metadataPath) ? JSON.parse(readFileSync(metadataPath, 'utf8')) as Record<string, unknown> : {};
  manifest.push({
    id: su.runId,
    parent: su.parent,
    entry: (metadata.entry as string | undefined) ?? null,
    perf: metadata.overall_performance ?? null,
    filesHash,
    exportError,
    patchChain: patchChain.map((p) => p.replace(DGM_ROOT + '/', '')),
    modelPatchBytes: ownPatch && existsSync(ownPatch) ? statSync(ownPatch).size : 0,
  });
}
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ run: RUN, outBase, candidates: manifest }, null, 1));
console.log(JSON.stringify({ out: OUT, candidates: manifest.length, ids: manifest.map((m) => m.id), filesHashes: manifest.map((m) => ({ id: m.id, filesHash: m.filesHash, modelPatchBytes: m.modelPatchBytes })) }, null, 1));
