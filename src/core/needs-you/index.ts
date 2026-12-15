/**
 * The "Needs you" list over the NEEDS-MASON.md ledger, split by classifyNeedsYou:
 *
 *   listNeedsYou()            → hard_limit items as one short list, plus auto items
 *   resolveAutoNeedsYou(opts) → each auto item takes its default forward action
 *                               (an approval's first option, else "go ahead") and
 *                               one audit record {item, action, at, reason} is
 *                               appended to <runs>/needs-you-auto.jsonl; an
 *                               attempt that fails to resolve appends the same
 *                               record marked result:'failed' with a bounded
 *                               error, so recurring auto-resolve failures stay
 *                               durable evidence instead of living only in the
 *                               returned report
 *   readNeedsYouAudit()       → those audit records, newest last
 *
 * Resolving goes through resolveNeedsMason with source 'leader', the same path
 * `ashlr fleet needs-triage --apply` uses, so the bus envelope never claims
 * Mason answered. A dry run reads only.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { approvalOfLine } from '../fleet/approvals.js';
import { askOfLine, shortIds } from '../fleet/asks.js';
import {
  readNeedsMasonLedger, resolveNeedsMason, type NeedsMasonOptions,
} from '../fleet/needs-mason-resolve.js';
import { scrubSecrets } from '../util/scrub.js';
import { classifyNeedsYou, needsYouWords, type NeedsYouClass, type NeedsYouLimit } from './classify.js';

export * from './classify.js';

export const NEEDS_YOU_SCHEMA = 'phantom.needs-you.v1';
export const NEEDS_YOU_RESOLVE_SCHEMA = 'phantom.needs-you.resolve.v1';
export const NEEDS_YOU_BATCH_SCHEMA = 'phantom.needs-you.batch.v1';
export const NEEDS_YOU_AUDIT_FILE = 'needs-you-auto.jsonl';
/** `--limit` caps the items shown per class bucket; it only guards a runaway ledger. */
export const NEEDS_YOU_LIMIT_MAX = 1000;
/** `--contains` bound, the same 512 the shared bus read rule applies. */
const NEEDS_YOU_CONTAINS_MAX = 512;
const TITLE_MAX = 80;
const AUDIT_READ_MAX = 256 * 1024;
/** Failed-attempt error text is journaled bounded, like every other audit field. */
const AUDIT_ERROR_MAX = 200;

export interface NeedsYouItem {
  /** Ledger id, `nm-` + 12 hex. */
  id: string;
  /** Shortest unique hex prefix, for a one-word reply. */
  ref: string;
  /** Plain words, at most 80 characters. */
  title: string;
  class: NeedsYouClass;
  limit: NeedsYouLimit | null;
  reason: string;
  /** One-tap answers. */
  answers: string[];
  /** What `resolve --auto` does for an auto item: an approval's first option, else "go ahead". */
  forward: string;
  /** The existing command that records an answer (its own checks still apply). */
  answer: string;
}

/** Read filter for the list read alone; fields compose conjunctively.
 * `resolve --auto`, `batch` and the audit log never take one: they must
 * always see the whole open set. */
export interface NeedsYouListFilter {
  /** Keep only this class's items. */
  cls?: NeedsYouClass;
  /** Normalized (see `needsYouContains`) substring of id, ref, title, reason, forward or answer. */
  contains?: string;
  /** Keep the one item whose ledger id or short ref strictly equals this. */
  id?: string;
  /** Cap the items shown in each class bucket. */
  limit?: number;
}

export interface NeedsYouList {
  schema: typeof NEEDS_YOU_SCHEMA;
  /** missing = no ledger yet; unavailable = unreadable, so the list is unknown. */
  ledger: 'available' | 'missing' | 'unavailable';
  /** Open items by class BEFORE any filter, so a filtered read never passes a slice off as the whole set. */
  counts: { hardLimit: number; auto: number };
  /** Only these wait on Mason (the filtered view when a filter applied). */
  hardLimit: NeedsYouItem[];
  /** These resolve themselves with `phm needs-you resolve --auto` (filtered view). */
  auto: NeedsYouItem[];
  /** Echo of the applied filter; absent on the unfiltered read. */
  filter?: NeedsYouListFilter;
  /** Filtered items across both buckets before `limit`. */
  matched?: number;
  /** Filtered items `limit` left out. */
  omitted?: number;
}

