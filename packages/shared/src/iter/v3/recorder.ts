// 录制 / 回放:五类外部输入在端口上录;回放时按(路径, 端口, 序号)注入,并做"调用前比对"。
import type { Ports, LlmRequest, LlmResponse } from './runtime.js';

export type PortKind = 'llm' | 'session' | 'exec' | 'random' | 'clock' | 'order';
export interface RecEvent { path: string; port: PortKind; seq: number; name?: string; request?: unknown; response: unknown; /** 后端抛错时的消息:回放时按同一消息抛出 */ error?: string }
export interface Divergence { path: string; port: PortKind; seq: number; kind: 'request-mismatch' | 'dist-mismatch' | 'missing' | 'extra'; detail?: unknown }

/** 真实后端:由宿主注入(OneAPI、coding agent 驱动、exec 驱动)。 */
export interface LiveBackends {
  llm(req: LlmRequest): Promise<LlmResponse>;
  session?(req: { driver: string; [k: string]: unknown }): Promise<unknown>;
  exec?(kind: string, req: unknown): Promise<unknown>;
  now?(): number;
}

const stable = (x: unknown): string => JSON.stringify(sortKeys(x));
/** 录制时立刻拍快照:后端可能原地改请求对象(如段执行改 PipeState),之后的运行也可能改响应对象;录下的必须是调用那一刻的值。 */
/** live 调用:后端抛错也录下(消息),再原样抛出——崩溃同样是外部结果,回放要能复现。 */
async function callRec<T>(tape: Tape, base: Omit<RecEvent, 'response'>, fn: () => Promise<T>): Promise<T> {
  let res: T;
  try { res = await fn(); } catch (err) { tape.record({ ...base, response: null, error: String(err instanceof Error ? err.message : err) }); throw err; }
  tape.record({ ...base, response: snap(res) });
  return res;
}
const replayed = (e: RecEvent): unknown => { if (e.error !== undefined) throw new Error(e.error); return e.response; };
const snap = <T>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)) as T);
function sortKeys(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(sortKeys);
  if (x && typeof x === 'object') return Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, sortKeys((x as Record<string, unknown>)[k])]));
  return x;
}

export type Mode = 'live' | 'replay';

export class Tape {
  readonly events: RecEvent[] = [];
  readonly divergences: Divergence[] = [];
  private seqs = new Map<string, number>();
  private index = new Map<string, RecEvent>();
  private consumed = new Set<string>();
  constructor(readonly mode: Mode, recorded: RecEvent[] = [], private onEvent?: (e: RecEvent) => void) {
    for (const e of recorded) this.index.set(`${e.path}|${e.port}|${e.seq}`, e);
  }
  nextSeq(path: string, port: PortKind): number {
    const k = `${path}|${port}`; const n = (this.seqs.get(k) ?? 0) + 1; this.seqs.set(k, n); return n;
  }
  dumpSeqs(): Record<string, number> { return Object.fromEntries(this.seqs.entries()); }
  restoreSeqs(s: Record<string, number>): void { this.seqs = new Map(Object.entries(s)); }
  record(e: RecEvent): void { this.events.push(e); this.onEvent?.(e); }
  /** 回放取录下的事件;没有则记 missing。 */
  take(path: string, port: PortKind, seq: number): RecEvent | undefined {
    const k = `${path}|${port}|${seq}`; const e = this.index.get(k);
    if (!e) { this.divergences.push({ path, port, seq, kind: 'missing' }); return undefined; }
    this.consumed.add(k); return e;
  }
  compare(path: string, port: PortKind, seq: number, kind: 'request-mismatch' | 'dist-mismatch', want: unknown, got: unknown): void {
    if (stable(want) !== stable(got)) this.divergences.push({ path, port, seq, kind, detail: { recorded: want, actual: got } });
  }
  /** 回放结束:录了但没用到的事件(iter 少走了步)。 */
  unconsumed(): RecEvent[] { return [...this.index.entries()].filter(([k]) => !this.consumed.has(k)).map(([, e]) => e); }
}

