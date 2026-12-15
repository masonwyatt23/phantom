/** Lanes with free slots and queued work but nothing running: the common silent stall. */
import type { ObserveLane } from './observe-model.js';

export function idleLaneIncidents(lanes: readonly ObserveLane[]): string[] {
  return lanes
    .filter((l) => !l.held && l.target > 0 && l.running === 0 && l.queued > 0)
    .map((l) => `${l.lane} idle: ${l.queued} queued, 0 of ${l.target} running`);
}