export interface NeedsYouAuditRecord {
  item: { id: string; title: string };
  action: string;
  at: string;
  reason: string;
  /** 'failed' marks an auto-resolve attempt that did not resolve; absent on every resolved attempt — including all records written before failures were journaled. */
  result?: 'resolved' | 'failed';
  /** Why a 'failed' attempt did not resolve; bounded and secret-scrubbed. Absent on successes. */
  error?: string;
}

export interface NeedsYouResolveReport {
  schema: typeof NEEDS_YOU_RESOLVE_SCHEMA;
  dryRun: boolean;
  ledger: NeedsYouList['ledger'];
  resolved: NeedsYouAuditRecord[];
  failed: Array<{ id: string; error: string }>;
  /** Still waiting on Mason after this run. */
  hardLimit: number;
}

export interface NeedsYouBatch {
  schema: typeof NEEDS_YOU_BATCH_SCHEMA;
  ledger: NeedsYouList['ledger'];
  count: number;
  /** One message for one phone tap; empty when nothing needs Mason. */
  message: string;
  /** Numbered as in the message: reply "<n> <answer>" per item. */
  items: Array<{ n: number; id: string; ref: string; title: string; reason: string; answers: string[] }>;
}

export interface NeedsYouOptions extends Pick<NeedsMasonOptions, 'runsDir' | 'bus'> {
  now?: () => number;
  resolve?: typeof resolveNeedsMason;
}

const runsDirOf = (options: NeedsYouOptions): string =>
  options.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
const cap = (text: string): string => (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text);

function itemOf(id: string, ref: string, text: string): NeedsYouItem {
  const verdict = classifyNeedsYou({ text });
  const approval = approvalOfLine(text);
  const ask = approval ? null : askOfLine(text);
  const answers = approval ? approval.options : ['yes', 'no'];
  const answer = approval ? `phm approvals answer ${approval.number} <${approval.options.join('|')}>`
    : ask ? `phm asks answer ${ref} yes|no`
      : `ashlr fleet needs-resolve ${id} --reply yes|no`;
  return {
    id, ref, title: cap(scrubSecrets(needsYouWords(text)) || 'Untitled item'),
    class: verdict.class, limit: verdict.limit, reason: verdict.reason, answers,
    forward: approval ? approval.options[0]! : 'go ahead', answer,
  };
}

const normalizeNeedle = (value: string): string => value.toLowerCase().replace(/\s+/g, ' ').trim();

/** `--contains` validation shared by the CLI and API: the normalized needle,
 * `undefined` when absent, `null` when blank or over 512 characters. */
export function needsYouContains(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > NEEDS_YOU_CONTAINS_MAX) return null;
  return normalizeNeedle(value);
}

/** Open items split by class, ledger order kept. Never throws. `filter`
 * narrows the reported buckets only; `counts` keeps the unfiltered totals. */
export function listNeedsYou(options: NeedsYouOptions = {}, filter?: NeedsYouListFilter): NeedsYouList {
  const ledger = readNeedsMasonLedger({ runsDir: runsDirOf(options) });
  const open = ledger.items.filter(item => !item.resolved);
  const refs = shortIds(open);
  const items = open.map(item => itemOf(item.id, refs.get(item.id) ?? item.id.slice(3), item.text));
  const hardLimit = items.filter(item => item.class === 'hard_limit');
  const auto = items.filter(item => item.class === 'auto');
  const counts = { hardLimit: hardLimit.length, auto: auto.length };
  if (filter === undefined) return { schema: NEEDS_YOU_SCHEMA, ledger: ledger.status, counts, hardLimit, auto };
  const needle = filter.contains === undefined ? undefined : normalizeNeedle(filter.contains);
  const keep = (item: NeedsYouItem): boolean => {
    if (filter.cls !== undefined && item.class !== filter.cls) return false;
    if (filter.id !== undefined && item.id !== filter.id && item.ref !== filter.id) return false;
    return needle === undefined || normalizeNeedle(
      `${item.id} ${item.ref} ${item.title} ${item.reason} ${item.forward} ${item.answer}`).includes(needle);
  };
  const hardKept = hardLimit.filter(keep), autoKept = auto.filter(keep);
  const shownHard = filter.limit === undefined ? hardKept : hardKept.slice(0, filter.limit);
  const shownAuto = filter.limit === undefined ? autoKept : autoKept.slice(0, filter.limit);
  const matched = hardKept.length + autoKept.length;
  return {
    schema: NEEDS_YOU_SCHEMA, ledger: ledger.status, counts, hardLimit: shownHard, auto: shownAuto,
    filter, matched, omitted: matched - shownHard.length - shownAuto.length,
  };
}

