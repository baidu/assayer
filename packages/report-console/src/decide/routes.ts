// 决策工位 HTTP 接口(交底书 6 S2–S4)。只在 console 进程内起只读分析 agent,不改流水线主流程。
// 开源版不含流水线调度层:带诊断「落地」(复用续跑入队)与运行中实时信息(读运行器)随之移除;
// 实时指导(steer)只写收件箱文件,保留。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, createReadStream, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { extname, join, sep } from 'node:path';
import { cliAgent, loadEnv, type CodingAgent, type Env } from '@assayer/shared';
import type { ConsoleConfig } from '../config.js';
import { json, route } from '../router.js';
import { evoCommand, iterCatalogPrompt, listDirLevel, modelVision, modelsCached, runContextPrompt, visionModels } from '../iter/routes.js';
import { iterContextPrompt, mergeSlotInputs } from '../iter/slot.js';
import { dirChanges, dirProjectOf, dirStartOf } from '../dirchat.js';
import { cleanTitle, dirAllowed, issueTitle, projectOfIssue, saveProject, withProjectLock } from '../projects.js';
import { saveUpload } from '../dirUpload.js';
import { jsonBody, SAFE_ID } from '../api.js';
import { DecisionHub, isSid, type Entry, type LiveDelta, type UserVia } from './session.js';
import { briefOf, draftStatus, readDraft, updateDraft } from '../draft.js';

/**
 * 底座:与流水线共用同一套 CLI agent(OneAPI + .env CODING_AGENT),不设第二套凭据通道。
 * 没配 ONEAPI_API_KEY 时流水线本身跑不起来,决策工位一并不可用 —— 不兜底到本机的 coding agent。
 * 模型默认跟流水线主链路一致(MAIN_MODEL),可用 EVO_DECIDE_MODEL 显式覆盖。
 * agent 种类默认跟流水线(cfg.codingAgent),可用 EVO_DECIDE_AGENT 单独覆盖对话用的 agent
 * (流水线仍走 CODING_AGENT 不变)—— 例如对话想用 claude-code 跑非 OpenAI 系模型,而 S1 保持 codex。
 */
const MODEL_RE = /^[A-Za-z0-9._:/ -]{1,80}$/;

export function decideAgentChoice(
    cfg: ConsoleConfig,
    env: Pick<Env, 'ONEAPI_API_KEY' | 'MAIN_MODEL'> = loadEnv(),
): { label: string; model: string; make: () => CodingAgent } | null {
    if (!env.ONEAPI_API_KEY) return null;
    const model = process.env.EVO_DECIDE_MODEL?.trim() || env.MAIN_MODEL;
    const asked = process.env.EVO_DECIDE_AGENT?.trim();
    const kind: ConsoleConfig['codingAgent'] = asked === 'codex' || asked === 'claude-code' ? asked : cfg.codingAgent;
    return { label: kind, model, make: () => cliAgent.makeCliCodingAgent(kind) };
}

let hub: DecisionHub | null = null;
/** 决策工位的依赖(目录对话的上下文 / 放开范围 / 命令前缀都在这里配;测试也用它配假的 agent) */
export function decideHubDeps(cfg: ConsoleConfig): Omit<ConstructorParameters<typeof DecisionHub>[0], 'archiveRoot' | 'agentKind' | 'makeAgent'> & { model?: string } {
    const c = decideAgentChoice(cfg);
    return {
        model: c?.model,
        iterCatalog: () => iterCatalogPrompt(cfg),
        iterContext: async (issueId) => { const a = await iterContextPrompt(cfg, issueId).catch(() => ''); const b = await runContextPrompt(cfg, issueId).catch(() => ''); return [a, b].filter(Boolean).join('\n\n'); },
        // 目录对话放开 iter 层(方案 B):仓库的 iters/(定义 / 策略 / CATALOG / 实例)可改,运行产物可读;packages/ 源码与 .env 不开放
        extraDirs: async () => [join(cfg.repoRoot, 'iters'), join(cfg.archiveRoot, 'iter-runs')].filter((d) => existsSync(d)),
        consolePort: cfg.port,
        onInputs: (issueId, vals) => mergeSlotInputs(cfg, issueId, vals),
        evoBin: evoCommand(cfg),
        modelVision: (model) => modelVision(cfg, model),
    };
}
export function getHub(cfg: ConsoleConfig): DecisionHub | null {
    if (hub) return hub;
    const c = decideAgentChoice(cfg);
    // 会话进程常驻(console-polish 3.5b):先在开关后面试,稳定后再默认开;只对 claude-code
    const persist = process.env.EVO_DECIDE_PERSIST === '1' && c?.label === 'claude-code' ? { persist: cliAgent.startPersistentClaude } : {};
    return (hub = c ? new DecisionHub({ ...decideHubDeps(cfg), archiveRoot: cfg.archiveRoot, agentKind: c.label, makeAgent: c.make, ...persist }) : null);
}
/** 测试注入用。 */
export function setHub(h: DecisionHub | null): void { hub = h; }

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** console 无鉴权:暴露到网络时默认关闭决策工位(它会以流水线凭据调用模型并读取全部产物)。 */
/** 上传到目录项目:再核一遍目录仍在允许范围内,然后按查询参数 name 落盘 */
export async function uploadInto(req: IncomingMessage, res: ServerResponse, cfg: ConsoleConfig, dir: string): Promise<void> {
    const denied = dirAllowed(dir, cfg.exposed);
    if (denied) { req.resume(); json(res, { ok: false, message: denied }, 403); return; }
    const name = new URL(req.url ?? '', 'http://x').searchParams.get('name') ?? '';
    const r = await saveUpload(dir, name, req);
    if (!r.ok) { req.resume(); json(res, { ok: false, message: r.message }, r.code); return; }
    json(res, r);
}

