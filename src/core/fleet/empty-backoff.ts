/**
 * empty-backoff.ts — bounded backoff for jobs that keep finishing empty (RQ-EMPTYLOOPSQ8).
 *
 * The dispatcher's empty-run gate used to treat every `empty: true` finish alike: one strike and the
 * job was dropped for good, whether the agent found nothing to do or the provider simply errored.
 * This pure policy reads the same jobs.jsonl finish rows and separates three outcomes per attempt:
 *
 *   success    a PR was published or merged, or the run finished with a change. Clears the history.
 *   empty      finished with no change and no error (exit 0). Waits 30 min, then 60 min; the third
 *              empty drops the job (the work is not there; relaunching spends launch starts for nothing).
 *   transient  provider error or non-zero exit. The work may still be real, so it retries soon:
 *              5, 10, 20, 40 min, and the fifth in a row stops (something is broken, not flaky).
 *
 * Transient failures never count as empties and empties never reset on a transient failure, so a
 * flaky provider cannot burn a job's empty budget and an empty job cannot hide behind provider noise.
 * No IO and no clock: callers pass the ledger text and `now`. A null ledger plans nothing, so an
 * unreadable ledger never suppresses a launch.
 */
import { ledgerEventName, ledgerPhase, ledgerRows } from './empty-cause.js';

export const EMPTY_BACKOFF_SCHEMA = 'fleet.empty-backoff.v1';
/** Empty finishes after which the job is dropped. */
export const EMPTY_BACKOFF_MAX_EMPTIES = 3;
/** Consecutive transient failures after which the job stops retrying. */
export const EMPTY_BACKOFF_MAX_TRANSIENT = 5;
const MIN = 60_000;
/** Wait after the Nth empty: 30 min, 60 min, capped at 4 h. */
const EMPTY_BASE_MS = 30 * MIN;
const EMPTY_CAP_MS = 240 * MIN;
/** Wait after the Nth consecutive transient failure: 5, 10, 20, 40 min, capped at 1 h. */
const TRANSIENT_BASE_MS = 5 * MIN;
const TRANSIENT_CAP_MS = 60 * MIN;
/** History older than this no longer counts; a job idle for a week gets a fresh budget. */
export const EMPTY_BACKOFF_HOURS = 168;

export type EmptyBackoffAction = 'launch' | 'wait' | 'drop';
export type EmptyBackoffReason = 'clear' | 'empty_wait' | 'empty_cap' | 'transient_retry' | 'transient_wait' | 'transient_cap';

export interface EmptyBackoffDecision {
  job: string;
  action: EmptyBackoffAction;
  reason: EmptyBackoffReason;
  /** Empty finishes since the last success. */
  empties: number;
  /** Consecutive transient failures since the last empty or success. */
  transient: number;
  /** ISO instant the job may launch again; set only when `action` is `wait`. */
  retryAt: string | null;
  /** Plain words: what happened and what happens next. */
  summary: string;
}

type Outcome = 'success' | 'empty' | 'transient';

const waitFor = (n: number, base: number, cap: number): number => Math.min(cap, base * 2 ** Math.max(0, n - 1));
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const minutes = (ms: number): string => `${Math.round(ms / MIN)} min`;

/**
 * Pure: how one finish row ended. A finish that produced something (`empty` not true) is a success even if the
 * process then exited badly; only a run that wrote nothing AND hit a provider error or non-zero exit is transient.
 */
export function classifyFinishOutcome(row: Record<string, unknown>): Outcome {
  if (row.empty !== true) return 'success';
  const poolError = typeof row.pool_error === 'string' ? row.pool_error !== '' : Boolean(row.pool_error);
  const exit = typeof row.exit_code === 'number' && Number.isSafeInteger(row.exit_code) ? row.exit_code : 0;
  return poolError || exit !== 0 ? 'transient' : 'empty';
}

/** Pure: the decision for one job from its attempt outcomes (oldest first) and the instant of the newest. */
export function decideEmptyBackoff(job: string, outcomes: readonly Outcome[], lastAt: number, now: number): EmptyBackoffDecision {
  let empties = 0;
  let transient = 0;
  for (const outcome of outcomes) {
    if (outcome === 'success') { empties = 0; transient = 0; }
    else if (outcome === 'empty') { empties++; transient = 0; }
    else transient++;
  }
  const done = (action: EmptyBackoffAction, reason: EmptyBackoffReason, summary: string, waitMs = 0): EmptyBackoffDecision => ({
    job, action, reason, empties, transient, summary,
    retryAt: action === 'wait' ? new Date(lastAt + waitMs).toISOString() : null,
  });
  if (empties >= EMPTY_BACKOFF_MAX_EMPTIES) {
    return done('drop', 'empty_cap', `finished empty ${plural(empties, 'time')}; stop relaunching and rewrite or close the job`);
  }
  if (transient >= EMPTY_BACKOFF_MAX_TRANSIENT) {
    return done('drop', 'transient_cap', `failed ${plural(transient, 'time')} in a row; stop relaunching and fix the provider or lane first`);
  }
  const last = outcomes.at(-1);
  if (last === 'empty' || last === 'transient') {
    const empty = last === 'empty';
    const waitMs = empty ? waitFor(empties, EMPTY_BASE_MS, EMPTY_CAP_MS) : waitFor(transient, TRANSIENT_BASE_MS, TRANSIENT_CAP_MS);
    if (now < lastAt + waitMs) {
      return done('wait', empty ? 'empty_wait' : 'transient_wait', empty
        ? `finished empty ${plural(empties, 'time')}; waiting ${minutes(waitMs)} before the next launch`
        : `failed (provider or exit error); retrying in ${minutes(waitMs)}`, waitMs);
    }
    if (!empty) return done('launch', 'transient_retry', `failed ${plural(transient, 'time')}; backoff over, retry now`);
  }
  return done('launch', 'clear', empties > 0 ? `finished empty ${plural(empties, 'time')}; wait is over, launch again` : 'no recent empty or failed finish');
}

/**
 * Pure: a decision for every job with finish history in the last week. `ledger` null (unreadable) plans nothing.
 * Callers hold only `action !== 'launch'`; a job not in the map has no history and launches.
 */
export function planEmptyBackoff(ledger: string | null, now: number): Map<string, EmptyBackoffDecision> {
  const plan = new Map<string, EmptyBackoffDecision>();
  if (ledger === null) return plan;
  const history = new Map<string, { outcomes: Outcome[]; at: number }>();
  for (const { row, id, at } of [...ledgerRows(ledger, now, EMPTY_BACKOFF_HOURS).rows].sort((a, b) => a.at - b.at)) {
    const event = ledgerEventName(row);
    const phase = ledgerPhase(row);
    const entry = history.get(id) ?? { outcomes: [], at };
    // Only finish rows count as attempts: the matching `outcome` row describes the same attempt.
    if (event === 'finish') entry.outcomes.push(classifyFinishOutcome(row));
    else if (event === 'publish' || event === 'merged' || phase === 'MERGED') entry.outcomes.push('success');
    else continue;
    entry.at = at;
    history.set(id, entry);
  }
  for (const [job, { outcomes, at }] of history) plan.set(job, decideEmptyBackoff(job, outcomes, at, now));
  return plan;
}
