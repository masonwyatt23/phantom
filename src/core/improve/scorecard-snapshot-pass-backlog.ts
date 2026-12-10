/**
 * Scorecard snapshot pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. snapshotScorecardIfDue
 * (src/core/fleet/scorecard.ts) is the daemon's `scorecard-snapshot`
 * off-tick job on the self-improvement cadence (every twentieth
 * maintenance tick while selfImprove is armed, launched in
 * src/core/daemon/loop.ts): it reads the bounded tail of the
 * scorecard-history journal for freshness and appends the daily '7d'
 * and '30d' computeFleetScorecard snapshots that readScorecardTrend,
 * the Growth charts, the fleet-history API and the scorecard
 * trend/history/source backlog feeds all read. Until
 * scorecard-snapshot-pass-journal.ts its whole {wrote, state,
 * failedWindows?, historyStopReasons?} result was returned to the tick
 * wrapper and dropped except for the ok/skipped/degraded verdict the
 * tick ledger kept — and the defensive 'error' state carried no
 * failure text at all, so a freshness read degraded on a bound or I/O
 * failure, a due append refused for one or both windows, or a thrown
 * pass looked identical to a healthy pass that found both windows
 * fresh. appendScorecardSnapshotPass now writes one bounded
 * {v:1, at, state, signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-scorecard-snapshot.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * scorecardSnapshotPassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network, git or
 *    gh is touched. A missing journal is a clean empty source — the
 *    writer creates it lazily on the first pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at SCORECARD_SNAPSHOT_MIN_PASSES adverse
 *    rows inside the window AND SCORECARD_SNAPSHOT_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. Any signal string the writer records folds —
 *    the src-history-<reason> cells get their named titles, and a
 *    pass-level key outside the label table still emits under its own
 *    recorded name.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). The scorecard-history journal's own staleness is
 *    already owned by scorecardHistoryBacklogItems one level down;
 *    this feed owns the producer's per-pass verdicts. Silence is a
 *    designed absence here, the same call the sibling pass feeds make
 *    for their on-cadence jobs; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its scorecard evidence — items emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or
 *    timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a pass that
 *    recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE,
  SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS,
  SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS,
} from './scorecard-snapshot-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const SCORECARD_SNAPSHOT_BACKLOG_MAX_ITEMS = 8;
const SCORECARD_SNAPSHOT_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const SCORECARD_SNAPSHOT_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const SCORECARD_SNAPSHOT_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const SCORECARD_SNAPSHOT_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const SCORECARD_SNAPSHOT_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity — mirrors the writer's bound. */
const MAX_SIGNAL_CHARS = 96;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const SCORECARD_SNAPSHOT_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** The single source cell the writer's src-history-<reason> signals name. */
type SourceName = 'history';

/** The freshness-read degradation reasons the writer signals on — the vocabulary src-history-<reason> draws from. */
const HISTORY_REASONS: ReadonlySet<string> = new Set([
  'file-limit',
  'byte-limit',
  'row-limit',
  'io-error',
]);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — snapshotScorecardIfDue contracts never to throw, so this is a contract violation, a module-load failure or an unexpected throw inside the tick job',
    title: 'Scorecard snapshot pass keeps failing',
  },
  'append-failed': {
    label: 'the pass found a snapshot due but at least one window\'s appendScorecardSnapshot returned false — the scorecard-history journal stopped landing daily snapshots while the daemon looked healthy',
    title: 'Scorecard snapshot appends keep being refused',
  },
};

/**
 * Per-source description for the src-history-<reason> signals: the
 * journal's path, what evidence it carries, and its short name for
 * titles.
 */
const SOURCE_LABELS: Record<SourceName, { path: string; role: string; short: string }> = {
  history: {
    path: '~/.ashlr/scorecard-history/<YYYY-MM>.jsonl under the Ashlr home (ASHLR_HOME-relative)',
    role: 'the scorecard-history journal itself — its bounded newest-first read decides whether a snapshot is due, so a degraded read can re-append a window whose recent record it missed or keep a stalled window invisible',
    short: 'the scorecard-history journal',
  },
};

