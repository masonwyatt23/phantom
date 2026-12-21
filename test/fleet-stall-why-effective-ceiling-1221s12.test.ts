import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { explainLaunchStall, readLaunchStallFacts } from '../src/core/fleet/launch-stall-why.js';

describe('launch stall effective ceiling', () => {
  it('projects the current ceiling while retaining queue evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stall-ceiling-'));
    const previous = process.env.ASHLR_RUNS_DIR;
    try {
      process.env.ASHLR_RUNS_DIR = dir;
      mkdirSync(join(dir, 'queue'));
      mkdirSync(join(dir, 'metrics'));
      writeFileSync(join(dir, 'queue', 'ready.tsv'), 'RQ-FAKE-A\tphantom\tfake-lane\twork\t/abs/a.md\n');
      writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), '{}\n');
      for (const [effective, running, target, stalled] of [
        [2, 2, 2, false], [2, 1, 2, true], [0, 0, 0, false],
        [30, 20, 20, false], [undefined, 2, 20, true], ['invalid', 2, 20, true],
      ] as const) {
        writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({ lanes: {
          'fake-lane': { target: 20, effective_target: effective, running, queued: 1 },
        } }));
        const [facts] = await readLaunchStallFacts();
        expect(facts!.target).toBe(target);
        expect(facts!.headLines).toEqual([{ id: 'RQ-FAKE-A' }]);
        expect(explainLaunchStall(facts!, Date.parse('2026-12-21T00:00:00Z')).stalled).toBe(stalled);
      }
    } finally {
      if (previous === undefined) delete process.env.ASHLR_RUNS_DIR;
      else process.env.ASHLR_RUNS_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
