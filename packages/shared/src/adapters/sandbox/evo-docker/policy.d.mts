export type EvoDockerPlan =
  | { action: 'exec'; argv: string[]; stripNs?: boolean }
  | { action: 'emulatePrune'; kind: string }
  | { action: 'reject'; reason: string };
export function planEvoDocker(argv: string[], ctx: { ns: string; scratchDir: string }): EvoDockerPlan;
