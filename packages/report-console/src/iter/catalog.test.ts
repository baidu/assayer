import { describe, expect, it } from 'vitest';
import { renderCatalog } from './routes.js';

// Catalog grouping: the use group comes first, the evolve group is a separate section with the pinning note; without an evolve iter that section is absent.
describe('The iter catalog prompt is grouped by role', () => {
  const use = { id: 'touchstone', ok: true, name: 'Touchstone', intents: ['Bug fix'], artifactClass: 'code' };
  const evolve = { id: 'evolver', ok: true, name: 'Evolver', intents: ['evolve an iter'], artifactClass: 'code', role: 'evolve' as const };
  it('With only use iters the output is unchanged from before', () => {
    const t = renderCatalog([use, { id: 'gepa', ok: true, name: 'GEPA', role: 'use' }]);
    expect(t).toContain('- touchstone [code]:Touchstone');
    expect(t).not.toContain('## Loadable evolvers');
    expect(t).not.toContain('ask the user in the chat which route to take');
  });
  it('With an evolve iter a "Loadable evolvers" section is added, explaining that its output can be pinned', () => {
    const t = renderCatalog([use, evolve]);
    expect(t.indexOf('- touchstone')).toBeLessThan(t.indexOf('## Loadable evolvers'));
    expect(t).toContain('- evolver [code]:Evolver; typical intents:evolve an iter');
    expect(t).toContain('pinned as a new iter in the library');
    expect(t).toContain('"mode": "load"');
    //: for artifacts with no ready-made iter, ask A / B first and do not decide to evolve on the user's behalf; route A gives the seed block format
    expect(t).toContain('ask the user in the chat which route to take');
    expect(t).toContain('do not decide to evolve on their behalf');
    expect(t).toContain('"mode": "seed", "artifact": "ppt"');
    expect(t.indexOf('"mode": "seed"')).toBeGreaterThan(t.indexOf('"mode": "load"'));
    // model fields go through chat configuration + the probe command; the image-editing example
    for (const k of ['resumerModel', 'seedModel', 'judgeModel']) expect(t).toContain(k);
    expect(t).toContain('evo iter models --vision');
    expect(t).toContain('set artifact to image');
    expect(t).toContain('image editing');
  });
});
