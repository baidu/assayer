import { mkdtemp, mkdir, readdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentRunInput, AgentRunOutput, CodingAgent } from '@assayer/shared';
import { parseBlocks } from './blocks.js';
import { buildBriefing, deriveStop, openingPrompt } from './briefing.js';
import { DecisionHub, explainAgentError, approvalPrefix, type Entry } from './session.js';
import { composeHint, decideAgentChoice } from './routes.js';
import type { ConsoleConfig } from '../config.js';
import { writeDraft } from '../draft.js';

describe('parseBlocks', () => {
    it('Strips choice / proposal blocks and parses them', () => {
        const raw = 'Here is the conclusion\n```choice\n{"question":"Which one?","options":["A","B"]}\n```\n```proposal\n{"rootCause":"r","direction":"d","evidence":["[[x]]"],"fromStage":"c","target":"relay"}\n```';
        const p = parseBlocks(raw);
        expect(p.text).toBe('Here is the conclusion');
        expect(p.choice).toEqual({ question: 'Which one?', options: ['A', 'B'] });
        expect(p.proposal).toMatchObject({ rootCause: 'r', direction: 'd', fromStage: 'C', target: 'relay', expectedFixes: [] });
        expect(p.errors).toEqual([]);
    });

    it('Invalid blocks are kept as is and recorded as errors, not silently dropped', () => {
        const raw = '```choice\n{not json}\n```\n```proposal\n{"rootCause":"r"}\n```';
        const p = parseBlocks(raw);
        expect(p.text).toContain('{not json}');
        expect(p.text).toContain('"rootCause":"r"');
        expect(p.errors).toHaveLength(2);
        expect(p.choice).toBeUndefined();
        expect(p.proposal).toBeUndefined();
    });

    it('Invalid fromStage / target are dropped', () => {
        const p = parseBlocks('```proposal\n{"rootCause":"r","direction":"d","fromStage":"Z","target":"review"}\n```');
        expect(p.proposal).toEqual({ rootCause: 'r', direction: 'd', evidence: [], expectedFixes: [] });
    });

    it('task block: title / description required; kind accepts only bug / feature; lists are capped at 20 items', () => {
        const p = parseBlocks(`Explanation\n\`\`\`task\n${JSON.stringify({ title: 't', kind: 'chore', description: 'd', acceptance: Array.from({ length: 25 }, (_, i) => `a${i}`), files: ['x.js', ''] })}\n\`\`\``);
        expect(p.text).toBe('Explanation');
        expect(p.task).toMatchObject({ title: 't', description: 'd', files: ['x.js'] });
        expect(p.task!.kind).toBeUndefined();
        expect(p.task!.acceptance).toHaveLength(20);
        expect(parseBlocks('```task\n{"title":"t"}\n```').errors).toEqual(['task block lacks title or description']);
    });
});

describe('briefing', () => {
    it('Stall source priority: relay-stop > ④ rework/escalate > ③ triage > ② needs_human', () => {
        expect(deriveStop({ relayStop: { stoppedModule: 'test', reason: 'x' }, review: { verdict: 'rework' }, test: null, opt: null }).module).toBe('test');
        expect(deriveStop({ relayStop: null, review: { verdict: 'escalate_human', honestCaveat: 'Root cause not established' }, test: null, opt: null })).toMatchObject({ module: 'review', reason: 'Root cause not established' });
        expect(deriveStop({ relayStop: null, review: { verdict: 'ready_for_canary' }, test: { _triage: { owner: 'test_infra', reason: 'Missing image' } }, opt: null }).module).toBe('test');
        expect(deriveStop({ relayStop: null, review: null, test: null, opt: { verdict: 'needs_human', failedStage: 'E', review: { concerns: ['Repro does not discriminate'] } } })).toMatchObject({ module: 'modifier', stage: 'E', reason: 'Repro does not discriminate' });
        expect(deriveStop({ relayStop: null, review: null, test: null, opt: null }).module).toBe('unknown');
    });

    it('Assembles failed directions and rejection reasons from artifacts', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-brief-'));
        const rep = join(root, 'reports', 'i1');
        await mkdir(rep, { recursive: true });
        await mkdir(join(root, 'logs', 'i1', 'rounds'), { recursive: true });
        await writeFile(join(rep, '01-data-analysis.json'), JSON.stringify({ rootCause: { description: 'out of bounds' }, fixHints: { direction: 'Add boundary checks' } }));
        await writeFile(join(rep, '02-optimization.json'), JSON.stringify({ verdict: 'needs_human', failedStage: 'F' }));
        await writeFile(join(rep, '03-test.json'), JSON.stringify({ verdicts: { targeted: { verdict: 'fail', reason: 'Both sides pass' }, runtime: { verdict: 'pass' } } }));
        await writeFile(join(rep, 'human-guidance.json'), JSON.stringify({ hints: [{ text: 'Look at C first' }] }));
        await writeFile(join(root, 'logs', 'i1', 'rounds', 'index.json'), JSON.stringify([{ stage: 'E', result: 'pass' }, { stage: 'F', backTo: 'E', reason: 'Repro not reached' }]));
        const b = await buildBriefing(root, 'i1');
        expect(b.stop).toMatchObject({ module: 'modifier', stage: 'F' });
        expect(b.analysis).toEqual({ rootCause: 'out of bounds', direction: 'Add boundary checks' });
        expect(b.failedDirections).toEqual(['A human suggested: Look at C first', 'Modify · Self-test back to Write repro: Repro not reached']);
        expect(b.rejections).toEqual(['Test · targeted: Both sides pass']);
        expect(b.files).toContain('reports/i1/03-test.json');
        expect(b.files).not.toContain('reports/i1/04-review.json');
        expect(openingPrompt(b)).toContain('Repro not reached');
        expect(openingPrompt(b)).toContain('- Stopped at: Modify · Self-test');
        expect(openingPrompt(b)).not.toMatch(/[①②③④]/);
        expect(b.judgeDisagreements).toBeUndefined();
    });

    it('Judge disagreements are recorded in the evidence pack; with more than 12 rework entries the most recent are kept', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-brief-'));
        const st = join(root, 'logs', 'i3', 'rounds', 'stages');
        await mkdir(join(root, 'reports', 'i3'), { recursive: true });
        await mkdir(st, { recursive: true });
        await writeFile(join(root, 'logs', 'i3', 'rounds', 'index.json'), JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ stage: 'F', backTo: 'E', reason: `Round ${i}` }))));
        await writeFile(join(st, 'gate-disagreement-F-1-1.json'), JSON.stringify({ stage: 'F', codeRoute: 'C', codeReason: 'Candidate output lacks the expected result', reviewRoute: 'E', review: { verdict: 'script-bug', reason: 'invalid sed' } }));
        const b = await buildBriefing(root, 'i3');
        expect(b.failedDirections).toHaveLength(12);
        expect(b.failedDirections[0]).toContain('Round 8');
        expect(b.failedDirections[11]).toContain('Round 19');
        expect(b.judgeDisagreements).toEqual(['Self-test: judge sent it back to Plan (Candidate output lacks the expected result); LLM review sent it back to Write repro (script-bug): invalid sed; recorded [[logs/i3/rounds/stages/gate-disagreement-F-1-1.json]]']);
        expect(openingPrompt(b)).toContain('Disagreements between the judge and the review');
    });

    it('Session while running: the opening prompt covers current progress, the previous stall is marked as possibly out of date, and choice/proposal are not required', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-brief-'));
        await mkdir(join(root, 'reports', 'i2'), { recursive: true });
        await writeFile(join(root, 'reports', 'i2', '02-optimization.json'), JSON.stringify({ verdict: 'needs_human', failedStage: 'F' }));
        const b = await buildBriefing(root, 'i2', { kind: 'fullloop', stage: 'C', startedAt: '2026-10-27T00:00:00Z' });
        const p = openingPrompt(b);
        expect(b.live).toMatchObject({ stage: 'C' });
        expect(p).toContain('The pipeline is running on issue i2');
        expect(p).toContain('Previous stall (history, may be out of date)');
        expect(p).not.toContain('The pipeline has stalled on issue');
        expect(p).toContain('Do not output choice or proposal blocks');
    });
});

