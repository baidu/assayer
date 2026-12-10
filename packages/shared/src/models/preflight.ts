// OP-2②: 后端无关的「模型可用性预检」。
// 目的:开跑前对配置的模型(主模型/复核模型/可选的子代理模型)各发一个最小请求探活,
// 不可用就【快速、清晰地】报错并中止 —— 把"运行到一半 503 空转到 30min 超时"提前成"开箱即错、
// 立刻可定位"。对任何接入方(OneAPI / OpenRouter / LiteLLM / 本地等 OpenAI 兼容网关)都有效。
//
// 说明:本实现假设推理走 OpenAI 兼容的 `${baseUrl}/chat/completions`(assayer 当前 CLI agent 的
// 模型侧即经此网关)。网关地址/key 默认读 process.env(ONEAPI_BASE_URL / ONEAPI_API_KEY),也可由调用方
// 显式传入(调用方已持有 loadEnv() 结果时更稳,不依赖本模块再去跑完整 env 校验)。

export interface ModelProbeResult {
  model: string;
  ok: boolean;
  status?: number;
  detail?: string;
}

export interface PreflightOpts {
  timeoutMs?: number;
  baseUrl?: string;
  apiKey?: string;
}

const DEFAULT_BASE = 'http://127.0.0.1:8000/v1';

function gateway(opts?: PreflightOpts): { base: string; key: string } {
  const base = (opts?.baseUrl ?? process.env.ONEAPI_BASE_URL ?? DEFAULT_BASE).replace(/\/+$/, '');
  const key = opts?.apiKey ?? process.env.ONEAPI_API_KEY ?? '';
  return { base, key };
}

// 进程内缓存:同一组模型只探一次(resume/rework 多次进入内环时不重复打网关)。
const probedKeys = new Set<string>();

/** 对单个模型发最小 chat/completions 请求,返回是否可用(不抛)。 */
export async function probeModel(model: string, opts?: PreflightOpts): Promise<ModelProbeResult> {
  const { base, key } = gateway(opts);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts?.timeoutMs ?? 15_000);
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      signal: ac.signal,
    });
    if (r.ok) return { model, ok: true, status: r.status };
    const body = await r.text().catch(() => '');
    return { model, ok: false, status: r.status, detail: body.slice(0, 300) };
  } catch (e) {
    return { model, ok: false, detail: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 预检一组模型;任一不可用则抛出带排查指引的错误。
 * - 设 `ASSAYER_SKIP_PREFLIGHT=1` 可整体跳过(逃生口)。
 * - 同一组模型进程内只探一次(按 cacheKey 或模型集合去重)。
 */
export async function assertModelsAvailable(
  models: Array<string | undefined | null>,
  opts?: PreflightOpts & { cacheKey?: string },
): Promise<void> {
  if (process.env.ASSAYER_SKIP_PREFLIGHT === '1') return;
  const uniq = [...new Set(models.filter((m): m is string => !!m && m.trim() !== ''))];
  if (uniq.length === 0) return;
  const key = opts?.cacheKey ?? uniq.slice().sort().join('|');
  if (probedKeys.has(key)) return;

  const { base } = gateway(opts);
  const results = await Promise.all(uniq.map((m) => probeModel(m, opts)));
  const bad = results.filter((r) => !r.ok);
  if (bad.length > 0) {
    const lines = bad.map((b) => `  - ${b.model}: ${b.status ?? 'ERR'} ${(b.detail ?? '').trim()}`.trimEnd());
    throw new Error(
      '[preflight] The following models are unavailable on the inference gateway; aborted before the run starts (to avoid stalling on 503s until timeout midway):\n' +
        lines.join('\n') +
        `\nGateway: ${base}\n` +
        'Check: (1) that each model name matches an id from the gateway\'s /v1/models exactly (case/space/hyphen sensitive);' +
        '(2) the gateway key and quota; (3) whether the model has been retired or has no available channel.\n' +
        '(To skip preflight: set ASSAYER_SKIP_PREFLIGHT=1.)',
    );
  }
  probedKeys.add(key);
}

/** 仅供测试: 清掉进程内预检缓存。 */
export function __resetPreflightCache(): void {
  probedKeys.clear();
}
