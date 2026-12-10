// 决策会话(交底书 6 S3):停线后人与分析智能体的多轮对话。
// 每轮 spawn 一次 CLI agent(只读),靠 conversationId 续接;事件实时广播给 SSE 订阅者,并追加落盘。
// 落盘:reports/<id>/decision/<sid>/{session.json, transcript.jsonl, agent-<turn>.jsonl}——只追加,不覆盖。
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentEvent, AgentRunInput, AgentRunOutput, CodingAgent, cliAgent } from '@assayer/shared';

type PersistentAgent = cliAgent.PersistentAgent;
import { parseBlocks, type Choice, type IterInputValues, type IterPick, type Proposal, type TaskCard } from './blocks.js';
import { buildBriefing, dirOpening, dirGreeting, DIR_SYSTEM_PROMPT, draftOpening, DRAFT_SYSTEM_PROMPT, openingPrompt, SYSTEM_PROMPT, type Briefing, type DirBrief, type DraftBrief, type LiveInfo } from './briefing.js';
import { readDraft } from '../draft.js';

export interface SessionMeta {
    sid: string;
    issueId: string;
    agentKind: string;
    model?: string;
    /** model 是人在选择器里明确选的(旧会话创建时也记了当时的全局模型,不能当成覆盖) */
    modelPicked?: boolean;
    /** 人在左栏改过的标题;没改过按第一句话取 */
    title?: string;
    conversationId?: string;
    createdAt: string;
    updatedAt: string;
    turns: number;
    briefing: Briefing;
    /** draft = 开跑前的需求对话(chat-before-run):开场与系统规则不同,回复里收 task 块;
     *  dir = 目录项目里的对话(open-dir-project):cwd = 目录,按 access 可写 / 只读 */
    mode?: 'draft' | 'dir';
    /** dir 会话:目录 realpath */
    dir?: string;
    /** dir 会话的权限档,默认 write */
    access?: 'write' | 'read';
    /** dir 会话开始时的 git 快照(「改动」页签的基线);非 git 目录为 null */
    baseline?: { commit: string; untracked: string[] } | null;
    /** 目录对话的命令执行权限档:ask=白名单外的命令停下来等人批准(默认);auto=Bash 全部自动放行 */
    perm?: 'ask' | 'auto';
    /** 人在审批卡上批准过的命令前缀(本会话内免审批) */
    permAllow?: string[];
    /** draft 会话的开场 prompt(开场轮没拿到会话 id 时重发用) */
    opening?: string;
}

export interface SessionSummary {
    sid: string;
    createdAt: string;
    updatedAt: string;
    turns: number;
    title: string | null;
    running: boolean;
}

export type Entry =
    | { t: 'system'; at: number; text: string; detail?: string }
    | { t: 'user'; at: number; turn: number; text: string; via?: UserVia; atts?: Array<{ name: string; kind: 'image' | 'file' }> }
    | { t: 'event'; at: number; turn: number; kind: AgentEvent['kind']; text: string }
    | { t: 'reply'; at: number; turn: number; text: string; choice?: Choice; proposal?: Proposal; task?: TaskCard; iter?: IterPick; inputs?: IterInputValues; errors?: string[] }
    | { t: 'turn_start'; at: number; turn: number }
    | { t: 'turn_end'; at: number; turn: number; ok: boolean; error?: string }
    | { t: 'approval'; at: number; turn: number; id: string; tool: string; command: string; description?: string; prefix: string; status: 'pending' | 'approved' | 'dismissed' }
    | { t: 'landed'; at: number; text: string };

