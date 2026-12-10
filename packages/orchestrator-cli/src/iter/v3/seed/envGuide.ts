//环境指引注入。EVO_ENV_GUIDE=<文件>:宿主把文件内容作为系统提示附到每次 agent 会话上;
import { readFileSync } from 'node:fs';
// 只讲环境事实(能跑什么、镜像在哪、怎么挂载),不讲策略;对所有代一致、不可进化。没设环境变量就不注入。

/** 读指引文件:不存在 / 空 → undefined(不注入)。 */
export function loadEnvGuide(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const t = readFileSync(file, 'utf8').trim();
    return t || undefined;
  } catch { return undefined; }
}

/** 给会话端口包一层:把指引接到 appendSystemPrompt 后面(已有的保留)。guide 为空时原样返回。 */
export function withEnvGuide<S extends (req: never) => Promise<unknown>>(s: S, guide: string | undefined): S {
  if (!guide) return s;
  const wrapped = (async (req: Record<string, unknown> | undefined) => {
    const prev = typeof req?.appendSystemPrompt === 'string' ? req.appendSystemPrompt : '';
    return s({ ...req, appendSystemPrompt: [prev, `## 运行环境(宿主提供的事实,对所有任务相同)\n${guide}`].filter(Boolean).join('\n\n') } as never);
  }) as unknown as S;
  return wrapped;
}