/** Fake backend: replies from a script and records the input of every call. */
function fakeAgent(replies: Array<Partial<AgentRunOutput> & { wait?: Promise<void> }>, calls: AgentRunInput[]): () => CodingAgent {
    return () => ({
        id: 'fake',
        async run(i: AgentRunInput): Promise<AgentRunOutput> {
            calls.push(i);
            const r = replies.shift() ?? { body: '' };
            i.onEvent?.({ at: 1, kind: 'tool', text: 'cat reports/i1/03-test.json' });
            i.onEvent?.({ at: 2, kind: 'usage', text: '{}' });
            if (r.wait) await r.wait;
            return { status: 'ok', raw: '', bodySource: 'file', body: '', ...r };
        },
    });
}

async function waitIdle(h: DecisionHub, sid: string): Promise<void> {
    for (let i = 0; i < 200 && h.isRunning(sid); i++) await new Promise((r) => setTimeout(r, 5));
}

describe('DecisionHub', () => {
    it('Deleting a session: moved to .trash, no longer returned by the list or the latest session; busy while answering; missing when absent', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'r1'), { recursive: true });
        let release!: () => void;
        const wait = new Promise<void>((r) => { release = r; });
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Opening' }, { body: 'Slow', wait }], []) });
        const a = await h.create('r1');
        await waitIdle(h, a.sid);
        const b = await h.create('r1');
        expect(await h.remove('r1', b.sid)).toBe('busy');
        release();
        await waitIdle(h, b.sid);
        expect(await h.remove('r1', a.sid)).toBe('ok');
        expect((await h.list('r1')).map((x) => x.sid)).toEqual([b.sid]);
        expect((await h.latest('r1'))?.sid).toBe(b.sid);
        const trash = await readdir(join(root, 'reports', 'r1', 'decision', '.trash'));
        expect(trash).toHaveLength(1);
        expect(trash[0]!.startsWith(a.sid)).toBe(true);
        expect(await h.remove('r1', a.sid)).toBe('missing');
    });
    it('After switching agent (EVO_DECIDE_AGENT) an old session does not resume the old conversationId — avoids claude-code error_during_execution with a codex handle', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 's1'), { recursive: true });
        // First create the session with codex and obtain conversationId c1
        const a = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Opening', conversationId: 'c1' }], []) });
        const meta = await a.create('s1');
        await waitIdle(a, meta.sid);
        // Switch to claude-code (same archiveRoot): the next message must not carry c1
        const calls: AgentRunInput[] = [];
        const b = new DecisionHub({ archiveRoot: root, agentKind: 'claude-code', makeAgent: fakeAgent([{ body: 'New answer', conversationId: 'cc1' }], calls) });
        expect(await b.send('s1', meta.sid, 'Continue')).toBe('ok');
        await waitIdle(b, meta.sid);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.conversationId).toBeUndefined();   // must not resume with the codex handle c1
        // agentKind is realigned to claude-code and conversationId is replaced by the new handle, so the next turn can resume normally
        expect((await b.readMeta('s1', meta.sid))).toMatchObject({ agentKind: 'claude-code', conversationId: 'cc1' });
    });
    it('A dangling turn left by a process restart / loss (turn_start without turn_end and not running) → transcript gets an interrupted turn_end so the UI does not stick on "Thinking"', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Opening' }], []) });
        const meta = await h.create('r1');
        await waitIdle(h, meta.sid);
        // Build a dangling turn by hand: only user + turn_start, no turn_end (simulates the process being restarted mid-turn)
        const dir = join(root, 'reports', 'r1', 'decision', meta.sid);
        await appendFile(join(dir, 'transcript.jsonl'), JSON.stringify({ t: 'user', at: Date.now(), turn: 2, text: 'Continue' }) + '\n' + JSON.stringify({ t: 'turn_start', at: Date.now(), turn: 2 }) + '\n');
        const t = await h.transcript('r1', meta.sid);
        const last = t.at(-1)!;
        expect(last).toMatchObject({ t: 'turn_end', turn: 2, ok: false });
        expect((last as { error?: string }).error).toContain('Session interrupted');
        expect(h.isRunning(meta.sid)).toBe(false);
    });
    it('Draft session: the opening covers the description and code directory with the pre-run system rules; replies accept only task blocks, not proposal', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'd1'), { recursive: true });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({
            archiveRoot: root, agentKind: 'codex',
            makeAgent: fakeAgent([
                { body: 'My understanding is…', conversationId: 'c1' },
                { body: 'Ready to start\n```task\n{"title":"res.links supports arrays","kind":"feature","description":"d","acceptance":["a1"],"files":["lib/response.js"]}\n```\n```proposal\n{"rootCause":"r","direction":"d"}\n```', conversationId: 'c1' },
            ], calls),
        });
        const meta = await h.create('d1', null, undefined, { issueId: 'd1', text: 'See what features are missing', codeDir: 'browse/d1/repo', triage: { reason: 'Just asking', missing: ['What do you want to do?'] } });
        await waitIdle(h, meta.sid);
        expect(meta.mode).toBe('draft');
        expect(calls[0]!.query).toContain('See what features are missing');
        expect(calls[0]!.query).toContain('browse/d1/repo');
        expect(calls[0]!.query).toContain('What do you want to do?');
        expect(calls[0]!.query).not.toContain('The pipeline has stalled on issue');
        expect(calls[0]!.appendSystemPrompt).toContain('task block');
        expect(await h.send('d1', meta.sid, 'Just do the res.links array')).toBe('ok');
        await waitIdle(h, meta.sid);
        const reply = (await h.transcript('d1', meta.sid)).filter((e) => e.t === 'reply').at(-1) as Extract<Entry, { t: 'reply' }>;
        expect(reply.task).toMatchObject({ title: 'res.links supports arrays', kind: 'feature', acceptance: ['a1'] });
        expect(reply.proposal).toBeUndefined();
    });
    it('A requirements chat turns into a follow-up session once the pipeline starts: switches back to the stalled / running rules, attaches the latest evidence pack, and no longer accepts task blocks', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'd2'), { recursive: true });
        const calls: AgentRunInput[] = [];
        const card = '```task\n{"title":"t","description":"d"}\n```';
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Opening', conversationId: 'c2' }, { body: `Reviewing\n${card}`, conversationId: 'c2' }], calls) });
        const meta = await h.create('d2', null, undefined, { issueId: 'd2', text: 'See what is missing' });
        await waitIdle(h, meta.sid);
        writeDraft(root, { issueId: 'd2', repoId: 'r', text: 'See what is missing', state: 'started', createdAt: '', updatedAt: '', startedAt: '2026-11-06T03:25:25Z' });
        expect(await h.send('d2', meta.sid, 'Have we reached a conclusion now?', undefined, { kind: 'fullloop', stage: null, startedAt: '2026-11-06T03:25:25Z' })).toBe('ok');
        await waitIdle(h, meta.sid);
        expect(calls[1]!.appendSystemPrompt).toContain('You are not the modifier');
        expect(calls[1]!.query).toContain('do not output task blocks');
        expect(calls[1]!.query).toContain('Have we reached a conclusion now?');
        expect(calls[1]!.conversationId).toBe('c2');
        const es = await h.transcript('d2', meta.sid);
        expect(es.some((e) => e.t === 'system' && e.text.includes('this chat now follows the pipeline'))).toBe(true);
        expect((es.filter((e) => e.t === 'reply').at(-1) as Extract<Entry, { t: 'reply' }>).task).toBeUndefined();
        expect((await h.readMeta('d2', meta.sid))?.mode).toBeUndefined();
    });
    it('Opening turn → a human reply continues the same session; events and replies are appended to disk', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'i1'), { recursive: true });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({
            archiveRoot: root, agentKind: 'codex', model: 'm1',
            makeAgent: fakeAgent([
                { body: 'Opening\n```choice\n{"question":"Which way?","options":["H1","H2"]}\n```', conversationId: 'conv-1' },
                { body: 'OK\n```proposal\n{"rootCause":"r","direction":"d"}\n```', conversationId: 'conv-1' },
            ], calls),
        });
        const seen: Entry[] = [];
        const meta = await h.create('i1');
        h.subscribe(meta.sid, (e) => { if (e.t !== 'delta') seen.push(e); });
        await waitIdle(h, meta.sid);

        expect(calls[0]).toMatchObject({ readOnly: true, cwd: root, model: 'm1' });
        expect(calls[0]!.appendSystemPrompt).toContain('You are not the modifier');
        expect(calls[0]!.conversationId).toBeUndefined();

        expect(await h.send('i1', meta.sid, 'H2', 'choice')).toBe('ok');
        expect(await h.send('i1', meta.sid, 'Second concurrent message')).toBe('busy');
        await waitIdle(h, meta.sid);
        expect(calls[1]).toMatchObject({ conversationId: 'conv-1', query: 'H2' });
        expect(calls[1]!.appendSystemPrompt).toContain('You are not the modifier');

        const t = await h.transcript('i1', meta.sid);
        const kinds = t.map((e) => e.t);
        expect(kinds).toEqual(['system', 'turn_start', 'event', 'reply', 'turn_end', 'user', 'turn_start', 'event', 'reply', 'turn_end']);
        expect(t.some((e) => e.t === 'event' && e.kind === 'usage')).toBe(false);
        expect(t.find((e) => e.t === 'reply' && e.turn === 1)).toMatchObject({ text: 'Opening', choice: { options: ['H1', 'H2'] } });
        expect(t.find((e) => e.t === 'user')).toMatchObject({ text: 'H2', via: 'choice' });
        expect(t.find((e) => e.t === 'reply' && e.turn === 2)).toMatchObject({ proposal: { rootCause: 'r' } });
        expect(seen.map((e) => e.t)).toContain('reply');
        expect((await h.readMeta('i1', meta.sid))).toMatchObject({ conversationId: 'conv-1', turns: 2 });
        expect(await readFile(join(h.dir('i1', meta.sid), 'session.json'), 'utf8')).toContain('"briefing"');
    });

    it('The iter catalog is included in the system prompt; an iter block in the reply is attached to the reply (iter-workbench)', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'i1'), { recursive: true });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({
            archiveRoot: root, agentKind: 'codex',
            makeAgent: fakeAgent([{ body: 'Opening' }, { body: 'This is an iter request\n```iter\n{"id":"code-fix","mode":"load","why":"Bug fix"}\n```' }], calls),
            iterCatalog: async () => '## Loadable pipelines (iter)\n- code-fix [code]',
        });
        const meta = await h.create('i1');
        await waitIdle(h, meta.sid);
        expect(calls[0]!.appendSystemPrompt).toContain('Loadable pipelines');
        expect(calls[0]!.appendSystemPrompt).toContain('You are not the modifier');
        await h.send('i1', meta.sid, 'Fix it repeatedly until the tests pass');
        await waitIdle(h, meta.sid);
        const reply = (await h.transcript('i1', meta.sid)).filter((e) => e.t === 'reply').pop();
        expect(reply).toMatchObject({ text: 'This is an iter request', iter: { id: 'code-fix', mode: 'load', why: 'Bug fix' } });
    });

    it('A failed iter catalog fetch does not affect the chat', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'i1'), { recursive: true });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({
            archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Opening' }], calls),
            iterCatalog: async () => { throw new Error('CLI crashed'); },
        });
        const meta = await h.create('i1');
        await waitIdle(h, meta.sid);
        expect(calls[0]!.appendSystemPrompt).not.toContain('Loadable pipelines');
        expect((await h.transcript('i1', meta.sid)).some((e) => e.t === 'reply')).toBe(true);
    });

    it('Of concurrent sends only one can take the running slot', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        await mkdir(join(root, 'reports', 'i4'), { recursive: true });
        let release!: () => void;
        const wait = new Promise<void>((r) => { release = r; });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({
            archiveRoot: root, agentKind: 'codex',
            makeAgent: fakeAgent([{ body: 'Opening' }, { body: 'Concurrent turn', wait }], calls),
        });
        const meta = await h.create('i4');
        await waitIdle(h, meta.sid);

        const results = await Promise.all([h.send('i4', meta.sid, 'First message'), h.send('i4', meta.sid, 'Second message')]);
        expect(results.sort()).toEqual(['busy', 'ok']);
        for (let i = 0; i < 200 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
        expect(calls).toHaveLength(2);

        release();
        await waitIdle(h, meta.sid);
    });

    it('When the opening fails and no session id is obtained, the next turn includes the evidence pack again', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: '', infra: { kind: 'gateway', detail: '503' } }, { body: 'ok' }], calls) });
        const meta = await h.create('i2');
        await waitIdle(h, meta.sid);
        const t1 = await h.transcript('i2', meta.sid);
        expect(t1.at(-1)).toMatchObject({ t: 'turn_end', ok: false, error: 'gateway:503' });
        await h.send('i2', meta.sid, 'Try again');
        await waitIdle(h, meta.sid);
        expect(calls[1]!.conversationId).toBeUndefined();
        expect(calls[1]!.query).toContain('The pipeline has stalled on issue i2');
        expect(calls[1]!.query).toContain('## Human addendum\nTry again');
    });

    it('The backend reported an error and produced no reply: the error reason (without the request id) becomes the failure reason for the turn', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const err = '{"error":{"message":"model \\"glm-5.3\\" is not available for this request (request id: 123)","type":"invalid_request_error"}}';
        const agent = (): CodingAgent => ({
            id: 'fake',
            async run(i: AgentRunInput): Promise<AgentRunOutput> {
                calls.push(i);
                i.onEvent?.({ at: 1, kind: 'error', text: err });
                return { status: 'ok', raw: '', bodySource: 'none', body: '', infra: { kind: 'no-reply', detail: 'The backend produced no final reply' } } as AgentRunOutput;
            },
        });
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: agent });
        const meta = await h.create('i3');
        await waitIdle(h, meta.sid);
        const end = (await h.transcript('i3', meta.sid)).at(-1) as { t: string; ok: boolean; error: string };
        expect(end).toMatchObject({ t: 'turn_end', ok: false });
        expect(end.error).toContain('Model glm-5.3 is unavailable right now');
        expect(end.error).not.toContain('request id');
        expect(explainAgentError('plain failure (request id: x)')).toBe('plain failure');
    });

    it('Guidance while stalled: can be sent directly as the opening or continued inside the session; both ask for a proposal to be given proactively once there is enough information', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Opening', conversationId: 'c9' }, { body: 'OK' }], calls) });
        const meta = await h.create('i4', null, { text: 'Overflowed at slot allocation', via: 'guide' });
        await waitIdle(h, meta.sid);
        expect(calls[0]!.query).toContain('## Human addendum\n[Human guidance]Overflowed at slot allocation');
        expect(calls[0]!.query).toContain('proposal');
        expect(calls[0]!.appendSystemPrompt).toContain('output a proposal block at the end of your reply');
        await h.send('i4', meta.sid, 'Start over from the plan stage', 'guide');
        await waitIdle(h, meta.sid);
        expect(calls[1]!.query.startsWith('[Human guidance]Start over from the plan stage')).toBe(true);
        const users = (await h.transcript('i4', meta.sid)).filter((e) => e.t === 'user');
        expect(users).toMatchObject([{ text: 'Overflowed at slot allocation', via: 'guide' }, { text: 'Start over from the plan stage', via: 'guide' }]);
    });

    it('cancel aborts the current turn', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        let release!: () => void;
        const wait = new Promise<void>((r) => { release = r; });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'late', wait }], calls) });
        const meta = await h.create('i3');
        for (let i = 0; i < 200 && !calls.length; i++) await new Promise((r) => setTimeout(r, 5));
        expect(h.cancel(meta.sid)).toBe(true);
        expect(calls[0]!.abortSignal?.aborted).toBe(true);
        release();
        await waitIdle(h, meta.sid);
        expect((await h.transcript('i3', meta.sid)).at(-1)).toMatchObject({ t: 'turn_end', ok: false, error: 'Stopped manually' });
        expect(h.cancel(meta.sid)).toBe(false);
    });

    it('list: multiple sessions of the same issue, newest first; the title is the first sentence the human said', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'a' }, { body: 'b' }], []) });
        const first = await h.create('i5');
        await waitIdle(h, first.sid);
        await new Promise((r) => setTimeout(r, 5));
        const second = await h.create('i5', null, { text: 'Why did the  test\nfail?' });
        await waitIdle(h, second.sid);
        const list = await h.list('i5');
        expect(list.map((s) => s.sid)).toEqual([second.sid, first.sid]);
        expect(list).toMatchObject([{ title: 'Why did the test fail?', running: false }, { title: null, turns: 1 }]);
        expect((await h.latest('i5'))?.sid).toBe(second.sid);
    });

    it('Empty opening in a directory chat: the greeting is synthesized locally without a model turn (saves the cold-start wait)', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Should not be called' }], calls) });
        const dirStart = { dir: '/tmp/repo', topFiles: ['src/'], git: true, access: 'write' as const, baseline: null };
        const meta = await h.create('dir1', null, undefined, undefined, dirStart);
        expect(h.isRunning(meta.sid)).toBe(false);   // no running turn
        expect(calls).toHaveLength(0);               // the agent was never called
        expect(meta.turns).toBe(1);
        expect(meta.conversationId).toBeUndefined();
        const t = await h.transcript('dir1', meta.sid);
        const reply = t.find((e): e is Extract<Entry, { t: 'reply' }> => e.t === 'reply');
        expect(reply?.text).toContain('writable mode');
        expect(t.some((e) => e.t === 'turn_start')).toBe(false);
    });

    it('A directory chat with a first sentence still starts a model turn (existing behavior preserved)', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'Answer' }], calls) });
        const dirStart = { dir: '/tmp/repo', topFiles: ['src/'], git: true, access: 'write' as const, baseline: null };
        const meta = await h.create('dir2', null, { text: 'Help me fix a bug' }, undefined, dirStart);
        await waitIdle(h, meta.sid);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.query).toContain('Help me fix a bug');
    });

    it('Model picked first on the new chat page: recorded as modelPicked when the session is created and used on the first turn', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', model: 'GLM-5.4', makeAgent: fakeAgent([{ body: 'Answer' }], calls) });
        const dirStart = { dir: '/tmp/repo', topFiles: [], git: false, access: 'write' as const, baseline: null };
        const meta = await h.create('dir3', null, { text: 'Hello' }, undefined, dirStart, 'Grok-4.7');
        await waitIdle(h, meta.sid);
        expect(calls[0]!.model).toBe('Grok-4.7');
        expect(await h.readMeta('dir3', meta.sid)).toMatchObject({ model: 'Grok-4.7', modelPicked: true });
    });
});

