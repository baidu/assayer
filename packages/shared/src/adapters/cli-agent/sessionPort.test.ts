//:coding-agent 会话端口缺省实现 + 引擎对 coding-agent 后端的输出解析 / 格式重问
import { describe, it, expect, afterEach } from 'vitest';
import { makeCodingAgentRawSession, bashFor } from './sessionPort.js';
import { resilientSession } from '../../iter/v3/resilience.js';
import { runGraph3 } from '../../iter/v3/interpret.js';
import { registerExecTier, __clearExecTiers } from '../../iter/v3/runtime.js';
import { FORMAT_FIX_PROMPT_JSON } from '../../iter/v3/agent.js';
import type { V3Graph } from '../../iter/v3/schema.js';
import type { AgentRunInput, AgentRunOutput, CodingAgent } from '../../ports/coding-agent.js';

afterEach(() => __clearExecTiers());
const fake = (bodies: string[]): { agent: CodingAgent; seen: AgentRunInput[] } => {
  const seen: AgentRunInput[] = []; let k = 0;
  return { seen, agent: { id: 'fake', run: async (i): Promise<AgentRunOutput> => { seen.push(i); const body = bodies[k++] ?? ''; return { status: 'ok', body, raw: '', bodySource: 'done', conversationId: `conv-${k}` }; } } };
};
const tiers = (): void => { registerExecTier('shell', { bash: 'all' }); registerExecTier('sandbox-docker', { bash: ['evo-docker'] }); };

describe('exec tier → agent Bash', () => {
  it('false / true / allow / unregistered', () => {
    tiers();
    expect(bashFor(false)).toBe('none');
    expect(bashFor(true)).toBe('all');
    expect(bashFor(undefined)).toBe('all');
    expect(bashFor({ allow: ['sandbox-docker'] })).toEqual(['evo-docker']);
    expect(bashFor({ allow: ['sandbox-docker', 'shell'] })).toBe('all');
    expect(() => bashFor({ allow: ['nope'] })).toThrow('is not registered');
  });
});

const graph = (node: Record<string, unknown>): V3Graph => ({ entry: 'v', nodes: [{ id: 'v', kind: 'agent', backend: 'coding-agent', next: 'done', ...node }] } as unknown as V3Graph);
const run = async (g: V3Graph, agent: CodingAgent, task: Record<string, unknown> = {}) => {
  const session = resilientSession(makeCodingAgentRawSession({ agent, cwd: '/repo', sandbox: { hide: [], keep: [] } }));
  return runGraph3({ graph: g, mode: 'live', live: { session: (req: Record<string, unknown>) => session({ ...req } as never) }, task } as never);
};

describe('coding-agent node through the default session port', () => {
  it('timedOut / activeAtTimeout / infra from the agent pass through as-is; absent when not set', async () => {
    const agent: CodingAgent = { id: 'fake', run: async (): Promise<AgentRunOutput> => ({ status: 'error', body: '', raw: '', bodySource: 'none', execCode: 143, timedOut: true, activeAtTimeout: true, infra: { kind: 'no-reply', detail: 'x' } }) };
    tiers();
    const raw = makeCodingAgentRawSession({ agent, cwd: '/repo', sandbox: { hide: [], keep: [] } });
    const r = await raw({ driver: 'coding-agent', model: 'm' });
    expect(r).toMatchObject({ timedOut: true, activeAtTimeout: true, infra: { kind: 'no-reply' }, execCode: 143 });
    // 接上稳定性层:归为超时未收敛
    const rr = await resilientSession(raw)({ driver: 'coding-agent', chain: ['m'] });
    expect([rr.status, rr.failure, (rr.infra as { kind: string }).kind]).toEqual(['infra', 'timeout', 'nonconverged']);
    const plain = await makeCodingAgentRawSession({ agent: fake(['ok']).agent, cwd: '/repo', sandbox: { hide: [], keep: [] } })({ driver: 'coding-agent', model: 'm' });
    expect('activeAtTimeout' in plain).toBe(false); expect('timedOut' in plain).toBe(false);
  });
  it('prompt / system / skills are handed to the agent as-is; permissions follow policy.capabilities; a JSON parse failure re-asks once in the same session', async () => {
    tiers();
    const { agent, seen } = fake(['verification done, see the conclusion above', 'sure {"verdict": "fail", "reason": "x"} that is all']);
    const g = graph({ prompt: { template: 'Verify {{issue}}', system: 'You are the verifier' }, inputs: { issue: 'task.problem' },
      policy: { capabilities: { exec: { allow: ['sandbox-docker'] } } }, output: { parser: 'registry://parser/last-json-object', retries: 1 } });
    const r = await run(g, agent, { problem: 'P-1' });
    expect(r.exit.kind).toBe('done');
    expect(seen[0]!.query).toBe('Verify P-1');
    expect(seen[0]!.appendSystemPrompt).toBe('You are the verifier');
    expect(seen[0]!.bash).toEqual(['evo-docker']);
    expect(seen[0]!.readOnly).toBe(false);
    expect(seen[0]!.cwd).toBe('/repo');
    expect(seen[1]!.query).toBe(FORMAT_FIX_PROMPT_JSON);
    expect(seen[1]!.conversationId).toBe('conv-1');
    const v = r.vars.v as { status: string; parsed: { verdict: string }; formatRetries: number };
    expect([v.status, v.parsed.verdict, v.formatRetries]).toEqual(['ok', 'fail', 1]);
  });
  it('still unparseable after re-asks are used up → parse-error', async () => {
    tiers();
    const { agent } = fake(['no json here', 'still none']);
    const r = await run(graph({ prompt: { template: 'x' }, output: { parser: 'registry://parser/last-json-object', retries: 1 } }), agent);
    expect((r.vars.v as { status: string }).status).toBe('parse-error');
  });
  it('read-only node: readOnly + no Bash; network=false → web tools disabled', async () => {
    tiers();
    const { agent, seen } = fake(['{"rule":"r"}']);
    await run(graph({ prompt: { template: 'x' }, policy: { capabilities: { readOnly: true, network: false } }, output: { parser: 'registry://parser/last-json-object' } }), agent);
    expect([seen[0]!.readOnly, seen[0]!.bash, seen[0]!.webTools]).toEqual([true, 'none', false]);
  });
  it('a refusal is retried on the same model by the resilience layer, not counted as a format re-ask', async () => {
    tiers();
    const { agent, seen } = fake(['<<<REFUSED>>>', '{"ok":1}']);
    const r = await run(graph({ prompt: { template: 'x' }, models: { chain: ['m1'] }, output: { parser: 'json', retries: 0 } }), agent);
    expect(seen.length).toBe(2);
    expect((r.vars.v as { status: string; formatRetries: number }).status).toBe('ok');
    expect((r.vars.v as { formatRetries: number }).formatRetries).toBe(0);
  });
});
