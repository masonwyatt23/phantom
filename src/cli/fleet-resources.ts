/**
 * `ashlr fleet resources` — read-only per-lane resource window report.
 *
 * Reads <runsDir>/queue/slots.json for the lanes and their targets, then
 * <runsDir>/queue/resources.json for the router's usage readings:
 *   { "<lane>": { "used_frac": 0..1+, "reset_at": "<iso>" }, ... }
 * (a `lanes` wrapper is accepted for either file, like slots.json itself).
 *
 * One plain line per slots.json lane: target, used_frac — or
 * "unknown" when the lane has no valid reading — and the reset
 * time. Marks `skipped` when used_frac is 1 or more (window exhausted) and
 * `unseen` when a lane with a target above 0 has no valid usage reading.
 * Exits 1 when any lane is unseen, 2 on bad usage; never writes.
 * `--require-current-window` adds a `currentWindow` receipt judged once at the
 * read time, after --lane filtering; it validates window applicability only.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { plainQueueText as plain } from '../core/fleet/queue-status-read.js';
import { GLOBAL_SLOT_KEYS } from '../core/fleet/runs-lane-targets.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { rejectUnknownOptions } from './args.js';

const USAGE = 'Usage: ashlr fleet resources [--runs-dir <abs>] [--lane <name>] [--json]';
export const FLEET_RESOURCES_SCHEMA = 'fleet.resources.v1';

export type FleetResourceStatus = 'ok' | 'skipped' | 'unseen';
export type FleetResourceSourceState = 'healthy' | 'missing' | 'unreadable';
export type FleetCurrentWindowReason = 'measured_current_window' | 'usage_unknown' | 'reset_unknown' | 'reset_passed';

export interface FleetCurrentWindow {
  /** The single read instant the whole report — and this verdict — was judged at. */
  evaluatedAt: string;
  /** True only when at least one lane is listed and every listed lane satisfies. */
  satisfied: boolean;
  /** resetAt is the normalized ISO instant, or null when the reading has none parseable. */
  lanes: { lane: string; resetAt: string | null; satisfied: boolean; reason: FleetCurrentWindowReason }[];
}

export interface FleetResourceLane {
  lane: string;
  /** slots.json target; null when the row carries no non-negative integer. */
  target: number | null;
  /** Reported window fraction, or null when unavailable or invalid. */
  usedFrac: number | null;
  /** ISO reset time from resources.json, or null. */
  resetAt: string | null;
  status: FleetResourceStatus;
}

export interface FleetResourcesView {
  schema: typeof FLEET_RESOURCES_SCHEMA;
  readOnly: true;
  generatedAt: string;
  /** slots.json read state; lanes is empty unless healthy. */
  slots: FleetResourceSourceState;
  /** resources.json read state; anything but healthy means no lane has a reading. */
  resources: FleetResourceSourceState;
  /** Lane names marked unseen (target above 0, no valid usage reading). */
  unseenLanes: string[];
  lanes: FleetResourceLane[];
  selection?: { lane: string; matched: boolean };
  /** Present only under --require-current-window: per-lane window applicability at the read time. */
  currentWindow?: FleetCurrentWindow;
}

export interface FleetResourcesDeps {
  /** File reader; the only filesystem touch. Defaults to utf8 readFile. */
  read?: (path: string) => Promise<string>;
  /** Default runs dir; a `--runs-dir` flag wins. Then ASHLR_RUNS_DIR, then ~/.ashlr-runs. */
  runsDir?: string;
  now?: () => Date;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const nonNegativeInteger = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** Lane-keyed rows of a queue file: unwrap `lanes`, drop global keys and non-rows. */
function laneRows(raw: unknown): Record<string, Record<string, unknown>> | null {
  if (!record(raw)) return null;
  const map = record(raw.lanes) ? raw.lanes : raw;
  // Null-prototype: a hostile "__proto__" key stays an own property instead of
  // poisoning the lookups done for every other lane.
  const rows: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [lane, row] of Object.entries(map)) {
    if (GLOBAL_SLOT_KEYS.has(lane) || !record(row)) continue;
    rows[lane] = row;
  }
  return rows;
}