describe('composeHint', () => {
    it('The human\'s original words are kept as is; empty fields do not appear', () => {
        const t = composeHint('s-1', { note: 'I think the stage C plan was wrong', rootCause: 'r', direction: 'd', evidence: [], expectedFixes: ['③ targeted'] });
        expect(t).toBe('[Chat agent diagnosis · session s-1]\nHuman\'s original words: I think the stage C plan was wrong\nRoot cause: r\nFix direction: d\nExpected fixes: ③ targeted');
    });
});

describe('decideAgentChoice', () => {
    const cfg = { codingAgent: 'claude-code' } as ConsoleConfig;
    const saved = process.env.EVO_DECIDE_MODEL;
    const savedAgent = process.env.EVO_DECIDE_AGENT;
    afterEach(() => {
        if (saved === undefined) delete process.env.EVO_DECIDE_MODEL; else process.env.EVO_DECIDE_MODEL = saved;
        if (savedAgent === undefined) delete process.env.EVO_DECIDE_AGENT; else process.env.EVO_DECIDE_AGENT = savedAgent;
    });

    it('Without ONEAPI_API_KEY → the desk is unavailable, with no fallback to the local CLI', () => {
        expect(decideAgentChoice(cfg, { ONEAPI_API_KEY: '', MAIN_MODEL: 'GLM-5.3' })).toBeNull();
    });

    it('Configured → the same adapter and main model as the pipeline; EVO_DECIDE_MODEL can override explicitly', () => {
        delete process.env.EVO_DECIDE_MODEL;
        expect(decideAgentChoice(cfg, { ONEAPI_API_KEY: 'k', MAIN_MODEL: 'GLM-5.3' })).toMatchObject({ label: 'claude-code', model: 'GLM-5.3' });
        process.env.EVO_DECIDE_MODEL = 'DeepSeek V4 Pro';
        expect(decideAgentChoice(cfg, { ONEAPI_API_KEY: 'k', MAIN_MODEL: 'GLM-5.3' })).toMatchObject({ model: 'DeepSeek V4 Pro' });
    });

    it('EVO_DECIDE_AGENT overrides the chat agent alone (the pipeline still uses cfg.codingAgent); invalid values fall back', () => {
        const codexCfg = { codingAgent: 'codex' } as ConsoleConfig;
        delete process.env.EVO_DECIDE_AGENT;
        expect(decideAgentChoice(codexCfg, { ONEAPI_API_KEY: 'k', MAIN_MODEL: 'GLM-5.3' })).toMatchObject({ label: 'codex' });
        process.env.EVO_DECIDE_AGENT = 'claude-code';
        expect(decideAgentChoice(codexCfg, { ONEAPI_API_KEY: 'k', MAIN_MODEL: 'GLM-5.3' })).toMatchObject({ label: 'claude-code' });
        process.env.EVO_DECIDE_AGENT = 'bogus';
        expect(decideAgentChoice(codexCfg, { ONEAPI_API_KEY: 'k', MAIN_MODEL: 'GLM-5.3' })).toMatchObject({ label: 'codex' });
    });
});

