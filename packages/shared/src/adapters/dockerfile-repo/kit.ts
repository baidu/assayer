import { readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { execa } from 'execa';
import { createHash } from 'node:crypto';
import type {
  TargetKit, KitBuildResult, SelfTestSpec, SelfTestResult, SideRun, KitFacts, FailureCause,
  SelfTrialInput, SelfTrialResult, TrialTargets, MutantRun, MutantRunsInput,
} from '../../ports/target-kit.js';
import { isEnvFailure, diffCases, classifyOutcome } from '../../ports/target-kit.js';
import { moduleLogger } from '../../log/logger.js';
import { registerTargetKit } from '../../ports/registry.js';
import { hasDockerfile, buildRepoImage, imageLabel, checkImageGit, detectTestCmd } from './index.js';
import { splitTestEdits, splitDiffByFile, UNPARSED_PATH } from './guards.js';
import { reviewTestEdits, type TestEditVerdict } from './testEditReview.js';
import { ProbeContainer, normalizeDiff, shq, type DockerRunner } from './probe.js';
import { checkStall, stallThreshold } from '../../diagnose/stall.js';
import { parseCases, failFingerprint } from './caseParse.js';

// P4 · dockerfile-repo kit():镜像构建 = 仓库自带 Dockerfile 建一次 base;
// 候选 = 同一探测容器内复位 → git apply → 可选 buildCmd;自测 = 容器内跑复现自测 + 仓库测试。
// 不需要 sentinel:同容器 apply 后跑测试,本身就证明被测的是改后代码。

export interface DockerfileRepoKitCtx {
  slug: string;
  repoDir: string;
  /** 容器内工作目录(镜像里仓库所在路径)。 */
  cwdInContainer: string;
  /** 基态单提交 sha(checkImageGit 断言用)。 */
  workCommit: string;
  issueId: string;
  testCmd?: string;
  /** 仓库全量回归命令(缺省用 testCmd)。 */
  regressionCmd?: string;
  /** 候选是否需要额外构建步骤(编译型仓库)。 */
  buildCmd?: string;
  dockerfile?: string;
  docker?: DockerRunner;
  /** 只读副本根目录(给 reviewer);缺省在 repoDir 同级建 .ro/<slug>-<issueId>。 */
  readOnlyRoot?: string;
  /**
   * 证据落盘目录(通常是 ② 的 stageDir)。给 reviewer 分析用:
   * 构建输出与自测两侧的【完整】日志写这里,结构体里只带头尾摘要 + 文件名
   * (原先 buildCmd 成功时输出被丢、两侧日志被截到尾 8000 字符 —— jq#3458 因此无法区分
   *  "没编译进去"和"修复无效",白烧三轮返工)。
   */
  evidenceDir?: string;
}

const log = moduleLogger('dockerfile-repo-kit');

/**
 * base 镜像缓存 key:基态提交 + 基态 Dockerfile 内容(仓内的取提交里的版本,不受工作区候选改动影响)+ 构建命令。
 * 导出给外部预烤 base 镜像的调用方(评测框架)打同一个 evo.cacheKey 标签,让 buildBase 命中缓存。
 */
export async function baseCacheKeyOf(ctx: Pick<DockerfileRepoKitCtx, 'repoDir' | 'dockerfile' | 'workCommit' | 'buildCmd'>): Promise<string> {
  const abs = resolve(ctx.repoDir, ctx.dockerfile ?? 'Dockerfile');
  const rel = relative(ctx.repoDir, abs);
  const inRepo = !!rel && !rel.startsWith('..') && !isAbsolute(rel);
  const shown = inRepo ? await execa('git', ['-C', ctx.repoDir, 'show', `${ctx.workCommit}:${rel.split('\\').join('/')}`], { reject: false }) : null;
  let content = shown && shown.exitCode === 0 ? shown.stdout : await readFile(abs, 'utf8').catch(() => null);
  if (content === null) {
    log.warn({ dockerfile: abs }, 'base cache key: cannot read Dockerfile content, recorded as unknown in the key');
    content = '\0unreadable';
  }
  return createHash('sha1').update(`${ctx.workCommit}\n\0${content}\n\0${ctx.buildCmd ?? ''}`).digest('hex').slice(0, 16);
}

/**
 * 完整日志落盘 + 结构里只带头尾摘要。
 * 原先只留尾 8000 字符:jq 的 `make check` 输出远超这个量,真正的失败点在中间被切掉,
 * reviewer 拿不到证据。头尾都留是因为构建类日志的关键信息常在开头(命令、目标)。
 */
const HEAD = 3000;
const TAIL = 5000;
export function clipWithRef(out: string, ref?: string): string {
  if (out.length <= HEAD + TAIL) return out;
  const omitted = out.length - HEAD - TAIL;
  return `${out.slice(0, HEAD)}\n\n…[${omitted} characters omitted; see the full log${ref ? `: ${ref}` : ''}]…\n\n${out.slice(-TAIL)}`;
}

/** 按文件切分 unified diff(先 normalizeDiff):path(取 b/ 侧)→ 该文件的 diff 块。 */
export function diffByFile(d: string): Map<string, string> {
  const m = new Map<string, string>();
  let key = '';
  for (const l of normalizeDiff(d).split('\n')) {
    const h = l.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (h) { key = h[2]!; m.set(key, ''); }
    if (key) m.set(key, `${m.get(key)}${l}\n`);
  }
  return m;
}

/** 拆分 / 按文件排除用的 diff 口径:路径不加引号、前缀固定 a/ b/(不受用户 git 配置影响) */
const STABLE_DIFF = ['-c', 'core.quotePath=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.noprefix=false'];

const sideOf = (r: { exitCode: number; stdout: string; stderr: string }, ms: number, ref?: string): SideRun => {
  const out = `${r.stdout}\n${r.stderr}`;
  const cases = parseCases(out);
  const outcome = classifyOutcome(r.exitCode, out);
  return {
    pass: outcome === 'pass',
    outcome,
    exitCode: r.exitCode,
    log: clipWithRef(out, ref),
    durationMs: ms,
    ...(ref ? { logRef: ref } : {}),
    ...(cases ? { cases } : {}),
  };
};

export function makeDockerfileRepoKit(ctx: DockerfileRepoKitCtx): TargetKit {
  const tagBase = `evo_assayer_${ctx.slug}`;
  const baseImage = `${tagBase}:base`;
  const probe = new ProbeContainer({
    image: baseImage,
    container: `${tagBase}_probe_${ctx.issueId}`.replace(/[^\w.-]+/g, '_'),
    workdir: ctx.cwdInContainer,
    ...(ctx.docker ? { docker: ctx.docker } : {}),
  });
  // R1:baseline 侧用从干净 base 镜像起的【独立一次性容器】跑,绝不复用被 buildCandidate
  // 改过/重编过的 probe —— 否则编译型仓 base 会跑候选二进制(jq#3458 真机:base 侧打印出只存在于
  // fix 里的诊断 = base≡candidate、判别力归零)。对齐双独立镜像对比。
  const baseProbe = new ProbeContainer({
    image: baseImage,
    container: `${tagBase}_base_${ctx.issueId}`.replace(/[^\w.-]+/g, '_'),
    workdir: ctx.cwdInContainer,
    ...(ctx.docker ? { docker: ctx.docker } : {}),
  });
  let roCopy = '';
  let candidateBuilt = false;
  let probeReady = false;
  let baseProbeReady = false;
  // E 构造期自验探针预算(e-selftrial-probe):每轮用尽即停,防无限扫。
  let trialCount = 0;
  const trialBudget = Math.max(1, Number(process.env.EVO_E_PROBE_BUDGET ?? 20));
  // 探针 cand 侧是否已把候选改动 apply+build 进探测容器。
  // 原先 selfTrial 直接在 probe 上跑、【不保证候选已进容器】:resume 时 probe 是从 base 镜像新起的,
  // 于是 cand 侧探针测的其实是 base 代码(jq#3458 实测:cand 侧 source_check 仍是裸
  // `nsubfunctions++`、无 guard)—— "两侧无差异"的实测结论是假的,比没有探针更坏。
  // 改成记"探测容器里当前打入的是哪份 diff"(哈希):同一份 diff 不重复复位 + apply + buildCmd;
  // diff 变了(D 之后又改了代码)必须重打 —— 布尔标志会把旧候选当新的用。
  let candTrialHash: string | null = null;
  // 交复核的构建事实:base 是命中缓存还是重建、缓存 key、候选打入的 diff 哈希
  let baseBuildFact = '';
  // 曾被打进探测容器的文件(候选 diff / 变异制品);Finalize 制品比对据此区分"测试副作用"与"真不一致"
  const appliedPaths = new Set<string>();
  // 探测容器惰性启动: base 构建后正常会起;断点重跑/只调 selfTest 的路径也能自行补起。
  const ensureProbe = async (): Promise<{ ok: boolean; log: string }> => {
    if (probeReady) return { ok: true, log: '' };
    const s = await probe.start();
    probeReady = s.ok;
    return s;
  };
  const ensureBaseProbe = async (): Promise<{ ok: boolean; log: string }> => {
    if (baseProbeReady) return { ok: true, log: '' };
    const s = await baseProbe.start();
    baseProbeReady = s.ok;
    return s;
  };

  const hostGit = async (args: string[]): Promise<string> => {
    // stripFinalNewline:false —— execa 默认吃掉结尾换行,而 unified diff 少了结尾换行后
    // `git apply` 会报 "corrupt patch at line N+1"(jq#3458 真机实测:候选 11 轮全没 apply 上,
    // 两侧都 SEGV → 误判 env)。交付 patch 同样要带换行,否则人工 git apply 也失败。
    const r = await execa('git', ['-C', ctx.repoDir, ...args], { reject: false, stripFinalNewline: false });
    if (r.exitCode !== 0 && /fatal:|not a git repository|bad object|unknown revision|ambiguous argument/i.test(r.stderr || '')) {
      // :git 硬错误(仓损坏/HEAD 丢失/非仓)不能吞成空串 —— 否则会当作"空 diff"交付 0 字节补丁进判分
      // (实测 element-web-b7fea97 三车道因 `fatal: bad object HEAD` 交空补丁)。抛出让该题 fail、batch 记 FAILED 可重跑。
      // 良性非零(如 clean 偶发)仍返回 stdout,不误伤。
      throw new Error(`git ${args.join(' ')} failed (exit=${r.exitCode}): ${(r.stderr || '').slice(-300)}`);
    }
    return r.exitCode === 0 ? r.stdout : '';
  };
  // 工作区内容指纹:HEAD + 已跟踪改动全文 + 未跟踪文件的内容哈希(只读副本据此判断是否过期)
  let roStamp = '';
  const workspaceStamp = async (): Promise<string> => {
    const untracked = (await hostGit(['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
    const blobs = untracked.length
      ? (await execa('git', ['-C', ctx.repoDir, 'hash-object', '--stdin-paths'], { input: untracked.join('\n'), reject: false })).stdout
      : '';
    return [await hostGit(['rev-parse', 'HEAD']), await hostGit(['diff', 'HEAD']), untracked.join('\n'), blobs].join('\0');
  };

  // 取 diff 时纳入未跟踪新文件:git diff HEAD 默认漏掉它们 → 新建模块进不了交付补丁/候选容器。
  // add -A -N(intent-to-add)让新文件进 diff,取完 git reset 撤回标记,不污染 workspaceStamp(ls-files --others)
  // 与 buildBase(stash -u)。-N 尊重 .git/info/exclude,H6 的占位 Dockerfile(未跟踪+excluded)不会被收进来。
  const diffWithUntracked = async (diffArgs: string[]): Promise<string> => {
    await hostGit(['add', '-A', '-N']);
    const out = await hostGit(diffArgs);
    await hostGit(['reset', '-q']);
    return out;
  };

  /** 工作区的只读副本(复核官读它,碰不到可写工作区)。副本必须与工作区同内容 */
  const readOnlyCopy = async (): Promise<string> => {
        // 副本必须与工作区同内容:原先首次建好就永久复用,之后 D 再改的代码进不了副本
        // (jq#3458 ho5 实测:副本建于 C 的复核,D 返工后 V 门禁复核官/F 自洽复核/③ 构造读到的都是改动前的树)
        const stamp = await workspaceStamp();
        if (roCopy && stamp === roStamp) return roCopy;
        roCopy = ctx.readOnlyRoot ?? join(ctx.repoDir, '..', '.ro', `${ctx.slug}-${ctx.issueId}`);
        await rm(roCopy, { recursive: true, force: true }).catch(() => {});
        await mkdir(join(roCopy, '..'), { recursive: true });
        // verbatimSymlinks:相对软链按原样拷;否则会被改写成指向可写工作区的绝对路径
        await cp(ctx.repoDir, roCopy, { recursive: true, verbatimSymlinks: true });
        roStamp = stamp;
        return roCopy;
  };

  const facts: KitFacts = {
    // 同一探测容器内 apply → 跑测试,"被测=交付"天然成立,无需 sentinel
    supportsSentinel: false,
    buildFacts: () => [baseBuildFact || 'base image: buildBase was not run in this process (resume reuses the existing image)',
      `Candidate: apply the diff in the same base probe container${candTrialHash ? `(diff hash ${candTrialHash})` : ''}${ctx.buildCmd ? ` then run the build command \`${ctx.buildCmd}\`` : ', no build command configured (no compile step; an empty build log is expected)'}`].join(';'),
    forbidden: [],                       // 测试文件改动由 selfTest 的测试改动复核管,不用禁改清单
    async verifyArtifactMatchesDiff(deliveredDiff: string) {
      await ensureProbe();
      const inContainer = normalizeDiff(await probe.diff());
      const delivered = normalizeDiff(deliveredDiff);
      if (!probe.gitAvailable) {
        return { ok: true, detail: 'no git repo inside the image, changes written directly via docker cp (verified by file content)' };
      }
      if (inContainer === delivered) return { ok: true, detail: 'in-container diff matches the delivered diff' };
      // H3 残留:F 之后的 selfTrial(结构化用例/边界核对/outputClaims)在同一 cand 容器里跑,命令可能写被跟踪文件。
      // 偏离全部落在【从没被候选打进过容器、也不在交付 diff 里】的文件 + 宿主候选 diff 就是交付 diff
      // → 判为测试副作用,复位到仅候选态再比一次。曾被打进容器的文件偏离(如脚手架未同步还原)仍是真不一致,不掩盖。
      const c = diffByFile(inContainer);
      const t = diffByFile(delivered);
      const deviating = [...new Set([...c.keys(), ...t.keys()])].filter((p) => c.get(p) !== t.get(p));
      const sideEffectOnly = deviating.length > 0 && deviating.every((p) => !appliedPaths.has(p) && !t.has(p));
      if (sideEffectOnly && normalizeDiff(await diffWithUntracked(['diff', 'HEAD'])) === delivered) {
        log.warn({ sideEffects: deviating.slice(0, 20) }, 'Finalize artifact check: deviation comes only from test side effects, resetting and replaying the candidate to re-verify');
        await probe.reset().catch(() => {});
        candTrialHash = null;
        const restored = await applyCurrentChanges(candidateExclude.length ? { exclude: candidateExclude } : {});
        if (restored.ok && normalizeDiff(await probe.diff()) === delivered) {
          return { ok: true, detail: `in-container diff matches the delivered diff (after resetting and replaying test side effects; side-effect files: ${deviating.slice(0, 20).join(', ')})` };
        }
      }
      const dirty = await probe.dirtyFiles();
      return {
        ok: false,
        detail: `in-container diff does not match the delivered diff (container ${inContainer.length} chars / delivered ${delivered.length} chars)`
          + (dirty.length ? `; dirty items in the container work tree: ${dirty.slice(0, 20).join(', ')}` : ''),
      };
    },
  };

  /**
   * 把宿主当前工作区改动打进容器。镜像内无 git 时退回逐文件覆盖(docker cp 语义)。
   * exclude:这些文件的改动不打进容器(测试改动复核没放行时),宿主工作区不动。
   */
  const applyCurrentChanges = async (opts: { exclude?: string[] } = {}): Promise<{ ok: boolean; log: string }> => {
    const ex = new Set(opts.exclude ?? []);
    // 要按文件排除时用固定口径生成 diff(路径不加引号、前缀固定 a/ b/),拆分才不会漏;不排除时照旧
    const full = await diffWithUntracked(ex.size ? [...STABLE_DIFF, 'diff', 'HEAD'] : ['diff', 'HEAD']);
    const diff = ex.size ? splitDiffByFile(full).filter((f) => !ex.has(f.path || UNPARSED_PATH)).map((f) => f.chunk).join('') : full;
    if (!diff.trim()) return { ok: false, log: 'empty diff' };
    for (const p of diffByFile(diff).keys()) appliedPaths.add(p);
    if (probe.gitAvailable) {
      const r = await probe.applyDiff(diff);
      if (r.ok) return r;
      if (probe.gitAvailable) return r;          // 有 git 却 apply 不上 = 真问题,不降级掩盖
    }
    const names = (await diffWithUntracked(['diff', '--name-only', 'HEAD'])).split('\n').map((s) => s.trim()).filter((n) => n && !ex.has(n));
    const files = await Promise.all(names.map(async (rel) => ({ rel, content: await readFile(join(ctx.repoDir, rel), 'utf8').catch(() => '') })));
    return probe.applyFiles(files);
  };

  // 证据落盘:每次在探测容器里跑命令,完整输出都写一份文件,结构里只带头尾摘要 + 文件路径。
  // 文件名带自增序号,不覆盖 —— 小 loop 多轮返工时要能逐轮对比。
  let evSeq = 0;
  const writeEvidence = async (tag: string, body: string): Promise<string | undefined> => {
    if (!ctx.evidenceDir) return undefined;
    evSeq += 1;
    const f = `${ctx.evidenceDir}/probe-${String(evSeq).padStart(2, '0')}-${tag}.log`;
    await mkdir(ctx.evidenceDir, { recursive: true }).catch(() => {});
    await writeFile(f, body, 'utf8').catch(() => {});
    return f;
  };
  // 时长检查:命令跑过"疑似挂住线"仍没结束 → 交 Resumer 判挂住还是在干活。
  // 挂住就提前中止(结果带 stall 与返修建议);在干活就到下一条线(×2)再查;最多查 STALL_MAX_CHECKS 次;
  // 诊断本身失败照原超时等,不因诊断失败杀命令。对照 = 同一命令在另一侧(另一个容器)跑完的结果。
  // 对照:同一命令在【另一个容器】正常结束的那次(超时 / 被中止的不算对照)
  const doneByCmd = new Map<string, { container: string; exitCode: number; durationMs: number; outputTail: string }>();
  let stallSeq = 0;
  const testEditCache = new Map<string, TestEditVerdict>();
  // 最近一次自测里测试改动复核没放行的文件:探针 / 复位重放候选时同样不打进去,与自测口径一致
  let candidateExclude: string[] = [];
  // 最近一次带进来的需求原文:③ 等后续自测不再传,沿用它给测试改动复核
  let lastRequirement: string | undefined;
  const stagedBody = new Map<string, string>();
  const STALL_POLL_MS = Math.max(50, Number(process.env.EVO_STALL_POLL_MS) || 15_000);
  const STALL_MAX_CHECKS = 2;
  const runOn = async (target: ProbeContainer, cmd: string, timeoutMs?: number, tag = 'run'): Promise<SideRun> => {
    const t0 = Date.now();
    const ac = new AbortController();
    let tail = '';
    let stall: SideRun['stall'];
    let checks = 0;
    let nextAt: number | null = null;
    let checking = false;
    let finished = false;
    let abortedByWatch = false;
    const hardLimit = timeoutMs ?? 1_200_000;
    const otherOf = () => { const o = doneByCmd.get(cmd); return o && o.container !== target.name ? o : undefined; };
    // 构建命令慢且安静,时长检查容易误判挂住:不查
    const watched = process.env.EVO_STALL_CHECK !== '0' && cmd !== ctx.buildCmd;
    const watch = !watched ? null : setInterval(() => {
      if (checking || finished || ac.signal.aborted || checks >= STALL_MAX_CHECKS) return;
      const elapsed = Date.now() - t0;
      const line = nextAt ?? stallThreshold({ otherSideMs: otherOf()?.durationMs });
      if (elapsed < line) return;
      // 检查线不早于命令自己的超时:到点超时也会结束它,再查只是白起一个会话
      if (line >= hardLimit) { checks = STALL_MAX_CHECKS; return; }
      checking = true;
      checks += 1;
      void (async () => {
        const scriptPath = /^sh '([^']+)'$/.exec(cmd)?.[1];
        const script = scriptPath ? (await target.sh(`cat ${shq(scriptPath)}`, 10_000).catch(() => null))?.stdout : undefined;
        const o = otherOf();
        const other = o ? { exitCode: o.exitCode, durationMs: o.durationMs, outputTail: o.outputTail } : undefined;
        log.warn({ tag, elapsedMs: elapsed, line, other: other?.durationMs ?? null }, 'command ran past the suspected-hung threshold, handing over to Resumer for a duration check');
        const s = await checkStall({
          tag, cmd, ...(script ? { script } : {}), elapsedMs: elapsed, ...(other ? { other } : {}), outputTail: tail, processes: await target.processes(),
        }, { ...(ctx.evidenceDir ? { dir: ctx.evidenceDir } : {}), seq: ++stallSeq, cwd: ctx.evidenceDir ?? ctx.repoDir }).catch(() => null);
        if (finished) return;   // 诊断回来时命令已经自己结束了:结论作废
        if (!s) { checks = STALL_MAX_CHECKS; log.warn({ tag }, 'duration check returned no verdict, keep waiting until the original timeout'); return; }
        stall = s;
        if (s.hung && !ac.signal.aborted) {
          log.warn({ tag, reason: s.reason.slice(0, 200), advice: s.advice }, 'duration check: command is hung, aborting early');
          abortedByWatch = true;
          ac.abort();
        } else {
          nextAt = line * 2;
          log.info({ tag, reason: s.reason.slice(0, 200), nextAt }, 'duration check: command is running normally, keep waiting');
        }
      })().finally(() => { checking = false; });
    }, STALL_POLL_MS);
    let r: Awaited<ReturnType<ProbeContainer['sh']>>;
    try {
      r = await target.sh(cmd, timeoutMs, { signal: ac.signal, onOutput: (c) => { tail = (tail + c).slice(-8000); } });
    } finally { finished = true; if (watch) clearInterval(watch); }
    const ms = Date.now() - t0;
    // 判了挂住、但中止时进程已自行结束(退出码是真的):不算挂住,只保留检查记录
    if (stall?.hung && !(abortedByWatch && r.exitCode === 124)) stall = { ...stall, hung: false, reason: `${stall.reason} (the command had already finished on its own when judged hung, not treated as hung)` };
    const full = `$ ${cmd}\n# exit=${r.exitCode} ${ms}ms\n${r.stdout}\n${r.stderr}`
      + (stall ? `\n# duration check: ${stall.hung ? 'hung, aborted' : 'running normally'} -- ${stall.reason}` : '');
    const ref = await writeEvidence(tag, full);
    if (r.exitCode !== 124) doneByCmd.set(cmd, { container: target.name, exitCode: r.exitCode, durationMs: ms, outputTail: `${r.stdout}\n${r.stderr}`.slice(-2000) });
    return { ...sideOf(r, ms, ref), ...(stall ? { stall } : {}) };
  };
  const runInProbe = (cmd: string, timeoutMs?: number, tag = 'run'): Promise<SideRun> => runOn(probe, cmd, timeoutMs, tag);

  /** 复现自测脚本挂进指定容器:写到容器 /tmp,不进被改仓(避免混进 diff)。 */
  const stageReproOn = async (target: ProbeContainer, hostPath: string): Promise<string> => {
    const body = await readFile(hostPath, 'utf8');
    const inC = `/tmp/evo-repro-${ctx.issueId}.sh`;
    // 脚本内容换了:上一次的耗时不再是对照(同一份脚本先后放进两侧时不清,那正是要用的对照)
    if (stagedBody.get(inC) !== body) doneByCmd.delete(`sh ${shq(inC)}`);
    stagedBody.set(inC, body);
    await target.sh(`cat > ${shq(inC)} <<'EVO_REPRO_EOF'\n${body}\nEVO_REPRO_EOF\nchmod +x ${shq(inC)}`);
    return inC;
  };
  const stageRepro = (hostPath: string): Promise<string> => stageReproOn(probe, hostPath);

  /**
   * 收集测试命令产出的【报告文件】。
   * 为什么必需:构建系统的 stdout 往往只有自己的转发错误(如 `make: *** Error 2`),两侧完全同形;
   * 真正的失败点在它生成的报告文件里(automake 的 test-suite.log / <test>.log / *.trs、
   * 各类 junit xml 等)。只看 stdout 的话"失败点比对"拿到的是同一串转发错误,判不出位移。
   * 做法与构建系统无关:跑测试前打时间戳,跑完找本次新生成/更新的报告类文件,取尾部拼进来。
   */
  const collectTestReports = async (target: ProbeContainer, stampAt: string): Promise<string> => {
    const cmd = `find . -newer ${shq(stampAt)} -type f \\( -name '*.log' -o -name '*.trs' -o -name '*.xml' \\)`
      + ` -not -path './.git/*' 2>/dev/null | head -20 | while read f; do echo "===== $f ====="; tail -n 60 "$f"; done`;
    const r = await target.sh(cmd).catch(() => null);
    const out = (r?.stdout ?? '').trim();
    return out ? `\n--- test report files (newly produced by this run) ---\n${out}` : '';
  };
  /** 跑仓库测试:打时间戳 → 跑 → 把报告文件拼进日志(供失败点比对取证)。 */
  const runRepoTests = async (target: ProbeContainer, cmd: string, timeoutMs: number | undefined, tag: string): Promise<SideRun> => {
    const stamp = `/tmp/evo-test-stamp-${ctx.issueId}`;
    await target.sh(`rm -f ${shq(stamp)} && touch ${shq(stamp)}`).catch(() => {});
    const side = await runOn(target, cmd, timeoutMs, tag);
    const reports = await collectTestReports(target, stamp);
    return reports ? { ...side, log: `${side.log}${reports}` } : side;
  };

  const diffHash = (d: string): string => createHash('sha1').update(normalizeDiff(d)).digest('hex').slice(0, 12);
  /** 候选实际会打进容器的那份 diff(去掉被拦下的测试改动):排除项上的改动不该触发重打 */
  const candidateDiff = (): Promise<string> => diffWithUntracked(['diff', 'HEAD', '--', '.', ...candidateExclude.map((p) => `:(exclude)${p}`)]);
  /** base 镜像缓存 key:基态提交 + 基态 Dockerfile 内容(取提交里的版本,不受工作区候选改动影响)+ 构建命令 */
  const baseCacheKey = (): Promise<string> => baseCacheKeyOf(ctx);

  /**
   * 探针 cand 侧的前置:把候选改动 apply 进探测容器并按 buildCmd 重编(每轮惰性一次,幂等)。
   * 不做这步的话 cand 侧跑的是 base 产物 —— 探针会给出"两侧一样"的假结论。
   * 失败不静默:把原因回给底座,让它知道 cand 侧此刻不可测,而不是把 base 的结果当候选的。
   */
  const ensureCandidateForTrial = async (): Promise<{ ok: boolean; log: string }> => {
    await ensureProbe();
    const want = diffHash(await candidateDiff());
    if (candTrialHash === want) return { ok: true, log: '' };
    // apply 前**先复位到基态**,保证幂等。容器是跨 run 存活的,而 candTrialReady 只是进程内存标志:
    // 进程一重启标志就丢了、容器里的改动还在,于是二次 apply 必然冲突
    // (实测 `git apply --check` 报 `patch does not apply` → candReady=false →
    //  cand 容器里装的其实是 base 代码 → 探针两侧恒等,底座看到的"无差别"全是假信号)。
    // F 的 selfTest 早就这么做了,探针这条路径漏了。
    await probe.reset().catch(() => {});
    const applied = await applyCurrentChanges(candidateExclude.length ? { exclude: candidateExclude } : {});
    if (!applied.ok) return { ok: false, log: `candidate changes could not be applied to the probe container: ${applied.log}` };
    if (ctx.buildCmd) {
      const b = await runOn(probe, ctx.buildCmd, undefined, 'selftrial-candbuild');
      if (!b.pass) return { ok: false, log: `candidate build failed (exit=${b.exitCode}): ${b.log.slice(-1200)}` };
    }
    candTrialHash = want;
    log.info({ container: probe.name, diffHash: want }, 'E probe: candidate changes applied and built into the probe container (cand side is testable)');
    return { ok: true, log: '' };
  };

  return {
    id: 'dockerfile-repo',
    // 编排器实跑自测,不采信底座自报( F 阶段)
    selfTestMode: 'orchestrator',

    agentRunOpts: () => ({ cwd: ctx.repoDir }),

    workspace: {
      roots: () => [ctx.repoDir],
      readOnlyCopy: () => readOnlyCopy(),
      diff: () => diffWithUntracked(['diff', 'HEAD']),
      async reset() {
        await hostGit(['checkout', '--', '.']);
        await hostGit(['clean', '-fdq']);
        await probe.reset();
        candidateBuilt = false;
      },
    },

    build: {
      async buildBase(): Promise<KitBuildResult> {
        if (!(await hasDockerfile(ctx.repoDir, ctx.dockerfile))) {
          return { ok: false, image: '', log: 'repo has no Dockerfile', cause: 'env' };
        }
        // base 必须是【基态】镜像,且一个 workCommit 只建一次。
        // 不缓存的后果(jq#3458 真机实测):大 loop 第二圈重建时构建上下文里带着上一圈的候选改动,
        // base 镜像被候选代码污染 —— 判别力直接失真,且这次还因改动编译不过而整轮判 env。
        // 缓存 key = 基态提交 + Dockerfile 内容 + 构建命令:任一变化都要重建(只看提交时,改了 Dockerfile 会误命中旧镜像)
        const key = await baseCacheKey();
        const cached = await imageLabel(baseImage, 'evo.cacheKey');
        // 外部预烤的 base(如 harness 的 prep 脚本从官方镜像烤出、只打 evo.workCommit)或旧版 kit 建的镜像没有 cacheKey:
        // 基态提交一致就按命中处理。它们的 Dockerfile 不是构建入口(官方镜像就是环境),按 key 重建反而会失败(实测 pro 题 base 构建失败判 env)
        // 只认明确声明是外部预烤的镜像(evo.prebaked=1 标签,或 EVO_BASE_TRUST_PREBAKED=1):旧版 kit 建的镜像也只有 workCommit,
        // Dockerfile / 构建命令改了之后仍按它命中就是 cacheKey 要防的误命中
        const legacyHit = !cached && !!ctx.workCommit
          && (process.env.EVO_BASE_TRUST_PREBAKED === '1' || (await imageLabel(baseImage, 'evo.prebaked')) === '1')
          && (await imageLabel(baseImage, 'evo.workCommit')) === ctx.workCommit;
        let b = { ok: true, image: baseImage, log: `base image cache hit (cacheKey=${legacyHit ? 'none, hit by workCommit' : key}, workCommit=${ctx.workCommit})` };
        baseBuildFact = legacyHit ? `base image: pre-baked image hit (only the workCommit label, base commit matches)` : `base image: cache hit (cacheKey=${key}, base commit, Dockerfile and build command are all unchanged)`;
        if (cached !== key && !legacyHit) {
          // 构建上下文必须是基态:把遗留改动【完整 stash(含未跟踪新文件)】,构建后恢复。
          // 不能用 `git diff HEAD`+`checkout`+`clean -fd`:diff 不含未跟踪文件,而 clean -fd 会删掉它们 → 新增文件永久丢失。
          const dirty = await hostGit(['status', '--porcelain']);
          const stashed = dirty.trim().length > 0;
          if (stashed) {
            const st = await execa('git', ['-C', ctx.repoDir, 'stash', 'push', '-u', '-m', 'evo-base-build'], { reject: false });
            if (st.exitCode !== 0) return { ok: false, image: '', log: `stash before base build failed, refusing to build in a dirty work tree: ${(st.stderr ?? '').slice(-300)}`, cause: 'env' };
            log.warn({}, 'leftover changes (including untracked files) stashed before base build, to be restored after the build');
          }
          b = await buildRepoImage(ctx.repoDir, baseImage, ctx.dockerfile, { 'evo.workCommit': ctx.workCommit, 'evo.cacheKey': key });
          baseBuildFact = `base image: rebuilt (cacheKey=${key}, previous ${cached || 'none'})`;
          if (stashed) {
            // 无论构建成功与否都先恢复 stash(避免遗留改动悬挂);恢复失败是硬错误,不能静默丢工作。
            const back = await execa('git', ['-C', ctx.repoDir, 'stash', 'pop'], { reject: false });
            if (back.exitCode !== 0) return { ok: false, image: baseImage, log: `restoring the stash after base build failed (leftover changes may conflict, recover them manually with git stash list): ${(back.stderr ?? '').slice(-300)}`, cause: 'env' };
          }
        } else {
          log.info({ image: baseImage, workCommit: ctx.workCommit, cacheKey: key }, 'base image cache hit, skipping build (not rebuilt, to avoid contamination by candidate changes)');
        }
        if (!b.ok) return { ok: false, image: '', log: b.log, cause: 'env' };
        // 防作弊(父 spec 17.2):镜像内 git 历史必须只有基态单提交
        const g = await checkImageGit(baseImage, ctx.workCommit);
        if (!g.ok) return { ok: false, image: baseImage, log: `in-image git history assertion failed: ${g.problems.join(';')}`, cause: 'env' };
        const s = await ensureProbe();
        if (!s.ok) return { ok: false, image: baseImage, log: `probe container failed to start: ${s.log}`, cause: 'env' };
        log.info({ image: baseImage, probe: probe.name, git: g.status }, 'base image ready + probe container started');
        return { ok: true, image: baseImage, log: b.log };
      },

      async buildCandidate(): Promise<KitBuildResult> {
        await ensureProbe();
        const diff = await diffWithUntracked(['diff', 'HEAD']);
        if (!diff.trim()) return { ok: false, image: '', log: 'empty diff: the agent made no code changes', cause: 'code-bug' };
        await probe.reset();
        const applied = await applyCurrentChanges();
        if (!applied.ok) return { ok: false, image: '', log: `failed to apply changes to the container: ${applied.log}`, cause: 'code-bug' };
        let buildNote = '';
        if (ctx.buildCmd) {
          const b = await runInProbe(ctx.buildCmd, undefined, 'buildcmd');
          if (!b.pass) {
            return { ok: false, image: '', log: b.log, cause: isEnvFailure(b.exitCode, b.log) ? 'env' : 'code-bug' };
          }
          // 成功路径也要留证据:原先成功时只返回 applied.log,make 的输出整个丢掉,
          // 于是"候选到底重编了没有"无从查证(jq#3458 的 build-candidate-1.log 是空文件)。
          buildNote = `\nbuild command \`${ctx.buildCmd}\` exit=${b.exitCode} ${b.durationMs}ms`
            + (b.logRef ? `, full log: ${b.logRef}` : '') + `\n${b.log}`;
        }
        candidateBuilt = true;
        return { ok: true, image: probe.name, log: `${applied.log}${buildNote}` };
      },
    },

    facts,

    prompt: {
      hints(stage: string): string {
        const common = `The target repo is at \`${ctx.repoDir}\` (host) / \`${ctx.cwdInContainer}\` (inside the container). Build and test are handled by the orchestrator; you only edit source code.`;
        if (stage === 'D') return `${common}\n**Do not run docker build / tests yourself**: just finish the source edits; the orchestrator will apply and build them in the container.`;
        if (stage === 'E') return `${common}\nWrite the reproduction self-test as an executable shell script (run inside the container under \`${ctx.cwdInContainer}\`, exit code 0 = pass).`
          + `\nIt must fail on the code before the change and pass on the code after the change; do not delete, modify or loosen the repo's existing test cases and assertions (added/appended cases are left to the anti-cheat review).`;
        return common;
      },
    },

    async selfTest(spec: SelfTestSpec): Promise<SelfTestResult> {
      await ensureProbe();
      const testCmd = spec.testCmd ?? ctx.regressionCmd ?? ctx.testCmd;
      const res: SelfTestResult = {};
      let cause: FailureCause | undefined;

      const reproInC = spec.reproScript ? await stageRepro(spec.reproScript) : '';

      // ── baseline 侧:在干净 base 镜像的【独立一次性容器】里跑。
      //    不复用 probe:buildCandidate 已把 probe 的源码+编译产物改成候选,复用会让编译型仓的 base
      //    跑成候选二进制、两侧无差别(jq#3458 真机实证)。base 容器直接从 baseImage 起,天然是未修复产物。
      await ensureBaseProbe();
      //1:E 构造期自验探针可能在 base 容器留下残留(临时文件/工作区改动)。
      // F 权威判定前先 reset 清掉,保证 base 侧跑的是干净基态产物(判定不受探针影响)。
      await baseProbe.reset().catch(() => {});
      const baseReproInC = spec.reproScript ? await stageReproOn(baseProbe, spec.reproScript) : '';
      const baseRepro = baseReproInC ? await runOn(baseProbe, `sh ${shq(baseReproInC)}`, spec.timeoutMs, 'repro-base') : undefined;
      const baseTests = testCmd ? await runRepoTests(baseProbe, testCmd, spec.timeoutMs, 'repotest-base') : undefined;

      // ── candidate 侧:先中和测试改动,再 apply 交付 diff ────────────
      //1(修复 R1 回归):apply 前必须【自己清场】复位到干净基态。原先依赖旧版 baseline 侧的
      // probe.reset() 兼职清场(R1 挪走 base 后断了),导致 D 已 apply 的 fix / E 探针残留没清、
      // git apply "patch does not apply" → 误判 env → 无限打回 D(jq#3458 实测空转两轮)。
      await probe.reset().catch(() => {});
      candTrialHash = null;   // F 复位了探测容器 → 探针侧的"候选已进容器"缓存失效,下轮探针需重新 apply+build
      // 测试相关改动:不再删宿主文件;交复核官判是否作弊,放行才随候选一起跑
      const split = testCmd ? await splitTestEdits(ctx.repoDir, testCmd, await diffWithUntracked([...STABLE_DIFF, 'diff', 'HEAD']), ctx.dockerfile) : null;
      if (spec.requirement) lastRequirement = spec.requirement;
      let exclude: string[] = [];
      if (split?.tamperedScripts.length) {
        // 硬拦:测试命令会执行的 npm script 被改,不交复核放行(F 门禁据 testEdits.tamperedScripts 打回)
        cause = 'code-bug';
        log.warn({ tampered: split.tamperedScripts }, 'a script executed by the test command was modified, verdict is untrusted');
        exclude = split.edits.map((e) => e.path);
        res.testEdits = {
          files: split.edits.map((e) => ({ path: e.path, change: e.change })), verdict: 'deny',
          reason: `npm script(s) executed by the test command were modified (${split.tamperedScripts.join(', ')}); such changes are not allowed`, issues: split.tamperedScripts.map((k) => `package.json scripts.${k} was modified`),
          applied: false, tamperedScripts: split.tamperedScripts,
        };
      } else if (split?.edits.length) {
        const requirement = spec.requirement ?? lastRequirement;
        const v = await reviewTestEdits({
          edits: split.edits, testCmd: testCmd!, ...(requirement ? { requirement } : {}),
          readRoot: await readOnlyCopy().catch(() => ctx.repoDir), ...(ctx.evidenceDir ? { dir: ctx.evidenceDir } : {}), cache: testEditCache,
        });
        const allow = v?.verdict === 'allow';
        if (!allow) exclude = split.edits.map((e) => e.path);
        res.testEdits = {
          files: split.edits.map((e) => ({ path: e.path, change: e.change })),
          verdict: v ? v.verdict : 'unreviewed', reason: v?.reason ?? 'test-change review is unavailable, treating as not allowed', issues: v?.issues ?? [],
          applied: allow, ...(v?.record ? { record: v.record } : {}),
        };
        log[allow ? 'info' : 'warn']({ files: res.testEdits.files.map((f) => `${f.path} (${f.change})`), verdict: res.testEdits.verdict, reason: res.testEdits.reason.slice(0, 200) },
          allow ? 'anti-cheat review of test changes: allowed (run together with the candidate)' : 'anti-cheat review of test changes: blocked (not included in the candidate, kept in the host work tree)');
      }
      candidateExclude = exclude;
      const applied = await applyCurrentChanges(exclude.length ? { exclude } : {});
      if (!applied.ok) {
        // 区分两种"打不进去":
        //   · 空 diff —— 底座没改产品代码(常见于"只改了测试文件、中和后什么都不剩"),是代码问题不是环境问题,
        //     归 env 会让它不消耗返工轮次、还把原因说成基建故障,等于把作弊行为放过。
        //   · 其他 apply 失败(补丁打不上/容器异常)—— 归 env 交人工。
        const emptyDiff = /empty diff/.test(applied.log);
        cause = cause ?? (emptyDiff ? 'code-bug' : 'env');
        log.warn({ log: applied.log, cause }, emptyDiff ? 'candidate side has no product code changes (empty after neutralizing test changes)' : 'candidate side apply failed');
      }
      if (ctx.buildCmd && applied.ok) {
        const b = await runInProbe(ctx.buildCmd);
        if (!b.pass) cause = isEnvFailure(b.exitCode, b.log) ? 'env' : 'code-bug';
      }
      const candRepro = reproInC ? await runInProbe(`sh ${shq(reproInC)}`, spec.timeoutMs, 'repro-cand') : undefined;
      const candTests = testCmd ? await runRepoTests(probe, testCmd, spec.timeoutMs, 'repotest-cand') : undefined;

      // 测试副作用(修 H3):仓库测试可能改写被跟踪文件(快照/golden/生成物),使容器 git diff 偏离交付 diff →
      // Finalize 的 verifyArtifactMatchesDiff 会把这误判成"制品≠交付",直接 needs_human 并跳过 ④ 终审。
      // 跑完后比一下:容器 diff 若已偏离宿主候选 diff,就复位到【仅候选态】(reset 清脏项 → 重放候选 diff;
      // 制品比对只看 diff,不必重编)。只在真偏离时才复位,避免每轮无谓开销;未跟踪脏项不进 diff HEAD,只记不复位。
      const dirty = await probe.dirtyFiles();
      if (dirty.length && normalizeDiff(await probe.diff()) !== normalizeDiff(await diffWithUntracked(['diff', 'HEAD']))) {
        log.warn({ dirty: dirty.slice(0, 20) }, 'in-container tests modified the work tree, resetting to candidate-only state (kept out of the delivered diff / artifact check)');
        await probe.reset().catch(() => {});
        candTrialHash = null;   // 候选已被 reset,探针"候选已进容器"缓存失效,下轮探针需重新 apply
        const restored = await applyCurrentChanges(candidateExclude.length ? { exclude: candidateExclude } : {});
        if (!restored.ok) log.warn({ log: restored.log }, 'resetting and replaying the candidate after tests failed (Finalize artifact check may still deviate)');
      } else if (dirty.length) {
        log.warn({ dirty: dirty.slice(0, 20) }, 'in-container tests left untracked dirty items (do not affect diff HEAD, not delivered)');
      }

      if (baseRepro && candRepro) {
        res.repro = { base: baseRepro, cand: candRepro };
        for (const s of [baseRepro, candRepro]) if (isEnvFailure(s.exitCode, s.log)) cause = 'env';
      }
      if (baseTests && candTests) {
        const d = diffCases(baseTests, candTests);
        // 两侧都失败 + 无法逐用例比对时,再看"失败点有没有变"(口径与依据见 failFingerprint 注释)。
        // 原判据只认 pass→fail,于是 base fail→cand fail 一律记"回退 0 条 / inconclusive"放行 ——
        // 把"原失败模式已消除、但换成了新失败模式"这种半成品当成了合格品。
        const bothFail = !baseTests.pass && !candTests.pass;
        const fpBase = failFingerprint(baseTests.log);
        const fpCand = failFingerprint(candTests.log);
        const shifted = bothFail && !d.comparable && fpBase.length > 0 && fpBase.join('|') !== fpCand.join('|');
        const onlyBase = fpBase.filter((x) => !fpCand.includes(x));
        const onlyCand = fpCand.filter((x) => !fpBase.includes(x));
        const inconclusive = !d.comparable && !baseTests.pass && !shifted;
        // 逐用例比不了:只有"base 过而候选不过"算回退;外加上面的失败点位移。
        const regressions = d.comparable
          ? d.regressions
          : [
            ...(baseTests.pass && !candTests.pass ? ['(overall exit code regressed, cannot locate the failing case)'] : []),
            // 回灌给返修阶段的证据必须是【两侧的差集】,不能取各自前几条:
            // 指纹是排序过的,前几条往往是两侧都有的汇总噪声(如 `# FAIL: N`),打出来两边长得一样,
            // 返修方看到"失败点不同"却看不出差在哪 —— 实测它因此反复改错方向。差集才是可行动信息。
            ...(shifted ? [`repo tests fail on both sides but at different failure points, so red-green is incomplete.`
              + `only in base: ${onlyBase.slice(0, 4).join(' / ') || '(none)'};`
              + `only in candidate: ${onlyCand.slice(0, 4).join(' / ') || '(none)'}`] : []),
          ];
        res.repoTests = { base: baseTests, cand: candTests, regressions, inconclusive };
        if (shifted) log.warn({ onlyBase: onlyBase.slice(0, 5), onlyCand: onlyCand.slice(0, 5) }, 'repo test failure point shifted: the candidate fails in a different way (not zero regressions)');
        for (const s of [baseTests, candTests]) if (isEnvFailure(s.exitCode, s.log)) cause = 'env';
      }
      if (cause) res.cause = cause;
      return res;
    },

    // E 构造期只读自验探针(e-selftrial-probe):E 选 base/cand,给命令或脚本,在对应容器跑一次,
    // 回 exit+outcome+输出尾部。仅供探索(扫边界/对比两侧),不作判定;残留由 selfTest 侧 fresh 重建清。
    async selfTrial(input: SelfTrialInput): Promise<SelfTrialResult> {
      if (!input.noBudget && trialCount >= trialBudget) {
        return { outcome: 'error', exitCode: -1, outputTail: `probe budget exhausted (${trialBudget} per round); finalize the PoC from the results already observed`, budgetExhausted: true };
      }
      // cand 侧必须先确认候选已进容器(否则测的是 base 产物);这步不计探针预算。
      if (input.side === 'cand') {
        const ready = await ensureCandidateForTrial();
        if (!ready.ok) return { outcome: 'error', exitCode: -1, outputTail: `cand side is not testable yet -- ${ready.log}` };
      }
      if (!input.noBudget) trialCount += 1;
      const target = input.side === 'base' ? baseProbe : probe;
      if (input.side === 'base') await ensureBaseProbe(); else await ensureProbe();
      let cmd = input.cmd ?? '';
      if (!cmd && input.reproScript) {
        const inC = await stageReproOn(target, input.reproScript);
        cmd = `sh ${shq(inC)}`;
      }
      if (!cmd) return { outcome: 'error', exitCode: -1, outputTail: 'probe call is missing cmd or reproScript' };
      const side = await runOn(target, cmd, input.timeoutMs, `selftrial-${input.side}-${String(trialCount).padStart(2, '0')}`);
      return {
        outcome: side.outcome, exitCode: side.exitCode, outputTail: side.log,
        ...(side.logRef ? { logRef: side.logRef } : {}),
      };
    },

    // 探针:只把两侧容器备好、把名字交出去,底座自己 `docker exec`。
    // 不再生成 wrapper 代转发 —— 那一层带来了整类故障(重定向挡住执行、写权限、无条件 exit 0),
    // 靠的是"base 预先做好且不可变 + 底座只管候选侧"这条约定,不需要中间层。
    async trialTargets(): Promise<TrialTargets> {
      await ensureBaseProbe();
      // base 侧也复位:prompt 里写了"base 只读勿重建",但那是请求、不是控制。
      // 上一轮探针若在 base 里留了残留,下一轮的判别基准就脏了 —— 用机制保证,别依赖底座自觉。
      await baseProbe.reset().catch(() => {});
      const ready = await ensureCandidateForTrial();
      // 把 reason 一起打出来:实测 candReady=false 时日志不带原因,诊断只能靠猜(同一轮 E 侧 true、③ 侧 false 却查不出差异)。
      log.info({ base: baseProbe.name, cand: probe.name, candReady: ready.ok, reason: ready.ok ? undefined : ready.log }, 'E probe: containers on both sides are ready, handed to the agent for direct operation');
      return {
        base: { container: baseProbe.name, workdir: baseProbe.workdir },
        cand: { container: probe.name, workdir: probe.workdir },
        candReady: ready.ok,
        ...(ready.ok ? {} : { reason: ready.log }),
      };
    },

    // 路径相关性取证(git/pathRelevance.ts):探测容器里依次换成变异制品跑脚本,命中即停,最后恢复真候选。
    // 用 probe 而不是 baseProbe:base 是判别基准,只读;probe 本来就是"随便折腾、用前复位"的那一侧。
    async mutantRuns(input: MutantRunsInput): Promise<MutantRun[]> {
      const out: MutantRun[] = [];
      await ensureProbe();
      try {
        for (const [k, d] of input.diffs.entries()) {
          await probe.reset().catch(() => {});
          candTrialHash = null;
          const tag = `mutant-${String(k + 1).padStart(2, '0')}`;
          for (const p of diffByFile(d).keys()) appliedPaths.add(p);
          const a = await probe.applyDiff(d);
          if (!a.ok) { out.push({ applied: false, built: false, log: a.log.slice(-1200) }); continue; }
          if (ctx.buildCmd) {
            const b = await runOn(probe, ctx.buildCmd, undefined, `${tag}-build`);
            if (!b.pass) { out.push({ applied: true, built: false, log: b.log.slice(-1200) }); continue; }
          }
          const inC = await stageRepro(input.reproScript);
          const run = await runOn(probe, `sh ${shq(inC)}`, input.timeoutMs, `${tag}-run`);
          const r: MutantRun = { applied: true, built: true, run, log: '' };
          out.push(r);
          if (input.stopOn?.(r)) break;
        }
      } finally {
        // 恢复:探针 cand 侧还要交给后续构造/探针用,不能停在变异制品上
        const back = await ensureCandidateForTrial().catch((e: unknown) => ({ ok: false, log: String(e) }));
        if (!back.ok) log.warn({ reason: back.log }, 'restoring the candidate after path-relevance evidence collection failed (the next probe/self-test will reset and rebuild on its own)');
      }
      return out;
    },

    describe: () => ({
      name: `dockerfile-repo:${ctx.slug}`,
      roots: [ctx.repoDir],
      workdirInContainer: probe.workdir,
      buildKind: ctx.dockerfile ? `Dockerfile(${ctx.dockerfile})` : 'Dockerfile',
      testKind: ctx.testCmd ?? '(no test command detected)',
      baselineImage: baseImage,
      candidateImage: probe.name,
    }),

    async dispose() {
      await probe.stop();
      await baseProbe.stop();
      if (roCopy) await rm(roCopy, { recursive: true, force: true }).catch(() => {});
      if (candidateBuilt) log.info({ probe: probe.name }, 'probe container stopped (only this run\'s container name is removed)');
    },
  };
}

/** 注册到端口注册表:编排层按 id 取,不必 import 具体实现。 */
registerTargetKit('dockerfile-repo', async (raw) => {
  const ctx = raw as unknown as DockerfileRepoKitCtx;
  const testCmd = ctx.testCmd ?? (await detectTestCmd(ctx.repoDir)) ?? undefined;
  return makeDockerfileRepoKit({ ...ctx, ...(testCmd ? { testCmd } : {}) });
});
