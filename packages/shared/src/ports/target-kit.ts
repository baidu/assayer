// TargetKit —— 不同目标仓(自带 Dockerfile 的通用仓等)的唯一差异面。
// ②③④ 的编排/门禁/判据/reviewer 全部通用,只有"镜像构建"与"自测验证"(以及可选落地)因目标而异,
// 由本端口注入。applyChange/startCandidate 收编为 TargetKit.build。

/** 失败原因码。env 类失败【不消耗返工轮数】——它不是代码问题。 */
export type FailureCause = 'env' | 'flaky' | 'code-bug';

export interface KitBuildResult {
  ok: boolean;
  /** 候选/基线制品引用(镜像 tag 或容器名);ok=false 时可为空串。 */
  image: string;
  log: string;
  /** ok=false 时的归因;构建失败一律 env。 */
  cause?: FailureCause;
}

/** 单条用例的判定。name 在一次 run 内唯一(用于 base↔cand 逐用例比对)。 */
export interface CaseResult {
  name: string;
  pass: boolean;
}

/** 一次自测执行的四态结果（R2，含 crash）：
 *  - pass：oracle 判通过（exit 0，或崩溃修复类的"优雅非 0"由脚本 oracle 认定通过）；
 *  - fail：跑了、bug 以【错误行为】现形（断言不符/输出错/预期非 0），非 crash/error；
 *  - crash：跑了、bug 以【异常终止】现形（信号/≥128/segv·abort·panic·ASan）；是 fail 的一种，合法复现；
 *  - error：没能真正跑起来（126/127/超时/编译错/命令找不到/脚本语法错等触达前失败）→ 交人工，非信号。 */
export type Outcome = 'pass' | 'fail' | 'crash' | 'error';

/** 一侧(base 或 cand)的一次自测执行。 */
export interface SideRun {
  /** `outcome === 'pass'` 的派生值（保留兼容旧调用）。 */
  pass: boolean;
  /** 四态判定（R2）。 */
  outcome: Outcome;
  exitCode: number;
  log: string;
  durationMs: number;
  /** 能逐用例解析时给出;解析不了为 undefined(调用方退回整体退出码判定)。 */
  cases?: CaseResult[];
  /** 完整日志文件(log 字段是头尾摘要)。reviewer 据此深读 —— 见 doc2。 */
  logRef?: string;
  /** 跑久了做过时长检查(Resumer 判是否挂住);hung=true 时命令已被提前中止 */
  stall?: StallInfo;
}

/** 单条命令的时长检查结论(shared/diagnose/stall.ts) */
export interface StallInfo {
  hung: boolean;
  elapsedMs: number;
  reason: string;
  /** hung 时的返修建议:从哪个阶段改、怎么改 */
  advice?: { fromStage: 'C' | 'D' | 'E'; direction: string };
  /** 检查记录文件 */
  record?: string;
}

export interface SelfTestSpec {
  /** ② E 阶段针对本次修复写的复现自测(宿主绝对路径,不在被改仓内)。 */
  reproScript?: string;
  /** 仓库自带测试命令;缺省用 kit 自己探测到的。 */
  testCmd?: string;
  timeoutMs?: number;
  /** 需求原文与验收标准:候选改动碰了测试时交测试改动复核官参考(判是否正当新增) */
  requirement?: string;
}

/** 候选改动里的测试相关改动与复核结论(/ R15) */
export interface TestEditsInfo {
  files: Array<{ path: string; change: 'added' | 'modified' | 'deleted' | 'renamed' }>;
  /** allow = 复核放行,随候选一起跑;deny = 复核判削弱 / 绕过;unreviewed = 复核不可用,按不放行处理 */
  verdict: 'allow' | 'deny' | 'unreviewed';
  reason: string;
  issues: string[];
  /** true = 这些改动打进了候选 */
  applied: boolean;
  /** 测试命令会执行的 npm script 被改(硬拦,不交复核) */
  tamperedScripts?: string[];
  record?: string;
}

