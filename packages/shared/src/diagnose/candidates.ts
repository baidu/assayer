// 候选证据:宿主登记候选、Resumer 证据包与采纳核对共用的纯函数与只读读取。
// 登记、复原、终审择优在 adapter kit 的部分。
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 一份候选的框架实测摘要(只取编排器在两侧容器实跑的事实) */
export interface CandEvidence {
  reproBaseFail: boolean | null;
  reproCandPass: boolean | null;
  repoTested: boolean;
  repoRegressions: number;
  repoInconclusive: boolean;
  casesOk: string[];
  casesFailed: string[];
  criteriaTotal: number;
  criteriaUnsatisfied: string[];
}

/** 证据包与核对用的候选摘要(cand-<n>.json 的子集) */
export interface CandidateSummary {
  n: number;
  fRound: string | null;
  fromStage: string | null;
  backtracks: number;
  files: string[];
  diffBytes: number;
  evidence: CandEvidence;
  gate: { ok: boolean; reason: string };
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function evidenceOf(selfTest: Record<string, unknown>): CandEvidence {
  const cases = arr(selfTest.caseResults).map(rec);
  const crit = arr(selfTest.criteriaResults).map(rec);
  const id = (c: Record<string, unknown>) => String(rec(c.case).id ?? '?');
  return {
    reproBaseFail: typeof selfTest.reproBaseFail === 'boolean' ? selfTest.reproBaseFail : null,
    reproCandPass: typeof selfTest.reproCandPass === 'boolean' ? selfTest.reproCandPass : null,
    repoTested: selfTest.repoTested === true,
    repoRegressions: arr(selfTest.repoRegressions).length,
    repoInconclusive: selfTest.repoInconclusive === true,
    casesOk: cases.filter((c) => c.verdict === 'ok').map(id),
    casesFailed: cases.filter((c) => c.verdict === 'fail' || c.verdict === 'undecided').map(id),
    criteriaTotal: crit.length,
    criteriaUnsatisfied: crit.filter((c) => rec(c.cand).satisfied !== true).map((c) => String(c.id ?? '?')),
  };
}

export const discriminates = (e: CandEvidence): boolean => (e.reproBaseFail === true && e.reproCandPass === true) || (e.criteriaTotal > 0 && !e.criteriaUnsatisfied.length);
export const noRegress = (e: CandEvidence): boolean => !e.repoTested || (e.repoRegressions === 0 && !e.repoInconclusive);

/** 入围下限:复现基态失败且候选通过(或验收标准候选全满足)、仓库测试无回退、结构化用例候选侧无失败 */
export function passesScreen(e: CandEvidence): boolean {
  return discriminates(e) && noRegress(e) && !e.casesFailed.length;
}

/**
 * a 的证据逐项不劣于 b。只比各候选共有的证据:复现两侧、仓库测试回退、验收标准。
 * 不比结构化用例的条数:每轮 E 写的用例集合不同,用例写得多的候选会仅凭条数占优(R2 teleport-96 实测);
 * 用例候选侧有失败只作入围下限(passesScreen),不参与比较。
 */
export function notWorse(a: CandEvidence, b: CandEvidence): boolean {
  const ge = (x: boolean, y: boolean) => x || !y;
  return ge(discriminates(a), discriminates(b))
    && ge(a.reproCandPass === true, b.reproCandPass === true)
    && ge(noRegress(a), noRegress(b))
    && a.repoRegressions <= b.repoRegressions
    && a.criteriaUnsatisfied.length <= b.criteriaUnsatisfied.length;
}

export function evidenceLine(e: CandEvidence): string {
  const yn = (v: boolean | null) => (v === null ? 'Not run' : v ? 'yes' : 'no');
  return [
    `Repro: base fails=${yn(e.reproBaseFail)}, candidate passes=${yn(e.reproCandPass)}`,
    `Repo tests: ${e.repoTested ? `regressions: ${e.repoRegressions}${e.repoInconclusive ? '(inconclusive)' : ''}` : 'Not run'}`,
    `Structured cases: passed ${e.casesOk.join(',') || 'none'}; failed ${e.casesFailed.join(',') || 'none'}`,
    e.criteriaTotal ? `Acceptance criteria:${e.criteriaTotal - e.criteriaUnsatisfied.length}/${e.criteriaTotal} met${e.criteriaUnsatisfied.length ? `(unmet: ${e.criteriaUnsatisfied.join(',')})` : ''}` : 'Acceptance criteria: none',
  ].join(';');
}

/** 读 archive/candidates/<id>/cand-*.json 的摘要,按编号升序;没有登记返回空 */
export async function readCandidateSummaries(archiveRoot: string, issueId: string): Promise<CandidateSummary[]> {
  const dir = join(archiveRoot, 'candidates', issueId);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^cand-\d+\.json$/.test(f));
  const out = await Promise.all(names.map(async (f) => {
    const c = await readFile(join(dir, f), 'utf8').then((t) => rec(JSON.parse(t))).catch(() => null);
    if (!c || !Number.isInteger(c.n)) return null;
    const diff = typeof c.diff === 'string' ? c.diff : '';
    const g = rec(c.gate);
    return {
      n: c.n as number, fRound: typeof c.fRound === 'string' ? c.fRound : null, fromStage: typeof c.fromStage === 'string' ? c.fromStage : null,
      backtracks: Number(c.backtracks ?? 0), files: arr(c.files).map(String), diffBytes: diff.length,
      evidence: c.evidence ? c.evidence as CandEvidence : evidenceOf(rec(c.selfTest)),
      gate: { ok: g.ok === true, reason: typeof g.reason === 'string' ? g.reason : '' },
    } satisfies CandidateSummary;
  }));
  return out.filter((c): c is CandidateSummary => !!c).sort((a, b) => a.n - b.n);
}

