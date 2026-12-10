// P0 runner 契约:三类节点 = 三个 runner 接口。
// claim→ProduceRunner、check→RouteRunner、store→StoreRunner。实现按 registry:// 引用注册;本文件只定接口 + 注册表骨架(P0 空壳)。
import type { IterCheckNode, IterStoreNode, IterLevel, IterProduceNode } from '../schemas/iter.js';

/** store 节点对外暴露的操作(counter/kv/archive 各自 impl 实现)。 */
export interface StoreHandle {
  read(key?: string): Promise<unknown>;
  write(value: unknown, key?: string): Promise<void>;
  query(q: unknown): Promise<unknown>;
}

/** 节点执行契约:把原先散在 buildStageQuery/闭包里的上下文收敛成声明式一份。 */
export interface RunnerCtx {
  /** 按节点 reads/writes 注入的 store 句柄(storeId → handle)。 */
  stores: Record<string, StoreHandle>;
  /** 运行级变量袋(轻状态,如遍历计数;重状态进 store 节点)。 */
  vars: Record<string, unknown>;
  /** 物化深度 M0..M4:评估/门禁据此决定真跑程度。 */
  materialize: IterLevel;
  /** 结构化事件(落 trace / rounds / 可视化进度)。 */
  emit(ev: { node: string; kind: string; [k: string]: unknown }): void;
  /** 运行上下文袋(任务级，如 S1 的 analysis/tier/kit/stageDir…);类型由具体 runner 自己收紧。 */
  task?: unknown;
}

export interface ProduceRunner { produce(node: IterProduceNode, ctx: RunnerCtx): Promise<void>; }
export interface RouteRunner { route(node: IterCheckNode, ctx: RunnerCtx): Promise<{ routeKey: string; concern?: boolean; evidence?: unknown }>; }
export interface StoreRunner { open(node: IterStoreNode, ctx: Omit<RunnerCtx, 'stores'>): Promise<StoreHandle>; }

export type AnyRunner = ProduceRunner | RouteRunner | StoreRunner;

const REGISTRY = new Map<string, AnyRunner>();
/** 注册 runner 实现(registry:// 引用 → 实现)。重复注册覆盖(便于测试注入)。 */
export function registerRunner(ref: string, runner: AnyRunner): void { REGISTRY.set(ref, runner); }
export function resolveRunner(ref: string): AnyRunner | undefined { return REGISTRY.get(ref); }
/** 仅供测试:清空注册表。 */
export function __clearRunners(): void { REGISTRY.clear(); }
