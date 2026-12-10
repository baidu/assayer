import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inRunScope, runEnv, declaredSwitches } from './runSwitches.js';

// 运行时配置:从仓库根的 .env 加载(只填 process.env 里尚未设置的键,真实环境变量优先),幂等,只加载一次。
let dotenvLoaded = false;
function repoRootFrom(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 10; i++) {
    try { readFileSync(join(dir, '.env'), 'utf8'); return dir; } catch { /* keep walking */ }
    try { readFileSync(join(dir, '.git', 'config'), 'utf8'); return dir; } catch { /* keep walking */ }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function loadDotenvOnce(): void {
  if (dotenvLoaded) return;
  dotenvLoaded = true;
  const root = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
  if (!root) return;
  let text: string;
  try { text = readFileSync(join(root, '.env'), 'utf8'); } catch { return; }
  for (const [key, val] of Object.entries(parseDotenv(text))) {
    if (process.env[key] === undefined || process.env[key] === '') process.env[key] = val;
  }
}

/**
 * Parse `.env` text into key/value pairs. Accepts `KEY=value` and `export KEY=value`; a quoted value ends at
 * its closing quote and an unquoted value ends before ` #`, so a trailing comment on the same line (as in
 * `.env.example`) is not part of the value. A later assignment of the same key wins.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    const key = m[1];
    if (!key) continue;
    let val = (m[2] ?? '').trim();
    const quote = val[0];
    const close = quote === '"' || quote === "'" ? val.indexOf(quote, 1) : -1;
    if (close > 0) val = val.slice(1, close);
    else val = val.replace(/\s+#.*$/, '');
    out[key] = val;
  }
  return out;
}

// 隔离命名空间:同机多实例用不同 NS,容器名 / 沙箱目录全带 NS 前缀,互不冲突。默认取仓库父目录名;可用 EVO_NS 覆盖。
function sanitizeNs(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'shared';
}
let nsCache: string | null = null;
function deriveNamespace(): string {
  if (nsCache) return nsCache;
  const root = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
  if (root) {
    try {
      const gitcfg = readFileSync(join(root, '.git', 'config'), 'utf8');
      const email = gitcfg.match(/\bemail\s*=\s*([^@\s]+)@/);
      if (email?.[1]) return (nsCache = sanitizeNs(email[1]));
    } catch { /* fall through */ }
    return (nsCache = sanitizeNs(basename(dirname(root))));
  }
  return (nsCache = 'shared');
}

/** 经 loadEnv() 校验与派生的键;其余运行开关由各处直接读 process.env。 */
const EnvSchema = z.object({
  EVO_NS: z.string().default('shared'),
  ARCHIVE_ROOT: z.string(),              // 运行产物根目录(默认 <repo>/archive)
  EVO_REPOS_ROOT: z.string(),            // 目标仓存储根(默认 <repo>/repos)
  ONEAPI_API_KEY: z.string().default(''),   // LLM 网关 key
  ONEAPI_BASE_URL: z.string().default('http://127.0.0.1:8000/v1'),   // LLM 网关地址(OpenAI 兼容);.env 里设为你的网关
  MAIN_MODEL: z.string().default(''),     // 主模型名(须与网关模型列表一致);.env 里必设
  CROSS_MODEL: z.string().default(''),    // 复核 / 交叉模型名(空 = 用 MAIN_MODEL)
  MODEL_FALLBACK_CHAIN: z.string().default(''),  // 主模型拥挤时的兜底链(逗号分隔)
  CODING_AGENT: z.enum(['codex', 'claude-code']).default('codex'),
});
export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  loadDotenvOnce();
  const repoRoot = repoRootFrom(dirname(fileURLToPath(import.meta.url))) ?? process.cwd();
  const ns = sanitizeNs(process.env.EVO_NS && process.env.EVO_NS !== 'shared' ? process.env.EVO_NS : deriveNamespace());
  const def = (k: string, v: string): void => { if (process.env[k] === undefined || process.env[k] === '') process.env[k] = v; };
  def('EVO_NS', ns);
  def('ARCHIVE_ROOT', join(repoRoot, 'archive'));
  def('EVO_REPOS_ROOT', join(repoRoot, 'repos'));
  if (inRunScope()) {
    const declared = declaredSwitches();
    const src = source === process.env ? {} : Object.fromEntries(Object.entries(source).filter(([k]) => !declared.has(k)));
    return EnvSchema.parse({ ...src, ...runEnv() });
  }
  return EnvSchema.parse({ ...source, ...process.env });
}
