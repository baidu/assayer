import type { IterStrategy } from '../ports/optimizer.js';

// 策略注册表(iter-runtime spec)。与 ports/registry.ts 的 TargetKit 注册同风格,
// 但这里按 optimizer.strategy 的 registry:// 引用注册运行时实现。

const strategies = new Map<string, IterStrategy>();

export function registerIterStrategy(s: IterStrategy): void {
  strategies.set(s.ref, s);
}

export function resolveIterStrategy(ref: string): IterStrategy | undefined {
  return strategies.get(ref);
}

export function registeredStrategyRefs(): string[] {
  return [...strategies.keys()];
}

/** 给 validateIter 的 resolver:本期只保证 optimizer.strategy 已注册,其余引用只查格式。 */
export function strategyResolver(ref: string): boolean {
  return strategies.has(ref) || !ref.startsWith('registry://optimizer/');
}

/** iter id 规范化(预留给改名别名;当前无别名)。 */
export function canonicalIterId(id: string): string {
  return id;
}

/** 测试用:清空注册表。 */
export function __clearIterStrategies(): void {
  strategies.clear();
}
