// 与 report-console 后端 /api/* 契约对应的类型(镜像 packages/report-console/src/modules/*.ts)。
// 只声明前端渲染实际用到的字段,其余按可选/unknown 处理,避免后端加字段就编译不过。

export type StageState = 'done' | 'running' | 'failed' | 'pending' | 'skipped' | 'unknown';

export interface StageRow {
    name: string;
    /** 稳定标识:② 的阶段字母 / 'rework' / 'review' / 'deliver' */
    key?: string;
    state: StageState;
    badgeText?: string;
    badgeCls?: string;
    artifactRel?: string;
    artifactHref?: string;
    atMs?: number;
    note?: string;
}

export type JobKind = 'analysis' | 's1' | 'modifier' | 'test' | 'review' | 'fitness' | 'baserepair' | 'fullloop';

export interface Current {
    runId: string;
    pid: number;
    startedAt: string;
    reqPath: string;
    via: 'cli' | 'orchestrator';
    kind?: JobKind;
}

export interface QueueItem {
    kind?: JobKind;
    runId: string;
    reqPath: string;
    via: 'cli' | 'orchestrator';
    noHealthGate: boolean;
    enqueuedAt: string;
    meta: { dataPath: string; dataset: string; query: string; baseline: string; topK: number; codingAgent?: string };
    modifier?: { sourceRunId: string; source: string; problemId: string; problemIndex: number; targetFile: string; fromStage?: string };
}

export interface RunFile {
    rel: string;
    isDir: boolean;
    size: number;
    entries?: number;
    mtimeMs: number;
}

export type ModStatus = 'queued' | 'running' | 'deployable' | 'needs_human' | 'early_exit' | 'stopped' | 'failed' | 'interrupted';

export interface FailReason {
    kind: string;
    label: string;
    detail: string;
    hint: string;
}

export interface ModSummary {
    issueId: string;
    dir: string;
    status: ModStatus;
    source: string | null;
    sourceRunId: string | null;
    problemId: string | null;
    /** 所属代码仓(目标代码仓);未知为 null */
    repo: string | null;
    targetFile: string | null;
    verdict: string | null;
    innerVerdict: string | null;
    failedStage: string | null;
    reachedStage: string | null;
    reworkRounds: number;
    approved: boolean | null;
    concerns: number | null;
    diffLines: number | null;
    startedAtMs: number;
    updatedAtMs: number;
    queuePos: number | null;
    consoleError: string | null;
    baseRepair: boolean;
    hasOpt: boolean;
    fail: FailReason | null;
}

export interface Optimization {
    contractVersion?: string;
    issueId?: string;
    verdict?: string;
    innerLoopVerdict?: string;
    failedStage?: string;
    baseRepair?: boolean;
    rootCause?: { description?: string; targetFile?: string; targetSymbol?: string; mechanism?: string };
    rootCauseFix?: { summary?: string; reasoning?: string; referenceCode?: string };
    change?: { medium?: string; diffRef?: string; size?: { lines?: number; chars?: number; files?: number }; touchedPaths?: string[]; whitelistViolation?: boolean };
    unitTest?: { scriptRef?: string; oracle?: string; selfTestResult?: { baseline?: string; candidate?: string }; selfTestLogRef?: string };
    review?: { verdict?: string; approved?: boolean; concerns?: string[]; reasoning?: string };
    resume?: { fromStage?: string; note?: string; command?: string };
}

export interface ModDetail {
    summary: ModSummary;
    input: unknown;
    opt: Optimization | null;
    stages: Record<string, unknown>;
    stageArtifacts: Record<string, string[]>;
    diff: string | null;
    testEvidence: string | null;
    files: RunFile[];
    hasConsoleLog: boolean;
    guidance: string[];
    resumes?: Array<{ n: number; by: 'resumer' | 'human'; at: string; fromStage: string | null; direction: string; adopted: boolean; rejectReason?: string; outcome?: string; decision?: { question: string; chosen: string; rationale: string } }>;
    failureAnalysis?: { failureClass: string; basicJudgment: string; suggestedFromStage: string | null; reason: string; at: number; historical: boolean } | null;
    reworkState?: { fromStage: string; reachedStage: string; reason: string; kind: string; at: number } | null;
}