/** 为某个节点路径造端口。live:真调用并录;replay:注入录下的结果并比对请求 / 分布。 */
/**
 * replayLocal:回放时没有录制的 file: runner 调用(派生 / 变异 iter 新加的节点)在本地跑并录下。
 * file: runner 是隔离环境里的纯计算(拿不到端口、断网),本地重跑不碰外部世界;缺录制仍记一条 missing 分歧。
 */
export function makePorts(path: string, tape: Tape, live: LiveBackends | undefined, replayLocal?: { fileRunner?: (req: unknown) => Promise<unknown> }): Ports {
  const replay = tape.mode === 'replay';
  const need = <T>(x: T | undefined, what: string): T => { if (x === undefined) throw new Error(`live mode is missing a backend: ${what}`); return x; };
  return {
    async llm(req) {
      const seq = tape.nextSeq(path, 'llm');
      if (replay) {
        const e = tape.take(path, 'llm', seq);
        if (!e) throw new Error(`replay is missing a recording: ${path} llm#${seq}`);
        tape.compare(path, 'llm', seq, 'request-mismatch', e.request, reqKey(req));
        tape.record({ ...e });
        return replayed(e) as LlmResponse;
      }
      return callRec(tape, { path, port: 'llm', seq, request: snap(reqKey(req)) }, () => need(live, 'llm').llm(req));
    },
    async session(req) {
      const seq = tape.nextSeq(path, 'session');
      if (replay) {
        const e = tape.take(path, 'session', seq);
        if (!e) throw new Error(`replay is missing a recording: ${path} session#${seq}`);
        tape.compare(path, 'session', seq, 'request-mismatch', e.request, req);
        tape.record({ ...e }); return replayed(e);
      }
      return callRec(tape, { path, port: 'session', seq, request: snap(req) }, () => need(live?.session, 'session')(req));
    },
    async exec(kind, req) {
      const seq = tape.nextSeq(path, 'exec');
      if (replay) {
        const e = tape.take(path, 'exec', seq);
        if (!e && kind === 'file-runner' && replayLocal?.fileRunner) {
          const run = replayLocal.fileRunner;
          return callRec(tape, { path, port: 'exec', seq, name: kind, request: snap({ kind, req }) }, () => run(req));
        }
        if (!e) throw new Error(`replay is missing a recording: ${path} exec#${seq}`);
        tape.compare(path, 'exec', seq, 'request-mismatch', e.request, { kind, req });
        tape.record({ ...e }); return replayed(e);
      }
      return callRec(tape, { path, port: 'exec', seq, name: kind, request: snap({ kind, req }) }, () => need(live?.exec, 'exec')(kind, req));
    },
    async random(name, dist, draw) {
      const seq = tape.nextSeq(path, 'random');
      if (replay) {
        const e = tape.take(path, 'random', seq);
        if (!e) throw new Error(`replay is missing a recording: ${path} random#${seq}`);
        tape.compare(path, 'random', seq, 'dist-mismatch', e.request, dist);
        tape.record({ ...e }); return replayed(e) as never;
      }
      return callRec(tape, { path, port: 'random', seq, name, request: snap(dist) }, () => Promise.resolve(draw())) as never;
    },
    now() {
      const seq = tape.nextSeq(path, 'clock');
      if (replay) { const e = tape.take(path, 'clock', seq); return (e?.response as number) ?? 0; }
      const t = live?.now ? live.now() : Date.now();
      tape.record({ path, port: 'clock', seq, response: t }); return t;
    },
  };
}

/** 请求里参与比对的部分(模型 + 消息 + 采样参数 + 工具);回退链与超时不参与。 */
export function reqKey(r: LlmRequest): unknown {
  return { model: r.model, messages: r.messages, temperature: r.temperature ?? null, maxTokens: r.maxTokens ?? null, tools: r.tools ?? [] };
}
