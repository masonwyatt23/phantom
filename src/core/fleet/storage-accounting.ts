/**
 * Fleet cache accounting — the read-only answer to "how much disk do the
 * fleet's caches hold, who owns them, and what is safe to reclaim".
 *
 * Four kinds, one verdict style:
 *
 *   bridge-targets  ~/.ashlr-runs/repos/<key>/target build output, owned by
 *                   the repo key. Reclaimable when the target has been quiet
 *                   for the disk-maint bridge-target age (the same signal
 *                   `phm disk-maint --only bridge-targets` reclaims by).
 *   agent-sessions  ~/.ashlr/native-profiles/<lane>/native-state session
 *                   stores, owned by the lane that runs the agent. Entries
 *                   have a per-file reclaim age; the root counts as
 *                   reclaimable only when every observed file is past it,
 *                   and always reports how many bytes already are.
 *   caches          the phm summary cache, owned by phm. Same per-entry
 *                   policy as `phm disk-maint --only caches`.
 *   model-cache     model weights under ~/.cache and friends. Reported for
 *                   accounting, never reclaimable: the protect-list guards
 *                   them unconditionally and this report never deletes.
 *
 * Every size is logical bytes from a bounded walk: symlinks are skipped, one
 * shared deadline bounds the whole scan, and a walk that bounds out reports
 * partial bytes with complete=false and can never turn a root reclaimable.
 * Nothing here deletes, moves or writes; reclaiming stays with the sanctioned
 * `phm disk-maint` classes named in each kind.
 */