export function guard(res: ServerResponse, cfg: ConsoleConfig): boolean {
    if (cfg.exposed && process.env.EVO_DECIDE_ALLOW_EXPOSED !== '1') {
        json(res, { ok: false, message: 'The console is listening on a non-loopback address without authentication, so the chat agent is disabled (set EVO_DECIDE_ALLOW_EXPOSED=1 if you are on a trusted intranet)' }, 403);
        return false;
    }
    return true;
}

/** 底座不可用(没配 ONEAPI_API_KEY,流水线同样跑不了)→ 503,不再退到本机 CLI 凭据。 */
const NO_AGENT = 'The chat agent is not enabled: ONEAPI_API_KEY is not configured. The chat agent and the pipeline share the same backend, so the chat agent is unavailable whenever the pipeline is';

/** 分析智能体能不能用(有底座、且没因暴露在网络上被禁用)。开跑前分诊与对话据此决定走不走对话 */
export function decideAvailable(cfg: ConsoleConfig): boolean {
    return !(cfg.exposed && process.env.EVO_DECIDE_ALLOW_EXPOSED !== '1') && !!getHub(cfg);
}
function hubOf(res: ServerResponse, cfg: ConsoleConfig): DecisionHub | null {
    const h = getHub(cfg);
    if (!h) { json(res, { ok: false, message: NO_AGENT }, 503); return null; }
    return h;
}

function issueOf(res: ServerResponse, m: RegExpExecArray): string | null {
    const id = decodeURIComponent(m[1]!);
    if (!SAFE_ID.test(id)) { json(res, { ok: false, message: 'Invalid issueId' }, 400); return null; }
    return id;
}

const steerDir = (cfg: ConsoleConfig, issueId: string): string => join(cfg.archiveRoot, 'reports', issueId);

/** 把决策工位的结构化诊断拼成一条给流水线的人工资讯(hint);空字段不出现 */
export function composeHint(sid: string, d: { note: string; rootCause: string; direction: string; evidence: string[]; expectedFixes: string[] }): string {
    return [
        `[Chat agent diagnosis · session ${sid}]`,
        d.note ? `Human's original words: ${d.note}` : '',
        `Root cause: ${d.rootCause}`,
        `Fix direction: ${d.direction}`,
        d.evidence.length ? `Evidence: ${d.evidence.join(' ; ')}` : '',
        d.expectedFixes.length ? `Expected fixes: ${d.expectedFixes.join(' ; ')}` : '',
    ].filter(Boolean).join('\n');
}

const viaOf = (v: unknown): UserVia | undefined => (v === 'choice' || v === 'guide' ? v : undefined);
/** 附件元数据(只用来在对话里显示缩略图):只收纯文件名,最多 20 个;不合法的直接丢掉,不影响发消息 */
const attsOf = (v: unknown): Array<{ name: string; kind: 'image' | 'file' }> => Array.isArray(v) ? v.flatMap((x) => {
    const a = x as { name?: unknown; kind?: unknown } | null;
    const name = typeof a?.name === 'string' ? a.name : '';
    return /^[^/\\\0]{1,200}$/.test(name) && !name.startsWith('.') ? [{ name, kind: a?.kind === 'image' ? 'image' as const : 'file' as const }] : [];
}).slice(0, 20) : [];

