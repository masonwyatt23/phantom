import { expect, it } from 'vitest';
import type { ObserveLane } from './observe-model.js';
import { idleLaneIncidents } from './idle-lanes.js';

const lane = (o: Partial<ObserveLane>): ObserveLane => ({ lane: 'x', running: 0, target: 4, queued: 7, held: false, heldReason: null, ...o });

it('lists an idle lane with queued work in input order', () => {
  expect(idleLaneIncidents([lane({ lane: 'claude' }), lane({ lane: 'zai', target: 3, queued: 1 })]))
    .toEqual(['claude idle: 7 queued, 0 of 4 running', 'zai idle: 1 queued, 0 of 3 running']);
});
it('skips a held lane even with queued work', () => {
  expect(idleLaneIncidents([lane({ held: true, heldReason: 'quota' })])).toEqual([]);
});
it('skips a lane with target 0', () => {
  expect(idleLaneIncidents([lane({ target: 0 })])).toEqual([]);
});
it('skips a lane that has running jobs', () => {
  expect(idleLaneIncidents([lane({ running: 1 })])).toEqual([]);
});
it('skips a lane with nothing queued', () => {
  expect(idleLaneIncidents([lane({ queued: 0 })])).toEqual([]);
});
it('returns nothing for no lanes', () => {
  expect(idleLaneIncidents([])).toEqual([]);
});