async function readLaneRows(read: (path: string) => Promise<string>, path: string): Promise<{ state: FleetResourceSourceState; rows: Record<string, Record<string, unknown>> }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await read(path));
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable', rows: {} };
  }
  const rows = laneRows(raw);
  return rows === null ? { state: 'unreadable', rows: {} } : { state: 'healthy', rows };
}

/** Epoch-seconds reset times normalize to ISO; out-of-range numbers read as no reset. */
function epochIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Project one resources.json entry; only used_frac and reset_at are surfaced. */
function reading(row: Record<string, unknown>): { usedFrac: number | null; resetAt: string | null } {
  const frac = row.used_frac;
  const usedFrac = typeof frac === 'number' && Number.isFinite(frac) && frac >= 0 ? frac : null;
  const reset = row.reset_at;
  const resetAt = typeof reset === 'string' && reset.trim() ? plain(reset) : epochIso(reset);
  return { usedFrac, resetAt };
}

export function buildFleetResourcesView(
  slots: { state: FleetResourceSourceState; rows: Record<string, Record<string, unknown>> },
  resources: { state: FleetResourceSourceState; rows: Record<string, Record<string, unknown>> },
  generatedAt: string,
  selectedLane?: string,
): FleetResourcesView {
  const entries = Object.entries(slots.rows).filter(([name]) => selectedLane === undefined || name === selectedLane);
  const lanes: FleetResourceLane[] = entries.map(([name, row]) => {
    const target = nonNegativeInteger(row.target) ? row.target : null;
    const entry = resources.rows[name];
    const { usedFrac, resetAt } = entry ? reading(entry) : { usedFrac: null, resetAt: null };
    const status: FleetResourceStatus = usedFrac !== null && usedFrac >= 1 ? 'skipped'
      : usedFrac === null && target !== null && target > 0 ? 'unseen'
      : 'ok';
    return { lane: plain(name), target, usedFrac, resetAt, status };
  });
  return {
    schema: FLEET_RESOURCES_SCHEMA,
    readOnly: true,
    generatedAt,
    slots: slots.state,
    resources: resources.state,
    unseenLanes: lanes.filter(lane => lane.status === 'unseen').map(lane => lane.lane),
    lanes,
    ...(selectedLane === undefined ? {} : { selection: { lane: selectedLane, matched: slots.state === 'healthy' && entries.length > 0 } }),
  };
}

/**
 * Window applicability for the lanes a view already lists (post --lane
 * filtering): a measured finite nonnegative used_frac plus a reset instant
 * strictly after `evaluatedAt`. Reasons stay a bounded enum — source text is
 * never echoed — and no measurement time is inferred from resetAt or metadata.
 */
export function buildFleetCurrentWindow(lanes: readonly FleetResourceLane[], evaluatedAt: Date): FleetCurrentWindow {
  const nowMs = evaluatedAt.getTime();
  const rows = lanes.map(lane => {
    const reset = lane.resetAt === null ? NaN : Date.parse(lane.resetAt);
    const measured = typeof lane.usedFrac === 'number' && Number.isFinite(lane.usedFrac) && lane.usedFrac >= 0;
    const reason: FleetCurrentWindowReason = !measured ? 'usage_unknown'
      : !Number.isFinite(reset) ? 'reset_unknown'
      : reset <= nowMs ? 'reset_passed'
      : 'measured_current_window';
    return { lane: lane.lane, resetAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null, satisfied: reason === 'measured_current_window', reason };
  });
  return { evaluatedAt: evaluatedAt.toISOString(), satisfied: rows.length > 0 && rows.every(row => row.satisfied), lanes: rows };
}

/** Read slots.json and resources.json under `<runsDir>/queue`; never throws (read failures land in the view's source states). */
export async function readFleetResourcesView(
  read: (path: string) => Promise<string> = path => readFile(path, 'utf8'),
  runsDir: string = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'),
  now: Date = new Date(),
  selectedLane?: string,
): Promise<FleetResourcesView> {
  const queue = join(runsDir, 'queue');
  const [slots, resources] = await Promise.all([
    readLaneRows(read, join(queue, 'slots.json')),
    readLaneRows(read, join(queue, 'resources.json')),
  ]);
  return buildFleetResourcesView(slots, resources, now.toISOString(), selectedLane);
}