/** 复现自测 + 仓库测试的双侧结果。判据(合取)见。 */
export interface SelfTestResult {
  /** 候选改动碰了测试时的复核结论(没碰为 undefined) */
  testEdits?: TestEditsInfo;
  /** 复现自测: 要求 base FAIL ∧ cand PASS。无 reproScript 时为 undefined。 */
  repro?: { base: SideRun; cand: SideRun };
  /** 仓库自带测试: 只查回退(base PASS 的用例 cand 仍 PASS),不要求 base FAIL。仓库无测试时 undefined。 */
  repoTests?: {
    base: SideRun;
    cand: SideRun;
    /** base PASS → cand FAIL 的用例名;非空即回退。 */
    regressions: string[];
    /** true = 无法逐用例比对且 base 本就非 0 → 回退检查不结论,交 ④ 作 concern。 */
    inconclusive: boolean;
  };
  /** 任一侧命中环境类失败(126/127、依赖缺失、构建失败)。 */
  cause?: FailureCause;
}

export interface KitFacts {
  /** 是否需要 sentinel 证明"镜像里跑的就是改后代码"。dockerfile-repo=false(同容器 apply 天然成立)。 */
  readonly supportsSentinel: boolean;
  /** 禁改路径。 */
  readonly forbidden: readonly string[];
  /** 交付前复核 R2 的事实: 被测制品与交付 diff 是否一致。 */
  verifyArtifactMatchesDiff(deliveredDiff: string): Promise<{ ok: boolean; detail: string }>;
  /** 交复核的构建事实(base 命中缓存 / 已重建、候选怎么打入);没有构建步骤的目标可不给。 */
  buildFacts?(): string;
}

export interface KitWorkspace {
  /** 被改源码根(可多仓)。A 阶段在这些根下解析 targetFile。 */
  roots(): readonly string[];
  /** 给 reviewer 的只读副本根(复核者 ≠ 被改对象)。 */
  readOnlyCopy(): Promise<string>;
  /** 累计 diff(跨所有 roots)。 */
  diff(): Promise<string>;
  /** 恢复到基态。 */
  reset(): Promise<void>;
}

export interface KitBuild {
  /** 建基线制品。失败即环境问题 → needsHuman()。 */
  buildBase(): Promise<KitBuildResult>;
  /** 用当前工作区改动建候选制品。 */
  buildCandidate(): Promise<KitBuildResult>;
}

export interface KitPrompt {
  /** 注入到各阶段 query 的目标相关说明(怎么构建、目标分层、自测怎么写)。无则空串。 */
  hints(stage: string): string;
}

/** E 构造期只读自验探针(e-selftrial-probe)的入参:E 选 base 还是 cand,给一段命令或脚本。 */
export interface SelfTrialInput {
  side: 'base' | 'cand';
  /** 直接在容器里跑的命令(与 reproScript 二选一)。 */
  cmd?: string;
  /** 宿主上的脚本路径:内容会被 stage 到容器 /tmp 再执行(与 cmd 二选一)。 */
  reproScript?: string;
  timeoutMs?: number;
  /** 框架自己的确定性核对(如 F 的输出声明核对)不占 E 的探针预算。 */
  noBudget?: boolean;
}

/** 探针单次试跑结果:供 E 探索(扫边界/对比两侧),不作判定。 */
export interface SelfTrialResult {
  outcome: Outcome;
  exitCode: number;
  /** 输出尾部(头尾摘要);完整见 logRef。 */
  outputTail: string;
  /** true = 本轮探针预算已用尽,未执行;其余字段无意义。 */
  budgetExhausted?: boolean;
  logRef?: string;
}

