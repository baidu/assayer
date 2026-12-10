// 控制台配置:路径类全部沿用 loadEnv() 的派生结果(ARCHIVE_ROOT 等),只额外读监听地址。
// 默认只绑 127.0.0.1:本控制台【无鉴权】,要给同事看必须显式设 EVO_CONSOLE_HOST=0.0.0.0。
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '@assayer/shared';

/** 可选的执行底座(id 即 .env CODING_AGENT / 项目设置里的取值);项目表单与决策工位据此校验、下拉 */
export const CODING_AGENTS = [
    { id: 'codex', label: 'Codex', note: 'can compile and run tests inside the sandbox' },
    { id: 'claude-code', label: 'Claude Code', note: 'non-interactive mode edits files only; build and test are run by the pipeline' },
] as const;

export interface ConsoleConfig {
  host: string;
  port: number;
  exposed: boolean;          // 非 loopback 监听 = 暴露到网络(页面与启动日志都要告警)
  archiveRoot: string;       // $ARCHIVE_ROOT
  analysisRoot: string;      // $ARCHIVE_ROOT/analysis(① 的运行目录:文件预览 kind=analysis、日志 tail)
  requestsRoot: string;      // $ARCHIVE_ROOT/requests(任务请求体)
  repoRoot: string;          // 仓库根(spawn 子进程的 cwd)
  webDistDir: string;        // React SPA 构建产物
  ns: string;
  /** 执行底座的默认值(.env CODING_AGENT);项目设置与决策工位默认沿用 */
  codingAgent: 'codex' | 'claude-code';
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function loadConsoleConfig(): ConsoleConfig {
  const env = loadEnv();
  // 监听地址不经 loadEnv() 校验:直接读 process.env,缺省 127.0.0.1:8610
  const host = process.env.EVO_CONSOLE_HOST?.trim() || '127.0.0.1';
  const parsedPort = Number.parseInt(process.env.EVO_CONSOLE_PORT ?? '', 10);
  const here = dirname(fileURLToPath(import.meta.url));            // packages/report-console/src
  const pkgRoot = resolve(here, '..');
  const repoRoot = resolve(pkgRoot, '..', '..');
  return {
    host,
    port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 8610,
    exposed: !LOOPBACK.has(host),
    archiveRoot: env.ARCHIVE_ROOT,
    analysisRoot: join(env.ARCHIVE_ROOT, 'analysis'),
    requestsRoot: join(env.ARCHIVE_ROOT, 'requests'),
    repoRoot,
    webDistDir: join(repoRoot, 'packages', 'console-web', 'dist'),
    ns: env.EVO_NS,
    codingAgent: env.CODING_AGENT,
  };
}