const REASON_TEXT: Record<string, string> = {
  'file-limit': 'hit the bounded read\'s monthly-partition file cap — more scorecard-history files exist than the freshness read scans, so its newest-record set may be incomplete',
  'byte-limit': 'hit the bounded read\'s byte cap — the scanned partitions exceed the freshness read\'s byte budget',
  'row-limit': 'hit the bounded read\'s row cap — more snapshot rows exist than the freshness read scans',
  'io-error': 'reported an I/O failure — a permission, custody, symlink or torn-environment read failure on the scorecard-history store',
};

export interface ScorecardSnapshotPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-scorecard-snapshot.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-scorecard-snapshot.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default SCORECARD_SNAPSHOT_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SCORECARD_SNAPSHOT_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one pass row exactly as the journal's append functions write it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface ScorecardSnapshotPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known state, a signals array of
 * bounded non-empty strings, optional bounded detail. Returns null for
 * a corrupted or foreign row so the caller counts it skipped rather
 * than let damaged evidence masquerade as a real pass. The fold
 * re-checks the same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): ScorecardSnapshotPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as ScorecardSnapshotPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
  signal: string;
  /** Adverse rows carrying this signal inside the window. */
  rows: number;
  /** Distinct UTC days the carrying rows span. */
  days: Set<string>;
  /** Prompt-safe example detail lines (scrubbed, bounded). */
  examples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

export interface ScorecardSnapshotPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: ScorecardSnapshotPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: ScorecardSnapshotPassRow | null;
  /** The clock instant the fold ran against — signal recency is measured from it. */
  nowMs: number;
  /** Valid pass rows seen inside the window (rows with a usable timestamp). */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold projected rows into per-signal tallies inside
 * [now-window, now+skew] plus the newest-row verdicts. Pure: the
 * same rows always yield the same fold, and rows that cannot be
 * placed inside the window are counted, never guessed. The newest
 * row decides whether the pass is alive and how it ended; a fresh
 * adverse row keeps its signal cells eligible and a fresh 'ok' row
 * suppresses them (the condition recovered).
 */
export function foldScorecardSnapshotPasses(
  rows: readonly ScorecardSnapshotPassRow[],
  nowMs: number,
  windowMs: number,
): ScorecardSnapshotPassFold {
  const fold: ScorecardSnapshotPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + SCORECARD_SNAPSHOT_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: ScorecardSnapshotPassRow | null = null;
  let newestClean: ScorecardSnapshotPassRow | null = null;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs) {
      if (newest === null || row.atMs >= newest.atMs) newest = row;
      if (row.signals.length === 0 && (newestClean === null || row.atMs >= newestClean.atMs)) newestClean = row;
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      let accum = fold.cells.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.cells.set(signal, accum);
      }
      accum.rows++;
      accum.days.add(day);
      if (example !== null && example !== '' && accum.examples.length < MAX_EXAMPLE_DETAILS && !accum.examples.includes(example)) {
        accum.examples.push(example);
      }
      accum.firstMs = accum.firstMs === null ? row.atMs : Math.min(accum.firstMs, row.atMs);
      accum.lastMs = accum.lastMs === null ? row.atMs : Math.max(accum.lastMs, row.atMs);
    }
  }
  fold.newest = newest;
  fold.newestClean = newestClean;
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". Recency is measured
 * from the fold's clock, not the newest row: rotating failure modes
 * each stay reportable while they keep occurring, where a "newest row
 * must carry the signal" rule would let the latest failure mode
 * silence the others; only a signal-free pass landing after the
 * signal's last sighting proves recovery.
 */
