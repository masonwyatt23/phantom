import { describe, expect, it } from 'vitest';
import {
  EMPTY_BACKOFF_MAX_EMPTIES, EMPTY_BACKOFF_MAX_TRANSIENT, classifyFinishOutcome, planEmptyBackoff,
} from '../src/core/fleet/empty-backoff.js';
import { planLaunchable } from '../src/core/fleet/launchable.js';

const T0 = Date.parse('2026-11-27T10:00:00Z');
const MIN = 60_000;
const at = (min: number): string => new Date(T0 + min * MIN).toISOString();
const finish = (job: string, min: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ event: 'finish', job, ts: at(min), lane: 'claude', empty: true, exit_code: 0, ...extra });
const ledger = (...rows: string[]): string => rows.join('\n');
const decide = (rows: string[], nowMin: number, job = 'J1') => planEmptyBackoff(ledger(...rows), T0 + nowMin * MIN).get(job);

describe('classifyFinishOutcome', () => {
  it('tells empty, success and transient apart', () => {
    expect(classifyFinishOutcome({ empty: true, exit_code: 0 })).toBe('empty');
    expect(classifyFinishOutcome({ empty: true })).toBe('empty');
    expect(classifyFinishOutcome({ empty: false })).toBe('success');
    expect(classifyFinishOutcome({ empty: true, exit_code: 1 })).toBe('transient');
    expect(classifyFinishOutcome({ empty: true, pool_error: 'rate limit' })).toBe('transient');
    // Produced a change: never a strike, even if the process exited badly afterwards.
    expect(classifyFinishOutcome({ empty: false, exit_code: 1 })).toBe('success');
  });
});

describe('planEmptyBackoff: empty outcomes', () => {
  it('waits 30 min after the first empty, then launches', () => {
    const rows = [finish('J1', 0)];
    expect(decide(rows, 10)).toMatchObject({ action: 'wait', reason: 'empty_wait', empties: 1, retryAt: at(30) });
    expect(decide(rows, 30)).toMatchObject({ action: 'launch', reason: 'clear', empties: 1, retryAt: null });
  });

  it('doubles the wait on the second empty and drops on the third', () => {
    const two = [finish('J1', 0), finish('J1', 40)];
    expect(decide(two, 60)).toMatchObject({ action: 'wait', empties: 2, retryAt: at(100) });
    expect(decide(two, 100)).toMatchObject({ action: 'launch' });
    const three = [...two, finish('J1', 110)];
    expect(decide(three, 111)).toMatchObject({ action: 'drop', reason: 'empty_cap', empties: EMPTY_BACKOFF_MAX_EMPTIES, retryAt: null });
    // Waiting longer never re-opens a dropped job inside the window; after a week of silence it gets a fresh budget.
    expect(decide(three, 60 * 24 * 3)).toMatchObject({ action: 'drop' });
    expect(decide(three, 60 * 24 * 8)).toBeUndefined();
  });
});

describe('planEmptyBackoff: successful outcomes', () => {
  it('clears the history after a non-empty finish', () => {
    const rows = [finish('J1', 0), finish('J1', 40), finish('J1', 120, { empty: false })];
    expect(decide(rows, 121)).toMatchObject({ action: 'launch', empties: 0, transient: 0 });
  });

  it('clears the history after a publish or merge', () => {
    const publish = JSON.stringify({ event: 'publish', job: 'J1', ts: at(50), url: 'https://github.com/ashlrai/phantom/pull/9' });
    expect(decide([finish('J1', 0), finish('J1', 40), publish], 51)).toMatchObject({ action: 'launch', empties: 0 });
    const merged = JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'J1', ts: at(50) });
    expect(decide([finish('J1', 0), finish('J1', 40), merged], 51)).toMatchObject({ action: 'launch', empties: 0 });
  });

  it('plans nothing for a job with no history, and for an unreadable ledger', () => {
    expect(planEmptyBackoff(ledger(finish('J1', 0)), T0).has('OTHER')).toBe(false);
    expect(planEmptyBackoff(null, T0).size).toBe(0);
  });
});

describe('planEmptyBackoff: transient failures keep actionable retries', () => {
  const flaky = (job: string, min: number) => finish(job, min, { pool_error: 'provider 529' });

  it('retries after 5 min instead of dropping, and does not spend the empty budget', () => {
    const rows = [flaky('J1', 0), flaky('J1', 10), flaky('J1', 30)];
    expect(decide(rows, 31)).toMatchObject({ action: 'wait', reason: 'transient_wait', empties: 0, transient: 3 });
    expect(decide(rows, 30 + 20)).toMatchObject({ action: 'launch', reason: 'transient_retry', empties: 0 });
    expect(decide([flaky('J1', 0)], 4)).toMatchObject({ action: 'wait', retryAt: at(5) });
    expect(decide([flaky('J1', 0)], 5)).toMatchObject({ action: 'launch', reason: 'transient_retry' });
  });

  it('a transient failure between empties does not reset or add to the empty count', () => {
    const rows = [finish('J1', 0), flaky('J1', 40), finish('J1', 100)];
    expect(decide(rows, 101)).toMatchObject({ empties: 2, transient: 0 });
  });

  it('stops after a bounded run of consecutive failures', () => {
    const rows = Array.from({ length: EMPTY_BACKOFF_MAX_TRANSIENT }, (_, i) => flaky('J1', i * 100));
    expect(decide(rows, 1000)).toMatchObject({ action: 'drop', reason: 'transient_cap' });
    // One fewer is still retryable.
    expect(decide(rows.slice(1), 1000)).toMatchObject({ action: 'launch' });
  });

  it('a non-zero exit with no change counts as transient', () => {
    expect(decide([finish('J1', 0, { exit_code: 2 })], 1)).toMatchObject({ action: 'wait', reason: 'transient_wait', empties: 0 });
  });
});

describe('planLaunchable backoff', () => {
  const status = JSON.stringify({ lanes: { claude: { running: 0, target: 4 } } });
  const row = (id: string): string => [id, 'phantom', 'claude', 'work', `/p/${id}`].join('\t');
  const run = (jobsLedger: string | null) => planLaunchable(
    { statusJson: status, readyTsv: [row('RQ-WAIT'), row('RQ-DROP'), row('RQ-FRESH'), row('RQ-FLAKY')].join('\n'), jobsLedger, now: T0 + 5 * MIN },
    { promptExists: () => true },
  );

  it('holds waiting and dropped jobs out of supply but keeps flaky ones due for retry', async () => {
    const jobs = ledger(
      finish('RQ-WAIT', 0),
      finish('RQ-DROP', -300), finish('RQ-DROP', -200), finish('RQ-DROP', -100),
      finish('RQ-FLAKY', -30, { pool_error: 'x' }),
    );
    const plan = await run(jobs);
    expect(plan.lanes[0]!.launchable).toBe(2); // RQ-FRESH, RQ-FLAKY
    expect(plan.backedOff.map(d => [d.job, d.action])).toEqual([['RQ-WAIT', 'wait'], ['RQ-DROP', 'drop']]);
  });

  it('is unchanged without a ledger', async () => {
    const plan = await run(null);
    expect(plan.lanes[0]!.launchable).toBe(4);
    expect(plan.backedOff).toEqual([]);
  });
});
