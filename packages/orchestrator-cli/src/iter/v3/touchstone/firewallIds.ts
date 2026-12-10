// 防火墙测试用的 holdout 题号(test33 / val12)从哪来:EVO_FIREWALL_IDS(冒号分隔的文件)→ iters/v3/seed/splits/<name>(随仓库发布)。
// 找不到时调用方应明确 skip 并说明,不能静默通过。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FIREWALL_ID_FILES = ['test33_ids.txt', 'val12_ids.txt'] as const;

export function firewallIdFiles(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = (env.EVO_FIREWALL_IDS ?? '').split(':').filter(Boolean);
  if (fromEnv.length) return fromEnv.filter((f) => existsSync(f));
  const dir = join(repoRoot, 'iters/v3/seed/splits');
  return FIREWALL_ID_FILES.map((f) => join(dir, f)).filter((f) => existsSync(f));
}

export function readFirewallIds(files: string[]): string[] {
  return [...new Set(files.flatMap((f) => readFileSync(f, 'utf8').split('\n').map((x) => x.trim()).filter(Boolean)))];
}
