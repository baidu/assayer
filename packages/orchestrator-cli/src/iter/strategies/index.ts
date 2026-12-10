import { registerIterStrategy } from '@assayer/shared';
import { gepaStrategy } from './gepa.js';
import { dgmStrategy } from './dgm.js';
import { touchstoneEvolverStrategy } from './touchstone.js';
import { graphInterpStrategy } from './graphInterp.js';

export function registerBuiltinStrategies(): void {
  registerIterStrategy(gepaStrategy);
  registerIterStrategy(dgmStrategy);
  registerIterStrategy(touchstoneEvolverStrategy);
  registerIterStrategy(graphInterpStrategy);
}

export { gepaStrategy, dgmStrategy, touchstoneEvolverStrategy, graphInterpStrategy };
