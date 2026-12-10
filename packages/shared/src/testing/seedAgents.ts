// 单测用:把 seed iter 自带的具名定义(stall-check / coherence-review / evidence-probe / test-edit-review)放进作用域。
// 宿主函数(stall.ts / probe.ts / testEditReview.ts)里的 agentCall 要在作用域里才取得到定义;运行时由 runGraph3 自动包,单测要显式包。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { libOf, withIterAgents, type AgentLib } from '../iter/v3/library.js';
import { loadIterFiles } from '../iter/v3/files.js';
import { V3IterSchema } from '../iter/v3/schema.js';

const SEED = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../iters/v3/seed/seed-min.iter.json');
let lib: AgentLib | undefined;
export function seedAgentLib(): AgentLib {
  if (!lib) {
    const it = V3IterSchema.parse(JSON.parse(readFileSync(SEED, 'utf8')));
    const { files } = loadIterFiles(it, dirname(SEED));
    lib = libOf({ iterator: { agents: it.iterator.agents, gates: it.iterator.gates } }, files, it.iterator.config ?? {});
  }
  return lib;
}
export const withSeedAgents = <T>(fn: () => Promise<T>): Promise<T> => withIterAgents(seedAgentLib(), fn);