export function registerDecideRoutes(): void {
    // 会话元信息:带 ?sid= 取指定会话,否则取最新一个;没有会话返回 session=null
    route('GET', /^\/api\/decide\/([^/?]+)$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const sid = new URL(req.url ?? '', 'http://x').searchParams.get('sid') ?? '';
        const meta = sid ? (isSid(sid) ? await h.readMeta(id, sid) : null) : await h.latest(id);
        if (sid && !meta) { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        json(res, { session: meta, running: meta ? h.isRunning(meta.sid) : false });
    });

    // 左栏会话列表(新的在前)
    route('GET', /^\/api\/decide\/([^/?]+)\/sessions$/, async (_req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        json(res, { sessions: await h.list(id) });
    });

    // 新建会话(自动跑开场轮)。同一 issue 上同时只允许一轮分析在跑,避免两个只读 agent 抢同一份额度
    route('POST', /^\/api\/decide\/([^/?]+)\/session$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        if ((await h.list(id)).some((x) => x.running)) { json(res, { ok: false, message: 'Another session on this task is still replying; stop it or wait for it to finish' }, 409); return; }
        const b = await jsonBody(req);
        const text = s(b.text);
        if (text.length > 8000) { json(res, { ok: false, message: 'Message too long (limit 8000 characters)' }, 400); return; }
        const via = viaOf(b.via);
        const first = text ? { text, ...(via ? { via } : {}) } : undefined;
        // 目录项目下的对话:agent 在目录里工作(默认可写),不读停线证据包、不走草稿
        const dirStart = await dirStartOf(cfg, id, b.access === 'read' ? 'read' : 'write');
        if (dirStart) { json(res, { ok: true, session: await h.create(id, null, first, undefined, dirStart) }); return; }
        // 对话中(开跑前)的任务:新会话也按需求对话开场,不按停线诊断。
        // 判断中就开了对话 → 改成对话中:后台分诊稍后出结论也不再自动开跑或再建一个会话
        const d = await readDraft(cfg.archiveRoot, id);
        const brief = draftStatus(d) ? briefOf(d!) : undefined;
        if (d?.state === 'triage') await updateDraft(cfg.archiveRoot, id, ['triage'], () => ({ state: 'drafting' }));
        // 开源版没有运行中的流水线可读(没有运行器):live 恒为 null,开场不按停线诊断
        json(res, { ok: true, session: await h.create(id, null, text ? { text, ...(via ? { via } : {}) } : undefined, brief) });
    });

    // 左栏改分析会话的标题
    route('POST', /^\/api\/decide\/([^/?]+)\/session\/rename$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const b = await jsonBody(req);
        const sid = s(b.sid); const title = cleanTitle(b.title);
        if (!isSid(sid) || !title) { json(res, { ok: false, message: 'sid and a title of 1–80 characters are required' }, 400); return; }
        if ((await h.rename(id, sid, title)) === 'missing') { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        json(res, { ok: true, title });
    });

    // 这个会话的决策工位换模型(下一轮生效);空串 = 回到默认
    route('POST', /^\/api\/decide\/([^/?]+)\/session\/model$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const b = await jsonBody(req);
        const sid = s(b.sid); const model = s(b.model);
        if (!isSid(sid) || (model && !MODEL_RE.test(model))) { json(res, { ok: false, message: 'sid and a valid model are required (letters, digits, . _ : / space -, up to 80 characters)' }, 400); return; }
        const meta = await h.readMeta(id, sid);
        if (!meta) { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        if (meta.access === 'read') { json(res, { ok: false, message: 'The model cannot be changed in a read-only session' }, 403); return; }
        if ((await h.setModel(id, sid, model)) === 'missing') { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        json(res, { ok: true, model: model || null, message: model ? `Model ${model} will be used from the next turn on` : 'Back to the default model from the next turn on' });
    });

    // 可选模型清单(含能否读图):复用模型探测缓存;探测失败 / 超时回空列表,不阻塞
    // 注意路径不能是 /api/decide/models:会先被通用的 GET /api/decide/:id(会话详情)吞掉
    route('GET', /^\/api\/decide-models$/, async (_req, res, cfg) => {
        const c = decideAgentChoice(cfg); const h = getHub(cfg);
        // 不等探测:有缓存就给列表,没有就先回 probing=true(default / agentKind 立刻可用),探测在后台跑,前端稍后再拉
        const cached = modelsCached();
        if (!cached) void visionModels(cfg).catch(() => undefined);
        json(res, { agentKind: h?.info.agentKind ?? c?.label ?? '', default: h?.info.model ?? c?.model ?? '', models: cached ?? [], probing: !cached });
    });

    // 目录会话切换可写 / 只读(下一轮生效)
    route('POST', /^\/api\/decide\/([^/?]+)\/access$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const b = await jsonBody(req);
        const sid = s(b.sid);
        if (!isSid(sid) || (b.access !== 'write' && b.access !== 'read')) { json(res, { ok: false, message: 'sid and access=write|read are required' }, 400); return; }
        const r = await h.setAccess(id, sid, b.access);
        if (r === 'missing') { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        if (r === 'not-dir') { json(res, { ok: false, message: 'Only a directory chat can switch access' }, 409); return; }
        json(res, { ok: true, message: b.access === 'write' ? 'Switched to writable' : 'Switched to read-only' });
    });

    // 目录会话切换命令执行权限档(ask=白名单外的命令等人批准;auto=完全访问),下一轮生效
    route('POST', /^\/api\/decide\/([^/?]+)\/perm$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const b = await jsonBody(req);
        const sid = s(b.sid);
        if (!isSid(sid) || (b.perm !== 'ask' && b.perm !== 'auto')) { json(res, { ok: false, message: 'sid and perm=ask|auto are required' }, 400); return; }
        const meta = await h.readMeta(id, sid);
        if (!meta) { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        if (meta.access === 'read') { json(res, { ok: false, message: 'A read-only session cannot run commands; switch to writable first' }, 403); return; }
        const r = await h.setPerm(id, sid, b.perm);
        if (r === 'missing') { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        if (r === 'not-dir') { json(res, { ok: false, message: 'Only a directory chat can switch command permissions' }, 409); return; }
        json(res, { ok: true, perm: b.perm, message: b.perm === 'auto' ? 'Switched to full access; takes effect from the next turn' : 'Switched to approval required; takes effect from the next turn' });
    });

    // 审批卡点「批准」:记下这条命令的免审批前缀,并起下一轮让 agent 重试被拦的命令
    route('POST', /^\/api\/decide\/([^/?]+)\/approval$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const b = await jsonBody(req);
        const sid = s(b.sid); const approvalId = s(b.approvalId);
        if (!isSid(sid) || !/^\d{1,6}-\d{1,3}$/.test(approvalId)) { json(res, { ok: false, message: 'sid and approvalId are required' }, 400); return; }
        const meta = await h.readMeta(id, sid);
        if (!meta) { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        if (meta.mode !== 'dir' || meta.access === 'read') { json(res, { ok: false, message: 'Only a writable directory chat can approve commands' }, 409); return; }
        if (h.isRunning(sid)) { json(res, { ok: false, message: 'The previous turn has not finished; wait for it to finish before approving' }, 409); return; }
        const r = await h.approve(id, sid, approvalId);
        if (r === 'missing') { json(res, { ok: false, message: 'Approval card not found' }, 404); return; }
        if (r === 'stale') { json(res, { ok: false, message: 'This approval card has already been handled' }, 409); return; }
        const sent = await h.send(id, sid, `I have approved the command prefix "${r.prefix}"; please retry the command that was just blocked by permissions, then continue with the original task.`);
        json(res, { ok: sent === 'ok', prefix: r.prefix, message: sent === 'ok' ? `Approved ${r.prefix}; continuing` : 'Approved, but the resume did not start; please send a message manually' });
    });

    // 「改动」页签:目录对话从会话开始到现在,目录里改了什么。不经 guard:只读 git 状态,不调模型
    route('GET', /^\/api\/decide\/([^/?]+)\/changes$/, async (req, res, cfg, m) => {
        const id = issueOf(res, m); if (!id) return;
        const p = await dirProjectOf(cfg, id);
        if (!p?.dir) { json(res, { error: 'Not a directory chat' }, 404); return; }
        const sid = new URL(req.url ?? '', 'http://x').searchParams.get('sid') ?? '';
        const h = getHub(cfg);
        const meta = h ? (isSid(sid) ? await h.readMeta(id, sid) : await h.latest(id)) : null;
        json(res, await dirChanges(p.dir, meta?.baseline));
    });

    // 目录对话「文件」页:项目目录一层的文件(标出图片,网页走缩略图);目录由服务端按 issue 解析,客户端不碰路径
    route('GET', /^\/api\/decide\/([^/?]+)\/files$/, async (req, res, cfg, m) => {
        const id = issueOf(res, m); if (!id) return;
        const p = await dirProjectOf(cfg, id);
        if (!p?.dir) { json(res, { error: 'Not a directory chat' }, 404); return; }
        // sub:子目录(相对项目目录);不给 = 第一层
        const r = listDirLevel(p.dir, new URL(req.url ?? '', 'http://x').searchParams.get('sub') ?? '');
        if ('error' in r) { json(res, r, 400); return; }
        json(res, { path: p.dir, ...r });
    });

    // 目录对话上传文件:请求体是文件原始字节,写到项目目录第一层(同名自动改名);目录由服务端按 issue 解析
    route('POST', /^\/api\/decide\/([^/?]+)\/upload$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const p = await dirProjectOf(cfg, id);
        if (!p?.dir) { json(res, { ok: false, message: 'Not a directory chat' }, 404); return; }
        await uploadInto(req, res, cfg, p.dir);
    });

    // 原图 / 原文件预览:限定在项目目录第一层,只认纯文件名,防目录穿越;用于对话气泡里的附件缩略图
    route('GET', /^\/api\/decide\/([^/?]+)\/raw$/, async (req, res, cfg, m) => {
        const id = issueOf(res, m); if (!id) return;
        const p = await dirProjectOf(cfg, id);
        if (!p?.dir) { json(res, { ok: false, message: 'Not a directory chat' }, 404); return; }
        const name = new URL(req.url ?? '/', 'http://local').searchParams.get('name') ?? '';
        if (!/^[^/\\\0]{1,200}$/.test(name) || name.startsWith('.')) { json(res, { ok: false, message: 'Invalid file name' }, 400); return; }
        try {
            const root = realpathSync(p.dir);
            const f = realpathSync(join(p.dir, name));
            // 只允许项目目录内的文件(软链指向外面也拒绝)
            if (f !== root && !f.startsWith(root + sep)) { json(res, { ok: false, message: 'Out of bounds' }, 403); return; }
            const st = statSync(f);
            if (!st.isFile() || st.size > 30 * 1024 * 1024) { json(res, { ok: false, message: 'File not found or too large' }, 404); return; }
            // 不内联 SVG:同源打开 SVG 可执行脚本,按二进制下载更安全
            const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.pdf': 'application/pdf' };
            res.writeHead(200, { 'content-type': MIME[extname(f).toLowerCase()] ?? 'application/octet-stream', 'content-length': String(st.size), 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff' });
            createReadStream(f).pipe(res);
        } catch { json(res, { ok: false, message: 'File not found' }, 404); }
    });

    // ── 实时指导(steer):不走分析智能体,直接进收件箱,由运行中的流水线在下一次 / 当前调用里送给底座 ──
    // 不依赖 ONEAPI_API_KEY(不调模型),所以不经 hubOf。开源版没有运行器,不报"流水线是否在跑"。
    const NOT_RUNNING = 'The pipeline is not currently running this task; the guidance will be delivered on its next run';
    route('GET', /^\/api\/decide\/([^/?]+)\/steer$/, async (_req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        json(res, { steers: await cliAgent.listSteers(steerDir(cfg, id)), live: null });
    });

    route('POST', /^\/api\/decide\/([^/?]+)\/steer$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const b = await jsonBody(req);
        const text = s(b.text);
        if (!text) { json(res, { ok: false, message: 'Guidance cannot be empty' }, 400); return; }
        if (text.length > 4000) { json(res, { ok: false, message: 'Guidance too long (limit 4000 characters)' }, 400); return; }
        const sid = s(b.sid);
        const row = { t: 'steer' as const, id: randomUUID(), at: Date.now(), text, ...(isSid(sid) ? { sid } : {}) };
        await cliAgent.appendSteer(steerDir(cfg, id), row);
        json(res, { ok: true, id: row.id, message: NOT_RUNNING });
    });

    route('POST', /^\/api\/decide\/([^/?]+)\/steer\/withdraw$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const sid = s((await jsonBody(req)).id);
        const cur = (await cliAgent.listSteers(steerDir(cfg, id))).find((x) => x.id === sid);
        if (!cur) { json(res, { ok: false, message: 'Guidance entry not found' }, 404); return; }
        if (cur.status !== 'pending') { json(res, { ok: false, message: cur.status === 'delivered' ? 'Already delivered; it cannot be withdrawn' : 'Withdrawn' }, 409); return; }
        await cliAgent.appendSteer(steerDir(cfg, id), { t: 'withdraw', id: sid, at: Date.now() });
        json(res, { ok: true });
    });

    route('POST', /^\/api\/decide\/([^/?]+)\/messages$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const b = await jsonBody(req);
        const sid = s(b.sid); const text = s(b.text);
        if (!isSid(sid) || !text) { json(res, { ok: false, message: 'sid and a non-empty text are required' }, 400); return; }
        if (text.length > 8000) { json(res, { ok: false, message: 'Message too long (limit 8000 characters)' }, 400); return; }
        const r = await h.send(id, sid, text, viaOf(b.via), null, attsOf(b.atts));
        if (r === 'ok') {
            // 目录对话:标签还是「新对话」时,把标签换成人的第一句话开头(左栏马上可见,不锁消息流程)
            void withProjectLock(async () => {
                const p = await projectOfIssue(cfg.archiveRoot, id);
                const i = p?.issues.find((x) => x.id === id);
                if (p && i?.kind === 'chat' && i.title === 'New chat') {
                    saveProject(cfg.archiveRoot, { ...p, issues: p.issues.map((x) => (x.id === id ? { ...x, title: issueTitle(text).slice(0, 40) } : x)), updatedAt: new Date().toISOString() });
                }
            }).catch(() => undefined);
        }
        if (r === 'busy') { json(res, { ok: false, message: 'The previous turn is still running' }, 409); return; }
        if (r === 'missing') { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        json(res, { ok: true });
    });

    route('POST', /^\/api\/decide\/([^/?]+)\/cancel$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        if (!issueOf(res, m)) return;
        const h = hubOf(res, cfg); if (!h) return;
        const sid = s((await jsonBody(req)).sid);
        json(res, { ok: isSid(sid) && h.cancel(sid) });
    });

    // 删除会话(移入 decision/.trash,可手工找回)。不调模型
    route('POST', /^\/api\/decide\/([^/?]+)\/session\/delete$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const h = hubOf(res, cfg); if (!h) return;
        const sid = s((await jsonBody(req)).sid);
        if (!isSid(sid)) { json(res, { ok: false, message: 'Invalid sid' }, 400); return; }
        const r = await h.remove(id, sid);
        if (r === 'busy') { json(res, { ok: false, message: 'This session is still replying; stop it before deleting' }, 409); return; }
        if (r === 'missing') { json(res, { ok: false, message: 'Session not found' }, 404); return; }
        json(res, { ok: true, message: 'Deleted' });
    });

    // SSE:先发 reset + 全量 transcript,再推实时条目。断线重连时客户端按 reset 清空重放。
    route('GET', /^\/api\/decide\/([^/?]+)\/stream$/, async (req, res, cfg, m) => {
        if (!guard(res, cfg)) return;
        const id = issueOf(res, m); if (!id) return;
        const sid = new URL(req.url ?? '', 'http://x').searchParams.get('sid') ?? '';
        if (!isSid(sid)) { json(res, { error: 'Invalid sid' }, 400); return; }
        const h = hubOf(res, cfg); if (!h) return;
        if (!(await h.readMeta(id, sid))) { json(res, { error: 'Session not found' }, 404); return; }
        streamSession(req, res, h, id, sid);
    });
}