/** 最近一轮 F 的框架实测(selftest-F-<n>.json 与同号 cases-F-<n>.json) */
export interface FMeasure { round: string | null; selftest: unknown; cases: unknown[] | null }

/**
 * 框架实测是否全绿:复现基态失败 ∧ 候选通过 ∧ 仓库测试无回退(跑了就必须有结论)∧ 结构化用例在候选侧没有 fail / undecided。
 * 只看框架在探测容器里实跑的事实,不看判法给用例的结论(invalid 是判法问题,不算候选侧失败)。纯函数,采纳核对与离线回放共用。
 */
export function measuredGreen(m: FMeasure | null): { green: boolean; why: string } {
  if (!m) return { green: false, why: 'No stage F test record' };
  const repro = rec(rec(m.selftest).repro);
  if (rec(repro.base).pass !== false || rec(repro.cand).pass !== true) return { green: false, why: 'Repro is not "base fails, candidate passes"' };
  const rt = rec(m.selftest).repoTests;
  if (rt !== undefined && rt !== null) {
    const r = rec(rt);
    if (r.inconclusive === true) return { green: false, why: 'Repo test regression check is inconclusive' };
    if (Array.isArray(r.regressions) && r.regressions.length) return { green: false, why: `Repo tests have ${r.regressions.length} regressions` };
  }
  const bad = (m.cases ?? []).map(rec).filter((c) => c.verdict === 'fail' || c.verdict === 'undecided');
  if (bad.length) return { green: false, why: `Structured cases failed on the candidate side: ${bad.map((c) => String(rec(c.case).id ?? '?')).join(',')}` };
  return { green: true, why: `Round ${m.round ?? '?'}: base fails on repro, candidate passes, no repo test regressions, no structured case failures on the candidate side` };
}

/** 读 logs/<id>/rounds/stages 下最近一轮 F 的实测;没有 F 实测返回 null */
export async function readLatestMeasure(archiveRoot: string, issueId: string): Promise<FMeasure | null> {
  const dir = join(archiveRoot, 'logs', issueId, 'rounds', 'stages');
  const names = await readdir(dir).catch(() => [] as string[]);
  const tags = names.map((f) => /^selftest-F-(\d+)\.json$/.exec(f)?.[1]).filter((x): x is string => !!x).sort((a, b) => Number(a) - Number(b));
  const round = tags[tags.length - 1] ?? null;
  const load = async (f: string): Promise<unknown> => JSON.parse(await readFile(join(dir, f), 'utf8'));
  const selftest = await load(round ? `selftest-F-${round}.json` : 'selftest-F.json').catch(() => null);
  if (!selftest) return null;
  const cases = round ? await load(`cases-F-${round}.json`).then((x) => (Array.isArray(x) ? x : null)).catch(() => null) : null;
  return { round, selftest, cases };
}