describe('Whether the desk can view images is decided automatically by the model (image-preview-console)', () => {
    const dirStart = { dir: '/tmp/repo', topFiles: ['src/'], git: true, access: 'write' as const, baseline: null };
    async function turn(vision: string, env?: string): Promise<AgentRunInput> {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const prev = process.env.EVO_DECIDE_VISION;
        if (env === undefined) delete process.env.EVO_DECIDE_VISION; else process.env.EVO_DECIDE_VISION = env;
        try {
            const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', model: 'M1', makeAgent: fakeAgent([{ body: 'Answer' }], calls), modelVision: async () => vision });
            await h.create('d', null, { text: 'Look at the image' }, undefined, dirStart);
            await new Promise((r) => setTimeout(r, 30));
            return calls[0]!;
        } finally { if (prev === undefined) delete process.env.EVO_DECIDE_VISION; else process.env.EVO_DECIDE_VISION = prev; }
    }
    it('Detects vision → image Read is not blocked and "look at each image once" is appended; text / unknown → blocked', async () => {
        const seen = await turn('vision');
        expect(seen.noImages).toBe(false);
        expect(seen.appendSystemPrompt).toContain('look at each image once');
        expect((await turn('text')).noImages).toBe(true);
        expect((await turn('unknown')).noImages).toBe(true);
    });
    it('Environment variable override: EVO_DECIDE_VISION=0 blocks even if the model can read images; =1 allows even when text is detected', async () => {
        expect((await turn('vision', '0')).noImages).toBe(true);
        const forced = await turn('text', '1');
        expect(forced.noImages).toBe(false);
    });
    it('Without modelVision the model is treated as unable to read images', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', model: 'M1', makeAgent: fakeAgent([{ body: 'Answer' }], calls) });
        await h.create('d', null, { text: 'Look at the image' }, undefined, dirStart);
        await new Promise((r) => setTimeout(r, 30));
        expect(calls[0]!.noImages).toBe(true);
    });
});