/**
 * 探针:**底座直接操两个容器**。
 * 约定:编排层预分配 baseline(勿动)与候选的容器名/端口、写进 .evo_exp.env,
 * 底座自己重建候选、自己起容器、两侧各打一遍。关键约定是 **base 由编排层预先做好且不可变、
 * 底座只管候选侧** —— 有这条就不需要一个中间层去逐次转发命令。
 * (上一版 `selfTrialCli` 生成 shell wrapper 代转发,实测反而引入一整类故障:wrapper 把输出重定向到
 *  底座沙箱外的路径,而 shell 的重定向发生在 docker exec 之前 → 探针根本没执行,预算还照扣,
 *  且 wrapper 无条件 exit 0 把工具故障伪装成"跑过了 exit=2"。中间层删掉,这类故障随之消失。)
 */
export interface TrialTargets {
  /** 未修复侧:从干净 base 镜像起的独立容器。对底座只读 —— 不准重建、不准改。 */
  base: { container: string; workdir: string };
  /** 候选侧:已 apply 交付 diff 并按 buildCmd 重编的探测容器。底座可随意折腾。 */
  cand: { container: string; workdir: string };
  /** 候选侧是否真的就绪(apply/build 成功);false 时 reason 说明原因,别拿 base 的结果当候选的。 */
  candReady: boolean;
  reason?: string;
}

/** 一个变异制品上的一次运行(路径相关性取证用,见 git/pathRelevance.ts)。 */
export interface MutantRun {
  /** 变异 diff 是否打进了制品。 */
  applied: boolean;
  /** 打进后是否构建成功(无构建步骤的目标 = applied)。 */
  built: boolean;
  run?: SideRun;
  log: string;
}

export interface MutantRunsInput {
  /** 依次尝试的变异 diff(每个都是**完整**交付 diff 的变异版,相对基态)。 */
  diffs: string[];
  /** 宿主上的脚本路径。 */
  reproScript: string;
  timeoutMs?: number;
  /** 返回 true 即停(命中即停,省构建)。 */
  stopOn?: (r: MutantRun) => boolean;
}

export interface KitLanding {
  /** 可选:交付动作;dockerfile-repo 不实现(只产 patch)。 */
  submit(input: { reportDir: string; issueId: string; diff: string }): Promise<{ ok: boolean; detail: string }>;
}

export interface TargetKit {
  readonly id: 'dockerfile-repo';
  /**
   * 自测由谁执行:
   * - 'orchestrator' = 编排器调 selfTest() 实跑(通用仓;不采信底座自报)
   * - 'agent-reported' = 底座在阶段内自行起栈驱动判别,框架靠 sentinel + 门禁校验
   */
  readonly selfTestMode: 'orchestrator' | 'agent-reported';
  /** 底座运行参数(cwd / container / httpHost),替代宿主参数GENT_FORGE_ROOT。 */
  agentRunOpts(): { cwd?: string; container?: string; httpHost?: string };
  readonly workspace: KitWorkspace;
  readonly build: KitBuild;
  readonly facts: KitFacts;
  readonly prompt: KitPrompt;
  selfTest(spec: SelfTestSpec): Promise<SelfTestResult>;
  /** E 构造期只读自验探针:在 base 或 cand 容器跑给定命令/脚本,回 exit+outcome+输出尾部(e-selftrial-probe)。
   *  仅供 E 探索(扫边界/对比两侧),不作判定;探针残留由 selfTest 侧 fresh 重建清掉。可选(未实现)。 */
  selfTrial?(input: SelfTrialInput): Promise<SelfTrialResult>;
  /** 探针的底座自驱形态:准备好两侧容器(cand 侧含 apply+build)并返回一条底座可自己反复调的命令。
   *  可选(未实现)。 */
  /** 备好两侧容器(base 从干净镜像起、cand 已 apply+build)并回名字+workdir,交底座直接 `docker exec`。
   *  可选(未实现)。 */
  trialTargets?(): Promise<TrialTargets>;
  /** 路径相关性取证:把候选依次换成各变异 diff 的制品(apply+build)跑同一脚本;跑完**恢复真候选**
   *  (探针 cand 侧要给后续构造继续用)。可选(未实现 → 取证记 unsupported)。 */
  mutantRuns?(input: MutantRunsInput): Promise<MutantRun[]>;
  /** 描述性信息,替代阶段 query/reviewer 入参里的 tier 信息。 */
  describe(): {
    name: string;
    roots: readonly string[];
    buildKind: string;
    testKind: string;
    /** 真实制品 tag(报告里要填的就是它们;别再由调用方拼字符串)。 */
    baselineImage?: string;
    candidateImage?: string;
  };
  /** 释放资源(停探测容器等)。 */
  dispose(): Promise<void>;
  readonly landing?: KitLanding;
}

