// 进化器 runner:单步、副作用只走 ports.exec,宿主实现见 makeTouchstoneExec(状态在 state.ts)。
import { iterV3 } from '@assayer/shared';
import type { TouchstoneState } from './state.js';

let done = false;
export function registerTouchstoneRunners(): void {
  if (done) return; done = true;
  const { registerRun } = iterV3;
  const ex = (kind: string, cat: 'exec' | 'score' | 'operator' = 'exec') => ({ category: cat, version: '1',
    run: async (i: Record<string, unknown>, ctx: iterV3.NodeCtx) => ctx.ports.exec(`evo.${kind}`, { ...i, ...ctx.config }) as Promise<Record<string, unknown>> });
  registerRun('registry://evo/init', ex('init'));
  registerRun('registry://evo/workspace', ex('workspace'));
  registerRun('registry://evo/materialize', ex('materialize'));
  registerRun('registry://evo/lint', ex('lint'));
  registerRun('registry://evo/eval', ex('evaluate', 'score'));
  registerRun('registry://evo/recheck', ex('recheck', 'score'));
  registerRun('registry://evo/validate', ex('validate', 'score'));
  registerRun('registry://evo/precheck', ex('precheck', 'score'));
  registerRun('registry://evo/goldaudit', ex('goldaudit', 'score'));
  registerRun('registry://evo/badaudit', ex('badaudit', 'score'));
  registerRun('registry://evo/respond', ex('respond'));
  registerRun('registry://evo/admit', ex('admit'));
  registerRun('registry://evo/cooldown', ex('cooldown'));
  registerRun('registry://evo/final', ex('final', 'score'));
}

const str = (x: unknown): string | undefined => (typeof x === 'string' && x ? x : undefined);

/** 进化器宿主的 exec 处理器。 */
export function makeTouchstoneExec(st: TouchstoneState): (kind: string, req: unknown) => Promise<unknown> {
  return async (kind, req) => {
    const r = (req ?? {}) as Record<string, unknown>;
    switch (kind) {
      case 'evo.init': return { status: 'ok', ...st.init() };
      case 'evo.workspace': return { status: 'ok', ...st.workspace() };
      case 'evo.materialize': return st.materialize(String(r.gen), str(r.parent) ?? String(r.defaultParent));
      case 'evo.lint': return st.lint(String(r.gen), { changedPaths: r.changedPaths as string[] | undefined, changedFiles: r.changedFiles as string[] | undefined });
      case 'evo.evaluate': return st.evaluate(String(r.gen), { ...(str(r.suite) ? { suite: String(r.suite) } : {}), ...(str(r.parent) ? { parent: String(r.parent) } : {}) });
      case 'evo.recheck': return st.recheck(String(r.gen), (r.request ?? undefined) as { ids?: string[]; k?: number } | undefined);
      case 'evo.validate': return st.validate(String(r.gen), Number(r.k ?? 1), str(r.retest) ? { retest: String(r.retest) } : undefined);
      case 'evo.precheck': return st.precheck(String(r.gen), (r.request ?? undefined) as { gen?: unknown; ids?: unknown; k?: unknown } | undefined);
      case 'evo.goldaudit': return st.goldAudit(String(r.gen), (r.request ?? undefined) as { ids?: unknown; tests?: unknown } | undefined);
      case 'evo.badaudit': return st.badAudit(String(r.gen), str(r.parent) ?? String(r.defaultParent));
      case 'evo.respond': return st.respond(String(r.gen), (r.proposal ?? undefined) as Record<string, unknown> | undefined);
      case 'evo.admit': return st.admit({ gen: String(r.gen), ...(str(r.parent) ? { parent: String(r.parent) } : {}), status: r.status === 'rejected' ? 'rejected' : 'evaluated',
        ...(r.reason !== undefined ? { reason: String(typeof r.reason === 'string' ? r.reason : JSON.stringify(r.reason)) } : {}), ...(r.proposal !== undefined ? { proposal: r.proposal } : {}),
        ...(str(r.iterHash) ? { iterHash: String(r.iterHash) } : {}), ...(r.goldAudit !== undefined ? { goldAudit: r.goldAudit } : {}), ...(r.badAudit !== undefined ? { badAudit: r.badAudit } : {}),
        ...(Array.isArray(r.changedPaths) ? { changedPaths: r.changedPaths as string[] } : {}), ...(Array.isArray(r.changedFiles) ? { changedFiles: r.changedFiles as string[] } : {}) });
      case 'evo.final': return st.final(Number(r.k ?? 3));
      // 提议撞上网关故障(status=infra):先等一阵再回提议,不直接把这一代记成拒绝(网关故障是环境问题,不是进化问题)
      case 'evo.cooldown': {
        const sec = Math.max(0, Number(process.env.EVO_INFRA_COOLDOWN_S ?? 600) || 0);
        console.error(`[touchstone] ${String(r.gen)} proposal hit an infrastructure failure, retrying after a ${sec}s cooldown: ${JSON.stringify(r.failure ?? null).slice(0, 200)}`);
        if (sec) await new Promise((res) => setTimeout(res, sec * 1000));
        return { status: 'ok', waitedSec: sec };
      }
      default: throw new Error(`Evolver host has no exec handler: ${kind}`);
    }
  };
}