// ── ③ 测试器 ────────────────────────────────────────────────
export type TestStatus = 'absent' | 'blocked_upstream' | 'passed' | 'failed' | 'partial' | 'interrupted';

export interface TestReport {
    contractVersion?: string;
    issueId?: string;
    baseRepair?: boolean;
    verdicts?: Record<string, { verdict?: string; reason?: string }>;
    discriminatingPower?: { baselineResult?: string; candidateResult?: string; hasDiscriminatingPower?: boolean; harness?: string; _source?: string; _detail?: string };
    targeted?: { caseIds?: string[]; constructBasis?: string; pass?: boolean; _note?: string };
    doubleCheck?: { pass?: boolean; _note?: string };
    stressProof?: { verdict?: string; runs?: number; baselinePasses?: number; candidatePasses?: number; _note?: string };
    generalHoldout?: { poolType?: string; passRate?: number; mode?: string; regressed?: boolean | null; inconclusive?: boolean; _note?: string };
    runtime?: { newError?: boolean; newCrash?: boolean; perfRegress?: boolean; _note?: string };
    _baseHealth?: { ok?: boolean; failedLayer?: string | null };
    _note?: string;
    _triage?: { owner?: string; reason?: string; [k: string]: unknown };
}

export interface TestDetail {
    issueId: string;
    report: TestReport | null;
    status: TestStatus;
    rows: StageRow[];
    realRan: number;
    triage: { owner?: string; reason?: string } | null;
    updatedAtMs: number;
}

// ── ④ 复核 / 落地 ───────────────────────────────────────────
export type LineVerdict = 'pass' | 'fail' | 'na';
export interface LineView { verdict: LineVerdict; label: string; reason: string; detail: string[] }
export interface FindingView { severity?: number; dimension?: string; file?: string; issue?: string; evidence?: string; suggestion?: string; owner: string; ownerLabel: string }
export interface FailedCheck { raw: string; key: string; value: string; source: string; note: string }
export interface LandingView { kind: string; label: string; report: Record<string, unknown> | null }

export interface ReviewDetail {
    issueId: string;
    report: Record<string, unknown> | null;
    status: string;
    rule: LineView;
    cross: LineView & { models: string[]; verdicts: Record<string, string>; rootCauseCorrect?: boolean; fixCorrect?: boolean };
    fairness: LineView;
    findings: FindingView[];
    failedChecks: FailedCheck[];
    landing: LandingView;
    trajectory: Array<{ round: number; verdict: string; reworkTarget: string | null; deployable: boolean; ts: string }>;
    rows: StageRow[];
    updatedAtMs: number;
    crDiffs: Array<{ subrepo: string; kind: string; branch: string; files: string[]; diff: string }>;
}


// ── issue 页附属 ─────────────────────────────────────────────
export interface RoundsView { timeline: Array<{ at?: string; stage?: string; result?: string; backTo?: string; verdict?: string; reason?: string; attempt?: number }>; evidence: Array<{ name: string; href: string; sizeKb: number; kind: string }> }
export interface RelayView { relay: Record<string, unknown>; side: string; stage: string; label: string; phaseLabel: string; activity: string; activityLabel: string; canContinue: boolean; waitingFor: string | null; crUrl: string | null }
export interface BaseFailVerdict { kind: string; label: string; canBaseRepair: boolean; because: string; hint: string }