/** 环境类失败判定: 126/127 = 命令不可执行/找不到,依赖缺失/构建失败也算 env()。 */
export function isEnvFailure(exitCode: number, log: string): boolean {
  if (exitCode === 126 || exitCode === 127) return true;
  return /command not found|No such file or directory: ['"]?(?:sh|bash|make|npm|pytest|go)|ModuleNotFoundError|ImportError: No module named|cannot open shared object file|unable to resolve dependency|Could not resolve dependencies/i.test(log);
}

/** 崩溃签名(bug 以异常终止现形):被信号杀 / exit≥128 / 日志里的崩溃关键字。 */
function isCrash(exitCode: number, log: string): boolean {
  if (exitCode >= 128) return true;                       // 128+signal(段错误=139、abort=134…)
  if (exitCode < 0) return false;                          // -1 = spawn/超时失败,归 error 不归 crash
  return /Segmentation fault|core dumped|dumped core|Aborted|SIGSEGV|SIGABRT|SIGBUS|SIGFPE|AddressSanitizer|runtime error: |panic:|fatal error: runtime|signal SIG/i.test(log);
}

/** 超时签名:只认"真超时"的说法。不能裸匹配 timeout —— 脚本常用 coreutils `timeout` 包被测命令,
 *  被测程序崩溃时它会打印 "timeout: the monitored command dumped core"(jq#3458 ho7 实测:真复现的崩溃因此被判 error → env)。 */
export function isTimeoutLog(log: string): boolean {
  return /\btimed out\b|\btime ?out (?:after|expired|exceeded|reached)\b|\bTimeout(?:Error|Exception)\b|deadline exceeded/i.test(log);
}

/** 四态分类器(R2，确定性，orchestrator 侧，不采信底座自报)。
 *  优先级:error(触达前失败) > crash(异常终止) > fail(错误行为) > pass。
 *  分不清一律 fail-closed 当 error 交人工,绝不把 env/harness 问题冒充成 bug 复现。 */
export function classifyOutcome(exitCode: number, log: string): Outcome {
  if (exitCode === 0) return 'pass';
  // 超时:execa timeout 常给 143(SIGTERM)/124;这里归 error(harness/env),不当复现崩溃。
  if (exitCode === 124 || exitCode === 143) return 'error';
  if (isTimeoutLog(log) && !isCrash(exitCode, log)) return 'error';
  if (isEnvFailure(exitCode, log)) return 'error';
  // 脚本自身在触达被测目标前就挂了(shell 语法错/找不到脚本)→ error。
  if (/syntax error|unexpected (?:end of file|EOF|token|';')|No such file or directory/i.test(log) && !isCrash(exitCode, log)) return 'error';
  if (isCrash(exitCode, log)) return 'crash';
  return 'fail';
}

/** 逐用例比对: base PASS → cand FAIL 即回退。两侧都能解析出用例才可用。 */
export function diffCases(base: SideRun, cand: SideRun): { regressions: string[]; improvements: string[]; comparable: boolean } {
  if (!base.cases || !cand.cases) return { regressions: [], improvements: [], comparable: false };
  const c = new Map(cand.cases.map((x) => [x.name, x.pass]));
  const regressions: string[] = [];
  const improvements: string[] = [];
  for (const b of base.cases) {
    const after = c.get(b.name);
    if (after === undefined) continue;            // 用例消失: 交 ④ 由 diff 审查判(可能是删测试)
    if (b.pass && !after) regressions.push(b.name);
    if (!b.pass && after) improvements.push(b.name);
  }
  return { regressions, improvements, comparable: true };
}