/** 审批卡批准后记进会话的免审批前缀:取命令第一段的前两个词(如 `python3 /x/extract.py`、`git status`);带 shell 连接符的复合命令只取第一个词 */
export function approvalPrefix(command: string): string {
    const first = command.trim().split(/\s*(?:&&|\|\||;|\|)\s*/)[0] ?? '';
    const words = first.split(/\s+/).filter(Boolean);
    const compound = /&&|\|\||;|\||`|\$\(/.test(command);
    return (compound ? words.slice(0, 1) : words.slice(0, 2)).join(' ');
}

/**
 * 正在生成的思考 / 回复增量(claude-code 交互式调用):只推给在线订阅者,不写会话记录;
 * 完整的 reasoning / message 事件到了之后前端用它替换拼出来的字。start=新开一段。
 */
export interface LiveDelta { t: 'delta'; turn: number; kind: 'thinking' | 'text'; text: string; start?: boolean }

/** 人这句话从哪来:choice=点了智能体给的选项;guide=停线时在「指导流水线」里说的修复指导 */
export type UserVia = 'choice' | 'guide';

/** 「指导」发给智能体时的包装:说明这是人对修复方向的指导,信息够了就主动给出可一键续跑的 proposal */
export function guidePrompt(text: string): string {
    return [
        `[Human guidance]${text}`,
        '',
        '(This is human guidance on the fix direction; absorb it into the diagnosis. If the root cause, fix direction and start stage are already clear enough, give a proposal block at the end of your reply without waiting to be asked;'
        + 'the UI will show it as a card that resumes with one click. If not, say what is missing and, when needed, ask with a choice block.)',
    ].join('\n');
}

/** 需求对话转为跟进流水线时,写在这一轮最前面的说明(续接的会话里还带着开跑前的规则,要明确改掉) */
const HANDOFF_NOTE = (startedAt?: string): string => [
    `[Note]The first part of this conversation was the requirements dialogue before the run; the task card has been handed to the pipeline${startedAt ? `(started at ${startedAt})` : ''}; the final description is in requests/<id>.json.`,
    'From now on your role is to follow this pipeline: do not output task blocks or repeat the task card; before answering the human, read the latest artifacts and logs listed in the evidence pack below.',
].join('\n');

/** 只把对人有意义的事件推给页面;usage/started/other/done 只进原始事件日志。 */
const SHOWN_KINDS = new Set<AgentEvent['kind']>(['tool', 'tool_output', 'message', 'reasoning', 'error']);
const SID_RE = /^[A-Za-z0-9-]{8,64}$/;
export const isSid = (s: string): boolean => SID_RE.test(s);

export interface DecideDeps {
    archiveRoot: string;
    agentKind: string;
    model?: string;
    makeAgent: () => CodingAgent;
    turnTimeoutMs?: number;
    /** 可载入的 iter 清单(提示词片段):有就拼进系统提示,智能体判断是迭代需求时可用 ```iter 块推荐。取失败返回空串,不影响对话 */
    iterCatalog?: () => Promise<string>;
    /** 这个 issue 上载入的 iter 与字段现值(提示词片段),每轮附在人的话后面;没载入返回空串 */
    iterContext?: (issueId: string) => Promise<string>;
    /** 智能体回填了字段:写进 iter 槽位,返回真正写进去的键(未知键丢弃) */
    onInputs?: (issueId: string, vals: IterInputValues) => Promise<string[]>;
    /** evo 可执行文件的绝对路径(目录对话的 agent cwd 是项目目录,PATH 里没有 evo;免审批命令按它拼前缀) */
    evoBin?: string;
    /** 工位模型能否读图(vision / text / unavailable / unknown);不给就当不能 */
    modelVision?: (model: string) => Promise<string>;
    /** 目录对话额外放开的目录(iter 层:仓库 iters/ 与运行产物);不给就只有项目目录 */
    extraDirs?: (issueId: string) => Promise<string[]>;
    /** 控台端口:给 agent 的 curl 命令前缀用 */
    consolePort?: number;
    /**
     * 会话进程常驻(EVO_DECIDE_PERSIST=1,仅 claude-code):给了就每个会话留一个底座进程,后续消息写进它的 stdin,
     * 省掉每轮约 3.5 s 的启动与恢复。启动参数(模型 / 只读 / 工具 / 目录)变了就关掉重起。不给 = 每轮新起进程。
     */
    persist?: (spawn: Omit<AgentRunInput, 'query' | 'onEvent' | 'onDelta' | 'abortSignal' | 'eventLogPath'>) => Promise<PersistentAgent>;
    /** 常驻进程空闲多久回收(默认 10 分钟)、最多同时常驻几个(默认 4) */
    persistIdleMs?: number;
    persistMax?: number;
}

/** 目录会话的开场信息:DirBrief + 改动基线 */
export type DirStart = DirBrief & { baseline: { commit: string; untracked: string[] } | null };

type Listener = (e: Entry | LiveDelta) => void;

export class DecisionHub {
    private listeners = new Map<string, Set<Listener>>();
    private running = new Map<string, AbortController>();
    private pool = new Map<string, { agent: PersistentAgent; key: string; last: number }>();
    private reaper: ReturnType<typeof setInterval> | undefined;
    private writes = new Map<string, Promise<void>>();

    constructor(private deps: DecideDeps) {}

    dir(issueId: string, sid?: string): string {
        const base = join(this.deps.archiveRoot, 'reports', issueId, 'decision');
        return sid ? join(base, sid) : base;
    }

    isRunning(sid: string): boolean { return this.running.has(sid); }
    /** 工位的 agent 类型与默认模型(给模型选择器显示「默认」) */
    get info(): { agentKind: string; model: string | undefined } { return { agentKind: this.deps.agentKind, model: this.deps.model }; }

    async readMeta(issueId: string, sid: string): Promise<SessionMeta | null> {
        try { return JSON.parse(await readFile(join(this.dir(issueId, sid), 'session.json'), 'utf8')) as SessionMeta; } catch { return null; }
    }

    private async writeMeta(m: SessionMeta): Promise<void> {
        m.updatedAt = new Date().toISOString();
        await writeFile(join(this.dir(m.issueId, m.sid), 'session.json'), JSON.stringify(m, null, 2) + '\n', 'utf8');
    }

    /** 最近创建的会话(按 createdAt);没有返回 null。 */
    async latest(issueId: string): Promise<SessionMeta | null> {
        return (await this.metas(issueId)).at(-1) ?? null;
    }

    /** 该 issue 下全部会话,按 createdAt 升序。 */
    private async metas(issueId: string): Promise<SessionMeta[]> {
        const names = await readdir(this.dir(issueId)).catch(() => [] as string[]);
        const metas = (await Promise.all(names.filter(isSid).map((n) => this.readMeta(issueId, n)))).filter((m): m is SessionMeta => !!m);
        return metas.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }

    /** 左栏会话列表:新的在前;title 取人说的第一句话(开场轮由智能体先说时为 null)。 */
    async list(issueId: string): Promise<SessionSummary[]> {
        const metas = (await this.metas(issueId)).reverse();
        return Promise.all(metas.map(async (m) => {
            const first = (await this.transcript(issueId, m.sid)).find((e): e is Extract<Entry, { t: 'user' }> => e.t === 'user');
            const title = m.title ?? (first ? first.text.replace(/\s+/g, ' ').trim().slice(0, 60) : null);
            return { sid: m.sid, createdAt: m.createdAt, updatedAt: m.updatedAt, turns: m.turns, title, running: this.isRunning(m.sid) };
        }));
    }

    async transcript(issueId: string, sid: string): Promise<Entry[]> {
        const text = await readFile(join(this.dir(issueId, sid), 'transcript.jsonl'), 'utf8').catch(() => '');
        const out: Entry[] = [];
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            try { out.push(JSON.parse(line) as Entry); } catch { /* 写到一半的行跳过 */ }
        }
        // 兜底:进程重启/丢失会让某轮只有 turn_start、没有 turn_end,而它已不在 running 里。
        // 不补的话前端按 turn_start 一直算「回答中」,卡死在「思考中」。补一条中断 turn_end(仅本次读出,
        // 不广播以免 SSE 重放重复;幂等,每次读都会重算)。
        const open = this.danglingTurn(out);
        if (open !== null && !this.running.has(sid)) {
            out.push({ t: 'turn_end', at: Date.now(), turn: open, ok: false, error: 'Session interrupted (process restart or lost connection); this turn did not finish. Just send a new message.' });
        }
        return out;
    }

    /** 只有 turn_start、没有对应 turn_end 的最大轮号(进程重启/丢失的悬空轮);没有则 null。 */
    private danglingTurn(entries: Entry[]): number | null {
        const started = new Set<number>(); const ended = new Set<number>();
        for (const e of entries) {
            if (e.t === 'turn_start') started.add(e.turn);
            else if (e.t === 'turn_end') ended.add(e.turn);
        }
        const open = [...started].filter((t) => !ended.has(t));
        return open.length ? Math.max(...open) : null;
    }

    /** 一轮:开了常驻就走会话常驻进程(起不来回退到每轮新起),否则每轮新起 */
    private async runAgent(sid: string, input: AgentRunInput): Promise<AgentRunOutput> {
        if (!this.deps.persist) return this.deps.makeAgent().run(input);
        const { query, onEvent, onDelta, abortSignal, eventLogPath, timeoutMs, appendSystemPrompt, conversationId, tag: _tag, ...spawn } = input;
        const key = JSON.stringify(spawn);
        let slot = this.pool.get(sid);
        if (slot && (slot.key !== key || !slot.agent.alive || slot.agent.busy)) { slot.agent.close(); this.pool.delete(sid); slot = undefined; }
        if (!slot) {
            try {
                const agent = await this.deps.persist({ ...spawn, ...(conversationId ? { conversationId } : {}) });
                slot = { agent, key, last: Date.now() };
                this.pool.set(sid, slot);
                this.trimPool(sid);
            } catch {
                return this.deps.makeAgent().run(input);
            }
        }
        slot.last = Date.now();
        try {
            return await slot.agent.turn({
                query, ...(onEvent ? { onEvent } : {}), ...(onDelta ? { onDelta } : {}), ...(abortSignal ? { abortSignal } : {}),
                ...(eventLogPath ? { eventLogPath } : {}), ...(timeoutMs ? { timeoutMs } : {}), ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
            });
        } finally {
            slot.last = Date.now();
            if (!slot.agent.alive) this.pool.delete(sid);
        }
    }

    /** 超过上限关掉最久没用的(正在用的 keep 不动);空闲超时的由定时器回收 */
    private trimPool(keep: string): void {
        const max = this.deps.persistMax ?? 4;
        while (this.pool.size > max) {
            const [oldest] = [...this.pool.entries()].filter(([s, x]) => s !== keep && !x.agent.busy).sort((a, b) => a[1].last - b[1].last);
            if (!oldest) break;
            oldest[1].agent.close(); this.pool.delete(oldest[0]);
        }
        if (!this.reaper) {
            this.reaper = setInterval(() => {
                const idle = this.deps.persistIdleMs ?? 10 * 60_000;
                for (const [s, x] of this.pool) if (!x.agent.busy && Date.now() - x.last > idle) { x.agent.close(); this.pool.delete(s); }
                if (!this.pool.size) { clearInterval(this.reaper); this.reaper = undefined; }
            }, Math.min(60_000, this.deps.persistIdleMs ?? 60_000));
            this.reaper.unref?.();
        }
    }

    /** 关掉某个会话的常驻进程(删除会话、换模型 / 权限后下一轮会自己按新参数重起,这里只在删除时显式调) */
    private dropPersist(sid: string): void { const x = this.pool.get(sid); if (x) { x.agent.close(); this.pool.delete(sid); } }

    /** 增量按 60ms 合并成一帧推送(同一段的字拼在一起;新开一段先把前面的发出去),只给在线订阅者 */
    private deltaBatcher(sid: string, turn: number): { push: (d: { kind: 'thinking' | 'text'; text: string; start?: boolean }) => void; flush: () => void } {
        let cur: LiveDelta | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const flush = (): void => {
            clearTimeout(timer); timer = undefined;
            if (!cur) return;
            const d = cur; cur = null;
            for (const fn of this.listeners.get(sid) ?? []) { try { fn(d); } catch { /* 订阅者异常不影响会话 */ } }
        };
        const push = (d: { kind: 'thinking' | 'text'; text: string; start?: boolean }): void => {
            if (!this.listeners.get(sid)?.size) { cur = null; return; }   // 没人在看就不攒
            if (cur && (d.start || d.kind !== cur.kind)) flush();
            if (!cur) cur = { t: 'delta', turn, kind: d.kind, text: '', ...(d.start ? { start: true } : {}) };
            cur.text += d.text;
            timer ??= setTimeout(flush, 60);
        };
        return { push, flush };
    }

    subscribe(sid: string, fn: Listener): () => void {
        let set = this.listeners.get(sid);
        if (!set) this.listeners.set(sid, (set = new Set()));
        set.add(fn);
        return () => { set!.delete(fn); };
    }

    /** 追加一条记录:按会话串行写盘(保证行序),同时广播。 */
    async append(issueId: string, sid: string, e: Entry): Promise<void> {
        for (const fn of this.listeners.get(sid) ?? []) { try { fn(e); } catch { /* 订阅者异常不影响会话 */ } }
        const prev = this.writes.get(sid) ?? Promise.resolve();
        const next = prev.then(() => appendFile(join(this.dir(issueId, sid), 'transcript.jsonl'), JSON.stringify(e) + '\n', 'utf8')).catch(() => {});
        this.writes.set(sid, next);
        await next;
    }

    /**
     * 新建会话并在后台跑开场轮;返回时开场轮已开始。live 非空 = 流水线正在跑这个 issue。
     * first:人直接发了第一句话(还没开会话时在输入框里发的),和证据包一起作为开场轮。
     * draft:开跑前的需求对话 —— 开场讲描述与代码目录,不讲停线。
     */
    async create(issueId: string, live: LiveInfo | null = null, first?: { text: string; via?: UserVia }, draft?: DraftBrief, dirStart?: DirStart, model?: string, perm?: 'ask' | 'auto'): Promise<SessionMeta> {
        const sid = randomUUID();
        await mkdir(this.dir(issueId, sid), { recursive: true });
        const now = new Date().toISOString();
        const briefing = await buildBriefing(this.deps.archiveRoot, issueId, live);
        const opening = dirStart ? dirOpening(dirStart) : draft ? draftOpening(draft) : openingPrompt(briefing);
        const modeFields = dirStart
            ? { mode: 'dir' as const, opening, dir: dirStart.dir, access: dirStart.access, baseline: dirStart.baseline }
            : draft ? { mode: 'draft' as const, opening } : {};
        const meta: SessionMeta = {
            sid, issueId, agentKind: this.deps.agentKind, ...(this.deps.model ? { model: this.deps.model } : {}),
            createdAt: now, updatedAt: now, turns: 0, briefing, ...modeFields,
            // 新对话页上先选了模型:第一轮就用它(和会话里换模型一样记 modelPicked)
            ...(model ? { model, modelPicked: true } : {}),
            // 新对话页上先选了命令权限档:目录对话第一轮就按它起
            ...(dirStart && perm ? { perm } : {}),
        };
        await this.writeMeta(meta);
        const what = dirStart ? `Opened directory ${dirStart.dir} (${dirStart.access === 'write' ? 'writable' : 'read-only'})`
            : draft ? 'Loaded the task description and code directory; the analysis agent is opening' : live ? 'Loaded the evidence pack of the running pipeline; the analysis agent is opening' : 'Loaded the evidence pack of the stalled pipeline; the analysis agent is opening';
        // 目录对话空开场:问候是固定样板,本地合成即可,免一次模型轮(实测省 ~8s)。
        // 首条真实消息会沿 conversationId===null 的回退路径带上 dirOpening 作为上下文,不丢信息。
        if (dirStart && !first) {
            meta.turns = 1;
            await this.writeMeta(meta);
            await this.append(issueId, sid, { t: 'system', at: Date.now(), text: what, detail: opening });
            await this.append(issueId, sid, { t: 'reply', at: Date.now(), turn: 1, text: dirGreeting(dirStart.access) });
            return meta;
        }
        await this.append(issueId, sid, { t: 'system', at: Date.now(), text: what, detail: opening });
        const prompt = first ? `${opening}\n\n## Human addendum\n${first.via === 'guide' ? guidePrompt(first.text) : first.text}` : opening;
        this.startTurn(meta, prompt, first ? { text: first.text, ...(first.via ? { via: first.via } : {}) } : null);
        return meta;
    }

    /** 人发一条消息。已有一轮在跑返回 'busy'(调用方回 409)。 */
    async send(issueId: string, sid: string, text: string, via?: UserVia, live: LiveInfo | null = null, atts?: Array<{ name: string; kind: 'image' | 'file' }>): Promise<'ok' | 'busy' | 'missing'> {
        if (this.running.has(sid)) return 'busy';
        // 先同步占住槽位再 await readMeta:否则两个并发请求都能通过上面的 busy 检查,
        // 各自用同一份陈旧 meta 起一轮,导致重复 turn 号、同一 conversationId 并发 resume。
        const ac = new AbortController();
        this.running.set(sid, ac);
        try {
            const meta = await this.readMeta(issueId, sid);
            if (!meta) {
                this.running.delete(sid);
                return 'missing';
            }
            // 开场轮没拿到会话 id(如网关失败)时没有可续接的上下文:把证据包和人的话一起重新发。
            const said = via === 'guide' ? guidePrompt(text) : text;
            let prompt = meta.conversationId ? said : `${meta.opening ?? openingPrompt(meta.briefing)}\n\n## Human addendum\n${said}`;
            // 需求对话在任务说明卡启动流水线之后还会继续用(问进度、问为什么停)。还按开跑前的规则答,
            // 智能体只会把任务说明卡再发一遍(实测:问"现在到结论了吗"又收到一张卡)。
            // 这里转成跟进流水线的会话:换回停线 / 运行中的系统规则,附上最新证据包,不再收 task 块。
            if (meta.mode === 'draft') {
                const d = await readDraft(this.deps.archiveRoot, issueId);
                if (d?.state === 'started') {
                    const briefing = await buildBriefing(this.deps.archiveRoot, issueId, live);
                    delete meta.mode; delete meta.opening;
                    meta.briefing = briefing;
                    await this.writeMeta(meta);
                    await this.append(issueId, sid, { t: 'system', at: Date.now(), text: 'The pipeline has started from the task card; this chat now follows the pipeline (progress / diagnosis)', detail: openingPrompt(briefing) });
                    prompt = `${HANDOFF_NOTE(d.startedAt)}\n\n${openingPrompt(briefing)}\n\n## Human addendum\n${said}`;
                }
            }
            this.startTurn(meta, prompt, { text, ...(via ? { via } : {}), ...(atts?.length ? { atts } : {}) }, ac);
            return 'ok';
        } catch (e) {
            this.running.delete(sid);
            throw e;
        }
    }

    /** 目录会话切换可写 / 只读,下一轮生效 */
    /** 按会话换决策工位的模型(空串 = 回到全局默认);下一轮生效,正在跑的一轮不受影响 */
    /** 左栏改标题(调用方已校验长度);空串 = 回到按第一句话取 */
    async rename(issueId: string, sid: string, title: string): Promise<'ok' | 'missing'> {
        const meta = await this.readMeta(issueId, sid);
        if (!meta) return 'missing';
        if (title) meta.title = title; else delete meta.title;
        await this.writeMeta(meta);
        return 'ok';
    }

    async setModel(issueId: string, sid: string, model: string): Promise<'ok' | 'missing'> {
        const meta = await this.readMeta(issueId, sid);
        if (!meta) return 'missing';
        if (model) { meta.model = model; meta.modelPicked = true; } else { delete meta.model; delete meta.modelPicked; }
        await this.writeMeta(meta);
        await this.append(issueId, sid, { t: 'system', at: Date.now(), text: model ? `The chat agent will use model ${model} from the next turn on` : `The chat agent will return to the default model from the next turn on` });
        return 'ok';
    }

    async setAccess(issueId: string, sid: string, access: 'write' | 'read'): Promise<'ok' | 'missing' | 'not-dir'> {
        const meta = await this.readMeta(issueId, sid);
        if (!meta) return 'missing';
        if (meta.mode !== 'dir') return 'not-dir';
        meta.access = access;
        await this.writeMeta(meta);
        await this.append(issueId, sid, { t: 'system', at: Date.now(), text: access === 'write' ? 'Switched to writable: the agent can modify files in the directory and run commands' : 'Switched to read-only: the agent only reads code and runs read-only commands' });
        return 'ok';
    }

    /** 目录会话换命令执行权限档,下一轮生效(常驻进程的启动参数变了会自己重起) */
    async setPerm(issueId: string, sid: string, perm: 'ask' | 'auto'): Promise<'ok' | 'missing' | 'not-dir'> {
        const meta = await this.readMeta(issueId, sid);
        if (!meta) return 'missing';
        if (meta.mode !== 'dir') return 'not-dir';
        meta.perm = perm;
        await this.writeMeta(meta);
        await this.append(issueId, sid, { t: 'system', at: Date.now(), text: perm === 'auto' ? 'Command permissions switched to full access: agent commands run automatically and no longer require your approval' : 'Command permissions switched to approval required: commands outside the whitelist will pause and wait for your approval' });
        return 'ok';
    }

    /**
     * 审批卡上点「批准」:把这条命令的前缀记进会话免审批名单,并把状态改成已批准。
     * 返回要接着发给 agent 的提示(调用方用 send 起下一轮);卡不存在 / 已处理返回 null。
     */
    async approve(issueId: string, sid: string, approvalId: string): Promise<{ prefix: string } | 'missing' | 'stale'> {
        const meta = await this.readMeta(issueId, sid);
        if (!meta) return 'missing';
        const entries = await this.transcript(issueId, sid);
        const card = entries.find((e): e is Extract<Entry, { t: 'approval' }> => e.t === 'approval' && e.id === approvalId);
        if (!card) return 'missing';
        const settled = entries.some((e) => e.t === 'approval' && e.id === approvalId && e.status !== 'pending');
        if (settled) return 'stale';
        meta.permAllow = [...new Set([...(meta.permAllow ?? []), card.prefix])].slice(-50);
        await this.writeMeta(meta);
        await this.append(issueId, sid, { ...card, at: Date.now(), status: 'approved' });
        return { prefix: card.prefix };
    }

    cancel(sid: string): boolean {
        const ac = this.running.get(sid);
        if (!ac) return false;
        ac.abort();
        return true;
    }

    /**
     * 删除会话:移入 decision/.trash/<sid>-<ts>/,不物理删除 —— 带诊断续跑的 resume 轨迹会引用会话目录里的记录,复盘时要能找回。
     * 列表只扫 isSid 命名的目录,.trash 天然不在内。正在回答的会话不能删(先停止)。
     */
    async remove(issueId: string, sid: string): Promise<'ok' | 'busy' | 'missing'> {
        if (this.running.has(sid)) return 'busy';
        // 同步占住槽位(与 send 相同):移目录期间进来的 send 会拿到 busy,不会往已移走的目录里续写、或经 writeMeta 重建出幽灵会话
        this.running.set(sid, new AbortController());
        try {
            const from = this.dir(issueId, sid);
            if (!(await stat(from).then((s) => s.isDirectory()).catch(() => false))) return 'missing';
            await this.writes.get(sid)?.catch(() => {});
            const trash = join(this.dir(issueId), '.trash');
            await mkdir(trash, { recursive: true });
            await rename(from, join(trash, `${sid}-${Date.now()}`));
            // 还开着的页面收到这条就知道会话没了(不落盘:目录已移走)
            for (const fn of this.listeners.get(sid) ?? []) { try { fn({ t: 'system', at: Date.now(), text: 'This chat has been deleted' }); } catch { /* ignore */ } }
            this.listeners.delete(sid);
            this.writes.delete(sid);
            this.dropPersist(sid);
            return 'ok';
        } finally {
            this.running.delete(sid);
        }
    }

    /** 占住 running 槽位再异步跑;调用方已提前占位时传入同一个 AbortController。 */
    private startTurn(meta: SessionMeta, prompt: string, user: { text: string; via?: UserVia; atts?: Array<{ name: string; kind: 'image' | 'file' }> } | null, ac = new AbortController()): void {
        this.running.set(meta.sid, ac);
        void this.runTurn(meta, prompt, user, ac).finally(() => this.running.delete(meta.sid));
    }

    private async runTurn(meta: SessionMeta, prompt: string, user: { text: string; via?: UserVia; atts?: Array<{ name: string; kind: 'image' | 'file' }> } | null, ac: AbortController): Promise<void> {
        const { issueId, sid } = meta;
        const turn = meta.turns + 1;
        meta.turns = turn;
        await this.writeMeta(meta);
        if (user) await this.append(issueId, sid, { t: 'user', at: Date.now(), turn, text: user.text, ...(user.via ? { via: user.via } : {}), ...(user.atts?.length ? { atts: user.atts } : {}) });
        await this.append(issueId, sid, { t: 'turn_start', at: Date.now(), turn });
        const pending: Promise<void>[] = [];
        let lastError: string | null = null;
        try {
            if (ac.signal.aborted) {   // 起进程前就被停止:不再 spawn
                await this.append(issueId, sid, { t: 'turn_end', at: Date.now(), turn, ok: false, error: 'Stopped manually' });
                return;
            }
            const catalog = this.deps.iterCatalog ? await this.deps.iterCatalog().catch(() => '') : '';
            const ctx = this.deps.iterContext ? await this.deps.iterContext(issueId).catch(() => '') : '';
            const isDir = meta.mode === 'dir' && !!meta.dir;
            const sys = isDir ? DIR_SYSTEM_PROMPT : meta.mode === 'draft' ? DRAFT_SYSTEM_PROMPT : SYSTEM_PROMPT;
            // conversationId 是某个 CLI(codex / claude-code)私有的会话句柄:换了 agent(改 EVO_DECIDE_AGENT)后
            // 旧句柄在新 CLI 里找不到(claude-code 会直接 error_during_execution)。agentKind 变了就不续、从头起一轮。
            const resumable = meta.agentKind === this.deps.agentKind;
            // 只文本底座 Read 图片 = 网关 400:默认拦。工位模型能读图(探测 vision)就不拦;EVO_DECIDE_VISION=1/0 强制放行 / 拦截
            // 这个会话自己选的模型优先,没有就用全局(EVO_DECIDE_MODEL / 主链)
            const model = meta.modelPicked && meta.model ? meta.model : this.deps.model;
            const visionFlag = process.env.EVO_DECIDE_VISION;
            const canSeeImages = visionFlag === '1' ? true : visionFlag === '0' ? false
                : !!this.deps.modelVision && !!model && (await this.deps.modelVision(model).catch(() => 'unknown')) === 'vision';
            const deltas = this.deltaBatcher(sid, turn);
            const out = await this.runAgent(sid, {
                query: ctx ? `${prompt}\n\n${ctx}` : prompt,
                cwd: isDir ? meta.dir! : this.deps.archiveRoot,
                readOnly: isDir ? meta.access === 'read' : true,
                noImages: !canSeeImages,
                // 目录对话(可写)放开只读的 evo iter 子命令:模型探测 / 目录 / show / suggest / graph(跑 iter 仍要人点)
                ...(isDir && meta.access !== 'read'
                    ? (meta.perm === 'auto' ? { bash: 'all' as const }
                        : (() => {
                            const list = [...(this.deps.evoBin ? decideBash(this.deps.evoBin, this.deps.consolePort) : []), ...(meta.permAllow ?? [])];
                            return list.length ? { bash: list } : {};
                        })())
                    : {}),
                // 目录对话放开 iter 层:仓库 iters/ 与运行产物(存在的才给)
                ...(isDir && this.deps.extraDirs ? { extraDirs: await this.deps.extraDirs(issueId).catch(() => [] as string[]) } : {}),
                appendSystemPrompt: `${sys}${catalog ? `\n\n${catalog}` : ''}${canSeeImages ? `\n\n${IMG_NOTE}` : ''}${isDir && meta.access !== 'read' ? `\n\n${ITER_LAYER_NOTE}` : ''}`,
                ...(resumable && meta.conversationId ? { conversationId: meta.conversationId } : {}),
                ...(model ? { model } : {}),
                timeoutMs: this.deps.turnTimeoutMs ?? 15 * 60_000,
                tag: `decide-${turn}`,
                eventLogPath: join(this.dir(issueId, sid), `agent-${turn}.jsonl`),
                abortSignal: ac.signal,
                onDelta: (d) => deltas.push(d),
                onEvent: (e) => {
                    deltas.flush();
                    if (e.kind === 'error' && e.text) lastError = e.text;
                    if (SHOWN_KINDS.has(e.kind) && e.text) pending.push(this.append(issueId, sid, { t: 'event', at: e.at, turn, kind: e.kind, text: e.text }));
                },
            });
            deltas.flush();
            await Promise.all(pending);
            // 新的 conversationId 落盘;同时把 agentKind 对齐到当前 agent,下一轮才能正常续接(换 agent 后首轮在此归位)
            if ((out.conversationId && out.conversationId !== meta.conversationId) || !resumable) {
                if (out.conversationId) meta.conversationId = out.conversationId;
                meta.agentKind = this.deps.agentKind;
                await this.writeMeta(meta);
            }
            // 本轮被权限拦下的命令:每个前缀出一张审批卡(已在免审批名单里的不再出),人点批准后记进 permAllow 再续一轮
            if (isDir && out.permissionDenials?.length) {
                const seen = new Set<string>();
                let k = 0;
                for (const d of out.permissionDenials) {
                    if (!d.command) continue;
                    const prefix = approvalPrefix(d.command);
                    if (!prefix || seen.has(prefix) || (meta.permAllow ?? []).includes(prefix)) continue;
                    seen.add(prefix);
                    await this.append(issueId, sid, {
                        t: 'approval', at: Date.now(), turn, id: `${turn}-${++k}`, tool: d.tool, command: d.command.slice(0, 2000),
                        ...(d.description ? { description: d.description.slice(0, 200) } : {}), prefix, status: 'pending',
                    });
                }
            }
            if (ac.signal.aborted) {
                await this.append(issueId, sid, { t: 'turn_end', at: Date.now(), turn, ok: false, error: 'Stopped manually' });
                return;
            }
            if (!out.body) {
                // 底座自己报了错(网关拒绝、模型不可用…)就把那条原因摆出来,别只说「没产出回复」
                const told = lastError ? explainAgentError(lastError) : null;
                let why = told && (!out.infra || out.infra.kind === 'no-reply') ? told
                    : out.infra ? `${out.infra.kind}:${out.infra.detail}` : `The backend produced no reply (exit ${out.execCode ?? '?'})`;
                // 只文本底座续接旧会话时,历史里已有的图片块(上次 Read 过图片)会在第一次请求就 400,钩子拦不住(没有工具调用)。
                // 这种会话救不回来:丢掉 conversationId 下一轮从头起,并把原因说清
                if (meta.conversationId && /image_url|only supports text input/i.test(lastError ?? '')) {
                    meta.conversationId = undefined; meta.agentKind = this.deps.agentKind; await this.writeMeta(meta);
                    why = `The model only supports text, but the history of this session contains images (an image was read earlier with Read), so resuming it returns a 400. The session has been reset; just send your last message again (the new session will not read images; image viewing is left to the model configured in iter).\n\n${why}`;
                }
                await this.append(issueId, sid, { t: 'turn_end', at: Date.now(), turn, ok: false, error: why.slice(0, 600) });
                return;
            }
            const p = parseBlocks(out.body);
            // 智能体回填的字段:写进 iter 槽位,reply 里只留真正生效的键(界面据此显示"已填")
            let inputs: IterInputValues | undefined;
            if (p.inputs && this.deps.onInputs) {
                const applied = await this.deps.onInputs(issueId, p.inputs).catch(() => [] as string[]);
                if (applied.length) inputs = Object.fromEntries(applied.map((k) => [k, p.inputs![k]!]));
            }
            // draft 会话只收 task 块;停线会话只收 proposal(两种卡片各有各的落地通道,不混用)
            const draft = meta.mode === 'draft';
            await this.append(issueId, sid, {
                t: 'reply', at: Date.now(), turn, text: p.text,
                ...(p.choice ? { choice: p.choice } : {}),
                ...(p.proposal && !draft ? { proposal: p.proposal } : {}),
                ...(p.task && draft ? { task: p.task } : {}),
                ...(p.iter ? { iter: p.iter } : {}),
                ...(inputs ? { inputs } : {}),
                ...(p.errors.length ? { errors: p.errors } : {}),
            });
            await this.append(issueId, sid, { t: 'turn_end', at: Date.now(), turn, ok: true });
        } catch (e) {
            await Promise.all(pending);
            await this.append(issueId, sid, { t: 'turn_end', at: Date.now(), turn, ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 600) });
        }
    }
}