describe('Choosing the chat agent model per session (decide-model-picker)', () => {
    it('meta.model takes priority over the global model; setModel with an empty string returns to the default', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', model: 'GLM-5.4', makeAgent: fakeAgent([{ body: 'a' }, { body: 'b' }, { body: 'c' }, { body: 'd' }], calls) });
        const dirStart = { dir: '/tmp/repo', topFiles: ['src/'], git: true, access: 'write' as const, baseline: null };
        const meta = (await h.create('m1', null, { text: 'hi' }, undefined, dirStart));
        await new Promise((r) => setTimeout(r, 30));
        expect(calls[0]!.model).toBe('GLM-5.4');
        // Old session: meta records the global model at creation time but has no modelPicked -> still follow the global model (must not be locked to the stale value)
        const stale = await h.readMeta('m1', meta.sid); if (stale) { stale.model = 'GLM-5.3'; delete stale.modelPicked; await (h as unknown as { writeMeta: (m: typeof stale) => Promise<void> }).writeMeta(stale); }
        await h.send('m1', meta.sid, 'Ask another question');
        await new Promise((r) => setTimeout(r, 30));
        expect(calls.at(-1)!.model).toBe('GLM-5.4');
        expect(await h.setModel('m1', meta.sid, 'Grok-4.7')).toBe('ok');
        expect(await h.send('m1', meta.sid, 'Ask again')).toBe('ok');
        await new Promise((r) => setTimeout(r, 30));
        expect(calls.at(-1)!.model).toBe('Grok-4.7');
        expect((await h.readMeta('m1', meta.sid))!.model).toBe('Grok-4.7');
        await h.setModel('m1', meta.sid, '');
        expect((await h.readMeta('m1', meta.sid))!.model).toBeUndefined();
        expect(await h.setModel('m1', meta.sid, 'x')).toBe('ok');
        expect(await h.setModel('m1', 'nope-sid', 'x')).toBe('missing');
    });
});