/** Every hard-limit item as one message with a one-word reply each. Read-only; auto items never appear. */
export function batchNeedsYou(options: NeedsYouOptions = {}): NeedsYouBatch {
  const list = listNeedsYou(options);
  const items = list.hardLimit.map((item, i) => ({
    n: i + 1, id: item.id, ref: item.ref, title: item.title, reason: item.reason, answers: item.answers,
  }));
  const message = items.length ? [
    `${items.length} ${items.length === 1 ? 'thing needs' : 'things need'} you:`,
    ...items.map(i => `${i.n}. ${i.title} (${i.reason}) — ${i.answers.join(' or ')}`),
    `Reply with one word each, like: ${items.map(i => `${i.n} ${i.answers[0]}`).join(', ')}`,
  ].join('\n') : '';
  return { schema: NEEDS_YOU_BATCH_SCHEMA, ledger: list.ledger, count: items.length, message, items };
}

/** Resolve every auto item with its forward action; a dry run reports the same records and writes nothing. */
export function resolveAutoNeedsYou(options: NeedsYouOptions & { dryRun?: boolean } = {}): NeedsYouResolveReport {
  const dryRun = options.dryRun === true;
  const runsDir = runsDirOf(options);
  const now = options.now ?? Date.now;
  const list = listNeedsYou({ ...options, runsDir });
  const resolved: NeedsYouAuditRecord[] = [], failed: NeedsYouResolveReport['failed'] = [];
  for (const item of list.auto) {
    const record: NeedsYouAuditRecord = {
      item: { id: item.id, title: item.title }, action: item.forward, at: new Date(now()).toISOString(), reason: item.reason,
    };
    if (dryRun) { resolved.push(record); continue; }
    let outcome: ReturnType<typeof resolveNeedsMason>;
    try {
      outcome = (options.resolve ?? resolveNeedsMason)(
        { itemId: item.id, reply: `auto: ${record.action} (${record.reason})` },
        { runsDir, bus: options.bus, now, source: 'leader' },
      );
    } catch { outcome = { ok: false, code: 'unavailable', error: 'The resolve step threw.' }; }
    if (!outcome.ok && outcome.code !== 'already-resolved') {
      // Journal the failed attempt too: a resolve that keeps failing is
      // durable evidence (the audit file is the only record of auto
      // attempts), where the report's failed list evaporates with it.
      const failure: NeedsYouAuditRecord = { ...record, result: 'failed', error: scrubSecrets(outcome.error).slice(0, AUDIT_ERROR_MAX) };
      try { appendFileSync(join(runsDir, NEEDS_YOU_AUDIT_FILE), `${JSON.stringify(failure)}\n`, { mode: 0o600 }); }
      catch { /* the report's failed list still carries it; a lost row is a lost signal, never a lost item */ }
      failed.push({ id: item.id, error: outcome.error });
      continue;
    }
    try { appendFileSync(join(runsDir, NEEDS_YOU_AUDIT_FILE), `${JSON.stringify(record)}\n`, { mode: 0o600 }); }
    catch { failed.push({ id: item.id, error: 'Resolved, but the audit record could not be written.' }); continue; }
    resolved.push(record);
  }
  return { schema: NEEDS_YOU_RESOLVE_SCHEMA, dryRun, ledger: list.ledger, resolved, failed, hardLimit: list.counts.hardLimit };
}

const isRecord = (value: unknown): value is NeedsYouAuditRecord => {
  const r = value as NeedsYouAuditRecord | null;
  return !!r && typeof r === 'object' && typeof r.action === 'string' && typeof r.at === 'string'
    && typeof r.reason === 'string' && !!r.item && typeof r.item.id === 'string' && typeof r.item.title === 'string'
    && (r.result === undefined || r.result === 'resolved' || r.result === 'failed')
    && (r.error === undefined || typeof r.error === 'string');
};