export function scorecardSnapshotPassCells(fold: ScorecardSnapshotPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < SCORECARD_SNAPSHOT_MIN_PASSES || accum.days.size < SCORECARD_SNAPSHOT_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-scorecard-snapshot.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendScorecardSnapshotPass / appendScorecardSnapshotPassError in src/core/improve/scorecard-snapshot-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of snapshotScorecardIfDue (src/core/fleet/scorecard.ts), the daemon\'s scorecard-snapshot off-tick job that reads the bounded tail of ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl for freshness and appends the daily \'7d\' and \'30d\' computeFleetScorecard snapshots readScorecardTrend, the Growth charts, the fleet-history API and the scorecard trend/history/source backlog feeds all read — on the self-improvement cadence. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/skipped/degraded verdict, and the defensive \'error\' state carried no failure text: a degraded freshness read, a refused window append or a thrown pass looked identical to a healthy pass that found both windows fresh.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the scorecard-snapshot job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the platform withholds persistence by design (win32 reports state \'unsupported\' — a designed absence that emits no signal), a missing scorecard-history journal simply has no evidence yet on this install (first run or nothing ever snapshotted — the freshness read then decides \'due\' honestly, not degraded), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

/** Split a src-history- signal into its reason; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: SourceName; reason: string } | null {
  if (!signal.startsWith('src-history-')) return null;
  const reason = signal.slice('src-history-'.length);
  return HISTORY_REASONS.has(reason) ? { name: 'history', reason } : null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    return `the scorecard-snapshot pass — ${spec.path} (${spec.role}) ${REASON_TEXT[parts.reason] ?? `reports '${parts.reason}'`}, so the pass's fresh/due verdict rested on partial history`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the scorecard-snapshot pass — it keeps recording '${signal}'`
    : `the scorecard-snapshot pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    return `Scorecard freshness read keeps degrading ${spec.short} (${parts.reason})`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Scorecard snapshot pass keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ScorecardSnapshotPassFold, repo: string): string {
  const windowDays = Math.round(SCORECARD_SNAPSHOT_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled scorecard snapshot pass on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${SCORECARD_SNAPSHOT_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the daily scorecard-history pipeline behind the Growth charts, the fleet-history API and the scorecard trend/history/source backlog feeds is degraded while the daemon looks healthy.`,
    '',
    `The scorecard-snapshot off-tick job (snapshotScorecardIfDue in src/core/fleet/scorecard.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) reads the bounded tail of ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl for freshness and appends the daily '7d' and '30d' computeFleetScorecard snapshots those consumers all read — so a degraded freshness read, a refused window append or a thrown pass starves or pollutes every downstream scorecard surface while each pass still records only the tick ledger's ok/skipped/degraded verdict. Until appendScorecardSnapshotPass journaled each pass the whole result was discarded — 'append-failed' named its failed windows only inside a thrown tick error, 'error' carried no failure text at all, and a degraded freshness read left no trace. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'append-failed' reproduce the due-append path — appendScorecardSnapshot returns false on a worker failure, an oversize snapshot line, a refused directory open or a failed post-append identity check, so check the scorecard-history store's custody (~/.ashlr/scorecard-history under ASHLR_HOME, 0700 dir / 0600 files), disk space, the helper worker's spawn path, and the recorded failed= window list in the detail line (one window failing alone points at that window's snapshot size, both failing points at the store itself); for 'src-history-*' reproduce the bounded freshness read — readScorecardHistory's stop reasons name which bound or failure fired: 'io-error' is a permission/custody/torn-environment read failure on the store (check ownership and mode the same way), 'file-limit'/'byte-limit'/'row-limit' mean the retained partitions exceed the read's scan bounds so the fresh/due verdict ran on partial history and may re-append windows whose recent records it missed — count the monthly partition files and rows under scorecard-history/ directly; for 'pass-error' the pass threw or hit its defensive catch-all — check the daemon's tick phases and log for the scorecard-snapshot job's lastError and any module-load failure. A designed absence — 'fresh' inside the 24h throttle, 'unsupported' on win32, a missing history journal on a never-snapshotted install, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident the later passes recovered from, this feed stops re-adding on its own. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `scorecard-snapshot-pass-degraded-${sha(`scorecard-snapshot-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'Scorecard snapshot pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's scorecard snapshot pass journal at metrics/improve-scorecard-snapshot.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled snapshot producer writes can no longer be folded, so a degraded or dead scorecard-history pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendScorecardSnapshotPass functions in src/core/improve/scorecard-snapshot-pass-journal.ts inside the daemon\'s scorecard-snapshot off-tick job; the writer opens 0600 O_APPEND|O_NOFOLLOW under the runs dir\'s metrics/ directory, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode, and whether a foreign process replaced the file. If no scorecard-snapshot pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'scorecard-snapshot',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: ScorecardSnapshotPassFold, repo: string): CloudBacklogItem {
  return {
    id: `scorecard-snapshot-pass-${sha(`scorecard-snapshot-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'scorecard-snapshot',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the scorecard snapshot
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function scorecardSnapshotPassBacklogItems(opts: ScorecardSnapshotPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : SCORECARD_SNAPSHOT_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, SCORECARD_SNAPSHOT_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: ScorecardSnapshotPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldScorecardSnapshotPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = scorecardSnapshotPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SCORECARD_SNAPSHOT_BACKLOG_MAX_ITEMS, SCORECARD_SNAPSHOT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