describe('Command permission levels and approval cards', () => {
    const dirStart = { dir: '/tmp/repo', topFiles: ['src/'], git: true, access: 'write' as const, baseline: null };

    it('Approval prefix: plain commands take the first two segments, compound commands only the first', () => {
        expect(approvalPrefix('python3 /data/ppt-ds/extract_pptx.py /x')).toBe('python3 /data/ppt-ds/extract_pptx.py');
        expect(approvalPrefix('git status --short')).toBe('git status');
        expect(approvalPrefix('git -C /x status && echo ok')).toBe('git');
        expect(approvalPrefix('unzip -l a.pptx; rm -rf /tmp/x')).toBe('unzip');
    });

    it('Denied commands produce approval cards: one per prefix; after approval it is recorded in permAllow and a new turn starts', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-approval-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({
            archiveRoot: root, agentKind: 'claude-code', makeAgent: fakeAgent([
                { body: 'Blocked', permissionDenials: [
                    { tool: 'Bash', command: 'python3 /x/extract.py a.pptx' },
                    { tool: 'Bash', command: 'python3 /x/extract.py b.pptx', description: 'Run another one' },
                    { tool: 'Bash' },
                ] },
                { body: 'Retry succeeded' },
            ], calls),
        });
        const meta = await h.create('p1', null, undefined, undefined, dirStart);
        await waitIdle(h, meta.sid);
        expect(await h.send('p1', meta.sid, 'Unzip the pptx into text')).toBe('ok');
        await waitIdle(h, meta.sid);
        const cards = (await h.transcript('p1', meta.sid)).filter((e): e is Extract<Entry, { t: 'approval' }> => e.t === 'approval');
        expect(cards).toHaveLength(1);
        expect(cards[0]).toMatchObject({ tool: 'Bash', prefix: 'python3 /x/extract.py', status: 'pending', turn: 2 });
        // Approve: recorded in permAllow, status becomes approved, and a new turn starts (that turn's process already carries the approved prefix)
        expect(await h.approve('p1', meta.sid, cards[0]!.id)).toEqual({ prefix: 'python3 /x/extract.py' });
        expect((await h.readMeta('p1', meta.sid))!.permAllow).toEqual(['python3 /x/extract.py']);
        // approve only records the approval and changes the card status; resuming is done by the route layer (starting the next turn). Here a message is sent explicitly to verify the prefix entered the next turn's tool allowlist
        expect(await h.send('p1', meta.sid, 'Continue')).toBe('ok');
        await waitIdle(h, meta.sid);
        expect(calls.at(-1)!.bash).toEqual(expect.arrayContaining(['python3 /x/extract.py']));
        const after = (await h.transcript('p1', meta.sid)).filter((e): e is Extract<Entry, { t: 'approval' }> => e.t === 'approval');
        expect(after.at(-1)!.status).toBe('approved');
        // Approving the same card again = stale (not recorded twice, no extra turn)
        expect(await h.approve('p1', meta.sid, cards[0]!.id)).toBe('stale');
        expect(await h.approve('p1', meta.sid, '99-9')).toBe('missing');
    });

    it('setPerm: auto allows all Bash; non-directory sessions return not-dir; approval cards in read-only sessions are rejected', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-perm-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'claude-code', makeAgent: fakeAgent([
            { body: 'Opening' }, { body: 'a' }, { body: 'b' },
        ], calls) });
        const meta = await h.create('p2', null, undefined, undefined, dirStart);
        await waitIdle(h, meta.sid);
        expect(await h.setPerm('p2', meta.sid, 'auto')).toBe('ok');
        await h.send('p2', meta.sid, 'Run a command');
        await waitIdle(h, meta.sid);
        expect(calls.at(-1)!.bash).toBe('all');
        expect(await h.setPerm('p2', 'nope', 'auto')).toBe('missing');
        // Non-directory session: switching the level is rejected (mode is not dir)
        const plain = await h.create('p2', null, { text: 'Plain chat' });
        await waitIdle(h, plain.sid);
        expect(await h.setPerm('p2', plain.sid, 'ask')).toBe('not-dir');
    });
});