/** 底座错误事件 → 一句人能看懂的原因。OneAPI 的错误体是 {"error":{"message":...}},取出 message;模型不可用单独说明。 */
export function explainAgentError(text: string): string {
    let msg = text.trim();
    try {
        const j = JSON.parse(msg) as { error?: { message?: string } | string; message?: string };
        msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? msg;
    } catch { /* 不是 JSON,原样用 */ }
    msg = msg.replace(/\s*\(request id: [^)]*\)/g, '').trim();
    const m = /model "([^"]+)" is not available/i.exec(msg);
    if (m) return `Model ${m[1]} is unavailable right now: the gateway rejected the request for this model (codex uses the Responses API). Switch to another model (EVO_DECIDE_MODEL / MAIN_MODEL) or another coding agent.`;
    return msg.slice(0, 600);
}

/** 工位模型能看图时附加的约束:看图是为了理解目录,同一张只看一次(曾有模型对着看图工具死循环);修图 / 做图交给 iter */
const IMG_NOTE = 'You can read images directly. Look at an image only to understand the directory contents: look at each image once, not repeatedly; leave tasks like editing or generating images to the model configured in the iter — you configure and start it.';

/** 目录对话里免审批的命令前缀(claude-code 的 --allowedTools 按前缀匹配;codex 走执行档)。
 *  只读:models / list / show / suggest / graph;可动手:run(真跑)、seed(起种子)、dataset(切数据)、evogen(看代详情);
 *  以及本机控制台 API(续跑 / 停止 / 固化)。其它命令仍要审批。 */
