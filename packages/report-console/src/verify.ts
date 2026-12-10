// 「可对照验证」支撑:让人能自己核对结论不是幻觉,而不是只看复核官一句「证据真实」。
// 两侧都做可定位 + 可校验:
//   log 侧:caseId → details.jsonl 的第几行(点开就能看原始事件序列)+ 关键事件摘要;
//   源码侧:按 targetFile:targetLine 真读那一行,与 buggySnippet 比对 —— 不一致直接标红。
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve, sep } from 'node:path';

export interface CaseIndexEntry {
  line: number;                  // details.jsonl 里的行号(1-based),供页面直接定位
  label?: string;                // has_patch_unresolved / empty_patch / ...
  events: number;                // 事件条数
  lastTest?: string;             // 最后一次 test 事件(命令 + verdict + exitCode + 输出尾)——最硬的对照锚点
  lastCmd?: string;              // 最后一次 cmd 事件(没有 test 时退到这里)
  edits?: number;                // edit 事件条数(改了多少处)
  finalTextHead?: string;        // agent 收尾说辞(判断「自称完成」的关键)
  patchTouchesTests?: boolean;
}

export type CaseIndex = Map<string, CaseIndexEntry>;

export interface RawEvent {
  t?: string; state?: string; verdict?: string;
  cmd?: string; file?: string; agent?: string; desc?: string;
  exitCode?: number; outLen?: number; outHead?: string; outTail?: string; verdictTail?: string;
  failLines?: string[] | number;
}

/** 事件类型见 details.jsonl:edit{file,state} / cmd{cmd} / test{cmd,exitCode,verdict,outTail} /
 *  subagent{agent,desc,verdictTail} / retrieval{outHead}。抽样对照最有用的是最后一次 test。 */
function fmtTest(e: RawEvent): string {
  const head = [e.cmd, e.verdict ? `verdict=${e.verdict}` : '', e.exitCode === undefined ? '' : `exit=${e.exitCode}`]
    .filter(Boolean).join(' · ');
  const tail = (e.outTail ?? e.outHead ?? '').slice(0, 400);
  return tail ? `${head}\n${tail}` : head;
}

/** 逐行流式扫 details.jsonl(单文件可到 1MB+,不整读) */
export async function indexDetails(runDir: string): Promise<CaseIndex> {
  const idx: CaseIndex = new Map();
  const path = join(runDir, 'process', 'details.jsonl');
  try {
    const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    let line = 0;
    for await (const text of rl) {
      line += 1;
      if (!text.trim()) continue;
      let rec: { caseId?: string; label?: string; events?: RawEvent[]; finalTextHead?: string; patchTouchesTests?: boolean };
      try { rec = JSON.parse(text); } catch { continue; }
      if (!rec.caseId) continue;
      const events = rec.events ?? [];
      const rev = [...events].reverse();
      const test = rev.find((e) => e.t === 'test');
      const cmd = rev.find((e) => e.t === 'cmd');
      idx.set(rec.caseId, {
        line,
        label: rec.label,
        events: events.length,
        lastTest: test ? fmtTest(test) : undefined,
        lastCmd: cmd?.cmd,
        edits: events.filter((e) => e.t === 'edit').length,
        finalTextHead: rec.finalTextHead?.slice(0, 300),
        patchTouchesTests: rec.patchTouchesTests,
      });
    }
  } catch { /* 没有 details.jsonl(旧 run)就返回空索引 */ }
  return idx;
}

export interface CaseRecord {
  caseId?: string;
  label?: string;
  finalTextHead?: string;
  patchTouchesTests?: boolean;
  patchFileList?: string[];
  events?: RawEvent[];
  raw: string;
}

/**
 * 取 details.jsonl 的第 line 行并解析。
 * 不能走通用文件预览:该文件 828KB,预览层 256KB 截断,越靠后的 case 直接看不到。
 */
export async function readCaseRecord(runDir: string, line: number): Promise<CaseRecord | null> {
  if (!Number.isFinite(line) || line < 1) return null;
  const path = join(runDir, 'process', 'details.jsonl');
  try {
    const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    let n = 0;
    for await (const text of rl) {
      n += 1;
      if (n < line) continue;
      rl.close();
      try {
        return { ...(JSON.parse(text) as Omit<CaseRecord, 'raw'>), raw: text };
      } catch {
        return { raw: text };
      }
    }
  } catch { /* 文件不存在 */ }
  return null;
}

export interface AnchorCheck {
  ok: boolean | null;            // null = 无法校验(文件读不到/没给行号)
  file: string;
  line: number | null;
  actual: string | null;         // 该行实际内容
  reason: string;
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * 真读 targetFile:targetLine,看 buggySnippet 是否落在该行附近(±3 行)。
 * 这是最直接的幻觉检测:行号漂了或代码根本不存在,这里就会红。
 * 只允许读 repoRoot 内的文件(targetFile 是仓库内的绝对路径)。
 */
export async function checkSourceAnchor(
  repoRoot: string,
  targetFile?: string,
  targetLine?: number | string,
  buggySnippet?: string,
): Promise<AnchorCheck> {
  const base = { file: targetFile ?? '(targetFile not provided)', line: null as number | null, actual: null as string | null };
  if (!targetFile) return { ...base, ok: null, reason: '(1) targetFile not provided' };
  const abs = resolve(targetFile);
  if (abs !== resolve(repoRoot) && !abs.startsWith(resolve(repoRoot) + sep)) {
    return { ...base, ok: null, reason: 'The target file is outside the repository; the console will not read it' };
  }
  let text: string;
  try { text = await readFile(abs, 'utf8'); } catch { return { ...base, ok: false, reason: 'Cannot read the file (path does not exist or was renamed upstream)' }; }
  const lines = text.split('\n');
  const ln = typeof targetLine === 'string' ? Number.parseInt(targetLine, 10) : targetLine;
  if (!Number.isFinite(ln) || !ln || ln < 1 || ln > lines.length) {
    return { ...base, ok: false, line: Number.isFinite(ln) ? (ln as number) : null, reason: `targetLine out of bounds (the file has ${lines.length} lines)` };
  }
  const actual = lines[(ln as number) - 1] ?? '';
  if (!buggySnippet) return { ...base, ok: null, line: ln as number, actual, reason: '(1) buggySnippet not provided; only the line content can be shown' };
  const needle = norm(buggySnippet).slice(0, 120);
  const window = lines.slice(Math.max(0, (ln as number) - 4), (ln as number) + 3).map(norm).join(' ');
  const hit = needle.length > 12 && window.includes(needle.slice(0, Math.min(needle.length, 80)));
  return {
    file: targetFile, line: ln as number, actual, ok: hit,
    reason: hit ? 'buggySnippet matched within ±3 lines of the target line' : 'buggySnippet did not match near the target line — the line number may have drifted, or it does not match the actual code',
  };
}
