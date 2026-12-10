// 运行路径 env 审计:fn 执行期间把 process.env 换成只记账的代理,记下被读到的 EVO_* 键。
// 用在差分测试的图一侧,配合 iterator.config.switches 检查"行为开关都在 iter 文件里声明"。
export async function withEnvAudit<T>(seen: Set<string>, fn: () => Promise<T>, prefix = 'EVO_'): Promise<T> {
  const real = process.env;
  process.env = new Proxy(real, {
    get(t, k) { if (typeof k === 'string' && k.startsWith(prefix)) seen.add(k); return Reflect.get(t, k); },
    set(t, k, v) { (t as Record<string, unknown>)[k as string] = v; return true; },
  });
  try { return await fn(); } finally { process.env = real; }
}

/** 运行作用域审计:fn 执行期间,记下"在运行作用域内、对已声明开关的 process.env 读取"(子进程继承环境不算)。迁移完成后应为空:
 *  作用域内的开关只能经 sw() / runEnv() 从 iter 配置取。 */
export async function withSwitchAudit<T>(seen: Set<string>, fn: () => Promise<T>): Promise<T> {
  const { inRunScope, declaredSwitches } = await import('../../config/runSwitches.js');
  const real = process.env;
  process.env = new Proxy(real, {
    get(t, k) {
      // 起子进程时 Node / execa 会把整个 process.env 复制给子进程(内部逐键读),那不是模块在读开关;
      // 子进程本身不读这些开关,这里不计
      if (typeof k === 'string' && inRunScope() && declaredSwitches().has(k) && !/child_process|node_modules\/\.pnpm\/execa@/.test(new Error().stack ?? '')) seen.add(k);
      return Reflect.get(t, k);
    },
    set(t, k, v) { (t as Record<string, unknown>)[k as string] = v; return true; },
  });
  try { return await fn(); } finally { process.env = real; }
}