export interface IssueDetail {
    mod: ModDetail;
    modRows: StageRow[];
    test: TestDetail;
    review: ReviewDetail;
    baseFail: BaseFailVerdict | null;
    relay: RelayView | null;
    rounds: RoundsView | null;
    agentLog: string | null;
    /** S1 收尾结论;还没跑完为 null */
    verdict: { verdict: string | null; reason: string; cause: string | null } | null;
    busy: Current | null;
    /** 草稿阶段(判断中 / 对话中 / 已开跑)的记录;直接开跑的老任务为 null */
    draft: Draft | null;
    /** ① ③ ④ 的小阶段进度(服务端按本轮日志整理);读不出来为 null */
    phases?: { analysis: PhaseProgress | null; test: PhaseProgress | null; review: PhaseProgress | null; modifier?: ModifierLive | null } | null;
    /** ① 问题分析的进度行(与 ② 行同形);老响应没有 */
    analysisRows?: StageRow[];
    /** ① 门禁打回记录(与 report-console/src/modules/analysis.ts 同形);fromLog = 从运行日志兜底,只有字段名 */
    analysisGate?: { attempts: Array<{ attempt: number; at?: string; problems: Array<{ field: string; why: string }> }>; fromLog?: boolean } | null;
    /** 排队时:正在跑的作业与排在前面的队列;不在队列为 null(与 report-console/src/queue-view.ts 同形) */
    queueView?: QueueView | null;
}

export interface QueueEntry { runId: string; title: string; projectId: string | null; kind: string }
export interface QueueView {
    pos: number;
    running: (QueueEntry & { startedAtMs: number | null; external: boolean }) | null;
    ahead: Array<QueueEntry & { enqueuedAtMs: number | null }>;
}

/** ② 当前在哪一步(服务端按本轮日志事件推,与 report-console/src/modules/phases.ts 同形):current = A–F / 'review' / null */
export interface ModifierLive { current: string | null; since?: number; note?: string }

/** 与 report-console/src/modules/phases.ts 同形:labels 依次排列,done 已完成格数,note 当前小阶段的补充说明 */
export interface PhaseProgress { labels: string[]; done: number; note?: string }

/** 与 report-console/src/draft.ts 同形 */
export interface Draft {
    issueId: string;
    repoId: string;
    text: string;
    state: 'triage' | 'drafting' | 'started';
    createdAt: string;
    updatedAt: string;
    triage?: { verdict: 'ready' | 'explore'; kind: 'bug' | 'feature' | 'question'; reason: string; missing: string[]; at: string; error?: string };
    codeDir?: string;
    startedText?: string;
    startedAt?: string;
    startedBy?: 'triage' | 'card' | 'direct';
    sessionSid?: string;
}

// ── 项目(左栏两级目录) ─────────────────────────────────────
export interface ProjectRepo { id: string; url: string; baseCommit?: string; buildCmd?: string; testCmd?: string; regressionCmd?: string }
export type IssueStatus = 'triage' | 'drafting' | 'fixed' | 'needs_human' | 'interrupted';
export interface ProjectIssue { id: string; repoId: string; title: string; createdAt: string; status: IssueStatus; kind?: 'chat' }
export interface Project {
    id: string;
    name: string;
    codingAgent: string;
    model?: string;
    /** 目录项目:服务器本机目录的 realpath;有它 = 项目下是对话而不是修复任务 */
    dir?: string;
    repos: ProjectRepo[];
    issues: ProjectIssue[];
    createdAt: string;
    updatedAt: string;
}
export interface CodingAgentMeta { id: string; label: string; note: string }
export interface ProjectsView {
    projects: Project[];
    busy: Current | null;
    queue: QueueItem[];
    codingAgents: CodingAgentMeta[];
    defaults: { codingAgent: string; model: string };
}

export type TreeRoot = 'reports' | 'logs' | 'diffs' | 'tests';
export interface TreeEntry { root: TreeRoot; path: string; size: number; mtimeMs: number }

/** 目录对话「项目目录」里的一条普通文件(fs/list?files=1);image = 常见位图后缀,走缩略图 */
export interface FsFileEntry { name: string; path: string; size: number; mtimeMs: number; image: boolean }