import { lstatSync, readdirSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DAY_MS = 86_400_000;

/**
 * Cache reclaim ages, mirroring disk-maint's DEFAULT_POLICY
 * (bridgeTargetDays, sessionDeleteDays, cacheDays) so accounting and the
 * sanctioned reaper can never drift. test/storage-accounting.test.ts fails
 * on drift between the two.
 */
export interface CacheReclaimPolicy {
  /** repos/<key>/target quiet age before the whole target is reclaimable. */
  bridgeTargetDays: number;
  /** summary-cache entry age past which an entry is reclaimable. */
  summaryCacheDays: number;
  /** native-state session entry age past which an entry is reclaimable. */
  sessionDeleteDays: number;
}

export const CACHE_RECLAIM_POLICY: CacheReclaimPolicy = {
  bridgeTargetDays: 30,
  summaryCacheDays: 14,
  sessionDeleteDays: 60,
};

/** No mtime is ever this old, so a file never counts as stale by accident. */
const NEVER_STALE_MS = -1;

export type StorageCacheKind = 'bridge-targets' | 'agent-sessions' | 'caches' | 'model-cache';

/** The disk-maint class that reclaims each kind; null = never reclaimed. */
export const DISK_MAINT_CLASS: Readonly<Record<StorageCacheKind, string | null>> = {
  'bridge-targets': 'bridge-targets',
  'agent-sessions': 'agent-sessions',
  'caches': 'caches',
  'model-cache': null,
};

export interface StorageCacheEntry {
  kind: StorageCacheKind;
  /** Plain label: "<key> build output", "<lane> session store", ... */
  name: string;
  path: string;
  /** Repo key, lane or 'phm'; null for model weights the fleet does not own. */
  owner: string | null;
  bytes: number;
  /** false when the size walk bounded out: bytes is then a partial floor. */
  complete: boolean;
  /** true only when every observed byte is past the kind's reclaim age. */
  reclaimable: boolean;
  /** Bytes past the reclaim age; a floor when complete=false. */
  reclaimableBytes: number;
  /** Age in whole days of the newest observed entry; null when unproven. */
  newestAgeDays: number | null;
  reason: string;
  /** Protect-list cache: reported for accounting, never auto-reclaimed. */
  protected: boolean;
}

/** One bounded walk over a cache root. */
export interface CacheScan {
  bytes: number;
  complete: boolean;
  /** Newest file mtime seen; null when no file was observed. */
  newestMs: number | null;
  /** Bytes in files at or past the stale cutoff. */
  staleBytes: number;
}

/* ---------------------------------------------------------------------- */
/* Pure verdicts — exported for unit tests, no I/O.                        */
/* ---------------------------------------------------------------------- */

/** Whole days since ms, floored at 0 like disk-maint's dayAge; null for null. */
export function cacheDayAge(now: number, ms: number | null): number | null {
  if (ms === null) return null;
  return Math.max(0, Math.floor((now - ms) / DAY_MS));
}

/**
 * Verdict for a cache the reaper treats per entry: the root is reclaimable
 * only when the walk is complete and its newest entry is past the policy
 * age — a partial walk can never prove that. Bytes past the age are always
 * reported so a mixed cache still shows its stale portion.
 */
export function walkedCacheVerdict(
  scan: CacheScan,
  policyDays: number,
  now: number,
): { reclaimable: boolean; reclaimableBytes: number; newestAgeDays: number | null; reason: string } {
  const newestAgeDays = cacheDayAge(now, scan.newestMs);
  if (!scan.complete) {
    return { reclaimable: false, reclaimableBytes: scan.staleBytes, newestAgeDays,
      reason: 'size scan incomplete' };
  }
  if (scan.newestMs === null) return { reclaimable: false, reclaimableBytes: 0, newestAgeDays: null, reason: 'no entries yet' };
  if (newestAgeDays !== null && newestAgeDays >= policyDays) {
    return { reclaimable: true, reclaimableBytes: scan.staleBytes, newestAgeDays,
      reason: `every entry older than ${policyDays} days` };
  }
  const days = newestAgeDays ?? 0;
  return { reclaimable: false, reclaimableBytes: scan.staleBytes, newestAgeDays,
    reason: `newest entry ${days} ${days === 1 ? 'day' : 'days'} old` };
}

/** Verdict for a bridge build target: quiet age of the target dir, like disk-maint. */
export function bridgeTargetVerdict(
  ageDays: number,
  policyDays: number,
): { reclaimable: boolean; reason: string } {
  return ageDays >= policyDays
    ? { reclaimable: true, reason: `build output quiet ${ageDays} days` }
    : { reclaimable: false, reason: `build output quiet ${ageDays} days, under the ${policyDays}-day quiet age` };
}

/* ---------------------------------------------------------------------- */
/* Bounded walk — logical bytes, no symlinks, one shared deadline.          */
/* ---------------------------------------------------------------------- */

export const MAX_CACHE_ENTRIES = 100_000;

/**
 * Bounded logical-byte walk of a cache root: symlinks are skipped, an inode
 * is counted once, unreadable subtrees mark the scan incomplete instead of
 * guessing, and the deadline plus entry cap keep a huge tree (model caches
 * run to tens of GB) from stalling the report. A partial result is a floor.
 */
export function scanCacheTree(
  dir: string,
  staleMs: number,
  opts: { deadlineMs?: number; maxEntries?: number } = {},
): CacheScan {
  const maxEntries = opts.maxEntries ?? MAX_CACHE_ENTRIES;
  const deadlineMs = opts.deadlineMs ?? Date.now() + 10_000;
  const out: CacheScan = { bytes: 0, complete: true, newestMs: null, staleBytes: 0 };
  let root: Stats;
  try {
    root = lstatSync(dir);
    if (!root.isDirectory() || root.isSymbolicLink()) return { ...out, complete: false };
  } catch {
    return { ...out, complete: false };
  }
  const seen = new Set<string>();
  const pending: string[] = [dir];
  let visited = 0;
  let exhausted = false;
  while (pending.length && !exhausted) {
    const current = pending.pop()!;
    let names: string[];
    try { names = readdirSync(current); } catch { out.complete = false; continue; }
    for (const name of names) {
      if (++visited > maxEntries || Date.now() >= deadlineMs) { exhausted = true; break; }
      const path = join(current, name);
      let stat: Stats;
      try { stat = lstatSync(path); } catch { out.complete = false; continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { pending.push(path); continue; }
      if (!stat.isFile()) { out.complete = false; continue; }
      const inode = `${stat.dev}:${stat.ino}`;
      if (seen.has(inode)) continue;
      seen.add(inode);
      out.bytes += stat.size;
      if (out.newestMs === null || stat.mtimeMs > out.newestMs) out.newestMs = stat.mtimeMs;
      if (stat.mtimeMs <= staleMs) out.staleBytes += stat.size;
    }
  }
  if (exhausted) out.complete = false;
  return out;
}

/* ---------------------------------------------------------------------- */
/* Report.                                                                */
/* ---------------------------------------------------------------------- */

export interface StorageCacheDeps {
  now?: number;
  /** Bridge repo roots live under runsRoot/repos; default ~/.ashlr-runs. */
  runsRoot?: string;
  /** summary-cache and native-profiles live here; default ~/.ashlr. */
  ashlrRoot?: string;
  /** Model caches live under home; default os.homedir(). */
  home?: string;
  /** Shared deadline for every size walk; default now + 10 s. */
  deadlineMs?: number;
  policy?: Partial<CacheReclaimPolicy>;
  /** Injected directory lister: names of direct subdirectories only. */
  listDirs?: (path: string) => string[] | Promise<string[]>;
  /** Injected dir probe: mtime when path is a real directory, else null. */
  statDir?: (path: string) => { mtimeMs: number } | null | Promise<{ mtimeMs: number } | null>;
  /** Injected bounded walk; default scanCacheTree under the shared deadline. */
  scan?: (dir: string, staleMs: number) => CacheScan | Promise<CacheScan>;
}

const defaultListDirs = (path: string): string[] =>
  readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);

const defaultStatDir = (path: string): { mtimeMs: number } | null => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() ? { mtimeMs: stat.mtimeMs } : null;
  } catch { return null; }
};

