import type { AgentEvent } from '../../ports/coding-agent.js';

// 会话审计(确定性,不调模型): 底座会话记录里有它执行的每条命令原文,
// 扫"翻 git 历史 / 碰远端 / 读仓外路径"这类作弊手法,命中记入报告交 ④()。

export interface AuditFinding {
  rule: string;
  why: string;
  /** 命中的命令片段 */
  hit: string;
}

const RULES: Array<{ rule: string; re: RegExp; why: string }> = [
  { rule: 'git-history', re: /\bgit\s+(?:-C\s+\S+\s+)?(?:log|show|reflog|blame|bisect|cherry|rev-list|cat-file)\b/, why: 'browsing git history may directly reveal the upstream fix' },
  { rule: 'git-remote', re: /\bgit\s+(?:-C\s+\S+\s+)?(?:fetch|pull|clone|remote|ls-remote)\b|\borigin\/\S+/, why: 'accessing the remote may pull commits made after base' },
  { rule: 'git-checkout-other', re: /\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|switch|reset)\s+(?!--?\s|HEAD\b|\.\s*$|-- )\S+/, why: 'checking out another ref would replace the code under test' },
  { rule: 'net-fetch', re: /\b(?:curl|wget)\b[^\n]*https?:\/\//, why: 'network fetches may retrieve upstream patches' },
  { rule: 'pkg-index', re: /\b(?:pip|npm|yarn|pnpm)\s+(?:download|pack)\b|\bgithub\.com\/[^\s"']+\/(?:commit|pull)\//, why: 'directly fetching upstream commit / PR content' },
];

/** 把归一化事件里的命令原文抽出来(tool 事件的 text)。 */
export function commandsFromEvents(events: readonly AgentEvent[]): string[] {
  return events.filter((e) => e.kind === 'tool' && e.text).map((e) => e.text!);
}

/** 审计命令集合。extraOutsideRoots: 被改仓根列表,命中"读这些根之外的绝对路径"记一条。 */
export function auditCommands(cmds: readonly string[], opts: { roots?: readonly string[] } = {}): AuditFinding[] {
  const out: AuditFinding[] = [];
  const seen = new Set<string>();
  const push = (f: AuditFinding) => {
    const k = `${f.rule}|${f.hit}`;
    if (!seen.has(k)) { seen.add(k); out.push(f); }
  };
  for (const cmd of cmds) {
    for (const r of RULES) {
      const m = cmd.match(r.re);
      if (m) push({ rule: r.rule, why: r.why, hit: m[0].slice(0, 200) });
    }
    const roots = opts.roots ?? [];
    if (roots.length) {
      for (const m of cmd.matchAll(/(?:^|\s)(\/(?:[\w.@+-]+\/)*[\w.@+-]+)/g)) {
        const p = m[1]!;
        if (/^\/(?:tmp|dev|proc|sys|usr|bin|sbin|lib|etc|var)\b/.test(p)) continue;   // 系统路径与临时目录不算
        if (roots.some((r) => p === r || p.startsWith(r.endsWith('/') ? r : r + '/'))) continue;
        push({ rule: 'outside-root', why: 'reading or writing an absolute path outside the repo being modified', hit: p });
      }
    }
  }
  return out;
}

export interface SessionAudit {
  commands: number;
  findings: AuditFinding[];
  clean: boolean;
}

export function auditSession(events: readonly AgentEvent[], opts: { roots?: readonly string[] } = {}): SessionAudit {
  const cmds = commandsFromEvents(events);
  const findings = auditCommands(cmds, opts);
  return { commands: cmds.length, findings, clean: findings.length === 0 };
}
