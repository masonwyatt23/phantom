/**
 * scorecard-snapshot-pass-journal.ts — per-pass journal of the daemon's
 * fleet scorecard snapshot producer.
 *
 * The daemon's `scorecard-snapshot` off-tick job (src/core/daemon/loop.ts)
 * runs snapshotScorecardIfDue (src/core/fleet/scorecard.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which reads the bounded tail of the
 * scorecard-history journal (~/.ashlr/scorecard-history/<YYYY-MM>.jsonl)
 * for freshness and, when a window's newest record is missing or older
 * than 24h, appends a fresh '7d' and '30d' computeFleetScorecard
 * snapshot. Its result — {wrote, state, failedWindows?,
 * historyStopReasons?} — was returned to the tick wrapper and reduced
 * to the ok/skipped/degraded verdict the tick ledger keeps: a pass
 * whose freshness read hit a bound or I/O failure, whose due appends
 * were refused for one or both windows, or whose defensive catch-all
 * fired looked identical to a healthy pass that found both windows
 * fresh — and a pass that threw before reporting (a module-load or
 * contract failure inside the job) left only the tick ledger's error
 * bit. The scorecard-history journal's own health feed
 * (scorecard-history-backlog.ts) watches the journal's freshness, not
 * the producer's per-pass verdicts: a producer that keeps deciding
 * 'due' on degraded reads and keeps having its appends refused still
 * looks like a healthy off-tick phase between journal-stale bounds.
 *
 * snapshotScorecardIfDue now surfaces the freshness read's stop reasons
 * on its result and this journal records every completed pass:
 * appendScorecardSnapshotPass writes one bounded
 * {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-scorecard-snapshot.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendScorecardSnapshotPassError journals a pass that threw before
 * reporting. scorecard-snapshot-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog. Signal keys: 'pass-error',
 * 'append-failed', 'src-history-<reason>'.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (the
 *                            function's defensive catch-all fired — it
 *                            contracts never to throw, so this is an
 *                            unexpected failure inside) or threw before
 *                            reporting (appendScorecardSnapshotPassError):
 *                            tallies stay inside detail only — unknown,
 *                            never zeroed.
 *  - 'append-failed'       — the pass found a snapshot due but at least
 *                            one window's appendScorecardSnapshot
 *                            returned false: the worker append, the
 *                            directory identity check or the custody
 *                            barrier refused, so the scorecard-history
 *                            journal stopped landing daily snapshots
 *                            while the daemon looked healthy. The
 *                            failed window(s) ride detail.
 *  - 'src-history-<reason>'— the bounded freshness read behind the
 *                            fresh/due verdict reported a degradation
 *                            stop reason the result carried verbatim:
 *                            'file-limit' | 'byte-limit' | 'row-limit' |
 *                            'io-error'. The verdict then rested on
 *                            partial history — a truncated read can
 *                            miss a window's recent record and
 *                            re-append a snapshot that was not due.
 *                            'unsupported-platform' emits NO signal:
 *                            it is the win32 custody boundary — a
 *                            designed absence the pass already reports
 *                            as state 'unsupported' — and the field
 *                            cannot legitimately carry it (the platform
 *                            gate returns before the verdict exists).
 *
 * Designed absences emit NO signal: an aborted pass (the daemon caller
 * does not journal aborted passes at all), state 'fresh' (both windows
 * inside the 24h interval — the throttle working), state 'unsupported'
 * (win32 withholds persistence by design), a healthy freshness read,
 * and a pass over a fleet with self-improvement off — the job simply
 * does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the recorded stop reasons formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
 * result journals 'pass-error' with the bounded state line only — the
 * defensive catch discarded the failure text, so none is invented.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { ScorecardSnapshotIfDueResult } from '../fleet/scorecard.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-scorecard-snapshot.jsonl. */
export const SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-scorecard-snapshot.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the pass-level keys plus the four freshness-read reasons. */
export const SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state/reason names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/**
 * Freshness-read degradation reasons that always signal: a present-but-
 * degraded bounded read is never a designed absence. 'unsupported-platform'
 * is deliberately absent — the win32 custody boundary is a designed
 * absence the pass reports as state 'unsupported', and the result field
 * cannot legitimately carry it.
 */
const HISTORY_DEGRADED_REASONS: ReadonlySet<string> = new Set([
  'file-limit',
  'byte-limit',
  'row-limit',
  'io-error',
]);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function scorecardSnapshotRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: scorecardSnapshotRunsDir()). */
export function scorecardSnapshotPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? scorecardSnapshotRunsDir(), SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the append verdict, then the freshness read's
 * degradation reasons in recorded order so the same pass always yields
 * the same row.
 */
function classifyPass(result: ScorecardSnapshotIfDueResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
    return signals;
  }
  if (result.state === 'append-failed') {
    signal('append-failed');
  }
  for (const reason of result.historyStopReasons ?? []) {
    if (typeof reason === 'string' && HISTORY_DEGRADED_REASONS.has(reason)) {
      signal(`src-history-${reason}`);
    }
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ScorecardSnapshotIfDueResult): string {
  const parts: Array<readonly [string, string | number | boolean | null | undefined]> = [
    ['state', result.state],
    ['wrote', result.wrote],
    ['failed', result.failedWindows === undefined ? undefined : result.failedWindows.join('+')],
    ['history', result.historyStopReasons === undefined ? undefined : result.historyStopReasons.join('+')],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract scorecard-snapshot-pass-backlog.ts validates. */
export interface ScorecardSnapshotPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: ScorecardSnapshotIfDueResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendScorecardSnapshotRow(
  row: ScorecardSnapshotPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? scorecardSnapshotPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed scorecard-snapshot pass
 * (snapshotScorecardIfDue). A pass that reached a clean fresh/due
 * verdict on a healthy read journals a heartbeat row — the row records
 * what the pass saw and a designed absence ('fresh', 'unsupported', a
 * healthy read) is not adverse evidence.
 */
export function appendScorecardSnapshotPass(
  result: ScorecardSnapshotIfDueResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendScorecardSnapshotRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load, deadline or contract failure inside
 * the tick wrapper; snapshotScorecardIfDue itself contracts never to
 * throw, so a reported 'error' state is the expected in-band failure).
 * `detail` is the caller's scrubbed error text; the pass never
 * measured anything, so the row carries no tallies — unknown is never
 * zeroed.
 */
export function appendScorecardSnapshotPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendScorecardSnapshotRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
