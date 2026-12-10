// chat-before-run:提交描述后先判"任务明确可直接开跑"还是"还需要和人对话"。
// 只放纯函数(提示词、解析);调用底座在 report-console/src/draft.ts。
import { extractJson } from '../util/extractJson.js';

export interface TriageVerdict {
  verdict: 'ready' | 'explore';
  kind: 'bug' | 'feature' | 'question';
  reason: string;
  missing: string[];
}

export const TRIAGE_RULES = [
  'You are the task triager for Assayer. The user has just submitted a description and wants the automated repair / development pipeline to work on the repository in the current directory.',
  'Once the pipeline starts it will locate the code from the description, write acceptance criteria, edit code, test and review; one round takes tens of minutes. If the description is unclear it will waste a round and then stop to wait for a human.',
  'Your job: read the description and, when necessary, look at the repository (read-only, do not modify files, conclude within a few minutes), then decide whether to start right away or to have the user clarify the goal with the analysis agent first.',
  '## Criteria',
  '- **ready (start right away)**: it is clear what behaviour should change and what counts as done.',
  '  - bug: there is a symptom (error / wrong output / reproduction steps) and an expected behaviour, and the corresponding place can be found in the code;',
  '  - new feature: there is a clear new behaviour (interface, parameters, output) from which at least one verifiable acceptance criterion can be derived.',
  '- **explore (talk first)**:',
  '  - it is only a question or a request to understand the code ("how does this repo do X", "help me analyse what is missing");',
  '  - the description is too vague to find a foothold ("optimise performance", "something seems wrong with the cookie part");',
  '  - the key behaviour admits two or more plausible interpretations with different outcomes.',
  '- When in doubt choose explore: one more round of conversation costs far less than a wasted pipeline round.',
  '## Output',
  'First explain the reason in one or two sentences, then output exactly one json code block:',
  '```json',
  JSON.stringify({
    verdict: 'ready|explore',
    kind: 'bug|feature|question',
    reason: 'one-sentence reason: why it can / cannot start right away',
    missing: ['for explore: what information is still missing (phrased as questions that can be asked of the user directly)'],
  }, null, 2),
  '```',
].join('\n');

export function triageQuery(text: string): string {
  return `${TRIAGE_RULES}\n\n## User description\n${text.slice(0, 8000)}`;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** 解析分诊回复;取最后一个 json 块,verdict 不合法返回 null(调用方按 ready 处理) */
export function parseTriage(raw: string): TriageVerdict | null {
  const fences = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1] ?? '');
  const j = fences.length ? extractJson<Record<string, unknown>>(`\`\`\`json\n${fences[fences.length - 1]}\n\`\`\``) : extractJson<Record<string, unknown>>(raw);
  if (!j || typeof j !== 'object') return null;
  const verdict = str(j.verdict);
  if (verdict !== 'ready' && verdict !== 'explore') return null;
  const kind = str(j.kind);
  return {
    verdict,
    kind: kind === 'bug' || kind === 'feature' ? kind : 'question',
    reason: str(j.reason).slice(0, 600),
    missing: Array.isArray(j.missing) ? j.missing.map(str).filter(Boolean).slice(0, 8).map((x) => x.slice(0, 300)) : [],
  };
}