describe('Directory chats open up the iter layer (run-context-for-decide)', () => {
    const dirStart = { dir: '/tmp/repo', topFiles: ['src/'], git: true, access: 'write' as const, baseline: null };
    it('Writable directory chat: the agent gets the repository iters/ as an extra directory, evo iter run and console curl are allowed, the system prompt lists what it can do / prohibitions; a slot with a running context carries the runId and log path', async () => {
        const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import('node:fs');
        const { join } = await import('node:path');
        const REPO = join(__dirname, '..', '..', '..', '..');
        const root = mkdtempSync(join((await import('node:os')).tmpdir(), 'decide-layer-'));
        // Run records live under the repository's archive/iter-runs/_console (the console always uses repoRoot), independent of archiveRoot
        const recDir = join(REPO, 'archive', 'iter-runs', '_console', 'ir-tlayers-1'); mkdirSync(recDir, { recursive: true });
        const archive = join(root, 'archive'); mkdirSync(archive, { recursive: true });
        writeFileSync(join(recDir, 'run.json'), JSON.stringify({ iter: 'seed-min', args: [], live: true, allowUngoverned: false, runId: 'ir-tlayers-1', status: 'interrupted', startedAt: 'x', outDir: join(archive, 'iter-runs', 'ir-tlayers-1') }));
        const { writeSlot } = await import('../iter/slot.js');
        const { decideHubDeps } = await import('./routes.js');
        const cfg = { host: '127.0.0.1', port: 8620, exposed: false, archiveRoot: archive, analysisRoot: join(archive, 'analysis'), requestsRoot: join(archive, 'requests'), repoRoot: REPO, webDistDir: root, ns: 't', codingAgent: 'codex' as const, agentForgeRoot: '', modifierContainer: '', images: { frontend: '', frontendBaseline: '', backend: '', backendBaseline: '' } } as never;
        writeSlot(archive, 'd', { id: 'seed-min', values: {}, runId: 'ir-tlayers-1', instancePath: null, baseCoreHash: null, updatedAt: '' });
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ ...decideHubDeps(cfg as never), archiveRoot: archive, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'OK' }], calls) });
        await h.create('d', null, { text: 'Why was it interrupted' }, undefined, dirStart);
        for (let i = 0; i < 120 && !calls.length; i++) await new Promise((r) => setTimeout(r, 250));   // Before the turn starts, iter list / show must run (one CLI child process each; can take ten-odd seconds on a busy machine)
        const c = calls[0]!;
        expect(c.extraDirs).toEqual([join(REPO, 'iters')]);   // not given when archive/iter-runs does not exist
        rmSync(recDir, { recursive: true, force: true });
        const bash = Array.isArray(c.bash) ? c.bash : [];
        expect(bash.some((b) => b.endsWith(' iter run'))).toBe(true);
        expect(bash.some((b) => b.startsWith('curl -s -X POST http://127.0.0.1:8620/api/iter/'))).toBe(true);
        expect(c.appendSystemPrompt).toContain('Do not: edit source code under packages/');
        expect(c.query).toContain('[Current run]runId=ir-tlayers-1');
        expect(c.query).toContain('_console/ir-tlayers-1/console.jsonl');
        expect(c.query).toContain('/api/iter/run/ir-tlayers-1/resume');
        rmSync(root, { recursive: true, force: true });
        expect(existsSync(root)).toBe(false);
    }, 60_000);
});