export const DECIDE_BASH_SUBS = ['models', 'list', 'show', 'suggest', 'graph', 'run', 'seed', 'dataset', 'evogen'];
export const decideBash = (evoBin: string, consolePort?: number): string[] => [
  ...DECIDE_BASH_SUBS.map((sub) => `${evoBin} iter ${sub}`),
  ...(consolePort && consolePort > 0 ? [`curl -s -X POST http://127.0.0.1:${consolePort}/api/iter/`] : []),
];
/** 放开 iter 层后告诉 agent 能做什么、不能做什么(方案 B:算法层可改、热生效;代码与配置不开放) */
const ITER_LAYER_NOTE = `What you may do (single user, no isolation):
- Read run artifacts and logs under archive/iter-runs/ and analyze how runs went and why they failed.
- Edit iter definitions, strategies, resilience implementations, CATALOG and the resumer graph under iters/ in the repository, as well as .iter/ instance files in the project — they take effect on the next run without a restart. After editing, state which file you changed, why, and how to roll back.
- Resume / stop runs through the console API (curl commands are in the context); to start a seed use evo iter seed init, then recommend loading it in the chat.
Do not: edit source code under packages/ or .env (when a mechanism needs changing, tell the human "this requires a code change; start a separate coding agent for it"), edit the judge template judge.md, edit the test set, delete past runs in archive, or touch lock files. Before starting a real run, say what will run and how long it is expected to take.
When the human has customization requests and you have changed the object being evolved, first assess the size of the change yourself: if it is large, recommend a smoke test, and do not start the smoke test yourself in the chat — ask the human to start a small trial run from the evolver config page in the right panel (it has per-generation progress, the artifact directory, stop / resume, and can be monitored while running). Small changes (typos, minor wording, changes that do not affect scoring or behaviour) do not need to bother the human; just explain them when done.
Reference for judging a change "large" (recommend a smoke test if any applies):
- The evaluation of the evolution goal changed: the judge rubric, the dataset judge field, scoring logic, or how the goal is written — these change what the score means.
- The seed changed: substantial changes to the node prompts, strategies, gates or graph of the iter being evolved, or a different seed instance.
- Configuration that affects evolution results changed: evolution strategy, model choice (evolver / production / judge models), etc.
- Several changes in a row in one conversation, or you are not sure whether the change affects scoring.
When recommending, explain why you consider the change large and offer the human a choice block (e.g. "Smoke test in the right panel", "Skip the smoke test and run for real", "Let me revise again"); the human decides. If they choose the smoke test, tell them what to fill in (field names follow the right panel):
1. Under "Seed iter" pick the seed instance you changed; confirm that "Goal" and "Dataset" are the post-change versions; confirm the model fields as needed.
2. Under "More settings" set "Generations" to 1 and keep only 1–2 items in "Train ids" (optionally also set "Val ids").
3. Check that the budget line at the top (roughly how many sessions) is reasonable, then click "Start evolution". Starting runs for real — there is no dry-run; leave "Test ids" untouched and do not mix smoke-test items into the real test set.
Also state what this smoke test is meant to verify: whether the changed evaluation produces a score, whether the seed change took effect, whether there are leftover placeholders, and whether scores saturate at the maximum so that candidates cannot be told apart. Start the real evolution only after the smoke test passes.`;
