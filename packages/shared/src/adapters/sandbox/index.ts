export * from './profile.js';
export * from './broker.js';
export * from './namespace.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
/** evo-docker 包装脚本所在目录(随仓库发布;宿主把它放进 PATH 与沙箱 keep)。 */
export const EVO_DOCKER_DIR = join(dirname(fileURLToPath(import.meta.url)), 'evo-docker');