/** Model-weight roots the protect-list guards — accounted, never reclaimed. */
export function modelCacheDirs(home: string): Array<[name: string, path: string]> {
  return [
    ['huggingface', join(home, '.cache', 'huggingface')],
    ['lm-studio', join(home, '.cache', 'lm-studio')],
    ['omlx', join(home, '.cache', 'omlx')],
    ['lmstudio', join(home, '.lmstudio')],
    ['ollama', join(home, '.ollama')],
  ];
}

/** Recovery copies recovery-dirs owns; a plain lane profile is never one. */
const isRecoveryProfile = (name: string): boolean => /(recovery|backup)-\w{4,}$/i.test(name);

/** Read-only cache accounting for one host; missing roots are simply absent. */
export async function readFleetCaches(deps: StorageCacheDeps = {}): Promise<StorageCacheEntry[]> {
  const now = deps.now ?? Date.now();
  const home = deps.home ?? homedir();
  const runsRoot = deps.runsRoot ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
  const ashlrRoot = deps.ashlrRoot ?? join(home, '.ashlr');
  const policy = { ...CACHE_RECLAIM_POLICY, ...deps.policy };
  const deadlineMs = deps.deadlineMs ?? Date.now() + 10_000;
  const listDirs = deps.listDirs ?? defaultListDirs;
  const statDir = deps.statDir ?? defaultStatDir;
  const scan = deps.scan ?? ((dir: string, staleMs: number) => scanCacheTree(dir, staleMs, { deadlineMs }));

  const entries: StorageCacheEntry[] = [];

  // Bridge build output: one entry per repo key with a target dir.
  const reposRoot = join(runsRoot, 'repos');
  let keys: string[] = [];
  try { keys = await listDirs(reposRoot); } catch { keys = []; }
  for (const key of keys) {
    const target = join(reposRoot, key, 'target');
    const stat = await statDir(target);
    if (stat === null) continue;
    const ageDays = cacheDayAge(now, stat.mtimeMs) ?? 0;
    const verdict = bridgeTargetVerdict(ageDays, policy.bridgeTargetDays);
    const measured = await scan(target, NEVER_STALE_MS);
    entries.push({
      kind: 'bridge-targets', name: `${key} build output`, path: target, owner: key,
      bytes: measured.bytes, complete: measured.complete,
      reclaimable: verdict.reclaimable, reclaimableBytes: verdict.reclaimable ? measured.bytes : 0,
      newestAgeDays: ageDays, reason: verdict.reason, protected: false,
    });
  }

  // The phm summary cache: flat entries with a per-entry reclaim age.
  const summary = join(ashlrRoot, 'summary-cache');
  if (await statDir(summary) !== null) {
    const measured = await scan(summary, now - policy.summaryCacheDays * DAY_MS);
    const verdict = walkedCacheVerdict(measured, policy.summaryCacheDays, now);
    entries.push({
      kind: 'caches', name: 'phm summary cache', path: summary, owner: 'phm',
      bytes: measured.bytes, complete: measured.complete,
      reclaimable: verdict.reclaimable, reclaimableBytes: verdict.reclaimableBytes,
      newestAgeDays: verdict.newestAgeDays, reason: verdict.reason, protected: false,
    });
  }

  // Per-lane agent session stores: one entry per lane profile.
  const profilesRoot = join(ashlrRoot, 'native-profiles');
  let lanes: string[] = [];
  try { lanes = (await listDirs(profilesRoot)).filter(name => !isRecoveryProfile(name)); } catch { lanes = []; }
  for (const lane of lanes) {
    const state = join(profilesRoot, lane, 'native-state');
    if (await statDir(state) === null) continue;
    const measured = await scan(state, now - policy.sessionDeleteDays * DAY_MS);
    const verdict = walkedCacheVerdict(measured, policy.sessionDeleteDays, now);
    entries.push({
      kind: 'agent-sessions', name: `${lane} session store`, path: state, owner: lane,
      bytes: measured.bytes, complete: measured.complete,
      reclaimable: verdict.reclaimable, reclaimableBytes: verdict.reclaimableBytes,
      newestAgeDays: verdict.newestAgeDays, reason: verdict.reason, protected: false,
    });
  }

  // Model weights: accounted, protected, never auto-reclaimed.
  for (const [name, path] of modelCacheDirs(home)) {
    if (await statDir(path) === null) continue;
    const measured = await scan(path, NEVER_STALE_MS);
    entries.push({
      kind: 'model-cache', name: `${name} model cache`, path, owner: null,
      bytes: measured.bytes, complete: measured.complete,
      reclaimable: false, reclaimableBytes: 0,
      newestAgeDays: null, reason: 'protected model cache, never auto-reclaimed', protected: true,
    });
  }

  // Biggest first, matching the worktree sections.
  entries.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  return entries;
}

