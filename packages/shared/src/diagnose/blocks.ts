// 决策工位(交底书 6 S3/S4):分析智能体回答里的结构化块。
// 约定 agent 用带语言标记的围栏块输出 JSON:
//   ```choice   {"question": "...", "options": ["...", "..."]}
//   ```proposal {"rootCause": "...", "direction": "...", "evidence": [...], "expectedFixes": [...], "fromStage": "C", "target": "relay"}
//   ```iter     {"id": "code-fix", "mode": "load" | "derive", "why": "...", "changes": ["..."]}
//   ```iter     {"mode": "seed", "artifact": "ppt", "goal": "…"}   (目录里没有现成 iter 的制品:用通用制品种子 + 进化目标初始化一个再载入;id 可选,缺省 <artifact>-seed)
//   ```iterinputs {"testCmd": "make check"}   (给已载入 iter 回填字段;值只收字符串 / 数字)
// 块从正文里剥离后单独渲染(choice → 按钮;proposal → 预填落地栏)。解析失败的块原样留在正文里并记错误,不静默丢弃。

export const STAGES = ['A', 'B', 'C', 'D', 'V', 'E', 'F'] as const;
export type StageId = typeof STAGES[number];
export const TARGETS = ['relay', 'modifier'] as const;
export type RedoTarget = typeof TARGETS[number];

export interface Choice { question: string; options: string[] }

export interface Proposal {
    rootCause: string;
    direction: string;
    evidence: string[];
    expectedFixes: string[];
    fromStage?: StageId;
    target?: RedoTarget;
}

/** 智能体推荐载入的迭代管线:load=直接载入;derive=以它为 base 改造后再迭代;seed=按 artifact + goal 初始化通用制品种子后载入 */
export interface IterPick { id: string; mode: 'load' | 'derive' | 'seed'; why?: string; changes?: string[]; artifact?: string; goal?: string }

/** 智能体给已载入 iter 回填的字段值(键 = iter inputs 的 id) */
export type IterInputValues = Record<string, string>;

export interface ParsedBlocks { text: string; choice?: Choice; proposal?: Proposal; task?: TaskCard; iter?: IterPick; inputs?: IterInputValues; errors: string[] }

/** 开跑前对话收敛出的任务说明卡(chat-before-run) */
export interface TaskCard {
    title: string;
    kind?: 'bug' | 'feature';
    description: string;
    acceptance: string[];
    files: string[];
}

const BLOCK_RE = /```(choice|proposal|task|iterinputs|iter)[ \t]*\r?\n([\s\S]*?)```/g;

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(s).filter(Boolean) : []);

/** 字段长度上限:卡片内容会原样进流水线请求体 */
export const TASK_LIMITS = { title: 200, field: 4000, items: 20 } as const;

export function toTaskCard(v: unknown): TaskCard | null {
    const o = (v ?? {}) as Record<string, unknown>;
    const title = s(o.title).slice(0, TASK_LIMITS.title);
    const description = s(o.description).slice(0, TASK_LIMITS.field);
    if (!title || !description) return null;
    const kind = s(o.kind);
    const items = (x: unknown) => list(x).slice(0, TASK_LIMITS.items).map((t) => t.slice(0, TASK_LIMITS.field));
    return { title, ...(kind === 'bug' || kind === 'feature' ? { kind } : {}), description, acceptance: items(o.acceptance), files: items(o.files) };
}

export function toChoice(v: unknown): Choice | null {
    const o = (v ?? {}) as Record<string, unknown>;
    const question = s(o.question);
    const options = list(o.options).slice(0, 6);
    return question && options.length >= 2 ? { question, options } : null;
}

const ITER_ID = /^[A-Za-z0-9._-]{1,64}$/;
const ARTIFACT_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const GOAL_LIMIT = 2000;

export function toIterPick(v: unknown): IterPick | null {
    const o = (v ?? {}) as Record<string, unknown>;
    const why = s(o.why).slice(0, 300);
    const changes = list(o.changes).slice(0, 8).map((c) => c.slice(0, 300));
    if (s(o.mode) === 'seed') {
        // 种子模式:artifact(kebab)+ goal 必填;id 缺省 <artifact>-seed
        const artifact = s(o.artifact);
        const goal = s(o.goal).slice(0, GOAL_LIMIT);
        if (!ARTIFACT_ID.test(artifact) || !goal) return null;
        const id = s(o.id) || `${artifact}-seed`;
        if (!ITER_ID.test(id)) return null;
        return { id, mode: 'seed', ...(why ? { why } : {}), artifact, goal };
    }
    const id = s(o.id);
    if (!ITER_ID.test(id)) return null;
    return { id, mode: s(o.mode) === 'derive' ? 'derive' : 'load', ...(why ? { why } : {}), ...(changes.length ? { changes } : {}) };
}

const INPUT_ID = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;

/** 只收 键合法 + 值是字符串/数字 的项,至多 20 个,值截 2000 字;一项都没有返回 null */
export function toIterInputs(v: unknown): IterInputValues | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const out: IterInputValues = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
        if (!INPUT_ID.test(k)) continue;
        if (typeof x === 'number' && Number.isFinite(x)) out[k] = String(x);
        else if (typeof x === 'string' && x.trim()) out[k] = x.trim().slice(0, 2000);
    }
    return Object.keys(out).length ? out : null;
}

export function toProposal(v: unknown): Proposal | null {
    const o = (v ?? {}) as Record<string, unknown>;
    const rootCause = s(o.rootCause);
    const direction = s(o.direction);
    if (!rootCause || !direction) return null;
    const stage = s(o.fromStage).toUpperCase();
    const target = s(o.target);
    return {
        rootCause, direction,
        evidence: list(o.evidence),
        expectedFixes: list(o.expectedFixes),
        ...((STAGES as readonly string[]).includes(stage) ? { fromStage: stage as StageId } : {}),
        ...((TARGETS as readonly string[]).includes(target) ? { target: target as RedoTarget } : {}),
    };
}

export function parseBlocks(raw: string): ParsedBlocks {
    const out: ParsedBlocks = { text: raw, errors: [] };
    out.text = raw.replace(BLOCK_RE, (whole, kind: string, body: string) => {
        let v: unknown;
        try { v = JSON.parse(body); } catch { out.errors.push(`${kind} block is not valid JSON`); return whole; }
        if (kind === 'choice') {
            const c = toChoice(v);
            if (!c) { out.errors.push('choice block lacks question or has fewer than 2 options'); return whole; }
            out.choice = c;
        } else if (kind === 'iterinputs') {
            const vals = toIterInputs(v);
            if (!vals) { out.errors.push('iterinputs block has no valid fields'); return whole; }
            out.inputs = { ...(out.inputs ?? {}), ...vals };
        } else if (kind === 'iter') {
            const it = toIterPick(v);
            if (!it) { out.errors.push('iter block lacks a valid id'); return whole; }
            out.iter = it;
        } else if (kind === 'task') {
            const t = toTaskCard(v);
            if (!t) { out.errors.push('task block lacks title or description'); return whole; }
            out.task = t;
        } else {
            const p = toProposal(v);
            if (!p) { out.errors.push('proposal block lacks rootCause or direction'); return whole; }
            out.proposal = p;
        }
        return '';
    }).trim();
    return out;
}

/** 证据引用 [[path]] / [[path#片段]]:path 相对 ARCHIVE_ROOT。 */
export const CITE_RE = /\[\[([^\]\n]+?)\]\]/g;
