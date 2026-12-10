// 模型探测:列网关模型,并探哪些能读图。
//   evo iter models [--vision] [--json]      /  控制台 GET /api/iter/models
// 看图探测 = 用一张 16×16 的小图逐个问 /chat/completions(max_tokens 1):400 unsupported modality → 只文本;5xx / 无渠道 → 不可用。
// 对话 agent 据此回填模型字段(use iter 的 model、进化器的 resumerModel / seedModel / judgeModel);结果缓存 10 分钟。
import { loadEnv } from '@assayer/shared';

export type VisionKind = 'vision' | 'text' | 'unavailable' | 'unknown';
export interface ModelInfo { id: string; vision: VisionKind; detail?: string; ms?: number }

export interface ProbeDeps {
  fetch?: typeof fetch;
  now?: () => number;
  concurrency?: number;
  timeoutMs?: number;
  /** 测试注入:跳过真实 PIL,直接给小图的 base64 */
  tinyImage?: string;
}

const CACHE_MS = 10 * 60_000;
let cache: { at: number; models: ModelInfo[] } | null = null;

/** 16×16 红色 PNG(PIL 生成;没有 PIL 就用内置的 1×1 PNG)。 */
function tinyPngB64(): string {
  // 1×1 红色像素 PNG(标准字节),足够触发"模型是否收图"的判断
  return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
}

const authHeaders = (env: Record<string, string | undefined>): Record<string, string> => ({ Authorization: `Bearer ${env.ONEAPI_API_KEY ?? ''}`, 'content-type': 'application/json' });

export async function listGatewayModels(deps: ProbeDeps = {}): Promise<string[]> {
  const env = loadEnv() as unknown as Record<string, string | undefined>;
  const base = env.ONEAPI_BASE_URL?.replace(/\/$/, '');
  if (!base) throw new Error('ONEAPI_BASE_URL (gateway address) is not set');
  const f = deps.fetch ?? fetch;
  const r = await f(`${base}/models`, { headers: { Authorization: `Bearer ${env.ONEAPI_API_KEY ?? ''}` } });
  if (!r.ok) throw new Error(`Gateway /models returned ${r.status}`);
  const d = await r.json() as { data?: Array<{ id: string }> };
  return (d.data ?? []).map((m) => m.id).filter(Boolean).sort();
}

/** 一个模型能不能收图:发 1 个 token 的带图请求。常见网关回法各自归类;max_tokens 不认就换 max_completion_tokens 重试,超时重试一次(更长)。 */
export async function probeVisionOne(model: string, deps: ProbeDeps = {}): Promise<ModelInfo> {
  const env = loadEnv() as unknown as Record<string, string | undefined>;
  const base = env.ONEAPI_BASE_URL?.replace(/\/$/, '');
  if (!base) throw new Error('ONEAPI_BASE_URL (gateway address) is not set');
  const f = deps.fetch ?? fetch;
  const t0 = Date.now();
  const attempt = async (tokParam: 'max_tokens' | 'max_completion_tokens', timeoutMs: number): Promise<{ status: number; msg: string; timedOut: boolean }> => {
    try {
      const ac = AbortSignal.timeout(timeoutMs);
      const r = await f(`${base}/chat/completions`, { method: 'POST', headers: authHeaders(env), signal: ac,
        body: JSON.stringify({ model, [tokParam]: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'image' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${deps.tinyImage ?? tinyPngB64()}` } }] }] }) });
      const text = await r.text();
      let msg = text.slice(0, 200);
      try { const j = JSON.parse(text) as { error?: { message?: string }; choices?: unknown[] }; msg = j.error?.message ?? (j.choices ? '' : text.slice(0, 200)); } catch { /* 非 JSON */ }
      return { status: r.status, msg, timedOut: false };
    } catch (e) { return { status: 0, msg: (e instanceof Error ? e.message : String(e)), timedOut: /abort|timeout/i.test(String(e)) }; }
  };
  const timeout = deps.timeoutMs ?? 30_000;
  let r = await attempt('max_tokens', timeout);
  if (r.timedOut) r = await attempt('max_tokens', timeout);   // 超时重试一次(同时长):网关偶发慢 
  else if (r.status === 400 && /max_completion_tokens/.test(r.msg)) r = await attempt('max_completion_tokens', timeout);
  const kind: VisionKind = r.timedOut ? 'unknown'
    : r.status === 200 ? 'vision'
    : /unsupported_input_modality|only supports text|image_url is only supported|not support.*image|image.*not support|invalid content type/i.test(r.msg) ? 'text'
    : r.status >= 500 || /无可用渠道|no channel|unavailable|饱和|负载/i.test(r.msg) ? 'unavailable'
    : 'unknown';
  return { id: model, vision: kind, ...(r.msg ? { detail: r.msg.replace(/\s+/g, ' ').replace(/\s*\(request id:.*?\)\s*/g, '').slice(0, 120) } : {}), ms: Date.now() - t0 };
}

/** 全部模型 + 看图分类(缓存 10 分钟;--vision 才探,否则 vision=unknown)。 */
export async function probeModels(o: { vision?: boolean; refresh?: boolean } = {}, deps: ProbeDeps = {}): Promise<ModelInfo[]> {
  const now = deps.now ?? Date.now;
  if (!o.refresh && cache && now() - cache.at < CACHE_MS && (!o.vision || cache.models.some((m) => m.vision !== 'unknown'))) return cache.models;
  const ids = await listGatewayModels(deps);
  let models: ModelInfo[] = ids.map((id) => ({ id, vision: 'unknown' }));
  if (o.vision) {
    const conc = deps.concurrency ?? 4;
    const out: ModelInfo[] = new Array(ids.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(conc, ids.length) }, async () => {
      for (;;) { const i = next++; if (i >= ids.length) return; out[i] = await probeVisionOne(ids[i]!, deps); }
    }));
    models = out;
  }
  cache = { at: now(), models };
  return models;
}

export function renderModels(models: ModelInfo[]): string {
  const g = (k: VisionKind): string[] => models.filter((m) => m.vision === k).map((m) => m.id);
  const lines = [`${models.length} models in total`];
  const v = g('vision'); const t = g('text'); const u = g('unavailable'); const unk = g('unknown');
  if (v.length) lines.push(`Vision: ${v.join(' / ')}`);
  if (t.length) lines.push(`Text only: ${t.join(' / ')}`);
  if (u.length) lines.push(`Unavailable (no channel / error): ${u.join(' / ')}`);
  if (unk.length) lines.push(`Not probed: ${unk.join(' / ')} (add --vision to probe vision support)`);
  return lines.join('\n');
}