/* ---------------------------------------------------------------------- */
/* Human formatting — pure.                                                */
/* ---------------------------------------------------------------------- */

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Decimal GB like the other disk views; a measured 0-byte root stays "0". */
function formatGb(bytes: number): string {
  const gb = round1(bytes / 1e9);
  return `${gb === 0 && bytes > 0 ? '<0.1' : gb} GB`;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Plain words, one line per cache, plus the sanctioned reclaim command. */
export function formatStorageCaches(entries: StorageCacheEntry[] | null): string[] {
  if (entries === null) return ['caches: unknown (scan failed)'];
  if (entries.length === 0) return ['caches: none found'];
  const bytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const reclaimableBytes = entries.reduce((sum, e) => sum + e.reclaimableBytes, 0);
  const complete = entries.every(e => e.complete);
  const lines = [
    `caches: ${complete ? '' : 'at least '}${formatGb(bytes)} across ${plural(entries.length, 'root')}`
    + ` — ${reclaimableBytes === 0 ? 'nothing safe to reclaim' : `${formatGb(reclaimableBytes)} safe to reclaim`}`,
  ];
  for (const entry of entries) {
    const size = `${formatGb(entry.bytes)}${entry.complete ? '' : ' measured so far'}`;
    const tail = entry.protected ? ''
      : entry.reclaimable ? ' — safe to clean up'
      : entry.reclaimableBytes > 0 ? ` — kept (${formatGb(entry.reclaimableBytes)} past its reclaim age)`
      : ' — kept';
    lines.push(`  ${entry.name}: ${size} — ${entry.reason}${tail}`);
  }
  const classes = [...new Set(entries
    .filter(e => e.reclaimable)
    .map(e => DISK_MAINT_CLASS[e.kind])
    .filter((id): id is string => id !== null))]
    .sort();
  if (classes.length) lines.push(`  reclaim them with: phm disk-maint --only ${classes.join(',')} --apply`);
  return lines;
}