/** Audit records of auto-resolve attempts — resolved and failed — oldest first; malformed lines are skipped. */
export function readNeedsYouAudit(options: Pick<NeedsYouOptions, 'runsDir'> = {}): NeedsYouAuditRecord[] {
  let text: string;
  try { text = readFileSync(join(runsDirOf(options), NEEDS_YOU_AUDIT_FILE), 'utf8'); } catch { return []; }
  const records: NeedsYouAuditRecord[] = [];
  for (const line of text.slice(-AUDIT_READ_MAX).split('\n')) {
    try { const parsed: unknown = JSON.parse(line); if (isRecord(parsed)) records.push(parsed); } catch { /* skip */ }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Rendering — the one line/frame projection every surface shares, so
// `phm needs-you` and `ashlr fleet needs-you` can never disagree about what
// the reads print. Item text is already scrubbed and clipped by itemOf.
// ---------------------------------------------------------------------------

/** `class=auto contains="x" id=nm-… limit=5` — the spec a filtered read names. */
function needsYouFilterSpec(filter: NeedsYouListFilter): string {
  return [
    filter.cls === undefined ? null : `class=${filter.cls}`,
    filter.contains === undefined ? null : `contains="${filter.contains}"`,
    filter.id === undefined ? null : `id=${filter.id}`,
    filter.limit === undefined ? null : `limit=${filter.limit}`,
  ].filter((s): s is string => s !== null).join(' ');
}

const needsYouItemLine = (item: NeedsYouItem, n: number): string =>
  `  ${n + 1}. ${item.title} (${item.reason}) — ${item.answers.join(' / ')}: ${item.answer}`;

/** The classified list as the human read prints it: one numbered row per
 * hard-limit item, then the auto trailer naming the audited resolve. A
 * filtered read names the filter and honest match totals, then each bucket's
 * matches; an empty bucket names its open count rather than claiming nothing
 * is open. */
export function needsYouListLines(list: NeedsYouList): string[] {
  if (list.filter === undefined) {
    const lines = list.hardLimit.length
      ? [`${list.hardLimit.length} need you:`, ...list.hardLimit.map(needsYouItemLine)]
      : ['Nothing needs you.'];
    if (list.auto.length) lines.push(`${list.auto.length} the fleet can handle: phm needs-you resolve --auto`);
    return lines;
  }
  const openTotal = list.counts.hardLimit + list.counts.auto;
  const lines = [`needs-you ${needsYouFilterSpec(list.filter)} - ${list.matched ?? 0} of ${openTotal} open items match` +
    `${(list.omitted ?? 0) > 0 ? `, ${list.omitted} omitted by --limit` : ''}.`];
  if (openTotal === 0) { lines.push('Nothing needs you.'); return lines; }
  if (list.hardLimit.length) {
    lines.push(`${list.hardLimit.length} of ${list.counts.hardLimit} hard-limit items match:`, ...list.hardLimit.map(needsYouItemLine));
  } else if (list.counts.hardLimit > 0) lines.push(`No hard-limit items match the filter (${list.counts.hardLimit} open).`);
  if (list.auto.length) {
    lines.push(`${list.auto.length} of ${list.counts.auto} auto items match:`, ...list.auto.map(needsYouItemLine));
  } else if (list.counts.auto > 0) lines.push(`No auto items match the filter (${list.counts.auto} open).`);
  return lines;
}

/** The framed list read: a ledger-state head, then the same rows the human read prints. */
export function needsYouListFrameLines(list: NeedsYouList): string[] {
  const filterSpec = list.filter === undefined ? ''
    : ` filter=${needsYouFilterSpec(list.filter)} matched=${list.matched ?? 0} omitted=${list.omitted ?? 0}`;
  return [`needs-you ledger=${list.ledger} hardLimit=${list.counts.hardLimit} auto=${list.counts.auto}${filterSpec}`, ...needsYouListLines(list)];
}

/** The batch message as lines — or the honest empty line when nothing waits on Mason. */
export function needsYouBatchLines(batch: NeedsYouBatch): string[] {
  return batch.message ? batch.message.split('\n') : ['Nothing needs you.'];
}

/** The framed batch read: a ledger/count head, then the message rows. */
export function needsYouBatchFrameLines(batch: NeedsYouBatch): string[] {
  return [`needs-you batch ledger=${batch.ledger} count=${batch.count}`, ...needsYouBatchLines(batch)];
}

/** Audit records as lines, oldest first — FAILED rows carry their bounded error. */
export function needsYouAuditLines(records: readonly NeedsYouAuditRecord[]): string[] {
  return records.length ? records.map(r => r.result === 'failed'
    ? `${r.at}  FAILED ${r.action} — ${r.item.title}${r.error ? ` (${r.error})` : ''}`
    : `${r.at}  ${r.action} — ${r.item.title}`) : ['Nothing resolved automatically yet.'];
}

/** The framed audit read: a record-count head, then the same rows the human read prints. */
export function needsYouAuditFrameLines(records: readonly NeedsYouAuditRecord[]): string[] {
  return [`needs-you audit records=${records.length}`, ...needsYouAuditLines(records)];
}