function streamSession(req: IncomingMessage, res: ServerResponse, h: DecisionHub, id: string, sid: string): void {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (e: Entry): void => { res.write(`data: ${JSON.stringify(e)}\n\n`); };
    // 增量单独走 delta 事件(不进对话记录、不参与重放去重);连接还在读历史时到的增量直接丢掉,完整消息随后会到
    const sendDelta = (d: LiveDelta): void => { res.write(`event: delta\ndata: ${JSON.stringify(d)}\n\n`); };
    // 先订阅再读历史:读盘期间到达的条目先缓冲,读完后按内容去重补发,不丢不重。
    const buffered: Entry[] = [];
    let live = false;
    const off = h.subscribe(sid, (e) => {
        if (e.t === 'delta') { if (live) sendDelta(e); return; }
        if (live) send(e); else buffered.push(e);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => { off(); clearInterval(ping); });
    void h.transcript(id, sid).then((past) => {
        res.write('event: reset\ndata: {}\n\n');
        const seen = new Set(past.map((e) => JSON.stringify(e)));
        for (const e of past) send(e);
        for (const e of buffered) if (!seen.has(JSON.stringify(e))) send(e);
        live = true;
        res.write(`event: state\ndata: ${JSON.stringify({ running: h.isRunning(sid) })}\n\n`);
    });
}