function formatFleetResources(view: FleetResourcesView): string {
  const lines = view.lanes.map(lane =>
    `${lane.lane}: ${lane.status}; target=${lane.target ?? 'unknown'}; ` +
    `used_frac=${lane.usedFrac ?? 'unknown'}; reset=${lane.resetAt ?? 'unknown'}`);
  if (view.slots !== 'healthy') lines.push(`no lanes (slots.json ${view.slots})`);
  else if (view.selection && !view.selection.matched) lines.push(`unknown lane: ${view.selection.lane} (no matching lane)`);
  else if (view.lanes.length === 0) lines.push('no lanes');
  if (view.slots === 'healthy' && view.resources === 'unreadable') lines.push('resources.json unreadable; every lane reads as unseen');
  if (view.currentWindow !== undefined) {
    const failed = view.currentWindow.lanes.filter(lane => !lane.satisfied).map(lane => `${lane.lane}=${lane.reason}`);
    lines.push(`current-window: ${view.currentWindow.satisfied ? 'satisfied' : 'not satisfied'}; ` +
      `evaluated=${view.currentWindow.evaluatedAt}` + (failed.length === 0 ? '' : `; ${failed.join(', ')}`));
  }
  return lines.join('\n');
}

export async function cmdFleetResources(args: string[], deps: FleetResourcesDeps = {}): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(`${USAGE}\n` +
      'One line per slots.json lane: target, used_frac (or "unknown") and reset time.\n' +
      '"skipped" marks a lane at used_frac 1 or more; "unseen"\n' +
      'marks a lane with target above 0 the router has not reported. Exits 1 on any unseen lane.\n' +
      '--lane selects one exact lane; an unknown or unseen selected lane exits 1.\n' +
      '--require-current-window adds a currentWindow receipt judged once at the read\n' +
      'time, after --lane filtering: every listed lane must show a measured used_frac\n' +
      'and a reset instant still ahead of it, else the command exits 1. It validates\n' +
      'window applicability only — never sample recency or provider entitlement —\n' +
      'and a failed check never erases a recorded measurement.');
    return 0;
  }
  // --json still answers with the report envelope — read off raw argv since
  // the failing token can precede the --json flag — so a --json consumer
  // never parses the stderr usage text for the verdict.
  const refuse = (reason: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_RESOURCES_SCHEMA, readOnly: true, error: reason }));
    console.error(`error: fleet resources: ${reason}\n${USAGE}`);
    return 2;
  };
  const bad = rejectUnknownOptions(args, { flags: ['--json', '--require-current-window'], values: ['--runs-dir', '--lane'] });
  if (bad) return refuse(bad.kind === 'missing-value' ? `${bad.token} requires a value` : 'unknown option');
  let json = false;
  let runsDir = deps.runsDir;
  let selectedLane: string | undefined;
  let requireCurrentWindow = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      if (i + 1 < args.length) return refuse('unexpected positional argument');
      break;
    }
    if (arg === '--json') json = true;
    else if (arg === '--require-current-window') {
      if (requireCurrentWindow) return refuse('--require-current-window may only be specified once');
      requireCurrentWindow = true;
    }
    else if (arg === '--runs-dir') runsDir = args[++i];
    else if (arg === '--lane') {
      if (selectedLane !== undefined) return refuse('--lane may only be specified once');
      selectedLane = args[++i];
      if (selectedLane === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(selectedLane)) return refuse('--lane requires a valid lane name');
    }
    else return refuse('unexpected positional argument');
  }
  if (runsDir !== undefined && !isAbsolute(runsDir)) return refuse('--runs-dir requires an absolute path');
  const now = (deps.now ?? (() => new Date()))();
  const view = sanitizePublicJson(await readFleetResourcesView(deps.read, runsDir, now, selectedLane)) as FleetResourcesView;
  if (requireCurrentWindow) view.currentWindow = buildFleetCurrentWindow(view.lanes, now);
  console.log(json ? JSON.stringify(view) : formatFleetResources(view));
  return view.selection?.matched === false || view.unseenLanes.length > 0 || view.currentWindow?.satisfied === false ? 1 : 0;
}