describe('Streaming deltas (console-polish 3.5a)', () => {
    it('Merged deltas are pushed only to online subscribers and not written to the session record; pending deltas are flushed before the full event arrives', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        const agent = (): CodingAgent => ({
            id: 'fake',
            async run(i: AgentRunInput): Promise<AgentRunOutput> {
                calls.push(i);
                await gate;
                i.onDelta?.({ kind: 'thinking', text: '', start: true });
                i.onDelta?.({ kind: 'thinking', text: '想' });
                i.onDelta?.({ kind: 'thinking', text: '一想' });
                i.onDelta?.({ kind: 'text', text: '', start: true });
                i.onDelta?.({ kind: 'text', text: '答' });
                i.onEvent?.({ at: 3, kind: 'message', text: '答复' });
                return { status: 'ok', raw: '', bodySource: 'file', body: '答复' };
            },
        });
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'claude-code', makeAgent: agent });
        const dirStart = { dir: '/tmp/repo', topFiles: [], git: false, access: 'write' as const, baseline: null };
        const meta = await h.create('dl1', null, { text: 'Hello' }, undefined, dirStart);
        const got: Array<{ t: string; kind?: string; text?: string; start?: boolean }> = [];
        h.subscribe(meta.sid, (e) => got.push(e as never));
        release();
        await waitIdle(h, meta.sid);
        expect(typeof calls[0]!.onDelta).toBe('function');
        const ds = got.filter((e) => e.t === 'delta');
        expect(ds).toEqual([
            { t: 'delta', turn: 1, kind: 'thinking', text: '想一想', start: true },
            { t: 'delta', turn: 1, kind: 'text', text: '答', start: true },
        ]);
        // deltas are pushed before the full message
        expect(got.findIndex((e) => e.t === 'delta' && e.kind === 'text')).toBeLessThan(got.findIndex((e) => e.t === 'event' && e.kind === 'message'));
        expect((await h.transcript('dl1', meta.sid)).some((e) => (e as { t: string }).t === 'delta')).toBe(false);
    });
});

describe('Persistent session process (console-polish 3.5b)', () => {
    type Spawn = Parameters<NonNullable<ConstructorParameters<typeof DecisionHub>[0]['persist']>>[0];
    function fakePersist(log: { spawns: Spawn[]; turns: string[]; closed: number }) {
        return async (spawn: Spawn) => {
            log.spawns.push(spawn);
            let alive = true; let busy = false;
            return {
                get alive() { return alive; }, get busy() { return busy; },
                async turn(t: { query: string; abortSignal?: AbortSignal }) {
                    busy = true; log.turns.push(t.query);
                    await new Promise((r) => setTimeout(r, 5));
                    busy = false;
                    if (t.abortSignal?.aborted) { alive = false; return { status: 'error' as const, raw: '', bodySource: 'none' as const, body: '' }; }
                    return { status: 'ok' as const, raw: '', bodySource: 'done' as const, body: `Answer ${log.turns.length}`, conversationId: 'conv-p' };
                },
                close() { if (alive) { alive = false; log.closed++; } },
            };
        };
    }
    const dirStart = { dir: '/tmp/repo', topFiles: [], git: false, access: 'write' as const, baseline: null };

    it('Two consecutive turns in one session reuse the same process; after a model change it restarts with the session id to resume; deleting the session closes the process', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const log = { spawns: [] as Spawn[], turns: [] as string[], closed: 0 };
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'claude-code', model: 'GLM-5.4', makeAgent: fakeAgent([], []), persist: fakePersist(log) });
        const meta = await h.create('p1', null, { text: 'One' }, undefined, dirStart);
        await waitIdle(h, meta.sid);
        expect(await h.send('p1', meta.sid, 'Two')).toBe('ok');
        await waitIdle(h, meta.sid);
        expect(log.spawns).toHaveLength(1);
        expect(log.turns).toHaveLength(2);
        expect(log.spawns[0]!.conversationId).toBeUndefined();
        await h.setModel('p1', meta.sid, 'Grok-4.7');
        expect(await h.send('p1', meta.sid, 'Three')).toBe('ok');
        await waitIdle(h, meta.sid);
        expect(log.spawns).toHaveLength(2);
        expect(log.spawns[1]).toMatchObject({ model: 'Grok-4.7', conversationId: 'conv-p' });
        expect(log.closed).toBe(1);
        expect(await h.remove('p1', meta.sid)).toBe('ok');
        expect(log.closed).toBe(2);
    });

    it('Falls back to a new process per turn when it cannot start', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const calls: AgentRunInput[] = [];
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'claude-code', makeAgent: fakeAgent([{ body: 'Fallback' }], calls), persist: async () => { throw new Error('spawn failed'); } });
        const meta = await h.create('p2', null, { text: 'Hello' }, undefined, dirStart);
        await waitIdle(h, meta.sid);
        expect(calls).toHaveLength(1);
        expect((await h.transcript('p2', meta.sid)).some((e) => e.t === 'reply' && e.text === 'Fallback')).toBe(true);
    });

    it('Closes the least recently used when over the limit', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const log = { spawns: [] as Spawn[], turns: [] as string[], closed: 0 };
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'claude-code', makeAgent: fakeAgent([], []), persist: fakePersist(log), persistMax: 2 });
        for (const id of ['q1', 'q2', 'q3']) { const m = await h.create(id, null, { text: id }, undefined, dirStart); await waitIdle(h, m.sid); }
        expect(log.spawns).toHaveLength(3);
        expect(log.closed).toBe(1);
    });
});

describe('Session rename (console-polish 3.6)', () => {
    it('A renamed title takes priority over the first sentence; an empty string returns to the first sentence', async () => {
        const root = await mkdtemp(join(tmpdir(), 'decide-hub-'));
        const h = new DecisionHub({ archiveRoot: root, agentKind: 'codex', makeAgent: fakeAgent([{ body: 'a' }], []) });
        const meta = await h.create('rn1', null, { text: 'Help me see why the test fails' });
        await waitIdle(h, meta.sid);
        expect((await h.list('rn1'))[0]!.title).toBe('Help me see why the test fails');
        expect(await h.rename('rn1', meta.sid, 'Test failure cause')).toBe('ok');
        expect((await h.list('rn1'))[0]!.title).toBe('Test failure cause');
        await h.rename('rn1', meta.sid, '');
        expect((await h.list('rn1'))[0]!.title).toBe('Help me see why the test fails');
        expect(await h.rename('rn1', 'nope-sid-123', 'x')).toBe('missing');
    });
});
